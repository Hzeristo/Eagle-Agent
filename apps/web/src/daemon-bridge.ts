import type http from "node:http";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "@mas-chat/config";
import {
  DaemonGatewayError,
  discoverOrSpawnDaemon,
  fetchLoopbackDaemonJson,
  probeDaemonPing,
  proxyLoopbackRequest,
  type DaemonEndpoint,
} from "@mas-chat/loopback";
import type { JsonObject } from "@mas-chat/protocol";
import {
  inspectDataDirectoryVersion,
  migrateV3ToV4,
  type V3ToV4MigrationResult,
} from "@mas-chat/storage";
import { readBodyBuffer, sendError, statusForError } from "./http.js";

export { DaemonGatewayError, type DaemonEndpoint };

export const DAEMON_ENTRY_PATH = fileURLToPath(
  new URL("../../daemon/dist/index.js", import.meta.url),
);

/**
 * Lock-free Layer-5 Loopback Gateway to the single-writer `apps/daemon` process.
 * Delegates zero-trust discovery, explicit CLI-flag spawning (`--data-dir`, `--host`, `--port`),
 * status-preserving upstream JSON reads, and backpressure-aware (`pause`/`drain` + `1 MiB`
 * slow-client cutoff) streaming proxy pipes to `@mas-chat/loopback`.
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
    return migrateV3ToV4(this.#config.dataDirectory, {
      defaultBotMaxToolRounds: this.#config.daemon.botMaxToolRounds,
    });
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

    this.#inflightEnsure ??= discoverOrSpawnDaemon({
      config: this.#config,
      daemonEntryPath: DAEMON_ENTRY_PATH,
      env: this.#env,
    })
      .then((ep) => {
        this.#cachedEndpoint = ep;
        return ep;
      })
      .finally(() => {
        this.#inflightEnsure = undefined;
      });
    return this.#inflightEnsure;
  }

  async fetchDaemonJson(pathname: string): Promise<JsonObject> {
    const endpoint = await this.ensureDaemon();
    return fetchLoopbackDaemonJson(endpoint, pathname);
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
      await proxyLoopbackRequest({
        clientReq,
        clientRes,
        endpoint,
        method,
        pathWithSearch,
        ...(bodyBuf !== undefined ? { body: bodyBuf } : {}),
      });
    } catch (error) {
      // Never auto-resend mutating POST requests; only retry safe GET/HEAD once if daemon restarted.
      if (
        (method === "GET" || method === "HEAD") &&
        !clientRes.headersSent &&
        !clientRes.destroyed
      ) {
        this.#cachedEndpoint = undefined;
        const refreshed = await this.ensureDaemon();
        await proxyLoopbackRequest({
          clientReq,
          clientRes,
          endpoint: refreshed,
          method,
          pathWithSearch,
        });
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
}
