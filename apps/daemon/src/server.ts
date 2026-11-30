import http from "node:http";
import { Effect, Fiber, Layer, ManagedRuntime } from "effect";
import type { AppConfig } from "@mas-chat/config";
import {
  DaemonKernel,
  type DaemonKernelOptions,
  type KernelRuntime,
} from "@mas-chat/daemon-core";
import { tryPromiseEffect } from "@mas-chat/protocol";
import {
  assertLoopbackBindHost,
  enforceLoopbackZeroTrust,
  sendDaemonError,
  sendJson,
} from "./http-utils.js";
import {
  acquireDaemonLease,
  type DaemonEndpointMetadata,
} from "./lease.js";
import { createDaemonRouteHandler } from "./routes.js";
import { SleepWakeMonitor } from "./sleep-monitor.js";

export interface StartDaemonServerOptions extends DaemonKernelOptions {
  readonly host?: string;
  readonly onShutdownRequested?: () => void;
  readonly port?: number;
  readonly sleepCheckIntervalMs?: number;
  readonly sleepDriftThresholdMs?: number;
  readonly token?: string;
}

export interface DaemonServerHandle {
  close(): Promise<void>;
  readonly endpoint: DaemonEndpointMetadata;
  readonly kernel: DaemonKernel;
  readonly runtime: KernelRuntime;
  readonly sleepMonitor: SleepWakeMonitor;
}

export async function startDaemonServer(
  config: AppConfig,
  options: StartDaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  const host = assertLoopbackBindHost(options.host ?? config.daemon.host);
  const requestedPort = options.port ?? config.daemon.port;
  const startedAt = (options.now ? options.now() : new Date()).toISOString();

  const tokenOverride = (
    options.token ?? process.env.MAS_CHAT_DAEMON_TOKEN
  )?.trim();
  const lease = await acquireDaemonLease({
    dataDirectory: config.dataDirectory,
    ...(tokenOverride ? { tokenOverride } : {}),
  });

  // Single process-wide ManagedRuntime boundary (`docs/personal-agent-v5-design.md` §1.6)
  const ownsRuntime = options.runtime === undefined;
  const runtime: KernelRuntime =
    options.runtime ?? ManagedRuntime.make(Layer.empty);

  const kernel = new DaemonKernel(config, {
    ...options,
    runtime,
    orphanStrategy: options.orphanStrategy ?? "attach_or_cancel",
  });

  const activeTurnFibers = new Set<Fiber.Fiber<void, never>>();
  const sseCleanups = new Set<() => void>();
  let closed = false;
  let closingPromise: Promise<void> | undefined;

  const sleepMonitor = new SleepWakeMonitor({
    ...(options.sleepCheckIntervalMs === undefined
      ? {}
      : { intervalMs: options.sleepCheckIntervalMs }),
    ...(options.sleepDriftThresholdMs === undefined
      ? {}
      : { driftThresholdMs: options.sleepDriftThresholdMs }),
    onWakeDetected: () => {
      if (closed) return;
      return runtime.runPromise(
        Effect.gen(function* () {
          yield* tryPromiseEffect(() => lease.touch());
          yield* kernel.resetTransportsEffect();
          yield* kernel.reconcileOrphansEffect("attach_or_cancel");
        }),
      );
    },
  });

  let server: http.Server | undefined;

  function closeServer(): Promise<void> {
    if (closingPromise) return closingPromise;
    closed = true;
    closingPromise = runtime
      .runPromise(
        Effect.gen(function* () {
          yield* tryPromiseEffect(() => sleepMonitor.stop());
          for (const cleanup of [...sseCleanups]) {
            cleanup();
          }
          yield* kernel.closeEffect();
          while (activeTurnFibers.size > 0) {
            yield* Fiber.awaitAll([...activeTurnFibers]);
          }
          if (server) {
            server.closeAllConnections();
            yield* Effect.callback<void>((resume) => {
              server!.close(() => resume(Effect.void));
            });
          }
          yield* tryPromiseEffect(() => lease.release());
        }),
      )
      .finally(() => (ownsRuntime ? runtime.dispose() : undefined));
    return closingPromise;
  }

  const dispatchRoute = createDaemonRouteHandler({
    activeTurnFibers,
    closeServer,
    config,
    kernel,
    runtime,
    ...(options.onShutdownRequested
      ? { onShutdownRequested: options.onShutdownRequested }
      : {}),
    sseCleanups,
    startedAt,
  });

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = enforceLoopbackZeroTrust(req, lease.token);
    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/ping") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        startedAt,
        dataDirectory: config.dataDirectory,
      });
      return;
    }
    await dispatchRoute(req, res, url);
  }

  try {
    await runtime.runPromise(kernel.initializeEffect());

    server = http.createServer((req, res) => {
      void handleRequest(req, res).catch((error: unknown) => {
        if (!res.headersSent) {
          sendDaemonError(res, error);
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });

    await runtime.runPromise(
      Effect.callback<void, unknown>((resume) => {
        const onError = (err: unknown): void => {
          resume(Effect.fail(err));
        };
        server!.once("error", onError);
        server!.listen(requestedPort, host, () => {
          server!.removeListener("error", onError);
          resume(Effect.void);
        });
      }),
    );

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Failed to determine daemon TCP listen address");
    }
    const boundHost =
      host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const baseUrl = `http://${boundHost}:${address.port}`;
    const endpoint = await lease.publishEndpoint({
      pid: process.pid,
      host,
      port: address.port,
      baseUrl,
      startedAt,
      dataDirectory: config.dataDirectory,
    });

    sleepMonitor.start();

    return {
      kernel,
      runtime,
      endpoint,
      sleepMonitor,
      close: closeServer,
    };
  } catch (error) {
    await closeServer();
    throw error;
  }
}
