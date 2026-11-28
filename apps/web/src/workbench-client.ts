import {
  isJsonObject,
  parseSseStream,
  type JsonObject,
  type NormalizedEvent,
} from "@mas-chat/protocol";
import type { KernelSseEnvelope } from "./workbench-store.js";

export const WORKBENCH_TOKEN_HEADER = "x-mas-workbench-token";

export interface WorkbenchClientOptions {
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly getToken?: () => string;
}

export interface TurnStreamCallbacks {
  readonly onEvent?: (event: NormalizedEvent) => void;
  readonly onStarted?: (meta: {
    botId: string;
    epochId: string;
    turnId: string;
  }) => void;
  readonly signal?: AbortSignal;
}

export interface StreamHandshakePayload {
  readonly afterSeq: number;
  readonly bootId: string;
  readonly latestSeq: number;
  readonly oldestBufferedSeq: number;
  readonly resetRequired: boolean;
}

function readMetaTokenFromDom(): string {
  if (typeof document === "undefined") return "";
  const el = document.querySelector('meta[name="mas-wb-token"]');
  return el?.getAttribute("content")?.trim() ?? "";
}

async function iterableFromReadableStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<AsyncIterable<Uint8Array>> {
  const reader = stream.getReader();
  return {
    async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          signal?.throwIfAborted();
          const { value, done } = await reader.read();
          signal?.throwIfAborted();
          if (done) break;
          if (value) yield value;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
  };
}

export interface WorkbenchApiClient {
  connectMultiplexedEvents(options: {
    readonly getKnownBootId?: () => string | null;
    readonly getLastSeq: () => number;
    readonly onConnectionState?: (state: "live" | "reconnecting") => void;
    readonly onEvent: (event: KernelSseEnvelope) => void;
    readonly onHandshake?: (handshake: StreamHandshakePayload) => void;
    readonly onResyncRequired?: (handshake: StreamHandshakePayload) => void;
  }): () => void;
  requestJson<T = JsonObject>(
    url: string,
    init?: {
      readonly body?: unknown;
      readonly method?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<T>;
  streamBotTurn(
    url: string,
    body: JsonObject,
    callbacks?: TurnStreamCallbacks,
  ): Promise<{ terminal: boolean; terminalStatus?: string }>;
}

export function createWorkbenchApiClient(
  options: WorkbenchClientOptions = {},
): WorkbenchApiClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const getToken = options.getToken ?? readMetaTokenFromDom;

  function authHeaders(extra?: Record<string, string>): Record<string, string> {
    const token = getToken();
    return {
      ...(token ? { [WORKBENCH_TOKEN_HEADER]: token } : {}),
      ...extra,
    };
  }

  async function requestJson<T = JsonObject>(
    url: string,
    init?: {
      readonly body?: unknown;
      readonly method?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> {
    const method = init?.method ?? (init?.body !== undefined ? "POST" : "GET");
    const headers = authHeaders(
      init?.body !== undefined ? { "Content-Type": "application/json" } : {},
    );
    const response = await fetchImpl(url, {
      method,
      headers,
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
    });

    const parsed = (await response.json().catch(() => ({}))) as JsonObject;
    if (!response.ok) {
      const errObj = isJsonObject(parsed.error) ? parsed.error : undefined;
      const message =
        typeof errObj?.message === "string"
          ? errObj.message
          : `HTTP ${response.status}`;
      const err = Object.assign(new Error(message), {
        status: response.status,
        code: typeof errObj?.code === "string" ? errObj.code : undefined,
        payload: parsed,
      });
      throw err;
    }
    return parsed as T;
  }

  async function streamBotTurn(
    url: string,
    body: JsonObject,
    callbacks: TurnStreamCallbacks = {},
  ): Promise<{ terminal: boolean; terminalStatus?: string }> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: authHeaders({
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        }),
        body: JSON.stringify(body),
        ...(callbacks.signal ? { signal: callbacks.signal } : {}),
      });
    } catch (error) {
      callbacks.signal?.throwIfAborted();
      if (error instanceof TypeError) {
        throw new Error(`无法建立本地服务的生成连接：${error.message}`, {
          cause: error,
        });
      }
      throw error;
    }

    if (!response.ok) {
      const parsed = (await response.json().catch(() => ({}))) as JsonObject;
      const errObj = isJsonObject(parsed.error) ? parsed.error : undefined;
      throw new Error(
        typeof errObj?.message === "string"
          ? errObj.message
          : `Stream failed: HTTP ${response.status}`,
      );
    }
    if (!response.body) {
      throw new Error("Stream failed: response has no body");
    }

    const chunks = await iterableFromReadableStream(
      response.body,
      callbacks.signal,
    );
    let terminal = false;
    let terminalStatus: string | undefined;

    for await (const frame of parseSseStream(chunks)) {
      callbacks.signal?.throwIfAborted();
      if (!frame.data) continue;
      const parsed = JSON.parse(frame.data) as JsonObject;

      if (frame.event === "turn_started") {
        callbacks.onStarted?.({
          botId: String(parsed.botId ?? ""),
          epochId: String(parsed.epochId ?? ""),
          turnId: String(parsed.turnId ?? ""),
        });
        continue;
      }

      const ev = parsed as unknown as NormalizedEvent;
      if (ev.kind === "error") {
        const msg =
          typeof ev.error.message === "string"
            ? ev.error.message
            : "stream error";
        throw new Error(msg);
      }
      callbacks.onEvent?.(ev);
      if (ev.kind === "terminal") {
        terminal = true;
        terminalStatus = ev.status;
      }
    }

    return {
      terminal,
      ...(terminalStatus ? { terminalStatus } : {}),
    };
  }

  function connectMultiplexedEvents(options: {
    readonly getKnownBootId?: () => string | null;
    readonly getLastSeq: () => number;
    readonly onConnectionState?: (state: "live" | "reconnecting") => void;
    readonly onEvent: (event: KernelSseEnvelope) => void;
    readonly onHandshake?: (handshake: StreamHandshakePayload) => void;
    readonly onResyncRequired?: (handshake: StreamHandshakePayload) => void;
  }): () => void {
    const controller = new AbortController();
    let stopped = false;

    const runLoop = async () => {
      let attempt = 0;
      while (!stopped && !controller.signal.aborted) {
        const afterSeq = options.getLastSeq();
        try {
          const response = await fetchImpl(
            `/api/events?afterSeq=${encodeURIComponent(String(afterSeq))}&handshake=1`,
            {
              method: "GET",
              headers: authHeaders({
                Accept: "text/event-stream",
                ...(afterSeq > 0 ? { "Last-Event-ID": String(afterSeq) } : {}),
              }),
              signal: controller.signal,
            },
          );
          if (!response.ok || !response.body) {
            throw new Error(`SSE HTTP ${response.status}`);
          }
          attempt = 0;
          options.onConnectionState?.("live");
          const chunks = await iterableFromReadableStream(
            response.body,
            controller.signal,
          );
          for await (const frame of parseSseStream(chunks)) {
            if (stopped || controller.signal.aborted) break;
            if (!frame.data) continue;
            const parsed = JSON.parse(frame.data) as unknown;
            if (frame.event === "stream_handshake" && isJsonObject(parsed)) {
              const hs: StreamHandshakePayload = {
                bootId: String(parsed.bootId ?? ""),
                latestSeq: Number(parsed.latestSeq ?? 0),
                oldestBufferedSeq: Number(parsed.oldestBufferedSeq ?? 1),
                afterSeq: Number(parsed.afterSeq ?? afterSeq),
                resetRequired: parsed.resetRequired === true,
              };
              const knownBootId = options.getKnownBootId?.() ?? null;
              const bootChanged =
                Boolean(knownBootId) && Boolean(hs.bootId) && knownBootId !== hs.bootId;
              options.onHandshake?.(hs);
              if (bootChanged || hs.resetRequired) {
                options.onResyncRequired?.(hs);
              }
              continue;
            }
            if (isJsonObject(parsed) && typeof parsed.seq === "number") {
              options.onEvent(parsed as unknown as KernelSseEnvelope);
            }
          }
        } catch {
          if (stopped || controller.signal.aborted) break;
          options.onConnectionState?.("reconnecting");
          const delayMs = Math.min(3_000, 250 * 2 ** Math.min(attempt, 4));
          attempt += 1;
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    };

    void runLoop();
    return () => {
      stopped = true;
      controller.abort();
    };
  }

  return {
    requestJson,
    streamBotTurn,
    connectMultiplexedEvents,
  };
}
