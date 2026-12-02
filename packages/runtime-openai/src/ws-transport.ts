import { randomUUID } from "node:crypto";
import {
  Cause,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Queue,
} from "effect";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  awaitAbortSignal,
  isJsonObject,
  type JsonObject,
} from "@mas-chat/protocol";

const DEFAULT_WS_IDLE_LEASE_MS = 120_000;
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15_000;

const TERMINAL_RESPONSE_EVENT_TYPES = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
  "response.cancelled",
  "response.done",
]);

interface NodeWebSocketConstructor {
  new (
    url: string | URL,
    options?: { readonly headers?: Readonly<Record<string, string>> },
  ): WebSocket;
}

export interface OpenAIWebSocketRuntimeRunner {
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}

const DEFAULT_WS_RUNTIME_RUNNER: OpenAIWebSocketRuntimeRunner = {
  runFork: Effect.runFork,
  runPromise: Effect.runPromise,
};

export class WebSocketHandshakeError extends Data.TaggedError(
  "WebSocketHandshakeError",
)<{ readonly cause?: unknown; readonly message: string }> {
  constructor(message: string, options?: { cause?: unknown }) {
    super({
      message,
      ...(options?.cause === undefined ? {} : { cause: options.cause }),
    });
    this.name = "WebSocketHandshakeError";
  }
}

export interface OpenAIWarmWebSocketPoolOptions {
  readonly apiKey: string;
  readonly baseURL: string;
  readonly connectTimeoutMs?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly idleLeaseMs?: number;
  readonly laneIdFactory?: () => string;
  readonly runtime?: OpenAIWebSocketRuntimeRunner;
}

export interface OpenAIWebSocketPrewarmParams {
  readonly instructions?: string;
  readonly model: string;
  readonly promptCacheKey?: string;
  readonly tools?: readonly JsonObject[];
}

interface ActiveLaneConsumer {
  close(): void;
  fail(error: Error): void;
  push(event: JsonObject): void;
}

function asError(reason: unknown, fallback: string): Error {
  return reason instanceof Error
    ? reason
    : new Error(reason !== undefined ? String(reason) : fallback);
}

export function resolveResponsesWebSocketUrl(baseURL: string): string {
  const parsed = new URL(baseURL);
  parsed.protocol =
    parsed.protocol === "https:" || parsed.protocol === "wss:" ? "wss:" : "ws:";
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = trimmedPath.endsWith("/responses")
    ? trimmedPath
    : trimmedPath.endsWith("/v1")
      ? `${trimmedPath}/responses`
      : `${trimmedPath}/v1/responses`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function buildWebSocketCreateEvent(
  request: ResponseCreateParamsStreaming,
  streamId: string,
): JsonObject {
  const {
    stream: _s,
    stream_options: _so,
    background: _bg,
    ...rest
  } = request as unknown as Record<string, unknown>;
  return {
    ...(rest as JsonObject),
    type: "response.create",
    stream_id: streamId,
  };
}

/**
 * Persistent `/v1/responses` WebSocket lease pool (`docs/daemon-architecture-design.md` §4.1)
 * backed by `Effect` `Deferred` single-flight handshakes, `Queue`-multiplexed `stream_id` lanes,
 * and `Effect.sleep` virtualized-clock idle eviction (zero raw `setTimeout`).
 */
export class OpenAIWarmWebSocketPool {
  readonly #wsUrl: string;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #idleLeaseMs: number;
  readonly #connectTimeoutMs: number;
  readonly #laneIdFactory: () => string;
  readonly #runtime: OpenAIWebSocketRuntimeRunner;

  #socket: WebSocket | undefined;
  #openDeferred: Deferred.Deferred<WebSocket, Error> | undefined;
  #idleFiber: Fiber.Fiber<void, never> | undefined;
  readonly #lanes = new Map<string, ActiveLaneConsumer>();

  constructor(options: OpenAIWarmWebSocketPoolOptions) {
    this.#wsUrl = resolveResponsesWebSocketUrl(options.baseURL);
    this.#headers = {
      Authorization: `Bearer ${options.apiKey}`,
      ...(options.extraHeaders ?? {}),
    };
    this.#idleLeaseMs = options.idleLeaseMs ?? DEFAULT_WS_IDLE_LEASE_MS;
    this.#connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;
    this.#laneIdFactory =
      options.laneIdFactory ?? (() => `lane-${randomUUID()}`);
    this.#runtime = options.runtime ?? DEFAULT_WS_RUNTIME_RUNNER;
  }

  get endpointUrl(): string {
    return this.#wsUrl;
  }

  get hasOpenSocket(): boolean {
    return (
      this.#socket !== undefined && this.#socket.readyState === WebSocket.OPEN
    );
  }

  prewarm(
    params: OpenAIWebSocketPrewarmParams,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        const ws = yield* this.#ensureConnectedEffect(signal);
        ws.send(
          JSON.stringify({
            type: "response.create",
            generate: false,
            store: false,
            model: params.model,
            ...(params.instructions
              ? { instructions: params.instructions }
              : {}),
            ...(params.promptCacheKey
              ? { prompt_cache_key: params.promptCacheKey }
              : {}),
            ...(params.tools ? { tools: [...params.tools] } : {}),
          }),
        );
        this.#refreshIdleFiber();
      }),
    );
  }

  createStream(
    request: ResponseCreateParamsStreaming,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        if (signal?.aborted) {
          return yield* Effect.fail(
            asError(signal.reason, "Aborted before WebSocket request"),
          );
        }

        const ws = yield* this.#ensureConnectedEffect(signal);
        this.#clearIdleFiber();

        const streamId = this.#laneIdFactory();
        const payload = buildWebSocketCreateEvent(request, streamId);
        const queue = yield* Queue.make<JsonObject, Error | Cause.Done>();
        let finished = false;

        const detachLane = (): void => {
          if (this.#lanes.delete(streamId) && this.#lanes.size === 0) {
            this.#refreshIdleFiber();
          }
          signal?.removeEventListener("abort", onAbort);
        };

        const consumer: ActiveLaneConsumer = {
          push(event: JsonObject): void {
            if (finished) return;
            Queue.offerUnsafe(queue, event);
            if (
              typeof event.type === "string" &&
              TERMINAL_RESPONSE_EVENT_TYPES.has(event.type)
            ) {
              finished = true;
              detachLane();
              Queue.endUnsafe(queue);
            }
          },
          close(): void {
            if (finished) return;
            finished = true;
            detachLane();
            Queue.endUnsafe(queue);
          },
          fail(error: Error): void {
            if (finished) return;
            finished = true;
            detachLane();
            Queue.failCauseUnsafe(queue, Cause.fail(error));
          },
        };

        const onAbort = (): void => {
          consumer.fail(asError(signal?.reason, "WebSocket stream aborted"));
          if (this.#lanes.size === 0) this.resetConnections();
        };

        this.#lanes.set(streamId, consumer);
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
          ws.send(JSON.stringify(payload));
        } catch (error) {
          const err = asError(error, "WebSocket send failed");
          consumer.fail(err);
          return yield* Effect.fail(
            new WebSocketHandshakeError(
              `Failed to send response.create over WebSocket: ${err.message}`,
              { cause: err },
            ),
          );
        }

        const iterator: AsyncIterableIterator<JsonObject> = {
          [Symbol.asyncIterator]: () => iterator,
          next: () =>
            this.#runtime.runPromise(
              Effect.matchEffect(Queue.take(queue), {
                onSuccess: (value) =>
                  Effect.succeed({ value, done: false } as const),
                onFailure: (err) =>
                  Cause.isDone(err)
                    ? Effect.succeed({ value: undefined, done: true } as const)
                    : Effect.fail(err),
              }),
            ),
          return: () => {
            consumer.close();
            return Promise.resolve({ value: undefined, done: true });
          },
          throw: (error?: unknown) => {
            const err = asError(error, "WebSocket stream thrown");
            consumer.fail(err);
            return Promise.reject(err);
          },
        };
        return iterator;
      }),
    );
  }

  resetConnections(): void {
    this.#clearIdleFiber();
    const sock = this.#socket;
    this.#socket = undefined;
    const inflightOpen = this.#openDeferred;
    this.#openDeferred = undefined;
    if (inflightOpen) {
      Deferred.doneUnsafe(
        inflightOpen,
        Exit.fail(new WebSocketHandshakeError("WebSocket connection reset")),
      );
    }
    this.#failAllLanes(new Error("WebSocket connection reset"));
    if (
      sock &&
      (sock.readyState === WebSocket.OPEN ||
        sock.readyState === WebSocket.CONNECTING)
    ) {
      try {
        sock.close(1000, "transport_reset");
      } catch {
        /* already closing */
      }
    }
  }

  #ensureConnectedEffect(
    signal?: AbortSignal,
  ): Effect.Effect<WebSocket, Error> {
    return Effect.gen({ self: this }, function* () {
      if (this.#socket && this.#socket.readyState === WebSocket.OPEN) {
        return this.#socket;
      }
      if (!this.#openDeferred) {
        const openCell = Deferred.makeUnsafe<WebSocket, Error>();
        this.#openDeferred = openCell;
        void this.#runtime
          .runPromise(
            this.#openFreshSocketEffect().pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (this.#openDeferred === openCell) {
                    this.#openDeferred = undefined;
                  }
                  Deferred.doneUnsafe(openCell, exit);
                }),
              ),
            ),
          )
          .catch(() => undefined);
      }
      const waitSocket = Deferred.await(this.#openDeferred);
      return signal
        ? yield* Effect.raceFirst(
            waitSocket,
            awaitAbortSignal(signal).pipe(
              Effect.mapError((r) =>
                asError(r, "Aborted during WebSocket connect"),
              ),
            ),
          )
        : yield* waitSocket;
    });
  }

  #openFreshSocketEffect(): Effect.Effect<WebSocket, Error> {
    const WsCtor = globalThis.WebSocket as unknown as NodeWebSocketConstructor;
    return Effect.callback<WebSocket, Error>((resume) => {
      let opened = false;
      let ws: WebSocket;
      try {
        ws = new WsCtor(this.#wsUrl, { headers: this.#headers });
      } catch (error) {
        resume(
          Effect.fail(
            new WebSocketHandshakeError(
              `Failed to construct WebSocket for '${this.#wsUrl}'`,
              { cause: error },
            ),
          ),
        );
        return;
      }

      ws.addEventListener("open", () => {
        opened = true;
        this.#socket = ws;
        this.#attachSocketListeners(ws);
        this.#refreshIdleFiber();
        resume(Effect.succeed(ws));
      });
      ws.addEventListener("error", (ev) => {
        if (opened) return;
        const rawErr = (ev as unknown as { error?: unknown; message?: string })
          .error;
        const msg =
          (ev as unknown as { message?: string }).message ??
          (rawErr instanceof Error
            ? rawErr.message
            : "WebSocket handshake failed");
        resume(
          Effect.fail(new WebSocketHandshakeError(msg, { cause: rawErr ?? ev })),
        );
      });
      ws.addEventListener("close", (ev) => {
        if (opened) return;
        resume(
          Effect.fail(
            new WebSocketHandshakeError(
              `WebSocket closed before open (code=${ev.code}, reason=${ev.reason || "none"})`,
            ),
          ),
        );
      });

      return Effect.sync(() => {
        if (!opened) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        }
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(this.#connectTimeoutMs),
        orElse: () =>
          Effect.fail(
            new WebSocketHandshakeError(
              `Timed out connecting to OpenAI Responses WebSocket (${this.#connectTimeoutMs}ms)`,
            ),
          ),
      }),
    );
  }

  #attachSocketListeners(ws: WebSocket): void {
    ws.addEventListener("message", (ev) => {
      if (this.#socket !== ws) return;
      const rawText =
        typeof ev.data === "string"
          ? ev.data
          : ev.data instanceof ArrayBuffer
            ? new TextDecoder().decode(ev.data)
            : ArrayBuffer.isView(ev.data)
              ? new TextDecoder().decode(
                  new Uint8Array(
                    ev.data.buffer,
                    ev.data.byteOffset,
                    ev.data.byteLength,
                  ),
                )
              : String(ev.data);

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        this.#failAllLanes(
          new Error("Malformed non-JSON frame on OpenAI Responses WebSocket"),
        );
        return;
      }
      if (!isJsonObject(parsed)) return;

      const laneId =
        typeof parsed.stream_id === "string" ? parsed.stream_id : undefined;
      const target =
        (laneId ? this.#lanes.get(laneId) : undefined) ??
        (!laneId && this.#lanes.size === 1
          ? this.#lanes.values().next().value
          : undefined);
      if (!target) return;

      if (parsed.type === "error") {
        const errObj = isJsonObject(parsed.error) ? parsed.error : parsed;
        const err = new Error(
          typeof errObj.message === "string"
            ? errObj.message
            : "OpenAI Responses WebSocket error event",
        ) as Error & { code?: string };
        if (typeof errObj.code === "string") err.code = errObj.code;
        target.fail(err);
        return;
      }

      const { stream_id: _lane, ...cleanEvent } = parsed;
      target.push(cleanEvent);
    });

    ws.addEventListener("close", (ev) => {
      if (this.#socket !== ws) return;
      this.#socket = undefined;
      this.#clearIdleFiber();
      this.#failAllLanes(
        new Error(
          `OpenAI Responses WebSocket closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ""})`,
        ),
      );
    });

    ws.addEventListener("error", (ev) => {
      if (this.#socket !== ws) return;
      const rawErr = (ev as unknown as { error?: unknown; message?: string })
        .error;
      this.#failAllLanes(
        rawErr instanceof Error
          ? rawErr
          : new Error(
              (ev as unknown as { message?: string }).message ??
                "OpenAI Responses WebSocket transport error",
            ),
      );
    });
  }

  #failAllLanes(error: Error): void {
    const active = [...this.#lanes.values()];
    this.#lanes.clear();
    for (const lane of active) lane.fail(error);
  }

  #clearIdleFiber(): void {
    const fiber = this.#idleFiber;
    this.#idleFiber = undefined;
    if (fiber) {
      void this.#runtime
        .runPromise(Fiber.interrupt(fiber))
        .catch(() => undefined);
    }
  }

  #refreshIdleFiber(): void {
    this.#clearIdleFiber();
    if (this.#lanes.size > 0 || !this.#socket) return;
    const fiber = this.#runtime.runFork(
      Effect.sleep(Duration.millis(this.#idleLeaseMs)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (this.#idleFiber === fiber) {
              this.#idleFiber = undefined;
            }
            if (this.#lanes.size === 0) {
              this.resetConnections();
            }
          }),
        ),
      ),
    );
    this.#idleFiber = fiber;
  }
}
