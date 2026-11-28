import type { ReadableStreamReadResult } from "node:stream/web";
import { describe, expect, it, vi } from "vitest";
import {
  createWorkbenchApiClient,
  WORKBENCH_TOKEN_HEADER,
} from "./workbench-client.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("WorkbenchApiClient SSE & zero-trust header lifecycle", () => {
  it("attaches X-Mas-Workbench-Token automatically and surfaces structured daemon errors", async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ ok: true, bots: [] }, { status: 200 }),
      )
      .mockResolvedValueOnce(
        Response.json(
          { ok: false, error: { code: "bot_busy", message: "Bot is busy" } },
          { status: 409 },
        ),
      );

    const api = createWorkbenchApiClient({
      fetchImpl: fetchMock,
      getToken: () => "wb-secret-token",
    });

    const okRes = await api.requestJson("/api/bots");
    expect(okRes).toEqual({ ok: true, bots: [] });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      [WORKBENCH_TOKEN_HEADER]: "wb-secret-token",
    });

    await expect(
      api.requestJson("/api/bots/astra/rollover", { method: "POST", body: {} }),
    ).rejects.toMatchObject({
      message: "Bot is busy",
      status: 409,
      code: "bot_busy",
    });
  });

  it("reports connection failure once without automatically resending mutating POST", async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const api = createWorkbenchApiClient({
      fetchImpl: fetchMock,
      getToken: () => "wb-token",
    });

    await expect(
      api.streamBotTurn("/api/bots/astra/say", { prompt: "Hello" }),
    ).rejects.toThrow("无法建立本地服务的生成连接：Failed to fetch");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves provider SSE error frame over subsequent socket close and releases reader lock", async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            'event: turn_event\ndata: {"kind":"error","sourceType":"server.error","error":{"message":"Gemini stream ended without a terminal event [stream]"}}\n\n',
          ),
        })
        .mockRejectedValueOnce(new TypeError("Failed to fetch")),
      cancel: vi.fn(async () => {}),
      releaseLock: vi.fn(),
    };

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue({
      ok: true,
      status: 200,
      body: { getReader: () => reader },
    } as unknown as Response);

    const api = createWorkbenchApiClient({
      fetchImpl: fetchMock,
      getToken: () => "wb-token",
    });

    await expect(
      api.streamBotTurn("/api/bots/argon/say", { prompt: "Test" }),
    ).rejects.toThrow("Gemini stream ended without a terminal event [stream]");
    expect(reader.read).toHaveBeenCalledOnce();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
  });

  it("does not emit events delivered after AbortSignal is aborted", async () => {
    const chunk = deferred<ReadableStreamReadResult<Uint8Array>>();
    const reader = {
      read: vi
        .fn()
        .mockImplementationOnce(() => chunk.promise)
        .mockResolvedValue({ done: true }),
      cancel: vi.fn(async () => {}),
      releaseLock: vi.fn(),
    };

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue({
      ok: true,
      status: 200,
      body: { getReader: () => reader },
    } as unknown as Response);

    const api = createWorkbenchApiClient({
      fetchImpl: fetchMock,
      getToken: () => "wb-token",
    });

    const onEvent = vi.fn();
    const controller = new AbortController();
    const promise = api.streamBotTurn(
      "/api/bots/astra/say",
      { prompt: "Hi" },
      { signal: controller.signal, onEvent },
    );
    const rejected = expect(promise).rejects.toMatchObject({
      name: "AbortError",
    });

    controller.abort();
    chunk.resolve({
      done: false,
      value: new TextEncoder().encode(
        'event: turn_event\ndata: {"kind":"assistant_text","itemId":"m1","phase":"final_answer","delta":"stale","sourceType":"x"}\n\n',
      ),
    });

    await rejected;
    expect(onEvent).not.toHaveBeenCalled();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
  });

  it("handles stream_handshake bootId & resetRequired in connectMultiplexedEvents", async () => {
    const done = deferred<void>();
    const onHandshake = vi.fn();
    let disconnect!: () => void;
    const onResyncRequired = vi.fn(() => {
      disconnect();
      done.resolve();
    });
    const onEvent = vi.fn();

    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            'event: stream_handshake\ndata: {"bootId":"boot-new","latestSeq":25,"oldestBufferedSeq":10,"afterSeq":5,"resetRequired":true}\n\n',
          ),
        })
        .mockResolvedValue({ done: true }),
      cancel: vi.fn(async () => {}),
      releaseLock: vi.fn(),
    };

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ "X-Mas-Boot-Id": "boot-new" }),
      body: { getReader: () => reader },
    } as unknown as Response);

    const api = createWorkbenchApiClient({
      fetchImpl: fetchMock,
      getToken: () => "wb-token",
    });

    disconnect = api.connectMultiplexedEvents({
      getLastSeq: () => 5,
      getKnownBootId: () => "boot-old",
      onHandshake,
      onResyncRequired,
      onEvent,
    });

    await done.promise;

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "/api/events?afterSeq=5&handshake=1",
    );
    expect(onHandshake).toHaveBeenCalledWith({
      bootId: "boot-new",
      latestSeq: 25,
      oldestBufferedSeq: 10,
      afterSeq: 5,
      resetRequired: true,
    });
    expect(onResyncRequired).toHaveBeenCalledOnce();
  });
});
