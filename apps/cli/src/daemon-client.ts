import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "@mas-chat/config";
import {
  isJsonObject,
  parseSseStream,
  type JsonObject,
  type ParsedSseFrame,
} from "@mas-chat/protocol";

export interface DiscoveredDaemonEndpoint {
  readonly baseUrl: string;
  readonly dataDirectory?: string;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly token: string;
}

export class DaemonClientError extends Error {
  readonly statusCode: number;
  readonly details?: JsonObject;

  constructor(statusCode: number, message: string, details?: JsonObject) {
    super(message);
    this.name = "DaemonClientError";
    this.statusCode = statusCode;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export const DAEMON_ENTRY_PATH = fileURLToPath(
  new URL("../../daemon/dist/index.js", import.meta.url),
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpRequestRaw(options: {
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly method: string;
  readonly signal?: AbortSignal;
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
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
      },
      (res) => resolve(res),
    );
    req.once("error", reject);
    if (options.timeoutMs) {
      req.once("timeout", () => {
        req.destroy(new Error("Local daemon HTTP request timed out"));
      });
    }
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function readResponseJson(res: http.IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const status = res.statusCode ?? 502;
    throw new DaemonClientError(
      status,
      `Invalid JSON response from local daemon (HTTP ${status}): ${text.slice(0, 160)}`,
    );
  }
  return isJsonObject(parsed) ? parsed : { value: parsed as never };
}

export async function probeDaemonPing(
  baseUrl: string,
  token: string,
  expectedDataDirectory?: string,
): Promise<boolean> {
  const cleanToken = token.trim();
  if (!cleanToken) return false;
  try {
    const res = await httpRequestRaw({
      method: "GET",
      url: new URL("/api/ping", baseUrl),
      headers: {
        Authorization: `Bearer ${cleanToken}`,
      },
      timeoutMs: 1_500,
    });
    const body = await readResponseJson(res);
    if (res.statusCode !== 200 || body.ok !== true) {
      return false;
    }
    if (
      expectedDataDirectory !== undefined &&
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

async function readDaemonEndpointFromMetaFile(
  config: AppConfig,
): Promise<DiscoveredDaemonEndpoint | undefined> {
  const metaPath = path.join(config.dataDirectory, "daemon.json");
  try {
    const raw = JSON.parse(await readFile(metaPath, "utf8")) as unknown;
    if (
      !isJsonObject(raw) ||
      typeof raw.baseUrl !== "string" ||
      typeof raw.token !== "string"
    ) {
      return undefined;
    }
    if (
      !(await probeDaemonPing(raw.baseUrl, raw.token, config.dataDirectory))
    ) {
      return undefined;
    }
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

export async function readDiscoveredDaemon(
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveredDaemonEndpoint | undefined> {
  const envUrl = env.MAS_CHAT_DAEMON_URL?.trim();
  const envToken = env.MAS_CHAT_DAEMON_TOKEN?.trim();
  if (envUrl && envToken) {
    const expectedDir = env.MAS_CHAT_DATA_DIR?.trim()
      ? config.dataDirectory
      : undefined;
    if (await probeDaemonPing(envUrl, envToken, expectedDir)) {
      return { baseUrl: envUrl.replace(/\/+$/, ""), token: envToken };
    }
    return undefined;
  }
  return readDaemonEndpointFromMetaFile(config);
}

export async function startDetachedDaemon(
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveredDaemonEndpoint> {
  const existing = await readDiscoveredDaemon(config, env);
  if (existing) return existing;

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    MAS_CHAT_DATA_DIR: config.dataDirectory,
    ...(env.MAS_CHAT_DAEMON_PORT?.trim()
      ? {}
      : { MAS_CHAT_DAEMON_PORT: "0" }),
  };
  delete childEnv.MAS_CHAT_DAEMON_URL;

  let startupStderr = "";
  let earlyExitCode: number | null = null;
  const child = spawn(
    process.execPath,
    ["--use-env-proxy", DAEMON_ENTRY_PATH],
    {
      cwd: path.dirname(config.envFilePath),
      env: childEnv,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    },
  );

  const onStderrData = (chunk: Buffer) => {
    if (startupStderr.length < 2_048) {
      startupStderr += chunk.toString("utf8");
    }
  };
  const onEarlyExit = (code: number | null) => {
    earlyExitCode = code ?? 1;
  };
  child.stderr?.on("data", onStderrData);
  child.once("exit", onEarlyExit);

  const deadline = Date.now() + 8_000;
  try {
    while (Date.now() < deadline) {
      const ready = await readDaemonEndpointFromMetaFile(config);
      if (ready) {
        return ready;
      }
      if (earlyExitCode !== null) {
        throw new Error(
          startupStderr.trim() ||
            `Daemon exited during startup with code ${earlyExitCode}`,
        );
      }
      await sleep(60);
    }
    throw new Error(
      startupStderr.trim() || "Timed out waiting for mas-chat daemon readiness",
    );
  } finally {
    child.stderr?.off("data", onStderrData);
    child.off("exit", onEarlyExit);
    child.stderr?.resume();
    (child.stderr as { unref?: () => void } | null)?.unref?.();
    child.unref();
  }
}

export class DaemonHttpClient {
  readonly endpoint: DiscoveredDaemonEndpoint;

  constructor(endpoint: DiscoveredDaemonEndpoint) {
    this.endpoint = endpoint;
  }

  async requestJson<T extends JsonObject = JsonObject>(
    method: "GET" | "POST",
    routePath: string,
    body?: JsonObject,
    signal?: AbortSignal,
  ): Promise<T> {
    const url = new URL(routePath, `${this.endpoint.baseUrl}/`);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const res = await httpRequestRaw({
      method,
      url,
      headers: {
        Authorization: `Bearer ${this.endpoint.token}`,
        ...(payload !== undefined
          ? {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(payload)),
            }
          : {}),
      },
      ...(payload !== undefined ? { body: payload } : {}),
      ...(signal ? { signal } : {}),
    });

    const parsed = await readResponseJson(res);
    const status = res.statusCode ?? 500;
    if (status >= 400 || parsed.ok === false) {
      const errObj = isJsonObject(parsed.error) ? parsed.error : undefined;
      const msg =
        (typeof errObj?.message === "string" && errObj.message) ||
        `Daemon HTTP ${status} on ${method} ${routePath}`;
      throw new DaemonClientError(status, msg, parsed);
    }
    return parsed as T;
  }

  async *streamSse(
    method: "GET" | "POST",
    routePath: string,
    options?: {
      readonly body?: JsonObject;
      readonly lastEventId?: number | string;
      readonly signal?: AbortSignal;
    },
  ): AsyncGenerator<ParsedSseFrame, void, undefined> {
    const url = new URL(routePath, `${this.endpoint.baseUrl}/`);
    const payload =
      options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const res = await httpRequestRaw({
      method,
      url,
      headers: {
        Authorization: `Bearer ${this.endpoint.token}`,
        Accept: "text/event-stream",
        ...(options?.lastEventId !== undefined
          ? { "Last-Event-ID": String(options.lastEventId) }
          : {}),
        ...(payload !== undefined
          ? {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(payload)),
            }
          : {}),
      },
      ...(payload !== undefined ? { body: payload } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    const status = res.statusCode ?? 500;
    if (status >= 400) {
      const parsed = await readResponseJson(res);
      const errObj = isJsonObject(parsed.error) ? parsed.error : undefined;
      const msg =
        (typeof errObj?.message === "string" && errObj.message) ||
        `Daemon SSE HTTP ${status} on ${method} ${routePath}`;
      throw new DaemonClientError(status, msg, parsed);
    }

    try {
      for await (const frame of parseSseStream(res)) {
        yield frame;
      }
    } finally {
      if (!res.destroyed) {
        res.destroy();
      }
    }
  }
}

export async function connectDaemonClient(
  config: AppConfig,
  options?: { readonly autoStart?: boolean; readonly env?: NodeJS.ProcessEnv },
): Promise<DaemonHttpClient> {
  const env = options?.env ?? process.env;
  const existing = await readDiscoveredDaemon(config, env);
  if (existing) {
    return new DaemonHttpClient(existing);
  }
  const allowAuto =
    options?.autoStart ??
    env.MAS_CHAT_DAEMON_AUTOSTART?.trim().toLowerCase() !== "false";
  if (!allowAuto) {
    throw new Error(
      `No running mas-chat daemon found for '${config.dataDirectory}'. Start one with 'mas-chat daemon start'.`,
    );
  }
  const started = await startDetachedDaemon(config, env);
  return new DaemonHttpClient(started);
}
