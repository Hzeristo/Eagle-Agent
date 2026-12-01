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
import { readBodyBuffer, sendError, statusForError } from "./http.js";

export { DaemonGatewayError, type DaemonEndpoint };

export const DAEMON_ENTRY_PATH = fileURLToPath(
  new URL("../../daemon/dist/index.js", import.meta.url),
);

/**
 * Lock-free Layer-5 Loopback Gateway to the single-writer `apps/daemon` process.
 * Zero `@mas-chat/storage` dependency — delegates discovery, spawning, JSON fetch,
 * and backpressure-aware streaming proxy pipes to `@mas-chat/loopback`.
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

  async ensureDaemon(): Promise<DaemonEndpoint> {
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
