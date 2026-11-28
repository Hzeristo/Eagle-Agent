import { randomBytes } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_WEB_PORT,
  loadConfig,
  parseLoopbackHost,
  parseLoopbackPort,
  publicConfig,
  type AppConfig,
} from "@mas-chat/config";
import { DaemonBridge } from "./daemon-bridge.js";
import {
  assertLoopbackBindHost,
  enforceWorkbenchPerimeter,
  NotFoundError,
  sendError,
  sendJson,
  serveStatic,
  statusForError,
  verifyWorkbenchApiAuth,
} from "./http.js";

export interface WorkbenchServerHandle {
  readonly baseUrl: string;
  close(): Promise<void>;
  readonly host: string;
  readonly port: number;
  readonly server: http.Server;
  readonly workbenchToken: string;
}

export interface StartWorkbenchServerOptions {
  readonly config?: AppConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly host?: string;
  readonly port?: number;
  readonly publicDirectory?: string;
  readonly workbenchToken?: string;
}

function buildPublicConfigSummary(config: AppConfig) {
  const prompt = config.readPrompt();
  const workerPrompt = config.readWorkerPrompt();
  return {
    ...publicConfig(config),
    promptVersion: prompt.version,
    workerPromptVersion: workerPrompt.version,
    dailyWorkerBudgetUsd: config.daemon.dailyWorkerBudgetUsd,
    epochCeilingChars: config.daemon.epochCeilingChars,
  };
}

export async function startWorkbenchServer(
  options: StartWorkbenchServerOptions = {},
): Promise<WorkbenchServerHandle> {
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig({ env });
  const bindHost =
    options.host !== undefined
      ? assertLoopbackBindHost(options.host)
      : options.config !== undefined && options.env?.MAS_CHAT_WEB_HOST !== undefined
        ? assertLoopbackBindHost(
            parseLoopbackHost(
              options.env.MAS_CHAT_WEB_HOST,
              "MAS_CHAT_WEB_HOST",
              config.web.host,
            ),
          )
        : assertLoopbackBindHost(config.web.host);

  const port =
    options.port !== undefined
      ? parseLoopbackPort(
          Number.isSafeInteger(options.port) ? String(options.port) : "invalid",
          "port",
          DEFAULT_WEB_PORT,
        )
      : options.config !== undefined && options.env?.MAS_CHAT_WEB_PORT !== undefined
        ? parseLoopbackPort(
            options.env.MAS_CHAT_WEB_PORT,
            "MAS_CHAT_WEB_PORT",
            config.web.port,
          )
        : config.web.port;

  const publicDirectory =
    options.publicDirectory ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "public");
  const workbenchToken =
    options.workbenchToken?.trim() || randomBytes(32).toString("hex");
  const bridge = new DaemonBridge(config, env);

  // Warm up the resident daemon eagerly if the workspace is already v4 or empty.
  if (!(await bridge.isLegacyV3Workspace())) {
    await bridge.ensureDaemon();
  }

  const server = http.createServer((request, response) => {
    void (async () => {
      try {
        const url = enforceWorkbenchPerimeter(request);
        const { pathname, search } = url;
        const method = request.method ?? "GET";

        if (pathname.startsWith("/api/")) {
          verifyWorkbenchApiAuth(request, workbenchToken, bridge.cachedToken);

          if (method === "GET" && pathname === "/api/health") {
            const migrationRequired = await bridge.isLegacyV3Workspace();
            sendJson(response, 200, {
              ok: true,
              migrationRequired,
              ...buildPublicConfigSummary(config),
            });
            return;
          }

          if (method === "GET" && pathname === "/api/workbench/bootstrap") {
            const migrationRequired = await bridge.isLegacyV3Workspace();
            if (migrationRequired) {
              sendJson(response, 200, {
                ok: true,
                migrationRequired: true,
                ...buildPublicConfigSummary(config),
              });
              return;
            }
            const daemonStatus = await bridge.fetchDaemonJson("/api/status");
            sendJson(response, 200, {
              ok: true,
              migrationRequired: false,
              ...buildPublicConfigSummary(config),
              daemon: daemonStatus,
            });
            return;
          }

          if (method === "POST" && pathname === "/api/workbench/migrate") {
            const migration = await bridge.migrateLegacyWorkspace();
            const daemonStatus = await bridge.fetchDaemonJson("/api/status");
            sendJson(response, 200, {
              ok: true,
              migration,
              daemon: daemonStatus,
            });
            return;
          }

          await bridge.proxyRequest(request, response, `${pathname}${search}`);
          return;
        }

        if (method === "GET" || method === "HEAD") {
          await serveStatic(response, publicDirectory, pathname, workbenchToken);
          return;
        }

        sendError(response, 404, new NotFoundError("Route not found"));
      } catch (error) {
        if (!response.headersSent) {
          sendError(response, statusForError(error), error);
        } else if (!response.destroyed) {
          response.end();
        }
      }
    })();
  });

  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort =
    typeof address === "object" && address ? address.port : port;
  const hostForUrl = bindHost.includes(":") ? `[${bindHost}]` : bindHost;
  const baseUrl = `http://${hostForUrl}:${actualPort}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.closeIdleConnections();
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    server,
    host: bindHost,
    port: actualPort,
    baseUrl,
    workbenchToken,
    close,
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const handle = await startWorkbenchServer({ config });
  process.stdout.write(`MAS Chat web listening at ${handle.baseUrl}\n`);
  process.stdout.write(
    `Selected backend: ${config.selectedBackend ?? "none"}\n`,
  );

  const shutdown = () => {
    void handle.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const currentPath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath === currentPath) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
