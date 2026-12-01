import { createServer } from "node:http";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  analyzeTurn,
  composeLocalToolHost,
  InterruptOutcome,
  InterruptRequest,
  makeTurnChannelController,
  resolveTurns,
  runScopedCellBurst,
  runTurnChannel,
  SuspendReason,
  ToolOutcome,
  TurnChannelMode,
  type JsonObject,
  type LocalToolDefinition,
  type LocalToolHost,
  type NativeItem,
} from "@mas-chat/protocol";
import {
  MemoryTurnJournal,
  resumeAdapterTurn,
  runAdapterTurn,
} from "../test/memory-journal.js";
import { OpenAIProviderAdapter } from "./backend.js";
import { StreamEndedWithoutTerminalError } from "./errors.js";
import { createOpenAIProviderAdapter } from "./factory.js";
import {
  createResponseProjection,
  partialItemsFromProjection,
  reduceResponseEvent,
  serializeOpenAIState,
} from "./reducer.js";
import type { ResponsesTransport } from "./transport.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const binding = {
  provider: "openai",
  api: "responses",
  model: "gpt-6-astra",
} as const;

async function* streamEvents(events: JsonObject[]) {
  yield* structuredClone(events);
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

function setup(
  sequence: JsonObject[][] = [
    functionCallResponseEvents("resp_0"),
    finalAnswerEvents("resp_1"),
  ],
  options: { maxToolRounds?: number; rejectBackground?: boolean } = {},
) {
  const journal = new MemoryTurnJournal();
  journal.createThread("thread", binding);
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
  const adapter = new OpenAIProviderAdapter(transport, {
    backgroundFallback: "on_unsupported",
    localToolDefinitions: TEST_TOOL_DEFS,
    maxToolRounds: options.maxToolRounds ?? 6,
    model: binding.model,
  });
  return {
    journal,
    adapter,
    transport,
    requests,
    create,
    resume,
    cancel,
    execute,
    tools,
  };
}

describe("OpenAI Responses local tool continuations & suspension", () => {
  it("executes the complete multi-response function-calling protocol through the official OpenAI SDK over local HTTP SSE and replays full native history on turn 2", async () => {
    const { journal, tools, execute } = setup();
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
      const adapter = createOpenAIProviderAdapter({
        apiKey: "fixture-openai-key",
        baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        model: binding.model,
      });

      const { events: turn1Events } = await runAdapterTurn({
        threadId: "thread",
        turnId: "turn-1",
        adapter,
        journal,
        toolHost: tools,
        inputItems: adapter.promptInput("细读 3907 雪原"),
      });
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
      expect(turn1Events.at(-1)).toMatchObject({
        kind: "terminal",
        status: "completed",
      });

      await runAdapterTurn({
        threadId: "thread",
        turnId: "turn-2",
        adapter,
        journal,
        toolHost: tools,
        inputItems: adapter.promptInput("继续谈那串脚印"),
      });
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

      const records = journal.readJournal("thread");
      expect(records).toHaveLength(3);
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

  it("resets sequence_number cursor on beginInteraction and resumes mid-continuation across reopen", async () => {
    const partialSecondResponse = finalAnswerEvents("resp_1").slice(0, 3);
    const remainingSecondResponse = finalAnswerEvents("resp_1").slice(2);
    const { journal, adapter, tools } = setup([
      functionCallResponseEvents("resp_0"),
      partialSecondResponse,
    ]);

    await expect(
      runAdapterTurn({
        threadId: "thread",
        turnId: "turn-1",
        adapter,
        journal,
        toolHost: tools,
        inputItems: adapter.promptInput("Read"),
      }),
    ).rejects.toBeInstanceOf(StreamEndedWithoutTerminalError);

    const journal2 = new MemoryTurnJournal();
    journal2.createThread("s2", binding);
    const resumeMock = vi.fn(async () => streamEvents(remainingSecondResponse));
    const disconnectingTransport: ResponsesTransport = {
      create: vi.fn(async () => streamEvents([])),
      resume: resumeMock,
      cancel: vi.fn(async (id) => ({ id, status: "cancelled", output: [] })),
    };

    const config = {
      model: "gpt-6-astra",
      background: true,
      store: false,
      stream: true as const,
      tools: [],
    };
    await journal2.beginTurn(
      "s2",
      "t1",
      [{ role: "user", content: "Q" }],
      config,
    );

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
    await journal2.recordToolResult("s2", "t1", 0, "call_bt_1", toolOut);
    await journal2.beginInteraction(
      "s2",
      "t1",
      1,
      [...r0Items, toolOut],
      config,
    );
    expect((await journal2.getMetadata("s2")).lastSequenceNumber).toBe(-1);

    let r1Projection = createResponseProjection();
    for (const ev of partialSecondResponse) {
      r1Projection = reduceResponseEvent(r1Projection, ev).state;
      await journal2.checkpointTurn("s2", "t1", {
        responseId: "resp_1",
        status: "in_progress",
        interactionIndex: 1,
        sequenceNumber: r1Projection.lastSequenceNumber,
        reducedItems: partialItemsFromProjection(r1Projection),
        providerState: serializeOpenAIState(r1Projection),
      });
    }
    await journal2.flushTurn("s2", "t1");
    expect((await journal2.getMetadata("s2")).lastSequenceNumber).toBe(2);

    const resumedAdapter = new OpenAIProviderAdapter(disconnectingTransport, {
      localToolDefinitions: TEST_TOOL_DEFS,
    });
    const { events: attachedEvents } = await resumeAdapterTurn({
      threadId: "s2",
      adapter: resumedAdapter,
      journal: journal2,
      toolHost: tools,
    });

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
    expect((await journal2.getMetadata("s2")).status).toBe("completed");
  });

  it("preserves foreground fallback mode across multi-round local tool continuations", async () => {
    const { journal, adapter, tools, requests } = setup(
      [functionCallResponseEvents("resp_fg_0"), finalAnswerEvents("resp_fg_1")],
      { rejectBackground: true },
    );

    const { events } = await runAdapterTurn({
      threadId: "thread",
      turnId: "t-bg",
      nextTurnId: () => "t-fg",
      adapter,
      journal,
      toolHost: tools,
      inputItems: adapter.promptInput("Read foreground"),
    });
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
    const { journal, adapter, tools, create, execute } = setup(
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

    const { events } = await runAdapterTurn({
      threadId: "thread",
      turnId: "turn-1",
      adapter,
      journal,
      toolHost: tools,
      maxToolRounds: 1,
      inputItems: adapter.promptInput("Read"),
    });
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(3);
    const committed = journal
      .readJournal("thread")
      .find((r) => r.kind === "turn.committed")!;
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
    const { journal, adapter, tools, create } = setup(
      [
        functionCallResponseEvents("resp_0", "call_0"),
        functionCallResponseEvents("resp_1", "call_1"),
        functionCallResponseEvents("resp_2", "call_2"),
      ],
      { maxToolRounds: 1 },
    );

    const { events } = await runAdapterTurn({
      threadId: "thread",
      turnId: "turn-loop",
      adapter,
      journal,
      toolHost: tools,
      maxToolRounds: 1,
      inputItems: adapter.promptInput("Loop"),
    });
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "incomplete",
      sourceType: "local.tool_round_limit",
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect((await journal.getMetadata("thread")).status).toBe("incomplete");
  });

  it("retries transient continuation create failures before receiving a response ID under virtual TestClock", async () => {
    const { journal, adapter, tools, create } = setup();
    let callCount = 0;
    const hitRetry = Deferred.makeUnsafe<void>();
    create.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return streamEvents(functionCallResponseEvents("resp_0"));
      }
      if (callCount === 2) {
        Deferred.doneUnsafe(hitRetry, Exit.void);
        throw Object.assign(new Error("503 Service Unavailable"), {
          status: 503,
        });
      }
      return streamEvents(finalAnswerEvents("resp_1"));
    });

    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.scoped(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkScoped(
              runTurnChannel({
                threadId: "thread",
                adapter,
                journal,
                mode: TurnChannelMode.Start({
                  turnId: "turn-retry",
                  turns: [],
                  toolHost: tools,
                  inputItems: adapter.promptInput("Read with retry"),
                }),
              }),
            );
            yield* Deferred.await(hitRetry);
            yield* TestClock.adjust("2 seconds");
            return yield* Fiber.join(fiber);
          }),
        ),
        TestClock.layer(),
      ),
    );

    expect(create).toHaveBeenCalledTimes(3);
    expect(outcome.status).toBe("completed");
    expect((await journal.getMetadata("thread")).status).toBe("completed");
  });

  it("suspends algebraically on ToolOutcome.Deferred (preserving encrypted_content) and resumes via resolvedCall", async () => {
    const { journal, adapter, requests } = setup([
      functionCallResponseEvents(
        "resp_ask",
        "call_ask_1",
        "fc_ask_1",
        "ask_parent",
        JSON.stringify({ question: "Need user scope decision" }),
      ),
      finalAnswerEvents("resp_after_ask", "收到父线程答复后完成。"),
    ]);

    const askTools = composeLocalToolHost([
      {
        name: "ask-pack",
        definitions: [
          {
            name: "ask_parent",
            capability: "suspend_gate",
            mutability: "state_mutating",
            description: "Ask parent",
            parameters: { type: "object", properties: {} },
          },
        ],
        execute: async () =>
          ToolOutcome.Deferred({
            reason: SuspendReason.AskingParent({
              question: "Need user scope decision",
            }),
            deadlineMs: 60_000,
          }),
      },
    ]);

    const burst1 = await Effect.runPromise(
      runScopedCellBurst(
        runTurnChannel({
          threadId: "thread",
          adapter,
          journal,
          mode: TurnChannelMode.Start({
            turnId: "turn-suspend",
            turns: [],
            toolHost: askTools,
            inputItems: adapter.promptInput("Review ambiguous chapter"),
          }),
        }),
      ),
    );

    expect(burst1._tag).toBe("Suspended");
    if (burst1._tag === "Suspended") {
      expect(burst1.callId).toBe("call_ask_1");
    }
    const suspendedSnap = journal.inspectFlushedSession("thread");
    expect(suspendedSnap.inflight?.pendingDeferredCall?.callId).toBe(
      "call_ask_1",
    );

    // Resume from cold inflight.json with ResolveCall payload!
    const { result: resumedRes } = await resumeAdapterTurn({
      threadId: "thread",
      adapter,
      journal,
      session: suspendedSnap,
      toolHost: askTools,
      resolvedCall: {
        callId: "call_ask_1",
        output: { ok: true, answer: "Focus only on Part 1" },
      },
    });
    expect(resumedRes.status).toBe("completed");
    expect(requests).toHaveLength(2);
    const continuationInput = requests[1]!.input as NativeItem[];
    expect(continuationInput).toContainEqual(
      expect.objectContaining({
        type: "reasoning",
        encrypted_content: "enc_resp_ask",
      }),
    );
    expect(continuationInput).toContainEqual(
      expect.objectContaining({
        type: "function_call_output",
        call_id: "call_ask_1",
        output: expect.stringContaining("Focus only on Part 1"),
      }),
    );
  });

  it("supports Gear 1 coalesce, Gear 3 preempt_step (closing unfinished parallel read_only calls), and <steer_update>", async () => {
    const journal = new MemoryTurnJournal();
    journal.createThread("thread", binding);

    // 1. Gear 1 Coalesce while thinking (0 visible chars)
    const sawCreated = Deferred.makeUnsafe<void>();
    const coalRequests: ResponseCreateParamsStreaming[] = [];
    let reqIdx = 0;
    const coalTransport: ResponsesTransport = {
      async create(req, signal) {
        coalRequests.push(structuredClone(req));
        if (reqIdx++ === 0) {
          return (async function* () {
            yield {
              type: "response.created",
              sequence_number: 0,
              response: {
                id: "resp_coalesce_0",
                status: "in_progress",
                output: [],
              },
            };
            Deferred.doneUnsafe(sawCreated, Exit.void);
            await new Promise<void>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              );
            });
          })();
        }
        return streamEvents(
          finalAnswerEvents("resp_coalesced_1", "合并提问后的回答。"),
        );
      },
      resume: vi.fn(async () => streamEvents([])),
      cancel: vi.fn(async (id) => ({ id, status: "cancelled", output: [] })),
    };

    const coalAdapter = new OpenAIProviderAdapter(coalTransport, {
      localToolDefinitions: TEST_TOOL_DEFS,
      model: binding.model,
    });
    const coalCtrl = makeTurnChannelController();

    const coalResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runTurnChannel({
              threadId: "thread",
              adapter: coalAdapter,
              journal,
              controller: coalCtrl,
              mode: TurnChannelMode.Start({
                turnId: "t-coal-1",
                nextTurnId: () => "t-coal-2",
                turns: [],
                inputItems: coalAdapter.promptInput("半句提问"),
              }),
            }),
          );
          yield* Deferred.await(sawCreated);
          expect(coalCtrl.inspect().canCoalesce).toBe(true);
          const coalOut = yield* coalCtrl.interrupt(
            InterruptRequest.Coalesce({
              mergedInput: coalAdapter.promptInput("完整合并后的提问"),
            }),
          );
          const turnOut = yield* Fiber.join(fiber);
          return { coalOut, turnOut };
        }),
      ),
    );

    expect(coalResult.coalOut).toMatchObject({
      _tag: "Coalesced",
      turnId: "t-coal-2",
    });
    expect(coalResult.turnOut.turnId).toBe("t-coal-2");
    expect(coalResult.turnOut.status).toBe("completed");
    expect(coalRequests.at(-1)!.input).toEqual([
      { role: "user", content: "完整合并后的提问" },
    ]);

    // 2. Parallel read_only execution + Gear 3 preempt_step closing unfinished call_id while preserving encrypted_content!
    const bothEntered = Deferred.makeUnsafe<void>();
    const fastDone = Deferred.makeUnsafe<void>();
    let concurrentActive = 0;
    let maxConcurrentSeen = 0;

    const parallelTools = createMockToolHost(
      async (_name, args, _invId, signal) => {
        concurrentActive += 1;
        maxConcurrentSeen = Math.max(maxConcurrentSeen, concurrentActive);
        if (maxConcurrentSeen === 2) {
          Deferred.doneUnsafe(bothEntered, Exit.void);
        }
        try {
          if ((args.pages as string[])?.[0] === "fast-page") {
            await Effect.runPromise(Deferred.await(bothEntered));
            Deferred.doneUnsafe(fastDone, Exit.void);
            return { ok: true, start_line: 1, end_line: 50, content: "fast-ok" };
          }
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
              arguments: JSON.stringify({
                action: "read",
                pages: ["fast-page"],
              }),
              status: "completed",
            },
            {
              id: "fc_slow",
              type: "function_call",
              call_id: "call_slow",
              name: "baka_tsuki",
              arguments: JSON.stringify({
                action: "read",
                pages: ["slow-page"],
              }),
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
      cancel: vi.fn(async (id) => ({ id, status: "cancelled", output: [] })),
    };

    const parAdapter = new OpenAIProviderAdapter(parTransport, {
      localToolDefinitions: TEST_TOOL_DEFS,
      model: binding.model,
    });
    const parCtrl = makeTurnChannelController();
    const journalPar = new MemoryTurnJournal();
    journalPar.createThread("par-thread", binding);

    const parOut = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runTurnChannel({
              threadId: "par-thread",
              adapter: parAdapter,
              journal: journalPar,
              controller: parCtrl,
              mode: TurnChannelMode.Start({
                turnId: "t-par-1",
                turns: [],
                toolHost: parallelTools,
                inputItems: parAdapter.promptInput("并行读两章"),
              }),
            }),
          );
          yield* Deferred.await(fastDone);
          // Let fast tool's recordToolResult settle
          yield* Effect.promise(() => Promise.resolve());
          const preemptOut = yield* parCtrl.interrupt(
            InterruptRequest.PreemptStep({
              steerItems: parAdapter.promptInput(
                "慢页不用等了，直接看快页作答",
              ),
            }),
          );
          const turnRes = yield* Fiber.join(fiber);
          return { preemptOut, turnRes };
        }),
      ),
    );

    expect(maxConcurrentSeen).toBe(2);
    expect(parOut.preemptOut).toEqual(
      InterruptOutcome.PreemptedStep({ interactionIndex: 0 }),
    );
    expect(parOut.turnRes.status).toBe("completed");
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
