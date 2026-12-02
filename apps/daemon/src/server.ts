import http from "node:http";
import { Effect, Layer, ManagedRuntime } from "effect";
import type { AppConfig } from "@mas-chat/config";
import {
  acquireDaemonLease,
  DaemonKernel,
  type DaemonEndpointMetadata,
  type DaemonKernelOptions,
  type KernelRuntime,
} from "@mas-chat/daemon-core";
import { omitUndefined, tryPromiseEffect } from "@mas-chat/protocol";
import {
  assertLoopbackBindHost,
  enforceLoopbackZeroTrust,
  sendDaemonError,
  sendJson,
} from "./http-utils.js";
import { createDaemonRouteHandler } from "./routes.js";
import { SleepWakeMonitor } from "./sleep-monitor.js";

export interface StartDaemonServerOptions
  extends Omit<DaemonKernelOptions, "config"> {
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
  const lease = await acquireDaemonLease(
    omitUndefined({
      dataDirectory: config.dataDirectory,
      tokenOverride: tokenOverride || undefined,
    }),
  );

  const ownsRuntime = options.runtime === undefined;
  const runtime: KernelRuntime =
    options.runtime ?? ManagedRuntime.make(Layer.empty);

  const sseCleanups = new Set<() => void>();
  let closed = false;
  let closingPromise: Promise<void> | undefined;
  let kernel: DaemonKernel | undefined;
  let server: http.Server | undefined;

  const sleepMonitor = new SleepWakeMonitor(
    omitUndefined({
      intervalMs: options.sleepCheckIntervalMs,
      driftThresholdMs: options.sleepDriftThresholdMs,
      onWakeDetected: () => {
        if (closed || !kernel) return;
        const activeKernel = kernel;
        return runtime.runPromise(
          Effect.gen(function* () {
            yield* tryPromiseEffect(() => lease.touch());
            yield* tryPromiseEffect(() => activeKernel.handleSystemWake());
          }),
        );
      },
    }),
  );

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
          if (kernel) {
            const activeKernel = kernel;
            yield* tryPromiseEffect(() => activeKernel.close());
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

  try {
    kernel = await DaemonKernel.boot({
      ...options,
      config,
      runtime,
      enableFsWatcher: options.enableFsWatcher ?? true,
    });

    const dispatchRoute = createDaemonRouteHandler(
      omitUndefined({
        closeServer,
        config,
        workbench: kernel.workbench,
        runtime,
        onShutdownRequested: options.onShutdownRequested,
        sseCleanups,
        startedAt,
      }),
    );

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
