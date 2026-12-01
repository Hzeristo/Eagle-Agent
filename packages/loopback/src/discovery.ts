import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { Clock, Duration, Effect, Layer, ManagedRuntime } from "effect";
import { parseLoopbackPort, type AppConfig } from "@mas-chat/config";
import {
  isJsonObject,
  tryPromiseEffect,
  type JsonObject,
} from "@mas-chat/protocol";
import {
  DaemonGatewayError,
  MAX_UPSTREAM_JSON_BYTES,
  PayloadTooLargeError,
} from "./perimeter.js";

export interface DaemonEndpoint {
  readonly baseUrl: string;
  readonly dataDirectory?: string;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly token: string;
}

export type DiscoveredDaemonEndpoint = DaemonEndpoint;

export function httpRequestRaw(options: {
  readonly body?: Buffer | string;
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

export async function readUpstreamJson(
  res: http.IncomingMessage,
  maxBytes = MAX_UPSTREAM_JSON_BYTES,
): Promise<JsonObject> {
  const declared = Number(res.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    res.destroy();
    throw new PayloadTooLargeError(
      `Upstream daemon response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
    );
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      res.destroy();
      throw new PayloadTooLargeError(
        `Upstream daemon response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
      );
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const status = res.statusCode ?? 502;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new DaemonGatewayError(
      "invalid_upstream_json",
      "upstream_failure",
      `Invalid JSON response from local daemon (HTTP ${status}): ${text.slice(0, 160)}`,
      { cause: error },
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
    const body = await readUpstreamJson(res, 64 * 1024);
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

export async function readDaemonEndpointFromMetaFile(
  dataDirectory: string,
): Promise<DaemonEndpoint | undefined> {
  const metaPath = path.join(dataDirectory, "daemon.json");
  try {
    const raw = JSON.parse(await readFile(metaPath, "utf8")) as unknown;
    if (
      !isJsonObject(raw) ||
      typeof raw.baseUrl !== "string" ||
      typeof raw.token !== "string"
    ) {
      return undefined;
    }
    if (!(await probeDaemonPing(raw.baseUrl, raw.token, dataDirectory))) {
      return undefined;
    }
    return {
      baseUrl: raw.baseUrl.replace(/\/+$/, ""),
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
): Promise<DaemonEndpoint | undefined> {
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
  return readDaemonEndpointFromMetaFile(config.dataDirectory);
}

export interface DiscoverOrSpawnDaemonOptions {
  readonly config: AppConfig;
  readonly daemonEntryPath: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly pollIntervalMs?: number;
  readonly port?: number;
  readonly timeoutMs?: number;
}

/**
 * Pure `Effect` daemon discovery / detached spawn poll driven by `Effect` `Clock` + `Effect.sleep`
 * (zero raw `setTimeout`, deterministic under `TestClock`).
 */
export function discoverOrSpawnDaemonEffect(
  options: DiscoverOrSpawnDaemonOptions,
): Effect.Effect<DaemonEndpoint, unknown> {
  return Effect.gen(function* () {
    const env = options.env ?? process.env;
    const existing = yield* tryPromiseEffect(() =>
      readDiscoveredDaemon(options.config, env),
    );
    if (existing) return existing;

    const spawnPort =
      options.port !== undefined
        ? options.port
        : env.MAS_CHAT_DAEMON_PORT?.trim()
          ? parseLoopbackPort(
              env.MAS_CHAT_DAEMON_PORT,
              "MAS_CHAT_DAEMON_PORT",
              0,
            )
          : 0;

    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      MAS_CHAT_DATA_DIR: options.config.dataDirectory,
    };
    delete childEnv.MAS_CHAT_DAEMON_URL;

    const childArgv = [
      "--use-env-proxy",
      options.daemonEntryPath,
      "--data-dir",
      options.config.dataDirectory,
      "--host",
      options.config.daemon.host,
      "--port",
      String(spawnPort),
    ];

    let startupStderr = "";
    let earlyExitCode: number | null = null;
    const child = spawn(process.execPath, childArgv, {
      cwd: path.dirname(options.config.envFilePath),
      env: childEnv,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });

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

    const pollDelay = Duration.millis(Math.max(5, options.pollIntervalMs ?? 60));
    const startMs = yield* Clock.currentTimeMillis;
    const deadlineMs = startMs + (options.timeoutMs ?? 10_000);

    return yield* Effect.gen(function* () {
      while ((yield* Clock.currentTimeMillis) < deadlineMs) {
        const ready = yield* tryPromiseEffect(() =>
          readDaemonEndpointFromMetaFile(options.config.dataDirectory),
        );
        if (ready) {
          return ready;
        }
        if (earlyExitCode !== null) {
          return yield* Effect.fail(
            new DaemonGatewayError(
              "daemon_boot_failed",
              "upstream_failure",
              startupStderr.trim() ||
                `Daemon exited during startup with code ${earlyExitCode}`,
            ),
          );
        }
        yield* Effect.sleep(pollDelay);
      }
      return yield* Effect.fail(
        new DaemonGatewayError(
          "daemon_boot_timeout",
          "upstream_failure",
          startupStderr.trim() ||
            "Timed out waiting for mas-chat daemon readiness",
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          child.stderr?.off("data", onStderrData);
          child.off("exit", onEarlyExit);
          child.stderr?.resume();
          (child.stderr as { unref?: () => void } | null)?.unref?.();
          child.unref();
        }),
      ),
    );
  });
}

/**
 * Discovers a live daemon for `config.dataDirectory` or spawns a detached single-writer
 * daemon passing explicit `--data-dir`, `--host`, and `--port` CLI flags so workspace `.env`
 * files can never hijack child daemon routing or port bindings.
 */
export async function discoverOrSpawnDaemon(
  options: DiscoverOrSpawnDaemonOptions,
): Promise<DaemonEndpoint> {
  const runtime = ManagedRuntime.make(Layer.empty);
  try {
    return await runtime.runPromise(discoverOrSpawnDaemonEffect(options));
  } finally {
    await runtime.dispose();
  }
}
