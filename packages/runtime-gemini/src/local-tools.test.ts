import { createServer } from "node:http";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildFoldedHistoryFromTurns,
  composeLocalToolHost,
  InterruptOutcome,
  InterruptRequest,
  makeTurnChannelController,
  resolveTurns,
  RunInterruptedError,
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
  resumeGeminiAdapterTurn,
  runGeminiAdapterTurn,
} from "../test/memory-journal.js";
import { GeminiProviderAdapter } from "./backend.js";
import { createGeminiProviderAdapter } from "./factory.js";
import { GeminiAssembler } from "./reducer.js";
import type { buildGeminiRequest } from "./request.js";
import type { GeminiTransport } from "./transport.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const binding = {
  provider: "gemini",
  api: "interactions",
  model: "gemini-4-argon",
} as const;

const stream = async function* (events: JsonObject[]) {
  yield* structuredClone(events);
};

function callEvents(
  id: string,
  name = "read_web",
  arguments_: JsonObject = { urls: ["https://example.com/"] },
): JsonObject[] {
  return [
    {
      event_type: "interaction.created",
      event_id: "created",
      interaction: { id, status: "in_progress" },
    },
    {
      event_type: "step.start",
      event_id: "start",
      index: 0,
      step: {
        type: "function_call",
        id: "call-1",
        name,
        signature: `signature-${id}`,
      },
    },
    {
      event_type: "step.delta",
      event_id: "args-1",
      index: 0,
      delta: {
        type: "arguments_delta",
        arguments: JSON.stringify(arguments_).slice(0, 8),
      },
    },
    {
      event_type: "step.delta",
      event_id: "args-2",
      index: 0,
      delta: {
        type: "arguments_delta",
        arguments: JSON.stringify(arguments_).slice(8),
      },
    },
    { event_type: "step.stop", event_id: "stop", index: 0 },
    {
      event_type: "interaction.completed",
      event_id: "boundary",
      interaction: { id, status: "requires_action" },
    },
  ];
}

const finalStep: NativeItem = {
  type: "model_output",
  content: [{ type: "text", text: "Read row 797." }],
  signature: "answer-signature",
};

function finalEvents(id: string): JsonObject[] {
  return [
    {
      event_type: "interaction.created",
      event_id: "created",
      interaction: { id, status: "in_progress" },
    },
    {
      event_type: "step.start",
      event_id: "start",
      index: 0,
      step: { type: "model_output" },
    },
    {
      event_type: "step.delta",
      event_id: "text",
      index: 0,
      delta: { type: "text", text: "Read row 797." },
    },
    { event_type: "step.stop", event_id: "stop", index: 0 },
    {
      event_type: "interaction.completed",
      event_id: "boundary",
      interaction: { id, status: "completed", steps: [finalStep] },
    },
  ];
}

const TEST_GEMINI_TOOL_DEFS: readonly LocalToolDefinition[] = [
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

function createMockGeminiToolHost(
  execute: (
    name: string,
    args: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
  ) => Promise<JsonObject>,
): LocalToolHost {
  return composeLocalToolHost([
    {
      name: "mock-gemini-tools",
      definitions: TEST_GEMINI_TOOL_DEFS,
      execute: (name, args, ctx, signal) =>
        execute(name, args, ctx.invocationId, signal),
    },
  ]);
}

function setup(
  sequence: JsonObject[][] = [callEvents("task-0"), finalEvents("task-1")],
  maxToolRounds = 10,
) {
  const journal = new MemoryTurnJournal();
  journal.createThread("thread", binding);
  let index = 0;
  const create = vi.fn(
    async (_request: ReturnType<typeof buildGeminiRequest>) =>
      stream(sequence[index++]!),
  );
  const transport: GeminiTransport = {
    create,
    retrieve: vi.fn(async (): Promise<JsonObject> => {
      throw Object.assign(new Error("offline"), { status: 403 });
    }),
    resume: vi.fn(async () => stream([])),
    cancel: vi.fn(async () => ({
      id: `task-${index - 1}`,
      status: "cancelled",
    })),
  };
  const execute = vi.fn(
    async (): Promise<JsonObject> => ({
      ok: true,
      document: { document_id: "d".repeat(64), numbered_row_count: 797 },
    }),
  );
  const tools = createMockGeminiToolHost(execute);
  const adapter = new GeminiProviderAdapter(transport, {
    localToolDefinitions: TEST_GEMINI_TOOL_DEFS,
    maxToolRounds,
    model: binding.model,
    reconnectDelayMs: 5,
  });
  return { journal, adapter, transport, create, execute, tools };
}

describe("Gemini local tool continuations & suspension", () => {
  it("executes the complete continuation protocol through the official SDK against local HTTP SSE", async () => {
    const { journal, tools, execute } = setup();
    const requests: JsonObject[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const evs =
        requests.length === 1
          ? callEvents("sdk-task-0")
          : finalEvents("sdk-task-1");
      response.end(
        evs
          .map(
            (event) =>
              `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(""),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const adapter = createGeminiProviderAdapter({
        apiKey: "fixture-key",
        baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        model: binding.model,
      });
      await runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn-1",
        adapter,
        journal,
        toolHost: tools,
        inputItems: adapter.promptInput("Read"),
      });
      expect(requests).toHaveLength(2);
      expect(requests[0]!.generation_config).not.toHaveProperty(
        "max_output_tokens",
      );
      expect(requests[0]!.tools).toContainEqual(
        expect.objectContaining({ type: "function", name: "read_web" }),
      );
      expect(requests[1]!.input).toContainEqual(
        expect.objectContaining({ type: "function_result", call_id: "call-1" }),
      );
      expect(requests[1]).not.toHaveProperty("previous_interaction_id");
      expect(execute).toHaveBeenCalledTimes(1);
      expect((await journal.getMetadata("thread")).status).toBe("completed");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("gives one wind-down continuation when hitting tool budget, terminates incomplete if the model keeps calling tools, and trips IdenticalCallTracker on 4 identical calls", async () => {
    const s1 = setup([
      ...Array.from({ length: 11 }, (_, i) =>
        callEvents(`task-${i}`, "read_web", {
          urls: [`https://example.com/page-${i}`],
        }),
      ),
      finalEvents("task-11"),
    ]);
    const { events: evs1 } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn-1",
      adapter: s1.adapter,
      journal: s1.journal,
      toolHost: s1.tools,
      inputItems: s1.adapter.promptInput("Read"),
    });
    expect(evs1.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(s1.create).toHaveBeenCalledTimes(12);
    expect(s1.execute).toHaveBeenCalledTimes(10);
    expect(s1.create.mock.calls[11]![0].input).toContainEqual(
      expect.objectContaining({
        type: "function_result",
        is_error: true,
        result: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "tool_budget_exceeded" }),
        }),
      }),
    );

    const s2 = setup(
      Array.from({ length: 12 }, (_, i) =>
        callEvents(`task-${i}`, "read_web", {
          urls: [`https://example.com/loop-${i}`],
        }),
      ),
    );
    const { events: evs2 } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn-loop",
      adapter: s2.adapter,
      journal: s2.journal,
      toolHost: s2.tools,
      inputItems: s2.adapter.promptInput("Read"),
    });
    expect(evs2.at(-1)).toMatchObject({
      kind: "terminal",
      status: "incomplete",
      sourceType: "local.tool_round_limit",
    });

    // IdenticalCallTracker trips at streak 3 (warning) and terminates at streak 4!
    const sLoop = setup(
      Array.from({ length: 5 }, (_, i) =>
        callEvents(`ident-${i}`, "read_web", {
          urls: ["https://example.com/same"],
        }),
      ),
    );
    const { events: evsLoop } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn-ident-loop",
      adapter: sLoop.adapter,
      journal: sLoop.journal,
      toolHost: sLoop.tools,
      inputItems: sLoop.adapter.promptInput("Loop identical"),
    });
    expect(evsLoop.at(-1)).toMatchObject({
      kind: "terminal",
      status: "incomplete",
      sourceType: "local.identical_tool_call_loop",
    });
  });

  it("runs multiple interactions in one turn, preserves native signatures/results, and seals 1 turn.committed record", async () => {
    const { journal, adapter, tools, create, execute } = setup([
      callEvents("task-0"),
      callEvents("task-1", "baka_tsuki", {
        action: "read",
        pages: ["White Album 2/Script/3908"],
        start_line: 797,
      }),
      finalEvents("task-2"),
    ]);
    const { events: output } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn-multi",
      adapter,
      journal,
      toolHost: tools,
      inputItems: adapter.promptInput("Read the complete page"),
      onEvent: (event) => {
        if (event.kind === "terminal") {
          expect(journal.readJournal("thread").at(-1)?.kind).toBe(
            "turn.committed",
          );
        }
      },
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(output.filter((event) => event.kind === "terminal")).toHaveLength(1);
    const records = journal.readJournal("thread");
    expect(records).toHaveLength(2);
    const final = records.find((record) => record.kind === "turn.committed")!;
    expect(final).toMatchObject({
      status: "completed",
      outputItems: [
        { type: "function_call", signature: "signature-task-0" },
        { type: "function_result", call_id: "call-1" },
        { type: "function_call", signature: "signature-task-1" },
        { type: "function_result", call_id: "call-1" },
        finalStep,
      ],
    });
    expect(
      buildFoldedHistoryFromTurns(
        resolveTurns(records),
        "gemini",
        undefined,
        null,
      ).history,
    ).toEqual([
      ...adapter.promptInput("Read the complete page"),
      ...final.outputItems,
    ]);
  });

  it("keeps cursors and duplicate IDs scoped to the current interaction after disconnect", async () => {
    const final = finalEvents("task-1");
    const { journal, adapter, transport, execute, create, tools } = setup([
      callEvents("task-0"),
      final.slice(0, 3),
    ]);
    await expect(
      runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn",
        adapter,
        journal,
        toolHost: tools,
        inputItems: adapter.promptInput("Read"),
      }),
    ).rejects.toBeInstanceOf(RunInterruptedError);

    vi.mocked(transport.retrieve).mockResolvedValue({
      id: "task-1",
      status: "in_progress",
    });
    vi.mocked(transport.resume).mockImplementation(async () =>
      stream(final.slice(2)),
    );
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const { events } = await resumeGeminiAdapterTurn({
      threadId: "thread",
      adapter,
      journal,
      toolHost: tools,
    });
    expect(transport.resume).toHaveBeenCalledWith(
      "task-1",
      "text",
      expect.any(AbortSignal),
    );
    expect(events.some((event) => event.kind === "assistant_text")).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(accept.mock.calls.map(([event]) => event)).toEqual(final.slice(2));
    expect(journal.readJournal("thread").at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "completed",
      outputItems: [
        { type: "function_call" },
        { type: "function_result" },
        finalStep,
      ],
    });
  });

  it("retries transient continuation create failure under TestClock and marks turn failed cleanly when exhausted", async () => {
    // 1. Succeeds on retry
    const s1 = setup();
    const hitSocketErr = Deferred.makeUnsafe<void>();
    s1.create
      .mockImplementationOnce(async () => stream(callEvents("task-0")))
      .mockImplementationOnce(async () => {
        Deferred.doneUnsafe(hitSocketErr, Exit.void);
        throw Object.assign(new TypeError("fetch failed"), {
          cause: { code: "UND_ERR_SOCKET", syscall: "read" },
        });
      })
      .mockImplementationOnce(async () => stream(finalEvents("task-1")));

    const retryOut = await Effect.runPromise(
      Effect.provide(
        Effect.scoped(
          Effect.gen(function* () {
            const f = yield* Effect.forkScoped(
              runTurnChannel({
                threadId: "thread",
                adapter: s1.adapter,
                journal: s1.journal,
                mode: TurnChannelMode.Start({
                  turnId: "turn-retry",
                  turns: [],
                  toolHost: s1.tools,
                  inputItems: s1.adapter.promptInput("Read"),
                }),
              }),
            );
            yield* Deferred.await(hitSocketErr);
            yield* TestClock.adjust("2 seconds");
            return yield* Fiber.join(f);
          }),
        ),
        TestClock.layer(),
      ),
    );
    expect(retryOut.status).toBe("completed");
    expect(s1.execute).toHaveBeenCalledTimes(1);
    expect(s1.create).toHaveBeenCalledTimes(3);

    // 2. Exhausts retries -> seals failed cleanly without wedging thread!
    const s2 = setup();
    let createCalls = 0;
    const hitRetry1 = Deferred.makeUnsafe<void>();
    const hitRetry2 = Deferred.makeUnsafe<void>();
    s2.create.mockImplementation(async () => {
      createCalls += 1;
      if (createCalls === 1) return stream(callEvents("task-0"));
      if (createCalls === 2) Deferred.doneUnsafe(hitRetry1, Exit.void);
      if (createCalls === 3) Deferred.doneUnsafe(hitRetry2, Exit.void);
      throw new Error("connection reset");
    });

    await expect(
      Effect.runPromise(
        Effect.provide(
          Effect.scoped(
            Effect.gen(function* () {
              const f = yield* Effect.forkScoped(
                runTurnChannel({
                  threadId: "thread",
                  adapter: s2.adapter,
                  journal: s2.journal,
                  mode: TurnChannelMode.Start({
                    turnId: "turn-exhaust",
                    turns: [],
                    toolHost: s2.tools,
                    inputItems: s2.adapter.promptInput("Read"),
                  }),
                }),
              );
              yield* Deferred.await(hitRetry1);
              yield* TestClock.adjust("2 seconds");
              yield* Deferred.await(hitRetry2);
              yield* TestClock.adjust("4 seconds");
              return yield* Fiber.join(f);
            }),
          ),
          TestClock.layer(),
        ),
      ),
    ).rejects.toThrow("Gemini connection failed");

    expect(s2.create).toHaveBeenCalledTimes(4);
    expect((await s2.journal.getMetadata("thread")).status).toBe("failed");
    expect((await s2.journal.getMetadata("thread")).activeTurnId).toBeUndefined();
  });

  it("suspends algebraically on ToolOutcome.Deferred (preserving ThoughtStep.signature) and resumes via resolvedCall", async () => {
    const askStep: JsonObject[] = [
      {
        event_type: "interaction.created",
        event_id: "c0",
        interaction: { id: "g-ask-0", status: "in_progress" },
      },
      {
        event_type: "step.start",
        event_id: "s0",
        index: 0,
        step: {
          type: "thought",
          signature: "sig-before-suspend",
          summary: [{ type: "text", text: "Need parent decision" }],
        },
      },
      { event_type: "step.stop", event_id: "st0", index: 0 },
      {
        event_type: "step.start",
        event_id: "s1",
        index: 1,
        step: {
          type: "function_call",
          id: "gcall-ask",
          name: "ask_parent",
          arguments: { question: "Which edition?" },
          signature: "sig-ask-call",
        },
      },
      { event_type: "step.stop", event_id: "st1", index: 1 },
      {
        event_type: "interaction.completed",
        event_id: "b0",
        interaction: { id: "g-ask-0", status: "requires_action" },
      },
    ];

    const capturedRequests: ReturnType<typeof buildGeminiRequest>[] = [];
    let callIdx = 0;
    const transport: GeminiTransport = {
      async create(req) {
        capturedRequests.push(structuredClone(req));
        return stream(
          callIdx++ === 0 ? askStep : finalEvents("g-ask-1"),
        );
      },
      retrieve: vi.fn(async () => ({ id: "g-ask-0", status: "in_progress" })),
      resume: vi.fn(async () => stream([])),
      cancel: vi.fn(async () => ({ id: "g-ask-0", status: "cancelled" })),
    };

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
            reason: SuspendReason.AskingParent({ question: "Which edition?" }),
          }),
      },
    ]);

    const journal = new MemoryTurnJournal();
    journal.createThread("thread", binding);
    const adapter = new GeminiProviderAdapter(transport, {
      reconnectDelayMs: 5,
    });

    const burst = await Effect.runPromise(
      runScopedCellBurst(
        runTurnChannel({
          threadId: "thread",
          adapter,
          journal,
          mode: TurnChannelMode.Start({
            turnId: "turn-ask",
            turns: [],
            toolHost: askTools,
            inputItems: adapter.promptInput("Compare editions"),
          }),
        }),
      ),
    );
    expect(burst._tag).toBe("Suspended");
    if (burst._tag === "Suspended") {
      expect(burst.callId).toBe("gcall-ask");
    }

    const { result } = await resumeGeminiAdapterTurn({
      threadId: "thread",
      adapter,
      journal,
      toolHost: askTools,
      resolvedCall: {
        callId: "gcall-ask",
        output: { ok: true, answer: "PS3 Extended Edition" },
      },
    });
    expect(result.status).toBe("completed");
    expect(capturedRequests).toHaveLength(2);
    const contInput = capturedRequests[1]!.input as unknown as NativeItem[];
    expect(contInput).toContainEqual(
      expect.objectContaining({
        type: "thought",
        signature: "sig-before-suspend",
      }),
    );
    expect(contInput).toContainEqual(
      expect.objectContaining({
        type: "function_result",
        call_id: "gcall-ask",
        result: expect.objectContaining({ answer: "PS3 Extended Edition" }),
      }),
    );
  });

  it("supports surgical Gear 3 preempt_step preserving ThoughtStep.signature, parallel read_only execution, and Gear 1 coalesce", async () => {
    const bothRunning = Deferred.makeUnsafe<void>();
    const fastDone = Deferred.makeUnsafe<void>();
    let activeCount = 0;
    let peakCount = 0;

    const parallelTools = createMockGeminiToolHost(
      async (_name, args, _id, signal) => {
        activeCount += 1;
        peakCount = Math.max(peakCount, activeCount);
        if (peakCount === 2) {
          Deferred.doneUnsafe(bothRunning, Exit.void);
        }
        try {
          if (args.target === "fast") {
            await Effect.runPromise(Deferred.await(bothRunning));
            Deferred.doneUnsafe(fastDone, Exit.void);
            return { ok: true, content: "fast-gemini-result" };
          }
          return await new Promise<JsonObject>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new Error("preempted")),
              { once: true },
            );
          });
        } finally {
          activeCount -= 1;
        }
      },
    );

    const twoCallsStep: JsonObject[] = [
      {
        event_type: "interaction.created",
        event_id: "c0",
        interaction: { id: "g-task-0", status: "in_progress" },
      },
      {
        event_type: "step.start",
        event_id: "s0",
        index: 0,
        step: {
          type: "thought",
          signature: "sig-thought-0",
          summary: [{ type: "text", text: "Planning parallel reads" }],
        },
      },
      { event_type: "step.stop", event_id: "st0", index: 0 },
      {
        event_type: "step.start",
        event_id: "s1",
        index: 1,
        step: {
          type: "function_call",
          id: "gcall-fast",
          name: "read_web",
          arguments: { target: "fast" },
          signature: "sig-call-fast",
        },
      },
      { event_type: "step.stop", event_id: "st1", index: 1 },
      {
        event_type: "step.start",
        event_id: "s2",
        index: 2,
        step: {
          type: "function_call",
          id: "gcall-slow",
          name: "read_web",
          arguments: { target: "slow" },
          signature: "sig-call-slow",
        },
      },
      { event_type: "step.stop", event_id: "st2", index: 2 },
      {
        event_type: "interaction.completed",
        event_id: "b0",
        interaction: { id: "g-task-0", status: "requires_action" },
      },
    ];

    const capturedRequests: ReturnType<typeof buildGeminiRequest>[] = [];
    let turnCallIdx = 0;
    const customTransport: GeminiTransport = {
      async create(req) {
        capturedRequests.push(structuredClone(req));
        return stream(
          turnCallIdx++ === 0 ? twoCallsStep : finalEvents("g-task-1"),
        );
      },
      retrieve: vi.fn(async () => ({ id: "g-task-0", status: "cancelled" })),
      resume: vi.fn(async () => stream([])),
      cancel: vi.fn(async () => ({ id: "g-task-0", status: "cancelled" })),
    };

    const journal = new MemoryTurnJournal();
    journal.createThread("thread", binding);
    const gmAdapter = new GeminiProviderAdapter(customTransport, {
      localToolDefinitions: TEST_GEMINI_TOOL_DEFS,
      model: binding.model,
      reconnectDelayMs: 5,
    });
    const ctrl = makeTurnChannelController();

    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const f = yield* Effect.forkScoped(
            runTurnChannel({
              threadId: "thread",
              adapter: gmAdapter,
              journal,
              controller: ctrl,
              mode: TurnChannelMode.Start({
                turnId: "gm-preempt-turn",
                turns: [],
                toolHost: parallelTools,
                inputItems: gmAdapter.promptInput("并行核对两篇"),
              }),
            }),
          );
          yield* Deferred.await(fastDone);
          yield* Effect.promise(() => Promise.resolve());
          const preemptRes = yield* ctrl.interrupt(
            InterruptRequest.PreemptStep({
              steerItems: gmAdapter.promptInput("跳过慢篇，直接根据快篇收束"),
            }),
          );
          const turnRes = yield* Fiber.join(f);
          return { preemptRes, turnRes };
        }),
      ),
    );

    expect(peakCount).toBe(2);
    expect(out.preemptRes).toEqual(
      InterruptOutcome.PreemptedStep({ interactionIndex: 0 }),
    );
    expect(out.turnRes.status).toBe("completed");
    expect(capturedRequests).toHaveLength(2);
    const secondInput = capturedRequests[1]!.input as unknown as NativeItem[];
    expect(secondInput).toContainEqual(
      expect.objectContaining({
        type: "thought",
        signature: "sig-thought-0",
      }),
    );
    expect(secondInput).toContainEqual(
      expect.objectContaining({
        type: "function_result",
        call_id: "gcall-fast",
        is_error: false,
      }),
    );
    expect(secondInput).toContainEqual(
      expect.objectContaining({
        type: "function_result",
        call_id: "gcall-slow",
        is_error: true,
        result: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "preempted" }),
        }),
      }),
    );
    expect(secondInput.at(-1)).toEqual({
      type: "user_input",
      content: [
        {
          type: "text",
          text: "<steer_update>\n跳过慢篇，直接根据快篇收束\n</steer_update>",
        },
      ],
    });
  });
});
