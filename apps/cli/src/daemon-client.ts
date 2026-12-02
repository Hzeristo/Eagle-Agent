import { fileURLToPath } from "node:url";
import type { AppConfig } from "@mas-chat/config";
import {
  discoverOrSpawnDaemon,
  httpRequestRaw,
  probeDaemonPing,
  readDiscoveredDaemon,
  readUpstreamJson,
  type DaemonEndpoint,
} from "@mas-chat/loopback";
import {
  isJsonObject,
  parseSseStream,
  type JsonObject,
  type ParsedSseFrame,
} from "@mas-chat/protocol";

export type DiscoveredDaemonEndpoint = DaemonEndpoint;
export { probeDaemonPing, readDiscoveredDaemon };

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

export async function startDetachedDaemon(
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DiscoveredDaemonEndpoint> {
  return discoverOrSpawnDaemon({
    config,
    daemonEntryPath: DAEMON_ENTRY_PATH,
    env,
  });
}

export class DaemonHttpClient {
  readonly endpoint: DiscoveredDaemonEndpoint;

  constructor(endpoint: DiscoveredDaemonEndpoint) {
    this.endpoint = endpoint;
  }

  async requestJson<T extends JsonObject = JsonObject>(
    method: "GET" | "POST" | "PATCH",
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

    const status = res.statusCode ?? 500;
    let parsed: JsonObject;
    try {
      parsed = await readUpstreamJson(res);
    } catch (error) {
      throw new DaemonClientError(
        status,
        error instanceof Error ? error.message : String(error),
      );
    }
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
      let parsed: JsonObject = {};
      try {
        parsed = await readUpstreamJson(res);
      } catch {
        /* ignore non-json error body */
      }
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
