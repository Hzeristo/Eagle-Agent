import http from "node:http";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
} from "effect";
import { isJsonObject, type JsonObject } from "@mas-chat/protocol";
import {
  httpRequestRaw,
  readUpstreamJson,
  type DaemonEndpoint,
} from "./discovery.js";
import {
  DaemonGatewayError,
  domainCategoryFromHttpStatus,
  MAX_PROXY_SLOW_CLIENT_BYTES,
  MAX_UPSTREAM_JSON_BYTES,
} from "./perimeter.js";

export async function fetchLoopbackDaemonJson(
  endpoint: DaemonEndpoint,
  pathname: string,
  options?: {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
  },
): Promise<JsonObject> {
  const res = await httpRequestRaw({
    method: "GET",
    url: new URL(pathname, `${endpoint.baseUrl}/`),
    headers: { Authorization: `Bearer ${endpoint.token}` },
    timeoutMs: options?.timeoutMs ?? 8_000,
  });
  const body = await readUpstreamJson(
    res,
    options?.maxBytes ?? MAX_UPSTREAM_JSON_BYTES,
  );
  const status = res.statusCode ?? 500;
  if (status >= 400 || body.ok === false) {
    const errObj = isJsonObject(body.error) ? body.error : undefined;
    const code =
      typeof errObj?.code === "string" && errObj.code
        ? errObj.code
        : "daemon_error";
    const msg =
      typeof errObj?.message === "string" && errObj.message
        ? errObj.message
        : `Daemon HTTP ${status} on GET ${pathname}`;
    const details = isJsonObject(errObj?.details) ? errObj.details : undefined;
    throw new DaemonGatewayError(
      code,
      domainCategoryFromHttpStatus(status >= 400 ? status : 502),
      msg,
      details ? { details } : undefined,
    );
  }
  return body;
}

export const DEFAULT_SLOW_CLIENT_DRAIN_TIMEOUT_MS = 10_000;

export interface ProxyLoopbackRequestOptions {
  readonly body?: Buffer;
  readonly clientReq: http.IncomingMessage;
  readonly clientRes: http.ServerResponse;
  readonly endpoint: DaemonEndpoint;
  readonly maxSlowClientBufferedBytes?: number;
  readonly method: string;
  readonly pathWithSearch: string;
  readonly slowDrainTimeoutMs?: number;
}

/**
 * Pure `Effect` backpressure-governed loopback HTTP/SSE proxy (`pause`/`drain` + `1 MiB`
 * slow-client buffer cutoff + `Clock`-driven `slowDrainTimeoutMs` eviction, zero raw `setTimeout`).
 */
export function proxyLoopbackRequestEffect(
  options: ProxyLoopbackRequestOptions,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const maxSlowClientBytes =
      options.maxSlowClientBufferedBytes ?? MAX_PROXY_SLOW_CLIENT_BYTES;
    const slowDrainTimeoutMs =
      options.slowDrainTimeoutMs ?? DEFAULT_SLOW_CLIENT_DRAIN_TIMEOUT_MS;
    const { clientReq, clientRes, endpoint, method, pathWithSearch, body } =
      options;

    const targetUrl = new URL(pathWithSearch, `${endpoint.baseUrl}/`);
    const forwardHeaders: Record<string, string> = {
      Authorization: `Bearer ${endpoint.token}`,
      Host: targetUrl.host,
    };

    const accept = clientReq.headers.accept;
    if (typeof accept === "string" && accept) {
      forwardHeaders.Accept = accept;
    }
    const contentType = clientReq.headers["content-type"];
    if (typeof contentType === "string" && contentType) {
      forwardHeaders["Content-Type"] = contentType;
    }
    const lastEventId = clientReq.headers["last-event-id"];
    if (typeof lastEventId === "string" && lastEventId) {
      forwardHeaders["Last-Event-ID"] = lastEventId;
    }
    if (body !== undefined) {
      forwardHeaders["Content-Length"] = String(body.length);
    }

    const done = yield* Deferred.make<void, unknown>();
    const services = yield* Effect.context<never>();
    const forkWithCurrentClock = Effect.runForkWith(services);

    let clientClosed = false;
    let settled = false;
    let activeDrainListener: (() => void) | undefined;
    let activeDrainFiber: Fiber.Fiber<void, never> | undefined;
    let activeUpstreamRes: http.IncomingMessage | undefined;

    const cancelDrainFiber = () => {
      if (activeDrainFiber) {
        const target = activeDrainFiber;
        activeDrainFiber = undefined;
        forkWithCurrentClock(Effect.asVoid(Fiber.interrupt(target)));
      }
    };

    const cleanupDrainListener = () => {
      cancelDrainFiber();
      if (activeDrainListener) {
        clientRes.off("drain", activeDrainListener);
        activeDrainListener = undefined;
      }
    };

    const settleResolve = () => {
      if (settled) return;
      settled = true;
      cleanupDrainListener();
      clientRes.off("close", onClientClose);
      Deferred.doneUnsafe(done, Exit.void);
    };

    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupDrainListener();
      clientRes.off("close", onClientClose);
      Deferred.doneUnsafe(done, Exit.fail(err));
    };

    const evictSlowClient = () => {
      clientClosed = true;
      cleanupDrainListener();
      activeUpstreamRes?.destroy();
      upstreamReq.destroy();
      if (!clientRes.destroyed) {
        clientRes.destroy();
      }
      settleResolve();
    };

    const upstreamReq = http.request(
      targetUrl,
      {
        method,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        activeUpstreamRes = upstreamRes;
        const outHeaders: Record<string, string | string[]> = {
          "Cache-Control": "no-cache, no-store",
        };
        for (const [key, val] of Object.entries(upstreamRes.headers)) {
          if (val === undefined) continue;
          const lower = key.toLowerCase();
          if (
            lower === "content-type" ||
            lower === "x-accel-buffering" ||
            lower.startsWith("x-mas-")
          ) {
            outHeaders[key] = val;
          }
        }

        if (!clientRes.headersSent && !clientRes.destroyed) {
          clientRes.writeHead(upstreamRes.statusCode ?? 200, outHeaders);
          const isEventStream = String(
            upstreamRes.headers["content-type"] ?? "",
          ).includes("text/event-stream");
          if (isEventStream) {
            clientRes.flushHeaders();
          }
        }

        upstreamRes.on("data", (chunk: Buffer) => {
          if (clientRes.destroyed || clientClosed) {
            upstreamRes.destroy();
            upstreamReq.destroy();
            return;
          }
          const canContinue = clientRes.write(chunk);
          if (!canContinue) {
            const bufferedBytes =
              clientRes.writableLength +
              (clientRes.socket?.writableLength ?? 0);
            if (bufferedBytes > maxSlowClientBytes) {
              evictSlowClient();
              return;
            }
            if (!activeDrainListener) {
              upstreamRes.pause();
              if (slowDrainTimeoutMs > 0) {
                activeDrainFiber = forkWithCurrentClock(
                  Effect.sleep(Duration.millis(slowDrainTimeoutMs)).pipe(
                    Effect.andThen(Effect.sync(() => evictSlowClient())),
                  ),
                );
              }
              activeDrainListener = () => {
                cleanupDrainListener();
                if (!upstreamRes.destroyed && !clientClosed) {
                  upstreamRes.resume();
                }
              };
              clientRes.once("drain", activeDrainListener);
            }
          }
        });

        upstreamRes.on("end", () => {
          if (!clientRes.destroyed) {
            clientRes.end();
          }
          settleResolve();
        });

        upstreamRes.on("error", (err) => {
          if (!clientRes.destroyed) {
            clientRes.end();
          }
          if (clientClosed) {
            settleResolve();
            return;
          }
          settleReject(err);
        });
      },
    );

    const onClientClose = () => {
      clientClosed = true;
      cleanupDrainListener();
      activeUpstreamRes?.destroy();
      upstreamReq.destroy();
      settleResolve();
    };
    clientRes.once("close", onClientClose);

    upstreamReq.once("error", (err) => {
      if (clientClosed) {
        settleResolve();
        return;
      }
      settleReject(err);
    });

    if (body !== undefined && body.length > 0) {
      upstreamReq.write(body);
    }
    upstreamReq.end();

    return yield* Deferred.await(done).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          evictSlowClient();
        }),
      ),
    );
  });
}

/**
 * Backpressure-governed loopback HTTP/SSE proxy (`pause`/`drain` + `1 MiB` slow-client
 * buffer cutoff + faithful preservation of all upstream `4xx` / `2xx` status codes).
 */
export async function proxyLoopbackRequest(
  options: ProxyLoopbackRequestOptions,
): Promise<void> {
  const runtime = ManagedRuntime.make(Layer.empty);
  try {
    await runtime.runPromise(proxyLoopbackRequestEffect(options));
  } finally {
    await runtime.dispose();
  }
}
