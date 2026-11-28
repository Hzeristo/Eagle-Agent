import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "@mas-chat/config";
import {
  isJsonObject,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";
import {
  inspectDataDirectoryVersion,
  migrateV3ToV4,
  type V3ToV4MigrationResult,
} from "@mas-chat/storage";
import { readBodyBuffer, sendError, statusForError } from "./http.js";

export interface DaemonEndpoint {
  readonly baseUrl: string;
  readonly dataDirectory?: string;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly token: string;
}

export class DaemonGatewayError extends Error implements CodedDomainError {
  readonly code: string;
  readonly domainCategory: DomainErrorCategory;

  constructor(
    code: string,
    category: DomainErrorCategory,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "DaemonGatewayError";
    this.code = code;
    this.domainCategory = category;
  }
}

export const DAEMON_ENTRY_PATH = fileURLToPath(
  new URL("../../daemon/dist/index.js", import.meta.url),
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpRequestOnce(options: {
  readonly body?: Buffer | string;
  readonly headers?: Record<string, string>;
  readonly method: string;
  readonly timeoutMs?: number;
  readonly url: URL;
}): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      options.url,
      {
        method: options.method,
        headers: {
          Connection: "close",
          ...options.headers,
        },
        ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
      },
      (res) => resolve(res),
    );
    req.once("error", reject);
    if (options.timeoutMs) {
      req.once("timeout", () => {
        req.destroy(new Error("Local daemon ping timed out"));
      });
    }
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function readDaemonJson(res: http.IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  return isJsonObject(parsed) ? parsed : {};
}

async function probeDaemonPing(
  baseUrl: string,
  token: string,
  expectedDataDirectory: string,
): Promise<boolean> {
  if (!token.trim()) return false;
  try {
    const res = await httpRequestOnce({
      method: "GET",
      url: new URL("/api/ping", baseUrl),
      headers: { Authorization: `Bearer ${token.trim()}` },
      timeoutMs: 1_500,
    });
    const body = await readDaemonJson(res);
    if (res.statusCode !== 200 || body.ok !== true) return false;
    if (
      typeof body.dataDirectory === "string" &&
      path.resolve(body.dataDirectory) !== path.resolve(expectedDataDirectory)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readLiveMetaFile(
  config: AppConfig,
): Promise<DaemonEndpoint | undefined> {
  const metaPath = path.join(config.dataDirectory, "daemon.json");
  try {
    const raw: unknown = JSON.parse(await readFile(metaPath, "utf8"));
    if (
      !isJsonObject(raw) ||
      typeof raw.baseUrl !== "string" ||
      typeof raw.token !== "string"
    ) {
      return undefined;
    }
    const alive = await probeDaemonPing(
      raw.baseUrl,
      raw.token,
      config.dataDirectory,
    );
    if (!alive) return undefined;
    return {
      baseUrl: raw.baseUrl,
      token: raw.token,
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
      ...(typeof raw.dataDirectory === "string"
        ? { dataDirectory: raw.dataDirectory }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Lock-free Layer-5 Loopback Gateway to the single-writer `apps/daemon` process.
 * Never opens `state.sqlite` or acquires `daemon.lock` directly; preserves `O(1)` streaming
 * memory across multiplexed SSE & per-turn SSE pipes.
 */
export class DaemonBridge {
  readonly #config: AppConfig;
  readonly #env: NodeJS.ProcessEnv;
  #cachedEndpoint: DaemonEndpoint | undefined;
  #inflightEnsure: Promise<DaemonEndpoint> | undefined;

  constructor(config: AppConfig, env: NodeJS.ProcessEnv = process.env) {
    this.#config = config;
    this.#env = env;
  }

  get cachedToken(): string | undefined {
    return this.#cachedEndpoint?.token;
  }

  async isLegacyV3Workspace(): Promise<boolean> {
    const version = await inspectDataDirectoryVersion(
      this.#config.dataDirectory,
    );
    return version === 3;
  }

  async migrateLegacyWorkspace(): Promise<V3ToV4MigrationResult> {
    const version = await inspectDataDirectoryVersion(
      this.#config.dataDirectory,
    );
    if (version !== 3) {
      throw new DaemonGatewayError(
        "migration_not_applicable",
        "conflict",
        `Workspace '${this.#config.dataDirectory}' is already at Schema v4 (or empty).`,
      );
    }
    return migrateV3ToV4(this.#config.dataDirectory);
  }

  async ensureDaemon(): Promise<DaemonEndpoint> {
    if (await this.isLegacyV3Workspace()) {
      throw new DaemonGatewayError(
        "legacy_v3_migration_required",
        "conflict",
        `检测到旧版 Schema v3 数据目录 (${this.#config.dataDirectory})，请先确认无损升级至 Schema v4。`,
      );
    }
    if (this.#cachedEndpoint) {
      const ok = await probeDaemonPing(
        this.#cachedEndpoint.baseUrl,
        this.#cachedEndpoint.token,
        this.#config.dataDirectory,
      );
      if (ok) return this.#cachedEndpoint;
      this.#cachedEndpoint = undefined;
    }

    this.#inflightEnsure ??= this.#discoverOrSpawn().finally(() => {
      this.#inflightEnsure = undefined;
    });
    return this.#inflightEnsure;
  }

  async fetchDaemonJson(pathname: string): Promise<JsonObject> {
    const endpoint = await this.ensureDaemon();
    const res = await httpRequestOnce({
      method: "GET",
      url: new URL(pathname, endpoint.baseUrl),
      headers: { Authorization: `Bearer ${endpoint.token}` },
      timeoutMs: 8_000,
    });
    const body = await readDaemonJson(res);
    if ((res.statusCode ?? 500) >= 400) {
      const msg =
        isJsonObject(body.error) && typeof body.error.message === "string"
          ? body.error.message
          : `Daemon HTTP ${res.statusCode ?? 502}`;
      throw new DaemonGatewayError("daemon_error", "upstream_failure", msg);
    }
    return body;
  }

  async proxyRequest(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    pathWithSearch: string,
  ): Promise<void> {
    const method = clientReq.method ?? "GET";
    const bodyBuf =
      method === "GET" || method === "HEAD"
        ? undefined
        : await readBodyBuffer(clientReq);
    const endpoint = await this.ensureDaemon();

    try {
      await this.#forwardOnce(
        clientReq,
        clientRes,
        endpoint,
        method,
        pathWithSearch,
        bodyBuf,
      );
    } catch (error) {
      // Never auto-resend mutating POST requests; only retry safe GETs once if daemon restarted.
      if (
        (method === "GET" || method === "HEAD") &&
        !clientRes.headersSent &&
        !clientRes.destroyed
      ) {
        this.#cachedEndpoint = undefined;
        const refreshed = await this.ensureDaemon();
        await this.#forwardOnce(
          clientReq,
          clientRes,
          refreshed,
          method,
          pathWithSearch,
          undefined,
        );
        return;
      }
      if (!clientRes.headersSent && !clientRes.destroyed) {
        const wrapped = new DaemonGatewayError(
          "daemon_unreachable",
          "upstream_failure",
          `无法连接常驻守护进程：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
        sendError(clientRes, statusForError(wrapped), wrapped);
      } else if (!clientRes.destroyed) {
        clientRes.end();
      }
    }
  }

  async #discoverOrSpawn(): Promise<DaemonEndpoint> {
    const existing = await readLiveMetaFile(this.#config);
    if (existing) {
      this.#cachedEndpoint = existing;
      return existing;
    }

    const child = spawn(
      process.execPath,
      ["--use-env-proxy", DAEMON_ENTRY_PATH],
      {
        cwd: process.cwd(),
        env: {
          ...this.#env,
          MAS_CHAT_DATA_DIR: this.#config.dataDirectory,
        },
        detached: true,
        stdio: "ignore",
      },
    );
    child.unref();

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await sleep(75);
      const discovered = await readLiveMetaFile(this.#config);
      if (discovered) {
        this.#cachedEndpoint = discovered;
        return discovered;
      }
    }

    throw new DaemonGatewayError(
      "daemon_boot_timeout",
      "upstream_failure",
      "Timed out waiting for mas-chat daemon to become ready within 10s",
    );
  }

  #forwardOnce(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
    endpoint: DaemonEndpoint,
    method: string,
    pathWithSearch: string,
    bodyBuf: Buffer | undefined,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const targetUrl = new URL(pathWithSearch, endpoint.baseUrl);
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
      if (bodyBuf !== undefined) {
        forwardHeaders["Content-Length"] = String(bodyBuf.length);
      }

      const upstreamReq = http.request(
        targetUrl,
        {
          method,
          headers: forwardHeaders,
        },
        (upstreamRes) => {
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

          clientRes.writeHead(upstreamRes.statusCode ?? 200, outHeaders);
          const isEventStream = String(
            upstreamRes.headers["content-type"] ?? "",
          ).includes("text/event-stream");
          if (isEventStream) {
            clientRes.flushHeaders();
          }

          upstreamRes.on("data", (chunk: Buffer) => {
            if (!clientRes.destroyed) {
              clientRes.write(chunk);
            }
          });
          upstreamRes.on("end", () => {
            clientRes.off("close", onClientClose);
            if (!clientRes.destroyed) {
              clientRes.end();
            }
            resolve();
          });
          upstreamRes.on("error", (err) => {
            clientRes.off("close", onClientClose);
            if (!clientRes.destroyed) {
              clientRes.end();
            }
            if (clientClosed) {
              resolve();
              return;
            }
            reject(err);
          });
        },
      );

      let clientClosed = false;
      const onClientClose = () => {
        clientClosed = true;
        if (!clientRes.writableEnded) {
          upstreamReq.destroy();
        }
        resolve();
      };
      clientRes.once("close", onClientClose);

      upstreamReq.once("error", (err) => {
        clientRes.off("close", onClientClose);
        if (clientClosed) {
          resolve();
          return;
        }
        reject(err);
      });

      if (bodyBuf !== undefined && bodyBuf.length > 0) {
        upstreamReq.write(bodyBuf);
      }
      upstreamReq.end();
    });
  }
}
