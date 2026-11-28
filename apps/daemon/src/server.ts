import http from "node:http";
import type { AppConfig } from "@mas-chat/config";
import { DaemonKernel, type DaemonKernelOptions } from "@mas-chat/daemon-core";
import {
  sendDaemonError,
  sendJson,
  verifyBearerToken,
  verifyLoopbackHost,
  verifyLoopbackOrigin,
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
  readonly sleepMonitor: SleepWakeMonitor;
}

export async function startDaemonServer(
  config: AppConfig,
  options: StartDaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  const host = options.host ?? config.daemon.host;
  const requestedPort = options.port ?? config.daemon.port;
  const startedAt = (options.now ? options.now() : new Date()).toISOString();

  const tokenOverride = (options.token ?? process.env.MAS_CHAT_DAEMON_TOKEN)?.trim();
  const lease = await acquireDaemonLease({
    dataDirectory: config.dataDirectory,
    ...(tokenOverride ? { tokenOverride } : {}),
  });

  const kernel = new DaemonKernel(config, {
    ...options,
    orphanStrategy: options.orphanStrategy ?? "attach_or_cancel",
  });

  const activeTurnDrains = new Set<Promise<void>>();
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
    onWakeDetected: async () => {
      if (closed) return;
      await lease.touch();
      await kernel.reconcileOrphans("attach_or_cancel");
    },
  });

  let server: http.Server | undefined;

  async function closeServer(): Promise<void> {
    if (closingPromise) return closingPromise;
    closed = true;
    closingPromise = (async () => {
      await sleepMonitor.stop();
      for (const cleanup of [...sseCleanups]) {
        cleanup();
      }
      await kernel.close();
      while (activeTurnDrains.size > 0) {
        await Promise.allSettled([...activeTurnDrains]);
      }
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => {
          server!.close(() => resolve());
        });
      }
      await lease.release();
    })();
    return closingPromise;
  }

  const dispatchRoute = createDaemonRouteHandler({
    activeTurnDrains,
    closeServer,
    config,
    kernel,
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
    verifyLoopbackHost(req.headers.host);
    verifyLoopbackOrigin(req.headers.origin);
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

    if ((req.method ?? "GET") === "GET" && url.pathname === "/api/ping") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        startedAt,
      });
      return;
    }

    verifyBearerToken(req.headers.authorization, lease.token);
    await dispatchRoute(req, res, url);
  }

  try {
    await kernel.initialize();

    server = http.createServer((req, res) => {
      void handleRequest(req, res).catch((error: unknown) => {
        if (!res.headersSent) {
          sendDaemonError(res, error);
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(requestedPort, host, () => {
        server!.removeListener("error", reject);
        resolve();
      });
    });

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
      endpoint,
      sleepMonitor,
      close: closeServer,
    };
  } catch (error) {
    await closeServer();
    throw error;
  }
}
