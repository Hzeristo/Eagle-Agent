import type { ReadableStreamReadResult } from "node:stream/web";
import { describe, expect, it, vi } from "vitest";

const { consumeSse, createStreamController } = (await import(
  new URL("../public/stream.js", import.meta.url).href
)) as {
  consumeSse(
    response: Response,
    options?: { signal?: AbortSignal; onEvent?: (event: unknown) => void },
  ): Promise<{ terminal: boolean }>;
  createStreamController(deps: Record<string, unknown>): {
    createSession(): Promise<void>;
    detachStream(): void;
    retryTurn(turnId: string): Promise<void>;
    editTurn(turnId: string, prompt: string): Promise<void>;
    sendPrompt(event: { preventDefault(): void }): Promise<void>;
    attachIfNeeded(view: { recovery: string }): Promise<void>;
    stopGeneration(): Promise<void>;
    loadSession(head?: string | null): Promise<void>;
  };
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function harness() {
  const state = {
    newSessionBackend: null as string | null,
    sessionId: "session" as string | null,
    headTurnId: "failed-turn" as string | null,
    running: false,
    canStop: false,
    canContinue: true,
    stopRequested: false,
    forkSourceTurnId: null as string | null,
    streamAbortController: null as AbortController | null,
    streamGeneration: 0,
    pollTimer: null as ReturnType<typeof setTimeout> | null,
    userMessages: new Map([["failed-turn", { text: "Question" }]]),
  };
  const addActivity = vi.fn();
  const clearPrompt = vi.fn();
  const renderSession = vi.fn();
  const handleEvent = vi.fn();
  const fetchImpl = vi.fn<typeof globalThis.fetch>();
  const focus = vi.fn();
  const refreshSessionList = vi.fn(async () => {});

  const controller = createStreamController({
    state,
    fetchImpl,
    storage: { setItem: vi.fn(), removeItem: vi.fn(), getItem: vi.fn() },
    setStatus: vi.fn(),
    updateComposerState: vi.fn(),
    clearActivityLog: vi.fn(),
    addActivity,
    addMessage: vi.fn(),
    renderSession,
    refreshSessionList,
    prepareForkDisplay: vi.fn(),
    handleEvent,
    getPromptMarkdown: () => "Question",
    clearPrompt,
    focusPrompt: focus,
  });

  return {
    state,
    fetch: fetchImpl,
    addActivity,
    clearPrompt,
    handleEvent,
    renderSession,
    refreshSessionList,
    focus,
    consumeSse: (response: Response, signal?: AbortSignal) =>
      consumeSse(response, {
        ...(signal === undefined ? {} : { signal }),
        onEvent: handleEvent,
      }),
    ...controller,
  };
}

const view = () =>
  Response.json({ status: "cancelled", messages: [], recovery: undefined });

describe("browser stream ownership", () => {
  it.each(["retry", "edit", "send", "attach"] as const)(
    "keeps a stopped %s rejection out of a new retry",
    async (kind) => {
      const h = harness();
      const oldResponse = deferred<Response>();
      const newResponse = deferred<Response>();
      h.fetch.mockImplementation(async (url) => {
        if (String(url).endsWith("/cancel")) {
          return Response.json({ status: "cancelled" });
        }
        if (String(url).endsWith("/session")) return view();
        if (/\/(retry|edit|turn|attach)$/.test(String(url))) {
          return h.fetch.mock.calls.filter(([value]) =>
            /\/(retry|edit|turn|attach)$/.test(String(value)),
          ).length === 1
            ? oldResponse.promise
            : newResponse.promise;
        }
        throw new Error(`Unexpected request ${url}`);
      });
      const previous =
        kind === "retry"
          ? h.retryTurn("failed-turn")
          : kind === "edit"
            ? h.editTurn("failed-turn", "Edited")
            : kind === "send"
              ? h.sendPrompt({ preventDefault() {} })
              : h.attachIfNeeded({ recovery: "attachable" });
      const oldController = h.state.streamAbortController!;
      await h.stopGeneration();
      const next = h.retryTurn("failed-turn");
      const newController = h.state.streamAbortController!;
      const activityCount = h.addActivity.mock.calls.length;
      const renderCount = h.renderSession.mock.calls.length;
      const fetchCount = h.fetch.mock.calls.length;
      oldResponse.reject(new TypeError("Failed to fetch"));
      await previous;
      expect(oldController.signal.aborted).toBe(true);
      expect(h.state.streamAbortController).toBe(newController);
      expect(h.state.running).toBe(true);
      expect(newController.signal.aborted).toBe(false);
      expect(h.addActivity).toHaveBeenCalledTimes(activityCount);
      expect(h.renderSession).toHaveBeenCalledTimes(renderCount);
      expect(h.fetch).toHaveBeenCalledTimes(fetchCount);
      newResponse.resolve(
        new Response('data: {"kind":"terminal","status":"completed"}\n\n'),
      );
      await next;
      expect(h.state.running).toBe(false);
    },
  );

  it("keeps retry disabled until stop has finished reloading the session", async () => {
    const h = harness();
    h.state.running = true;
    h.state.canStop = true;
    h.state.streamAbortController = new AbortController();
    const reloading = deferred<Response>();
    h.fetch.mockImplementation(async (url) =>
      String(url).endsWith("/cancel")
        ? Response.json({ status: "cancelled" })
        : reloading.promise,
    );
    const stopping = h.stopGeneration();
    await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(2));
    expect(h.state.running).toBe(true);
    await h.retryTurn("failed-turn");
    expect(h.fetch).toHaveBeenCalledTimes(2);
    reloading.resolve(view());
    await stopping;
    expect(h.state.running).toBe(false);
  });

  it("does not render events delivered after the stream was aborted", async () => {
    const h = harness();
    const chunk = deferred<ReadableStreamReadResult<Uint8Array>>();
    const reader = {
      read: vi
        .fn()
        .mockImplementationOnce(() => chunk.promise)
        .mockResolvedValue({ done: true }),
      releaseLock: vi.fn(),
      cancel: vi.fn(async () => {}),
    };
    const controller = new AbortController();
    const consuming = h.consumeSse(
      { ok: true, body: { getReader: () => reader } } as unknown as Response,
      controller.signal,
    );
    const failed = expect(consuming).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    chunk.resolve({
      done: false,
      value: new TextEncoder().encode(
        'data: {"kind":"assistant_text","delta":"old"}\n\n',
      ),
    });
    await failed;
    expect(h.handleEvent).not.toHaveBeenCalled();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "discards a stale session poll after retry finishes (reject=$0)",
    async (reject) => {
      const h = harness();
      const stale = deferred<Response>();
      h.fetch
        .mockImplementationOnce(() => stale.promise)
        .mockImplementation(async (url) =>
          String(url).endsWith("/retry")
            ? new Response('data: {"kind":"terminal","status":"completed"}\n\n')
            : view(),
        );
      const polling = h.loadSession();
      await h.retryTurn("failed-turn");
      const rendered = h.renderSession.mock.calls.length;
      if (reject) stale.reject(new TypeError("Failed to fetch"));
      else stale.resolve(Response.json({ status: "failed", messages: [] }));
      await polling;
      expect(h.renderSession).toHaveBeenCalledTimes(rendered);
      expect(
        h.addActivity.mock.calls.some(([, message]) =>
          String(message).includes("Failed to fetch"),
        ),
      ).toBe(false);
    },
  );

  it("reports a real new-request connection failure and never automatically resends the POST", async () => {
    const h = harness();
    h.fetch
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(view());
    await h.retryTurn("failed-turn");
    expect(
      h.fetch.mock.calls.filter(([, options]) => options?.method === "POST"),
    ).toHaveLength(1);
    expect(h.addActivity).toHaveBeenCalledWith(
      "错误",
      "无法建立本地服务的生成连接：Failed to fetch",
    );
    expect(h.state.running).toBe(false);
    expect(h.renderSession).toHaveBeenCalledOnce();
  });

  it("keeps the provider's SSE error instead of replacing it with a subsequent socket error", async () => {
    const h = harness();
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            'data: {"kind":"error","error":{"message":"Gemini stream ended without a terminal event [stream]"}}\n\n',
          ),
        })
        .mockRejectedValueOnce(new TypeError("Failed to fetch")),
      cancel: vi.fn(async () => {}),
      releaseLock: vi.fn(),
    };
    await expect(
      h.consumeSse({
        ok: true,
        body: { getReader: () => reader },
      } as unknown as Response),
    ).rejects.toThrow("Gemini stream ended without a terminal event [stream]");
    expect(reader.read).toHaveBeenCalledOnce();
    expect(reader.releaseLock).toHaveBeenCalledOnce();
  });

  it("holds ownership if the old stream settles while cancellation is pending", async () => {
    const h = harness();
    const old = deferred<Response>();
    const cancel = deferred<Response>();
    h.fetch.mockImplementation(async (url) =>
      String(url).endsWith("/retry")
        ? old.promise
        : String(url).endsWith("/cancel")
          ? cancel.promise
          : view(),
    );
    const previous = h.retryTurn("failed-turn");
    const stopping = h.stopGeneration();
    old.reject(new TypeError("Failed to fetch"));
    await previous;
    expect(
      h.addActivity.mock.calls.some(([, message]) =>
        String(message).includes("Failed to fetch"),
      ),
    ).toBe(false);
    expect(h.state.running).toBe(true);
    await h.retryTurn("failed-turn");
    expect(
      h.fetch.mock.calls.filter(([url]) => String(url).endsWith("/retry")),
    ).toHaveLength(1);
    cancel.resolve(Response.json({ status: "cancelled" }));
    await stopping;
    expect(h.state.running).toBe(false);
  });

  it("does not bring an old session-list failure into the next retry", async () => {
    const h = harness();
    const list = deferred<void>();
    const response = deferred<Response>();
    h.fetch.mockImplementation(async (url) =>
      String(url).endsWith("/retry") ? response.promise : view(),
    );
    h.refreshSessionList.mockImplementationOnce(() => list.promise);
    const polling = h.loadSession();
    await vi.waitFor(() => expect(h.refreshSessionList).toHaveBeenCalledOnce());
    const retrying = h.retryTurn("failed-turn");
    list.reject(new TypeError("Failed to fetch"));
    await polling;
    expect(h.state.running).toBe(true);
    expect(
      h.addActivity.mock.calls.some(([, message]) =>
        String(message).includes("Failed to fetch"),
      ),
    ).toBe(false);
    response.resolve(
      new Response('data: {"kind":"terminal","status":"completed"}\n\n'),
    );
    await retrying;
  });

  it("creates a session before streaming the first prompt and ignores duplicate submit while creating", async () => {
    const h = harness();
    h.state.sessionId = null;
    h.state.headTurnId = null;
    h.state.newSessionBackend = "gemini";
    const created = deferred<Response>();
    h.fetch.mockImplementation(async (url, init) => {
      if (url === "/api/sessions" && init?.method === "POST") {
        return created.promise;
      }
      if (url === "/api/sessions/created-session") {
        return Response.json({
          status: "idle",
          messages: [],
          recovery: undefined,
        });
      }
      if (url === "/api/sessions/created-session/turn") {
        return new Response(
          'data: {"kind":"terminal","status":"completed"}\n\n',
        );
      }
      throw new Error(`Unexpected request ${String(url)}`);
    });

    const first = h.sendPrompt({ preventDefault() {} });
    const duplicate = h.sendPrompt({ preventDefault() {} });
    await duplicate;
    created.resolve(
      Response.json({ sessionId: "created-session" }, { status: 201 }),
    );
    await first;

    expect(h.state.sessionId).toBe("created-session");
    expect(h.fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "/api/sessions",
      "/api/sessions/created-session",
      "/api/sessions/created-session/turn",
      "/api/sessions/created-session",
    ]);
    expect(h.clearPrompt).toHaveBeenCalledOnce();
    expect(h.state.running).toBe(false);
    expect(h.state.canStop).toBe(false);
  });

  it("preserves the prompt and never calls /api/sessions/null when session creation fails", async () => {
    const h = harness();
    h.state.sessionId = null;
    h.state.headTurnId = null;
    h.state.newSessionBackend = "gemini";
    h.fetch.mockResolvedValueOnce(
      Response.json(
        { error: { message: "Backend unavailable" } },
        { status: 400 },
      ),
    );

    await h.sendPrompt({ preventDefault() {} });

    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.fetch.mock.calls[0]?.[0]).toBe("/api/sessions");
    expect(h.clearPrompt).not.toHaveBeenCalled();
    expect(h.addActivity).toHaveBeenCalledWith("错误", "Backend unavailable");
    expect(h.state.sessionId).toBeNull();
    expect(h.state.running).toBe(false);
    expect(h.state.canStop).toBe(false);
  });

  it("does not leave canStop stuck when both turn submission and fallback reload fail", async () => {
    const h = harness();
    h.fetch
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await h.sendPrompt({ preventDefault() {} });

    expect(h.state.running).toBe(false);
    expect(h.state.canStop).toBe(false);
  });

  it("detaches an active stream cleanly when creating a new session or switching sessions", async () => {
    const h = harness();
    h.state.newSessionBackend = "gemini";
    const inFlightTurn = deferred<Response>();
    h.fetch.mockImplementation(async (url, init) => {
      if (url === "/api/sessions/session/turn") return inFlightTurn.promise;
      if (url === "/api/sessions" && init?.method === "POST") {
        return Response.json({ sessionId: "fresh-session" }, { status: 201 });
      }
      if (url === "/api/sessions/fresh-session") {
        return Response.json({
          sessionId: "fresh-session",
          provider: "gemini",
          status: "idle",
          messages: [],
          recovery: undefined,
        });
      }
      throw new Error(`Unexpected request ${String(url)}`);
    });

    const oldSend = h.sendPrompt({ preventDefault() {} });
    const oldController = h.state.streamAbortController!;
    expect(h.state.running).toBe(true);

    await h.createSession();
    expect(oldController.signal.aborted).toBe(true);
    expect(h.state.sessionId).toBe("fresh-session");
    expect(h.state.running).toBe(false);
    expect(h.state.canStop).toBe(false);

    // Late rejection from the detached stream must not pollute the new session.
    const activityBefore = h.addActivity.mock.calls.length;
    inFlightTurn.reject(new TypeError("aborted"));
    await oldSend;
    expect(h.state.sessionId).toBe("fresh-session");
    expect(h.addActivity).toHaveBeenCalledTimes(activityBefore);
  });
});
