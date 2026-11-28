import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  analyzeTurn,
  composeLocalToolHost,
  resolveTurns,
  RunInterruptedError,
  type JsonObject,
  type LocalToolDefinition,
  type LocalToolHost,
  type NativeItem,
  type NormalizedEvent,
  type SessionBinding,
} from "@mas-chat/protocol";
import { RunJournalStore, StateStore } from "@mas-chat/storage";
import { OpenAIBackend } from "./backend.js";
import { StreamEndedWithoutTerminalError } from "./errors.js";
import { createOpenAIBackend } from "./factory.js";
import {
  createResponseProjection,
  partialItemsFromProjection,
  reduceResponseEvent,
  serializeOpenAIState,
} from "./reducer.js";
import type { ResponsesTransport } from "./transport.js";

class TestRunStore extends RunJournalStore {
  readonly #stateStore: StateStore;
  #seq = 0;

  constructor(rootDirectory: string) {
    const stateStore = new StateStore(rootDirectory);
    super({ stateStore });
    this.#stateStore = stateStore;
    this.#seq = stateStore.listEpochs().length;
  }

  async createSession(sessionId: string, sessionBinding: SessionBinding) {
    await this.#stateStore.initialize();
    const botId = `bot-${sessionId}`;
    this.#stateStore.upsertBot({
      botId,
      displayName: botId,
      binding: sessionBinding,
      maxToolRounds: 6,
    });
    this.#stateStore.createEpoch({
      epochId: sessionId,
      botId,
      seq: ++this.#seq,
      binding: sessionBinding,
      status: "active",
      initialBoardRev: 0,
      seenBoardRev: 0,
    });
    return this.createRunJournal(sessionId, sessionBinding);
  }

  inspectSession(sessionId: string) {
    return this.inspectRun(sessionId);
  }

  close(): void {
    this.#stateStore.close();
  }
}

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  StateStore.closeAll();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const binding = {
  provider: "openai",
  api: "responses",
  model: "gpt-6-astra",
} as const;

async function* streamEvents(events: JsonObject[]) {
  yield* structuredClone(events);
}

async function collect(events: AsyncIterable<NormalizedEvent>) {
  const output: NormalizedEvent[] = [];
  for await (const event of events) output.push(event);
  return output;
}

function functionCallResponseEvents(
  responseId: string,
  callId = "call_bt_1",
  itemId = `fc_${responseId}`,
  name = "baka_tsuki",
  argsRaw = JSON.stringify({
    action: "read",
    pages: ["White Album 2/Script/3907"],
    start_line: 1,
    end_line: 189,
  }),
): JsonObject[] {
  const half = Math.ceil(argsRaw.length / 2);
  const reasoningItem: NativeItem = {
    id: `rs_${responseId}`,
    type: "reasoning",
    encrypted_content: `enc_${responseId}`,
    summary: [
      { type: "summary_text", text: "**核对雪原原文**\n先读取 3907 开头。" },
    ],
  };
  const commentaryItem: NativeItem = {
    id: `msg_c_${responseId}`,
    type: "message",
    role: "assistant",
    phase: "commentary",
    status: "completed",
    content: [
      { type: "output_text", text: "先翻阅 3907 台本。", annotations: [] },
    ],
  };
  const callItem: NativeItem = {
    id: itemId,
    type: "function_call",
    call_id: callId,
    name,
    arguments: argsRaw,
    status: "completed",
  };
  return [
    {
      type: "response.created",
      sequence_number: 0,
      response: { id: responseId, status: "queued", output: [] },
    },
    {
      type: "response.in_progress",
      sequence_number: 1,
      response: { id: responseId, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      sequence_number: 2,
      output_index: 0,
      item: { id: `rs_${responseId}`, type: "reasoning", summary: [] },
    },
    {
      type: "response.output_item.done",
      sequence_number: 3,
      output_index: 0,
      item: reasoningItem,
    },
    {
      type: "response.output_item.added",
      sequence_number: 4,
      output_index: 1,
      item: {
        id: itemId,
        type: "function_call",
        call_id: callId,
        name,
        arguments: "",
        status: "in_progress",
      },
    },
    {
      type: "response.function_call_arguments.delta",
      sequence_number: 5,
      output_index: 1,
      item_id: itemId,
      delta: argsRaw.slice(0, half),
    },
    {
      type: "response.function_call_arguments.delta",
      sequence_number: 6,
      output_index: 1,
      item_id: itemId,
      delta: argsRaw.slice(half),
    },
    {
      type: "response.function_call_arguments.done",
      sequence_number: 7,
      output_index: 1,
      item_id: itemId,
      arguments: argsRaw,
    },
    {
      type: "response.output_item.done",
      sequence_number: 8,
      output_index: 1,
      item: callItem,
    },
    {
      type: "response.completed",
      sequence_number: 9,
      response: {
        id: responseId,
        status: "completed",
        output: [reasoningItem, commentaryItem, callItem],
      },
    },
  ];
}

function finalAnswerEvents(
  responseId: string,
  text = "雪不会下了，澄碧的天空值得信任。",
): JsonObject[] {
  const finalMsg: NativeItem = {
    id: `msg_${responseId}`,
    type: "message",
    role: "assistant",
    phase: "final_answer",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return [
    {
      type: "response.created",
      sequence_number: 0,
      response: { id: responseId, status: "queued", output: [] },
    },
    {
      type: "response.in_progress",
      sequence_number: 1,
      response: { id: responseId, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      sequence_number: 2,
      output_index: 0,
      item: {
        id: `msg_${responseId}`,
        type: "message",
        role: "assistant",
        phase: "final_answer",
        status: "in_progress",
        content: [],
      },
    },
    {
      type: "response.output_text.delta",
      sequence_number: 3,
      output_index: 0,
      item_id: `msg_${responseId}`,
      delta: text,
    },
    {
      type: "response.output_item.done",
      sequence_number: 4,
      output_index: 0,
      item: finalMsg,
    },
    {
      type: "response.completed",
      sequence_number: 5,
      response: {
        id: responseId,
        status: "completed",
        output: [finalMsg],
        usage: { total_tokens: 320 },
      },
    },
  ];
}

const TEST_TOOL_DEFS: readonly LocalToolDefinition[] = [
  {
    name: "read_web",
    capability: "public_web",
    mutability: "read_only",
    description: "Read web",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "baka_tsuki",
    capability: "public_web",
    mutability: "read_only",
    description: "Read Baka-Tsuki",
    parameters: { type: "object", properties: {} },
  },
];

function createMockToolHost(
  execute: (
    name: string,
    args: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
  ) => Promise<JsonObject>,
): LocalToolHost {
  return composeLocalToolHost([
    {
      name: "mock-tools",
      definitions: TEST_TOOL_DEFS,
      execute: (name, args, ctx, signal) =>
        execute(name, args, ctx.invocationId, signal),
    },
  ]);
}

async function setup(
  sequence: JsonObject[][] = [
    functionCallResponseEvents("resp_0"),
    finalAnswerEvents("resp_1"),
  ],
  options: { maxToolRounds?: number; rejectBackground?: boolean } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-openai-tools-"));
  roots.push(root);
  const store = new TestRunStore(root);
  await store.createSession("session", binding);
  let index = 0;
  const requests: ResponseCreateParamsStreaming[] = [];
  const create = vi.fn(async (request: ResponseCreateParamsStreaming) => {
    requests.push(structuredClone(request));
    if (request.background === true && options.rejectBackground) {
      throw Object.assign(new Error("400 Unsupported parameter: background"), {
        status: 400,
      });
    }
    return streamEvents(sequence[index++]!);
  });
  const resume = vi.fn(async () => streamEvents([]));
  const cancel = vi.fn(async (id: string): Promise<JsonObject> => ({
    id,
    status: "cancelled",
    output: [],
  }));
  const transport: ResponsesTransport = { create, resume, cancel };
  const execute = vi.fn(
    async (): Promise<JsonObject> => ({
      ok: true,
      document: { page: "White Album 2/Script/3907", line_count: 792 },
      start_line: 1,
      end_line: 189,
      has_more: true,
      next_line: 190,
      continuation:
        "Returned lines 1–189 of 792. Call with start_line: 190 to read further.",
      content: "1: 春希 | 「……」\n189: 春希 | 「白い、雪だ…」",
    }),
  );
  const tools = createMockToolHost(execute);
  let turnCounter = 0;
  const backend = new OpenAIBackend(
    store,
    transport,
    {
      backgroundFallback: "on_unsupported",
      localToolDefinitions: TEST_TOOL_DEFS,
      maxToolRounds: options.maxToolRounds ?? 6,
      model: binding.model,
    },
    () => `turn-${++turnCounter}`,
    tools,
  );
  return {
    store,
    backend,
    transport,
    requests,
    create,
    resume,
    cancel,
    execute,
    tools,
  };
}

describe("OpenAI Responses local tool continuations", () => {
  it("executes the complete multi-response function-calling protocol through the official OpenAI SDK over local HTTP SSE and replays full native history on turn 2", async () => {
    const { store, tools, execute } = await setup();
    const wireRequests: JsonObject[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      wireRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const batch =
        wireRequests.length === 1
          ? functionCallResponseEvents("sdk_resp_0")
          : wireRequests.length === 2
            ? finalAnswerEvents("sdk_resp_1")
            : finalAnswerEvents("sdk_resp_2", "第二轮承接无损历史。");
      res.end(
        batch
          .map(
            (ev) => `event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`,
          )
          .join(""),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      let turnCounter = 0;
      const backend = createOpenAIBackend(
        {
          apiKey: "fixture-openai-key",
          baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          model: binding.model,
        },
        { store, toolHost: tools, ids: () => `turn-${++turnCounter}` },
      );

      const turn1Events = await collect(
        backend.start(backend.promptInput("细读 3907 雪原"), {
          session: await store.inspectSession("session"),
        }),
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(wireRequests).toHaveLength(2);
      expect(wireRequests[0]).toMatchObject({
        store: false,
        background: true,
        stream: true,
      });
      expect(wireRequests[0]).not.toHaveProperty("previous_response_id");
      expect(wireRequests[0]!.tools).toContainEqual(
        expect.objectContaining({
          type: "function",
          name: "baka_tsuki",
          strict: false,
        }),
      );
      expect(wireRequests[0]!.tools).toContainEqual(
        expect.objectContaining({
          type: "function",
          name: "read_web",
          strict: false,
        }),
      );

      expect(wireRequests[1]!.store).toBe(false);
      expect(wireRequests[1]).not.toHaveProperty("previous_response_id");
      expect(wireRequests[1]!.input).toEqual([
        { role: "user", content: "细读 3907 雪原" },
        expect.objectContaining({
          type: "reasoning",
          encrypted_content: "enc_sdk_resp_0",
        }),
        expect.objectContaining({
          type: "message",
          phase: "commentary",
        }),
        expect.objectContaining({
          type: "function_call",
          call_id: "call_bt_1",
          name: "baka_tsuki",
        }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_bt_1",
        }),
      ]);

      expect(turn1Events.filter((e) => e.kind === "terminal")).toHaveLength(1);
      expect(turn1Events.at(-1)).toMatchObject({
        kind: "terminal",
        status: "completed",
      });

      await collect(
        backend.start(backend.promptInput("继续谈那串脚印"), {
          session: await store.inspectSession("session"),
        }),
      );
      expect(wireRequests).toHaveLength(3);
      expect(wireRequests[2]!.input).toEqual([
        { role: "user", content: "细读 3907 雪原" },
        expect.objectContaining({
          type: "reasoning",
          encrypted_content: "enc_sdk_resp_0",
        }),
        expect.objectContaining({ type: "message", phase: "commentary" }),
        expect.objectContaining({ type: "function_call", call_id: "call_bt_1" }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_bt_1",
        }),
        expect.objectContaining({
          type: "message",
          phase: "final_answer",
        }),
        { role: "user", content: "继续谈那串脚印" },
      ]);

      const records = await store.readJournal("session");
      expect(records).toHaveLength(3); // session.created + 2 turn.committed lines!
      const resolved = resolveTurns(records);
      const anatomy = analyzeTurn(resolved[0]!, "openai");
      expect(anatomy.parts).toEqual([
        expect.objectContaining({
          kind: "reasoning",
          summaryText: expect.stringContaining("核对雪原原文"),
        }),
        expect.objectContaining({ kind: "commentary" }),
        expect.objectContaining({
          kind: "tool_exchange",
          status: "completed",
          toolName: "baka_tsuki",
          descriptor: expect.objectContaining({
            startLine: 1,
            endLine: 189,
          }),
        }),
        expect.objectContaining({
          kind: "final_answer",
          phase: "final_answer",
        }),
      ]);
      expect(anatomy.finalAnswers).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("resets sequence_number cursor on beginInteraction and resumes mid-continuation via attach across reopen", async () => {
    const partialSecondResponse = finalAnswerEvents("resp_1").slice(0, 3);
    const remainingSecondResponse = finalAnswerEvents("resp_1").slice(2);
    const { store, backend } = await setup([
      functionCallResponseEvents("resp_0"),
      partialSecondResponse,
    ]);

    await expect(
      collect(
        backend.start(backend.promptInput("Read"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toBeInstanceOf(StreamEndedWithoutTerminalError);

    const root2 = await mkdtemp(path.join(tmpdir(), "chatter-openai-attach-"));
    roots.push(root2);
    const store2 = new TestRunStore(root2);
    await store2.createSession("s2", binding);
    const resumeMock = vi.fn(async () => streamEvents(remainingSecondResponse));
    const disconnectingTransport: ResponsesTransport = {
      create: vi.fn(async () => streamEvents([])),
      resume: resumeMock,
      cancel: vi.fn(async (id) => ({ id, status: "cancelled", output: [] })),
    };
    const tools = createMockToolHost(
      vi.fn(async () => ({
        ok: true,
        start_line: 1,
        end_line: 1,
        has_more: false,
        content: "1: ok",
      })),
    );

    const config = {
      model: "gpt-6-astra",
      background: true,
      store: false,
      stream: true as const,
      tools: [],
    };
    await store2.beginTurn("s2", "t1", [{ role: "user", content: "Q" }], config);

    let r0Projection = createResponseProjection();
    let r0Items: NativeItem[] = [];
    for (const ev of functionCallResponseEvents("r0")) {
      const res = reduceResponseEvent(r0Projection, ev);
      r0Projection = res.state;
      if (res.terminal) r0Items = res.terminal.items;
    }
    const toolOut: NativeItem = {
      type: "function_call_output",
      call_id: "call_bt_1",
      output: JSON.stringify({ ok: true }),
    };
    await store2.recordToolResult("s2", "t1", 0, "call_bt_1", toolOut);
    await store2.beginInteraction(
      "s2",
      "t1",
      1,
      [...r0Items, toolOut],
      config,
    );
    expect((await store2.getMetadata("s2")).lastSequenceNumber).toBe(-1);

    let r1Projection = createResponseProjection();
    for (const ev of partialSecondResponse) {
      r1Projection = reduceResponseEvent(r1Projection, ev).state;
      await store2.checkpointTurn("s2", "t1", {
        responseId: "resp_1",
        status: "in_progress",
        interactionIndex: 1,
        sequenceNumber: r1Projection.lastSequenceNumber,
        reducedItems: partialItemsFromProjection(r1Projection),
        providerState: serializeOpenAIState(r1Projection),
      });
    }
    await store2.flushTurn("s2", "t1");
    expect((await store2.getMetadata("s2")).lastSequenceNumber).toBe(2);
    store2.close();

    const reopened2 = new TestRunStore(root2);
    const resumedBackend = new OpenAIBackend(
      reopened2,
      disconnectingTransport,
      { localToolDefinitions: TEST_TOOL_DEFS },
      () => "unused",
      tools,
    );
    const attachedEvents = await collect(
      resumedBackend.attach(await reopened2.inspectSession("s2")),
    );
    expect(resumeMock).toHaveBeenCalledWith(
      "resp_1",
      2,
      expect.any(AbortSignal),
    );
    expect(
      attachedEvents
        .filter((e) => e.kind === "assistant_text" && e.delta)
        .map((e) => (e as { delta?: string }).delta)
        .join(""),
    ).toBe("雪不会下了，澄碧的天空值得信任。");
    expect((await reopened2.getMetadata("s2")).status).toBe("completed");
  });

  it("cancels cleanly between durable tool result and continuation without launching another Response", async () => {
    const { store, backend, create, cancel } = await setup();
    const iterator = backend.start(backend.promptInput("Read"), {
      session: await store.inspectSession("session"),
    });
    while (true) {
      const next = await iterator.next();
      if (next.value?.sourceType === "local.tool.result") break;
    }

    const cancelled = await backend.cancelOrphaned(await store.inspectSession("session"));
    expect(cancelled).toMatchObject({
      kind: "terminal",
      status: "cancelled",
      sourceType: "local.abort",
    });
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "cancelled",
      outputItems: expect.arrayContaining([
        expect.objectContaining({ type: "function_call", call_id: "call_bt_1" }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_bt_1",
        }),
      ]),
    });
  });

  it("does not let a stale remote cancellation overwrite a newer interaction in the same turn", async () => {
    const { store, backend, cancel, create } = await setup([
      functionCallResponseEvents("resp_0"),
      finalAnswerEvents("resp_1"),
    ]);
    let resolveCancel!: (value: JsonObject) => void;
    cancel.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCancel = resolve;
        }),
    );

    const iterator = backend.start(backend.promptInput("Read"), {
      session: await store.inspectSession("session"),
    });
    await iterator.next();
    await iterator.next();
    const snapshotDuringResp0 = await store.inspectSession("session");
    const pendingCancel = backend.cancelOrphaned(snapshotDuringResp0);

    while (true) {
      const next = await iterator.next();
      if (next.done || next.value?.responseId === "resp_1") break;
    }

    resolveCancel({ id: "resp_0", status: "cancelled", output: [] });
    await expect(pendingCancel).rejects.toBeInstanceOf(RunInterruptedError);

    while (!(await iterator.next()).done) {
      // Drain resp_1 to completion.
    }
    expect(create).toHaveBeenCalledTimes(2);
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("preserves foreground fallback mode across multi-round local tool continuations", async () => {
    const { store, backend, requests } = await setup(
      [functionCallResponseEvents("resp_fg_0"), finalAnswerEvents("resp_fg_1")],
      { rejectBackground: true },
    );

    const events = await collect(
      backend.start(backend.promptInput("Read foreground"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(requests.map((r) => r.background)).toEqual([
      true,
      undefined,
      undefined,
    ]);
    expect(requests.every((r) => r.store === false)).toBe(true);
  });

  it("handles malformed JSON tool arguments without crashing and gives one graceful wind-down round at maxToolRounds", async () => {
    const { store, backend, create, execute } = await setup(
      [
        functionCallResponseEvents(
          "resp_bad_json",
          "call_bad",
          "fc_bad",
          "baka_tsuki",
          "{unterminated",
        ),
        functionCallResponseEvents("resp_over_budget", "call_over", "fc_over"),
        finalAnswerEvents("resp_wind_down", "基于已有证据收束。"),
      ],
      { maxToolRounds: 1 },
    );

    const events = await collect(
      backend.start(backend.promptInput("Read"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(3);
    const committed = (await store.readJournal("session")).find(
      (r) => r.kind === "turn.committed",
    )!;
    const toolResults = committed.outputItems.filter(
      (item) => item.type === "function_call_output",
    );
    expect(JSON.parse(String(toolResults[0]!.output))).toMatchObject({
      ok: false,
      error: { code: "arguments" },
    });
    expect(JSON.parse(String(toolResults[1]!.output))).toMatchObject({
      ok: false,
      error: { code: "tool_budget_exceeded" },
    });
  });

  it("terminates with local.tool_round_limit incomplete if the model keeps calling tools after budget wind-down", async () => {
    const { store, backend, create } = await setup(
      [
        functionCallResponseEvents("resp_0", "call_0"),
        functionCallResponseEvents("resp_1", "call_1"),
        functionCallResponseEvents("resp_2", "call_2"),
      ],
      { maxToolRounds: 1 },
    );

    const events = await collect(
      backend.start(backend.promptInput("Loop"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "incomplete",
      sourceType: "local.tool_round_limit",
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect((await store.getMetadata("session")).status).toBe("incomplete");
  });

  it("retries transient continuation create failures before receiving a response ID", async () => {
    const { store, backend, create } = await setup([
      functionCallResponseEvents("resp_0"),
      finalAnswerEvents("resp_1"),
    ]);
    let callCount = 0;
    create.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return streamEvents(functionCallResponseEvents("resp_0"));
      }
      if (callCount === 2) {
        throw Object.assign(new Error("503 Service Unavailable"), {
          status: 503,
        });
      }
      return streamEvents(finalAnswerEvents("resp_1"));
    });

    const events = await collect(
      backend.start(backend.promptInput("Read with retry"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(create).toHaveBeenCalledTimes(3);
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("supports Gear 1 coalesce, Gear 2 steer, Gear 3 preempt_step (closing unfinished parallel tool calls), and parallel read_only batching", async () => {
    const { store, requests, cancel } = await setup();

    // 1. Gear 1 Coalesce while thinking (0 visible chars)
    let releaseFirstStream!: () => void;
    const firstStreamBlocked = new Promise<void>((r) => {
      releaseFirstStream = r;
    });
    let reqIdx = 0;
    const customTransport: ResponsesTransport = {
      async create(req, signal) {
        requests.push(structuredClone(req));
        const current = reqIdx++;
        if (current === 0) {
          return (async function* () {
            yield {
              type: "response.created",
              sequence_number: 0,
              response: { id: "resp_coalesce_0", status: "in_progress", output: [] },
            };
            await new Promise<void>((resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
              void firstStreamBlocked.then(resolve);
            });
          })();
        }
        return streamEvents(finalAnswerEvents("resp_coalesced_1", "合并提问后的回答。"));
      },
      resume: vi.fn(async () => streamEvents([])),
      cancel,
    };

    let idSeq = 0;
    const oaBackend = new OpenAIBackend(
      store,
      customTransport,
      { localToolDefinitions: TEST_TOOL_DEFS, model: binding.model },
      () => `t-coal-${++idSeq}`,
    );

    const exec1 = oaBackend.start(oaBackend.promptInput("半句提问"), {
      session: await store.inspectSession("session"),
    });
    const ev0 = await exec1.next();
    expect(ev0.value).toMatchObject({ kind: "lifecycle" });
    expect(exec1.inspectState().canCoalesce).toBe(true);

    const coalOutcome = await exec1.interrupt({
      kind: "coalesce",
      mergedInput: oaBackend.promptInput("完整合并后的提问"),
    });
    releaseFirstStream();
    expect(coalOutcome).toMatchObject({
      kind: "coalesced",
      turnId: "t-coal-2",
    });
    expect(exec1.turnId).toBe("t-coal-2");

    const rest1 = await collect(exec1);
    expect(rest1.at(-1)).toMatchObject({ kind: "terminal", status: "completed" });
    expect(requests.at(-1)!.input).toEqual([
      { role: "user", content: "完整合并后的提问" },
    ]);

    // 2. Parallel read_only execution + Gear 3 preempt_step closing unfinished call_id while preserving completed tool + prefix!
    let tool1Done!: () => void;
    const tool1Ready = new Promise<void>((r) => {
      tool1Done = r;
    });
    let concurrentActive = 0;
    let maxConcurrentSeen = 0;

    const parallelTools = createMockToolHost(
      async (_name, args, _invId, signal) => {
        concurrentActive += 1;
        maxConcurrentSeen = Math.max(maxConcurrentSeen, concurrentActive);
        try {
          if ((args.pages as string[])?.[0] === "fast-page") {
            await new Promise((r) => setTimeout(r, 10));
            tool1Done();
            return { ok: true, start_line: 1, end_line: 50, content: "fast-ok" };
          }
          // Slow second tool waits until preempt_step aborts stepController!
          return await new Promise<JsonObject>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new Error("step-aborted")),
              { once: true },
            );
          });
        } finally {
          concurrentActive -= 1;
        }
      },
    );

    const twoCallStep: JsonObject[] = [
      {
        type: "response.created",
        sequence_number: 0,
        response: { id: "resp_par_0", status: "in_progress", output: [] },
      },
      {
        type: "response.completed",
        sequence_number: 1,
        response: {
          id: "resp_par_0",
          status: "completed",
          output: [
            {
              id: "rs_par",
              type: "reasoning",
              encrypted_content: "enc_preserved",
              summary: [],
            },
            {
              id: "fc_fast",
              type: "function_call",
              call_id: "call_fast",
              name: "baka_tsuki",
              arguments: JSON.stringify({ action: "read", pages: ["fast-page"] }),
              status: "completed",
            },
            {
              id: "fc_slow",
              type: "function_call",
              call_id: "call_slow",
              name: "baka_tsuki",
              arguments: JSON.stringify({ action: "read", pages: ["slow-page"] }),
              status: "completed",
            },
          ],
        },
      },
    ];

    const parRequests: ResponseCreateParamsStreaming[] = [];
    let parStep = 0;
    const parTransport: ResponsesTransport = {
      async create(req) {
        parRequests.push(structuredClone(req));
        return streamEvents(
          parStep++ === 0
            ? twoCallStep
            : finalAnswerEvents("resp_par_1", "保留快页并按转向收束。"),
        );
      },
      resume: vi.fn(async () => streamEvents([])),
      cancel,
    };

    const parBackend = new OpenAIBackend(
      store,
      parTransport,
      { localToolDefinitions: TEST_TOOL_DEFS, model: binding.model },
      () => `t-par-${parStep}`,
      parallelTools,
    );

    const exec2 = parBackend.start(parBackend.promptInput("并行读两章"), {
      session: await store.inspectSession("session"),
    });
    const draining = collect(exec2);
    await tool1Ready;
    expect(maxConcurrentSeen).toBe(2);

    const preemptRes = await exec2.interrupt({
      kind: "preempt_step",
      steerItems: parBackend.promptInput("慢页不用等了，直接看快页作答"),
    });
    expect(preemptRes).toEqual({ kind: "preempted_step", interactionIndex: 0 });

    const evs2 = await draining;
    expect(evs2.at(-1)).toMatchObject({ kind: "terminal", status: "completed" });
    expect(parRequests).toHaveLength(2);
    const continuationInput = parRequests[1]!.input as NativeItem[];
    expect(continuationInput).toContainEqual(
      expect.objectContaining({
        type: "reasoning",
        encrypted_content: "enc_preserved",
      }),
    );
    expect(continuationInput).toContainEqual(
      expect.objectContaining({
        type: "function_call_output",
        call_id: "call_fast",
        output: expect.stringContaining("fast-ok"),
      }),
    );
    expect(continuationInput).toContainEqual(
      expect.objectContaining({
        type: "function_call_output",
        call_id: "call_slow",
        output: expect.stringContaining('"code":"preempted"'),
      }),
    );
    expect(continuationInput.at(-1)).toEqual({
      role: "user",
      content: "<steer_update>\n慢页不用等了，直接看快页作答\n</steer_update>",
    });
  });
});
