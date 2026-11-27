import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";

import {
  createTurnExecutionHandle,
  resolveTurns,
  RunInterruptedError,
  TurnEventChannel,
  TurnStateMachine,
  type JsonObject,
  type RunBackend,
  type RunConfigurationSnapshot,
  type TurnExecution,
} from "@mas-chat/protocol";
import {
  createOpenAIBackend,
  type ResponsesTransport,
} from "@mas-chat/runtime-openai";
import { SessionStore } from "@mas-chat/storage";

import { SessionRunOwnedError } from "./errors.js";
import { acquireDataDirectoryLease } from "./lease.js";
import { SessionService } from "./session-service.js";

const temporaryDirectories: string[] = [];

async function temporaryStore(): Promise<SessionStore> {
  const directory = await mkdtemp(path.join(tmpdir(), "mas-chat-application-"));
  temporaryDirectories.push(directory);
  return new SessionStore(directory);
}

async function* eventStream(events: JsonObject[]): AsyncGenerator<JsonObject> {
  yield* events;
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    signal.addEventListener("abort", () => reject(new Error("aborted")), {
      once: true,
    });
  });
}

class CompletingTransport implements ResponsesTransport {
  count = 0;
  readonly requests: ResponseCreateParamsStreaming[] = [];
  cancelError: Error | undefined;
  readonly resumeError: Error | undefined;

  constructor(resumeError?: Error) {
    this.resumeError = resumeError;
  }

  async create(
    request: ResponseCreateParamsStreaming,
  ): Promise<AsyncIterable<JsonObject>> {
    this.requests.push(structuredClone(request));
    this.count += 1;
    const responseId = `response-${this.count}`;
    return eventStream([
      {
        type: "response.created",
        sequence_number: 0,
        response: { id: responseId, status: "queued", output: [] },
      },
      {
        type: "response.completed",
        sequence_number: 1,
        response: {
          id: responseId,
          status: "completed",
          output: [
            {
              id: `message-${this.count}`,
              type: "message",
              role: "assistant",
              phase: "final_answer",
              content: [{ type: "output_text", text: `answer-${this.count}` }],
            },
          ],
        },
      },
    ]);
  }

  async cancel(responseId: string): Promise<JsonObject> {
    if (this.cancelError !== undefined) {
      throw this.cancelError;
    }
    return { id: responseId, status: "cancelled", output: [] };
  }

  async resume(): Promise<AsyncIterable<JsonObject>> {
    if (this.resumeError !== undefined) {
      throw this.resumeError;
    }
    return eventStream([]);
  }
}

class BlockingTransport implements ResponsesTransport {
  readonly createStarted: Promise<void>;
  readonly #resolveCreateStarted: () => void;
  signal: AbortSignal | undefined;
  cancelCalls = 0;

  constructor(readonly emitResponseId: boolean) {
    let resolveCreateStarted!: () => void;
    this.createStarted = new Promise((resolve) => {
      resolveCreateStarted = resolve;
    });
    this.#resolveCreateStarted = resolveCreateStarted;
  }

  async create(
    _request: ResponseCreateParamsStreaming,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    this.signal = signal;
    this.#resolveCreateStarted();
    const responseId = "response-blocking";
    const emitResponseId = this.emitResponseId;
    return (async function* (): AsyncGenerator<JsonObject> {
      if (emitResponseId) {
        yield {
          type: "response.created",
          sequence_number: 0,
          response: { id: responseId, status: "in_progress", output: [] },
        };
      }
      await waitForAbort(signal!);
    })();
  }

  async cancel(responseId: string): Promise<JsonObject> {
    this.cancelCalls += 1;
    return { id: responseId, status: "cancelled", output: [] };
  }

  async resume(
    _responseId: string,
    _startingAfter: number,
    _signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    return eventStream([]);
  }
}

async function consume(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of events) {
    // Consuming the stream is the observable application operation.
  }
}

function createService(
  store: SessionStore,
  turnIds: string[],
  resumeError?: Error,
  sessionIds = ["fork-session"],
): SessionService {
  const controller = createOpenAIBackend(
    { apiKey: "fixture", baseURL: "http://unused", model: "gpt-6-astra" },
    {
      store,
      transport: new CompletingTransport(resumeError),
      ids: () => turnIds.shift()!,
    },
  );
  return new SessionService(
    store,
    () => controller,
    {},
    undefined,
    () => sessionIds.shift()!,
  );
}

afterEach(async () => {
  SessionStore.closeAll();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function mockTurnExecution(run: () => Promise<void>): TurnExecution {
  const fsm = new TurnStateMachine();
  const channel = new TurnEventChannel(run);
  return createTurnExecutionHandle({
    channel,
    inspectState: () => fsm.inspect(),
    steer: (items) => fsm.steer(items),
    interrupt: async () => ({ kind: "aborted_turn", status: "cancelled" }),
  });
}

describe("SessionService", () => {
  it("keeps interrupted background tasks owned across attach, cancel and retry failures", async () => {
    const store = await temporaryStore();
    await store.createSession("session", {
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-argon",
    });
    await store.beginTurn("session", "remote", [], {
      model: "gemini-4-argon",
      background: true,
      store: true,
      stream: true,
      tools: [],
    });
    await store.checkpointTurn("session", "remote", {
      responseId: "task",
      status: "in_progress",
      providerEventId: "opaque:cursor",
    });
    let creates = 0;
    const backend: RunBackend = {
      promptInput: () => [],
      start: () =>
        mockTurnExecution(async () => {
          creates++;
        }),
      attach: () =>
        mockTurnExecution(async () => {
          throw new RunInterruptedError({ message: "read unavailable" });
        }),
      cancel: async () => {
        throw new RunInterruptedError({ message: "cancel unconfirmed" });
      },
    };
    const service = new SessionService(store, () => backend, {});
    await service.reconcileInterruptedSessions();
    await expect(consume(await service.attach("session"))).rejects.toBeInstanceOf(
      RunInterruptedError,
    );
    await expect(service.cancel("session")).rejects.toBeInstanceOf(
      RunInterruptedError,
    );
    await expect(
      service.retryTurn("session", "remote"),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    const snapshot = await service.inspectSession("session");
    expect(snapshot.locallyActive).toBe(false);
    expect(snapshot.metadata).toMatchObject({
      activeTurnId: "remote",
      responseId: "task",
      status: "in_progress",
    });
    expect(creates).toBe(0);
  });

  it("reconciles an interrupted continuation without a task ID as failed so retry works immediately", async () => {
    const store = await temporaryStore();
    await store.createSession("session", {
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-argon",
    });
    const config: RunConfigurationSnapshot = {
      model: "gemini-4-argon",
      background: true,
      store: true,
      stream: true,
      tools: [],
    };
    await store.beginTurn("session", "turn-1", [], config);
    await store.beginInteraction("session", "turn-1", 1, [], config);
    const backend: RunBackend = {
      promptInput: () => [],
      start: () => mockTurnExecution(async () => {}),
      cancel: async () => ({
        kind: "terminal",
        sourceType: "local.abort",
        eventIndex: 0,
        status: "cancelled",
      }),
    };
    const service = new SessionService(store, () => backend, {});

    await service.reconcileInterruptedSessions();
    expect(await store.getMetadata("session")).toMatchObject({
      status: "failed",
    });
    expect((await store.getMetadata("session")).activeTurnId).toBeUndefined();
  });

  it.each(["retry", "edit"] as const)(
    "keeps repeated root %s requests free of sibling answers",
    async (kind) => {
      const store = await temporaryStore();
      await store.createSession("session-1", {
        provider: "openai",
        api: "responses",
        model: "gpt-6-astra",
      });
      const transport = new CompletingTransport();
      const turnIds = ["root", "replacement", "retry-again", "next"];
      const controller = createOpenAIBackend(
        { apiKey: "fixture", baseURL: "http://unused", model: "gpt-6-astra" },
        { store, transport, ids: () => turnIds.shift()! },
      );
      const service = new SessionService(store, () => controller, {});
      const prompt = kind === "edit" ? "Edited root" : "Root";

      await consume(await service.continueSession("session-1", "Root"));
      await consume(
        kind === "edit"
          ? await service.editTurn("session-1", "root", prompt)
          : await service.retryTurn("session-1", "root"),
      );
      await consume(await service.retryTurn("session-1", "replacement"));

      expect(transport.requests.map((request) => request.input)).toEqual([
        [{ role: "user", content: "Root" }],
        [{ role: "user", content: prompt }],
        [{ role: "user", content: prompt }],
      ]);

      const records = await store.readJournal("session-1");
      const retried = records
        .filter((record) => record.kind === "turn.committed")
        .find((record) => record.turnId === "retry-again")!;
      expect(retried.lineage.parentTurnId).toBeNull();

      await consume(await service.continueSession("session-1", "Follow-up"));
      expect(transport.requests[3]?.input).toEqual([
        ...retried.inputItems,
        ...retried.outputItems,
        { role: "user", content: "Follow-up" },
      ]);
    },
  );

  it("keeps inspect and list pure, then reconciles interrupted work explicitly", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    const configuration: RunConfigurationSnapshot = {
      model: "test-model",
      background: false,
      stream: true,
      store: false,
      reasoning: {},
      text: {},
      tools: [],
      include: [],
    };
    await store.beginTurn(
      "session-1",
      "interrupted",
      [{ role: "user", content: "Question" }],
      configuration,
    );
    const service = createService(store, []);
    const before = await store.readJournal("session-1");

    expect(
      (await service.inspectSession("session-1")).metadata.activeTurnId,
    ).toBe("interrupted");
    expect(await service.listSessions()).toHaveLength(1);
    expect(await store.readJournal("session-1")).toEqual(before);

    await service.reconcileInterruptedSessions();

    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      turnId: "interrupted",
      status: "failed",
      error: { name: "ForegroundRunOwnerLost" },
    });
  });

  it("serializes local ownership before stream consumption", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    const service = createService(store, ["turn-1"]);
    const first = await service.continueSession("session-1", "First");

    await expect(
      service.continueSession("session-1", "Second"),
    ).rejects.toBeInstanceOf(SessionRunOwnedError);

    await consume(first);
    expect((await service.inspectSession("session-1")).locallyActive).toBe(
      false,
    );
  });

  it.each([
    ["HTTP", Object.assign(new Error("403 forbidden"), { status: 403 })],
    ["transport", new Error("socket closed during attach")],
  ] as const)(
    "turns any %s attach error into a terminal failed turn",
    async (_kind, error) => {
      const store = await temporaryStore();
      await store.createSession("session-1", {
        provider: "openai",
        api: "responses",
        model: "gpt-6-astra",
      });
      const configuration: RunConfigurationSnapshot = {
        model: "test-model",
        background: true,
        stream: true,
        store: false,
        reasoning: {},
        text: {},
        tools: [],
        include: [],
      };
      await store.beginTurn(
        "session-1",
        "turn-remote",
        [{ role: "user", content: "Question" }],
        configuration,
      );
      await store.checkpointTurn("session-1", "turn-remote", {
        responseId: "response-remote",
        status: "in_progress",
        sequenceNumber: 0,
      });
      const service = createService(store, [], error);

      await expect(consume(await service.attach("session-1"))).rejects.toThrow(
        error.message,
      );
      expect((await store.getMetadata("session-1")).status).toBe("failed");
      expect(
        (await store.getMetadata("session-1")).activeTurnId,
      ).toBeUndefined();
    },
  );

  it("stops locally when remote cancellation fails", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    const configuration: RunConfigurationSnapshot = {
      model: "test-model",
      background: true,
      stream: true,
      store: false,
      reasoning: {},
      text: {},
      tools: [],
      include: [],
    };
    await store.beginTurn(
      "session-1",
      "turn-stop",
      [{ role: "user", content: "Long task" }],
      configuration,
    );
    await store.checkpointTurn("session-1", "turn-stop", {
      responseId: "response-stop",
      status: "in_progress",
      sequenceNumber: 0,
    });
    const transport = new CompletingTransport();
    transport.cancelError = Object.assign(new Error("500 cancel unavailable"), {
      status: 500,
    });
    const controller = createOpenAIBackend(
      { apiKey: "fixture", baseURL: "http://unused", model: "gpt-6-astra" },
      { store, transport },
    );
    const service = new SessionService(store, () => controller, {});

    const terminal = await service.cancel("session-1");

    expect(terminal).toMatchObject({
      kind: "terminal",
      sourceType: "user.stop",
      status: "failed",
    });
    expect((await store.getMetadata("session-1")).activeTurnId).toBeUndefined();
    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      error: { name: "TurnStoppedByUser" },
    });
  });

  it("propagates stop through the active stream and aborts the SDK request", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    const transport = new BlockingTransport(false);
    const controller = createOpenAIBackend(
      { apiKey: "fixture", baseURL: "http://unused", model: "gpt-6-astra" },
      { store, transport, ids: () => "turn-stop" },
    );
    const service = new SessionService(store, () => controller, {});
    expect(await store.readJournal("session-1")).toHaveLength(1);
    const stream = await service.continueSession("session-1", "Long task");
    const consuming = consume(stream);

    await transport.createStarted;
    const terminal = await service.cancel("session-1");

    expect(terminal).toMatchObject({
      kind: "terminal",
      sourceType: "user.stop",
      status: "failed",
    });
    expect(transport.signal?.aborted).toBe(true);
    await expect(consuming).rejects.toThrow("aborted");
    expect((await store.getMetadata("session-1")).activeTurnId).toBeUndefined();
  });

  it("uses remote cancellation, then aborts the local consumer", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    const transport = new BlockingTransport(true);
    const controller = createOpenAIBackend(
      { apiKey: "fixture", baseURL: "http://unused", model: "gpt-6-astra" },
      { store, transport, ids: () => "turn-stop" },
    );
    const service = new SessionService(store, () => controller, {});
    expect(await store.readJournal("session-1")).toHaveLength(1);
    const stream = await service.continueSession("session-1", "Long task");
    const consuming = consume(stream);

    await transport.createStarted;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if ((await store.getMetadata("session-1")).responseId !== undefined) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const terminal = await service.cancel("session-1");

    expect(terminal).toMatchObject({
      kind: "terminal",
      sourceType: "response.cancel",
      status: "cancelled",
    });
    expect(transport.cancelCalls).toBe(1);
    expect(transport.signal?.aborted).toBe(true);
    await expect(consuming).rejects.toThrow("aborted");
    expect((await store.getMetadata("session-1")).status).toBe("cancelled");
    expect((await store.getMetadata("session-1")).activeTurnId).toBeUndefined();
  });

  it("keeps retry and edit in place but creates a new session for explicit fork", async () => {
    const store = await temporaryStore();
    await store.createSession("session-1", {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    const service = createService(store, ["root", "retry", "edit", "fork"]);

    await consume(await service.continueSession("session-1", "Root"));
    await consume(await service.retryTurn("session-1", "root"));
    await consume(await service.editTurn("session-1", "root", "Edited"));
    const forked = await service.forkTurn(
      "session-1",
      "root",
      "Continue here",
    );
    expect(forked.sessionId).toBe("fork-session");
    await consume(forked.events);

    const committed = (await store.readJournal("session-1")).filter(
      (record) => record.kind === "turn.committed",
    );
    expect(committed.map((turn) => turn.lineage)).toEqual([
      { parentTurnId: null },
      { parentTurnId: null, fork: { kind: "retry", sourceTurnId: "root" } },
      { parentTurnId: null, fork: { kind: "edit", sourceTurnId: "root" } },
    ]);

    const forkSnapshot = await store.inspectSession("fork-session");
    expect(forkSnapshot.metadata.fork).toEqual({
      sourceSessionId: "session-1",
      sourceTurnId: "root",
    });
    const forkTurns = forkSnapshot.records.filter(
      (record) => record.kind === "turn.committed",
    );
    expect(forkTurns.map((turn) => turn.turnId)).toEqual(["root", "fork"]);
    expect(forkTurns.map((turn) => turn.lineage)).toEqual([
      { parentTurnId: null },
      { parentTurnId: "root" },
    ]);
  });

  it("holds one cross-process lease for a data directory", async () => {
    const store = await temporaryStore();
    const release = await acquireDataDirectoryLease(
      store.rootDirectory,
      () => store.ensureFormat(),
    );

    await expect(
      acquireDataDirectoryLease(store.rootDirectory, () =>
        store.ensureFormat(),
      ),
    ).rejects.toMatchObject({ code: "ELOCKED" });

    await release();
    const releaseAgain = await acquireDataDirectoryLease(
      store.rootDirectory,
      () => store.ensureFormat(),
    );
    await releaseAgain();
  });

  it("auto-titles Turn 1 and forked sessions asynchronously without overwriting manual user renames", async () => {
    const store = await temporaryStore();
    const transport = new CompletingTransport();
    const backend = createOpenAIBackend(
      {
        apiKey: "test-key",
        baseURL: "https://api.openai.com/v1",
        model: "gpt-6-astra",
        backgroundFallback: "on_unsupported",
        codeInterpreter: false,
        reasoningEffort: "max",
        reasoningSummary: "auto",
        textVerbosity: "medium",
        webSearch: false,
      },
      {
        store,
        transport,
        ids: (() => {
          let n = 0;
          return () => `turn-${++n}`;
        })(),
      },
    );
    const titleCalls: Array<{ assistantText: string; userText: string }> = [];
    let sessionSeq = 0;
    const service = new SessionService(
      store,
      () => backend,
      {},
      undefined,
      () => `session-${++sessionSeq}`,
      {
        extractTurnText(turn) {
          const user = String((turn.inputItems[0] as JsonObject)?.content ?? "");
          const out = turn.outputItems[0] as JsonObject | undefined;
          const content = Array.isArray(out?.content)
            ? (out.content[0] as JsonObject)
            : undefined;
          return {
            userText: user,
            assistantText: String(content?.text ?? ""),
          };
        },
        async generateTitle({ userText, assistantText }) {
          titleCalls.push({ userText, assistantText });
          return `标题：${userText}`;
        },
      },
    );

    const s1 = await service.createSession({
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    for await (const _event of await service.continueSession(s1, "春希批判")) {
      /* consume Turn 1 */
    }
    for (let i = 0; i < 20 && !(await store.getMetadata(s1)).title; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await store.getMetadata(s1)).toMatchObject({
      title: "春希批判",
      titleSource: "auto",
    });

    for await (const _event of await service.continueSession(s1, "第二轮追问")) {
      /* consume Turn 2 */
    }
    await new Promise((r) => setTimeout(r, 25));
    expect(titleCalls).toHaveLength(1);

    const forked = await service.forkTurn(s1, "turn-1", "冬马曜子支线");
    for await (const _event of forked.events) {
      /* consume forked turn */
    }
    for (
      let i = 0;
      i < 20 && !(await store.getMetadata(forked.sessionId)).title;
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await store.getMetadata(forked.sessionId)).toMatchObject({
      title: "冬马曜子支线",
      titleSource: "auto",
    });

    await service.renameSession(forked.sessionId, "手动精修标题");
    expect(await store.getMetadata(forked.sessionId)).toMatchObject({
      title: "手动精修标题",
      titleSource: "user",
    });
  });

  it("prewarms Layer-2 turn digests asynchronously on heavy tool turns, folds across turns, and inherits digests on fork", async () => {
    const store = await temporaryStore();
    const capturedRequests: JsonObject[] = [];
    let turnCounter = 0;
    let createRound = 0;
    const heavyToolResult: JsonObject = {
      ok: true,
      start_line: 1,
      end_line: 600,
      document: { title: "White_Album_2:Script/3907", line_count: 600 },
      content: "冬".repeat(22_000),
    };

    const openAIBackend = createOpenAIBackend(
      {
        apiKey: "test-key",
        baseURL: "https://api.openai.com/v1",
        model: "gpt-6-astra",
        webSearch: false,
        codeInterpreter: false,
      },
      {
        store,
        ids: () => `turn-${++turnCounter}`,
        onRequest: (req) => capturedRequests.push(req as unknown as JsonObject),
        transport: {
          async create() {
            const round = ++createRound;
            // Round 1 of Turn 1 requests a local baka_tsuki read; all subsequent requests emit final_answer.
            const outputItems: JsonObject[] =
              round === 1
                ? [
                    {
                      id: "fc_1",
                      type: "function_call",
                      call_id: "call_1",
                      name: "baka_tsuki",
                      arguments: JSON.stringify({
                        action: "read",
                        pages: ["White_Album_2:Script/3907"],
                      }),
                    },
                  ]
                : [
                    {
                      id: `msg_${round}`,
                      type: "message",
                      role: "assistant",
                      phase: "final_answer",
                      content: [{ type: "output_text", text: `回答 ${round}` }],
                    },
                  ];
            return (async function* () {
              yield {
                type: "response.created",
                sequence_number: 1,
                response: { id: `resp_${round}`, status: "in_progress" },
              };
              yield {
                type: "response.completed",
                sequence_number: 2,
                response: {
                  id: `resp_${round}`,
                  status: "completed",
                  output: outputItems,
                },
              };
            })();
          },
          async resume() {
            throw new Error("unused");
          },
          async cancel() {
            throw new Error("unused");
          },
        },
        toolHost: {
          definitions: [],
          definitionFor() {
            return undefined;
          },
          async execute() {
            return heavyToolResult;
          },
        },
      },
    );

    const digestCalls: string[] = [];
    let sessionSeq = 0;
    const service = new SessionService(
      store,
      () => openAIBackend,
      { foldTriggerChars: 10_000 },
      undefined,
      () => `s-${++sessionSeq}`,
      {
        extractTurnText: () => ({ userText: "u", assistantText: "a" }),
        generateTitle: async () => "会话标题",
        async generateTurnDigest(ctx) {
          digestCalls.push(ctx.finalAnswerText);
          return "- 差量札记：第 312 行提到机场送别时间。";
        },
      },
    );

    const sid = await service.createSession({
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });

    // Turn 1: executes local tool (>= 20k chars) + continuation round -> prewarms digest!
    await consume(await service.continueSession(sid, "细读 3907"));
    // Verify in-turn continuation (capturedRequests[1]) did NOT fold mid-turn!
    expect(capturedRequests).toHaveLength(2);
    expect(JSON.stringify(capturedRequests[1])).toContain("冬".repeat(100));
    expect(JSON.stringify(capturedRequests[1])).not.toContain(
      "folded_tool_trace",
    );

    for (
      let i = 0;
      i < 30 &&
      resolveTurns(await store.readJournal(sid))[0]?.digest === undefined;
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(resolveTurns(await store.readJournal(sid))[0]?.digest).toBe(
      "- 差量札记：第 312 行提到机场送别时间。",
    );
    expect(digestCalls).toHaveLength(1);

    // Fork from turn-1: forked session inherits turn.digest automatically!
    const forked = await service.forkTurn(sid, "turn-1", "分叉追问");
    await consume(forked.events);
    const forkedTurns = resolveTurns(
      await store.readJournal(forked.sessionId),
    );
    expect(forkedTurns.find((t) => t.turnId === "turn-1")?.digest).toBe(
      "- 差量札记：第 312 行提到机场送别时间。",
    );
    await service.flushSidecars();
  });

  it("binds TurnExecution on attach() so inspectLiveTurn and steerSession work on reattached background turns", async () => {
    const store = await temporaryStore();
    const binding = {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    } as const;
    await store.createSession("s-attach", binding);
    await store.beginTurn(
      "s-attach",
      "t-bg-1",
      [{ role: "user", content: "初始问题" }],
      {
        model: "gpt-6-astra",
        stream: true,
        store: false,
        background: true,
        tools: [],
      },
      { parentTurnId: null },
    );
    await store.checkpointTurn("s-attach", "t-bg-1", {
      responseId: "resp-bg-1",
      status: "in_progress",
      interactionIndex: 0,
      reducedItems: [],
      flush: true,
    });

    let resumeCount = 0;
    const capturedContinuations: JsonObject[] = [];
    const backend = createOpenAIBackend(
      {
        apiKey: "test-key",
        baseURL: "https://api.openai.com/v1",
        model: "gpt-6-astra",
        webSearch: false,
        codeInterpreter: false,
      },
      {
        store,
        transport: {
          async create(req) {
            capturedContinuations.push(req as unknown as JsonObject);
            return (async function* () {
              yield {
                type: "response.created",
                sequence_number: 0,
                response: { id: "resp-bg-2", status: "in_progress", output: [] },
              };
              yield {
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp-bg-2",
                  status: "completed",
                  output: [
                    {
                      id: "msg-bg-2",
                      type: "message",
                      role: "assistant",
                      phase: "final_answer",
                      status: "completed",
                      content: [{ type: "output_text", text: "重连转向后完成。", annotations: [] }],
                    },
                  ],
                },
              };
            })();
          },
          async resume() {
            resumeCount += 1;
            return (async function* () {
              yield {
                type: "response.completed",
                sequence_number: 1,
                response: {
                  id: "resp-bg-1",
                  status: "completed",
                  output: [
                    {
                      id: "msg-bg-1",
                      type: "message",
                      role: "assistant",
                      phase: "commentary",
                      status: "completed",
                      content: [{ type: "output_text", text: "第一阶段完成。", annotations: [] }],
                    },
                  ],
                },
              };
            })();
          },
          async cancel(id) {
            return { id, status: "cancelled", output: [] };
          },
        },
      },
    );

    const service = new SessionService(store, () => backend, {});
    const attached = await service.attach("s-attach");

    // Immediately bound BEFORE iterating!
    expect(service.inspectLiveTurn("s-attach")).toMatchObject({
      turnId: "t-bg-1",
      responseId: "resp-bg-1",
    });
    const receipt = await service.steerSession("s-attach", "重连后追加追问");
    expect(receipt).toEqual({ accepted: true, queuedCount: 1 });

    await consume(attached);
    expect(resumeCount).toBe(1);
    expect(capturedContinuations).toHaveLength(1);
    expect(JSON.stringify(capturedContinuations[0])).toContain(
      "重连后追加追问",
    );
  });
});
