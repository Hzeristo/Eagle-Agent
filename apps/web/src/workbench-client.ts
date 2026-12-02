import {
  isJsonObject,
  parseSseStream,
  type JsonObject,
  type UserThreadCommand,
  type WorkspaceEvent,
} from "@mas-chat/protocol";

export const WORKBENCH_TOKEN_HEADER = "x-mas-workbench-token";

export interface WorkbenchClientOptions {
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly getToken?: () => string;
}

export interface StreamHandshakePayload {
  readonly afterSeq: number;
  readonly bootId: string;
  readonly latestSeq: number;
  readonly oldestReplaySeq: number | null;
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
  connectWorkspaceEvents(options: {
    readonly getKnownBootId?: () => string | null;
    readonly getLastSeq: () => number;
    readonly onConnectionState?: (state: "live" | "reconnecting") => void;
    readonly onEvent: (event: WorkspaceEvent) => void;
    readonly onHandshake?: (handshake: StreamHandshakePayload) => void;
    readonly onResyncRequired?: (handshake: StreamHandshakePayload) => void;
  }): () => void;
  dispatchThreadCommand(
    threadId: string,
    command: UserThreadCommand,
  ): Promise<JsonObject>;
  renameThread(threadId: string, title: string): Promise<JsonObject>;
  requestJson<T = JsonObject>(
    url: string,
    init?: {
      readonly body?: unknown;
      readonly method?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<T>;
}

const VALID_WORKSPACE_EVENT_TAGS = new Set([
  "ThreadStateChanged",
  "TurnStreamDelta",
  "TurnCommitted",
  "WorkspaceResourceChanged",
]);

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

  function dispatchThreadCommand(
    threadId: string,
    command: UserThreadCommand,
  ): Promise<JsonObject> {
    return requestJson(
      `/api/threads/${encodeURIComponent(threadId)}/commands`,
      { method: "POST", body: command },
    );
  }

  function renameThread(threadId: string, title: string): Promise<JsonObject> {
    return requestJson(`/api/threads/${encodeURIComponent(threadId)}`, {
      method: "PATCH",
      body: { title },
    });
  }

  function connectWorkspaceEvents(options: {
    readonly getKnownBootId?: () => string | null;
    readonly getLastSeq: () => number;
    readonly onConnectionState?: (state: "live" | "reconnecting") => void;
    readonly onEvent: (event: WorkspaceEvent) => void;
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
                oldestReplaySeq:
                  typeof parsed.oldestReplaySeq === "number"
                    ? parsed.oldestReplaySeq
                    : null,
                afterSeq: Number(parsed.afterSeq ?? afterSeq),
                resetRequired: parsed.resetRequired === true,
              };
              const knownBootId = options.getKnownBootId?.() ?? null;
              const bootChanged =
                Boolean(knownBootId) &&
                Boolean(hs.bootId) &&
                knownBootId !== hs.bootId;
              options.onHandshake?.(hs);
              if (bootChanged || hs.resetRequired) {
                options.onResyncRequired?.(hs);
              }
              continue;
            }
            if (
              isJsonObject(parsed) &&
              typeof parsed._tag === "string" &&
              VALID_WORKSPACE_EVENT_TAGS.has(parsed._tag)
            ) {
              options.onEvent(parsed as unknown as WorkspaceEvent);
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
    dispatchThreadCommand,
    renameThread,
    connectWorkspaceEvents,
  };
}
