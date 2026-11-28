import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analyzeTurn,
  buildFoldedHistoryFromTurns,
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
import { GeminiBackend } from "./backend.js";
import { GeminiAssembler } from "./reducer.js";
import type { GeminiTransport } from "./transport.js";
import { buildGeminiRequest } from "./request.js";
import { createGeminiBackend } from "./factory.js";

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
  provider: "gemini",
  api: "interactions",
  model: "gemini-4-argon",
} as const;
const stream = async function* (events: JsonObject[]) {
  yield* structuredClone(events);
};
const collect = async (events: AsyncIterable<NormalizedEvent>) => {
  const output: NormalizedEvent[] = [];
  for await (const event of events) output.push(event);
  return output;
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
      step: { type: "function_call", id: "call-1", name, signature: `signature-${id}` },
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

async function setup(
  sequence: JsonObject[][] = [callEvents("task-0"), finalEvents("task-1")],
  maxToolRounds = 10,
) {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-local-tools-"));
  roots.push(root);
  const store = new TestRunStore(root);
  await store.createSession("session", binding);
  let index = 0;
  const create = vi.fn(async (_request: ReturnType<typeof buildGeminiRequest>) =>
    stream(sequence[index++]!),
  );
  const transport: GeminiTransport = {
    create,
    retrieve: vi.fn(async (): Promise<JsonObject> => {
      throw Object.assign(new Error("offline"), { status: 403 });
    }),
    resume: vi.fn(async () => stream([])),
    cancel: vi.fn(async () => ({ id: `task-${index - 1}`, status: "cancelled" })),
  };
  const execute = vi.fn(
    async (): Promise<JsonObject> => ({
      ok: true,
      document: { document_id: "d".repeat(64), numbered_row_count: 797 },
    }),
  );
  const tools = createMockGeminiToolHost(execute);
  const backend = new GeminiBackend(
    store,
    transport,
    () => "turn",
    { localToolDefinitions: TEST_GEMINI_TOOL_DEFS, maxToolRounds, model: binding.model },
    tools,
  );
  return { store, backend, transport, create, execute, tools };
}

describe("Gemini local tool continuations", () => {
  it("executes the complete continuation protocol through the official SDK against local HTTP SSE", async () => {
    const { store, tools, execute } = await setup();
    const requests: JsonObject[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const events =
        requests.length === 1
          ? callEvents("sdk-task-0")
          : finalEvents("sdk-task-1");
      response.end(
        events
          .map(
            (event) =>
              `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(""),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const backend = createGeminiBackend(
        {
          apiKey: "fixture-key",
          baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          model: binding.model,
        },
        { store, toolHost: tools },
      );
      await collect(
        backend.start(backend.promptInput("Read"), {
          session: await store.inspectSession("session"),
        }),
      );
      expect(requests).toHaveLength(2);
      expect(requests[0]!.generation_config).not.toHaveProperty(
        "max_output_tokens",
      );
      expect(requests[0]!.tools).toContainEqual(
        expect.objectContaining({ type: "function", name: "read_web" }),
      );
      expect(requests[0]!.tools).toContainEqual(
        expect.objectContaining({ type: "function", name: "baka_tsuki" }),
      );
      expect(requests[1]!.input).toContainEqual(
        expect.objectContaining({ type: "function_result", call_id: "call-1" }),
      );
      expect(requests[1]).not.toHaveProperty("previous_interaction_id");
      expect(execute).toHaveBeenCalledTimes(1);
      expect((await store.getMetadata("session")).status).toBe("completed");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("cancels between the durable tool result and continuation without launching another request", async () => {
    const { store, backend, create } = await setup();
    const iterator = backend.start(backend.promptInput("Read"), {
      session: await store.inspectSession("session"),
    });
    while (true) {
      const next = await iterator.next();
      if (next.value?.sourceType === "local.tool.result") break;
    }
    expect(await backend.cancelOrphaned(await store.inspectSession("session"))).toMatchObject(
      { status: "cancelled" },
    );
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "cancelled",
      outputItems: [{ type: "function_call" }, { type: "function_result" }],
    });
  });

  it("does not let a stale cancellation overwrite a newer interaction in the same turn", async () => {
    const { store, backend, transport, create } = await setup();
    const iterator = backend.start(backend.promptInput("Read"), {
      session: await store.inspectSession("session"),
    });
    while (true) {
      const next = await iterator.next();
      if (next.value?.sourceType === "local.tool.result") break;
    }
    let resolveCancel!: (value: JsonObject) => void;
    vi.mocked(transport.cancel).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCancel = resolve;
        }),
    );
    const cancel = backend.cancelOrphaned(await store.inspectSession("session"));
    await iterator.next();
    resolveCancel({ id: "task-0", status: "cancelled" });
    await expect(cancel).rejects.toBeInstanceOf(RunInterruptedError);
    expect(await store.getMetadata("session")).toMatchObject({
      activeTurnId: "turn",
      interactionIndex: 1,
      responseId: "task-1",
    });
    while (!(await iterator.next()).done) {
      /* Finish the authoritative current interaction. */
    }
    expect((await store.getMetadata("session")).status).toBe("completed");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("gives one wind-down continuation when hitting tool budget and completes cleanly", async () => {
    const { store, backend, create, execute } = await setup([
      ...Array.from({ length: 11 }, (_, i) => callEvents(`task-${i}`)),
      finalEvents("task-11"),
    ]);
    const events = await collect(
      backend.start(backend.promptInput("Read"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(
      events
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("Read row 797.");
    expect(create).toHaveBeenCalledTimes(12);
    expect(execute).toHaveBeenCalledTimes(10);
    expect(create.mock.calls[11]![0].input).toContainEqual(
      expect.objectContaining({
        type: "function_result",
        is_error: true,
        result: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "tool_budget_exceeded" }),
        }),
      }),
    );
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("terminates with local incomplete if the model keeps calling tools after budget exhaustion", async () => {
    const { store, backend, create, execute } = await setup(
      Array.from({ length: 12 }, (_, i) => callEvents(`task-${i}`)),
    );
    const events = await collect(
      backend.start(backend.promptInput("Read"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "incomplete",
      sourceType: "local.tool_round_limit",
    });
    expect(create).toHaveBeenCalledTimes(12);
    expect(execute).toHaveBeenCalledTimes(10);
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "incomplete",
      response: { status: "requires_action", localTermination: "tool_round_limit" },
    });
  });

  it("runs multiple interactions in one turn, preserves native signatures/results, and seals 1 turn.committed record", async () => {
    const { store, backend, create, execute } = await setup([
      callEvents("task-0"),
      callEvents("task-1", "baka_tsuki", {
        action: "read",
        pages: ["White Album 2/Script/3908"],
        start_line: 797,
      }),
      finalEvents("task-2"),
    ]);
    const output: NormalizedEvent[] = [];
    for await (const event of backend.start(
      backend.promptInput("Read the complete page"),
      { session: await store.inspectSession("session") },
    )) {
      if (event.kind === "terminal") {
        expect((await store.readJournal("session")).at(-1)?.kind).toBe(
          "turn.committed",
        );
      }
      output.push(event);
    }
    expect(create).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(output.filter((event) => event.kind === "terminal")).toHaveLength(1);
    expect(
      output
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("Read row 797.");
    const records = await store.readJournal("session");
    expect(records).toHaveLength(2); // session.created + 1 turn.committed!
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
    expect(create.mock.calls[2]![0].input).toEqual([
      ...backend.promptInput("Read the complete page"),
      ...final.outputItems.slice(0, 4),
    ]);
    store.close();
    const reopened = new TestRunStore(store.rootDirectory);
    const snapshot = await reopened.inspectSession("session");
    expect(
      buildFoldedHistoryFromTurns(
        resolveTurns(snapshot.records),
        "gemini",
        undefined,
        null,
      ).history,
    ).toEqual([
      ...backend.promptInput("Read the complete page"),
      ...final.outputItems,
    ]);
    expect(
      resolveTurns(snapshot.records)[0]!.outputItems.at(-1),
    ).toMatchObject({
      type: "model_output",
      content: [{ type: "text", text: "Read row 797." }],
    });
  });

  it("recovers a persisted tool result from inflight.json without executing it or validating prior stream events again", async () => {
    const { store, backend, transport, create, execute, tools } = await setup();
    const iterator = backend.start(backend.promptInput("Read"), {
      session: await store.inspectSession("session"),
    });
    while (true) {
      const next = await iterator.next();
      if (next.value?.sourceType === "local.tool.result") break;
    }
    await iterator.return(undefined);
    expect((await store.inspectSession("session")).inflight?.toolResults).toHaveLength(
      1,
    );
    store.close();

    const reopened = new TestRunStore(store.rootDirectory);
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const restored = new GeminiBackend(
      reopened,
      transport,
      undefined,
      { localToolDefinitions: TEST_GEMINI_TOOL_DEFS, model: binding.model },
      tools,
    );
    await collect(restored.attach(await reopened.inspectSession("session")));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(accept.mock.calls.map(([event]) => event)).toEqual(
      finalEvents("task-1"),
    );
    expect((await reopened.getMetadata("session")).status).toBe("completed");
  });

  it("keeps cursors and duplicate IDs scoped to the current interaction after disconnect", async () => {
    const final = finalEvents("task-1");
    const { store, backend, transport, execute, create, tools } = await setup([
      callEvents("task-0"),
      final.slice(0, 3),
    ]);
    await expect(
      collect(
        backend.start(backend.promptInput("Read"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    store.close();

    const reopened = new TestRunStore(store.rootDirectory);
    vi.mocked(transport.retrieve).mockResolvedValue({
      id: "task-1",
      status: "in_progress",
    });
    vi.mocked(transport.resume).mockImplementation(async () =>
      stream(final.slice(2)),
    );
    const restored = new GeminiBackend(
      reopened,
      transport,
      undefined,
      { localToolDefinitions: TEST_GEMINI_TOOL_DEFS, model: binding.model },
      tools,
    );
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const events = await collect(
      restored.attach(await reopened.inspectSession("session")),
    );
    expect(transport.resume).toHaveBeenCalledWith(
      "task-1",
      "text",
      expect.any(AbortSignal),
    );
    expect(events.some((event) => event.kind === "assistant_text")).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(accept.mock.calls.map(([event]) => event)).toEqual(final.slice(2));
    expect((await reopened.readJournal("session")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "completed",
      outputItems: [
        { type: "function_call" },
        { type: "function_result" },
        finalStep,
      ],
    });
  });

  it("returns tool failures to the model as native errors and can still finish the answer", async () => {
    const { store, backend, execute, create } = await setup();
    execute.mockResolvedValue({
      ok: false,
      error: { code: "http_error", message: "Page returned HTTP 403" },
    });
    await collect(
      backend.start(backend.promptInput("Read"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(create.mock.calls[1]![0].input).toContainEqual(
      expect.objectContaining({ type: "function_result", is_error: true }),
    );
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("retries a transient continuation connection failure and completes cleanly without re-running tools", async () => {
    const { store, backend, create, execute } = await setup();
    create
      .mockImplementationOnce(async () => stream(callEvents("task-0")))
      .mockRejectedValueOnce(
        Object.assign(new TypeError("fetch failed"), {
          cause: { code: "UND_ERR_SOCKET", syscall: "read" },
        }),
      )
      .mockImplementationOnce(async () => stream(finalEvents("task-1")));
    const events = await collect(
      backend.start(backend.promptInput("Read"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(3);
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("marks the turn failed cleanly without wedging the session when continuation retries are exhausted", async () => {
    const firstRound: JsonObject[] = [
      {
        event_type: "interaction.created",
        event_id: "created",
        interaction: { id: "task-0", status: "in_progress" },
      },
      {
        event_type: "step.start",
        event_id: "pre-start",
        index: 0,
        step: { type: "model_output" },
      },
      {
        event_type: "step.delta",
        event_id: "pre-text",
        index: 0,
        delta: { type: "text", text: "Checking page..." },
      },
      { event_type: "step.stop", event_id: "pre-stop", index: 0 },
      {
        event_type: "step.start",
        event_id: "start",
        index: 1,
        step: {
          type: "function_call",
          id: "call-1",
          name: "read_web",
          signature: "sig-0",
        },
      },
      {
        event_type: "step.delta",
        event_id: "args",
        index: 1,
        delta: {
          type: "arguments_delta",
          arguments: JSON.stringify({ urls: ["https://example.com/"] }),
        },
      },
      { event_type: "step.stop", event_id: "stop", index: 1 },
      {
        event_type: "interaction.completed",
        event_id: "boundary",
        interaction: { id: "task-0", status: "requires_action" },
      },
    ];
    const { store, backend, create, execute } = await setup();
    create
      .mockImplementationOnce(async () => stream(firstRound))
      .mockRejectedValue(new Error("connection reset"));
    await expect(
      collect(
        backend.start(backend.promptInput("Read"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toThrow("Gemini connection failed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(4);
    store.close();

    const snapshot = await new TestRunStore(store.rootDirectory).inspectSession(
      "session",
    );
    expect(snapshot.metadata.status).toBe("failed");
    expect(snapshot.metadata.activeTurnId).toBeUndefined();
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    expect(
      analyzeTurn(resolveTurns(snapshot.records)[0]!, "gemini").finalAnswers,
    ).toEqual([
      {
        kind: "final_answer",
        id: "turn:step:0",
        phase: "unknown",
        text: "Checking page...",
        chars: 16,
        citations: [],
      },
    ]);
    expect(accept).not.toHaveBeenCalled();
  });

  it("supports Gear 2 step-boundary steer, Gear 3 surgical preempt_step preserving 0..k-1 signatures, and parallel read_only tool execution", async () => {
    const { store, transport } = await setup();
    let fastDone!: () => void;
    const fastReady = new Promise<void>((r) => {
      fastDone = r;
    });
    let activeCount = 0;
    let peakCount = 0;

    const parallelTools = createMockGeminiToolHost(
      async (_name, args, _id, signal) => {
        activeCount += 1;
        peakCount = Math.max(peakCount, activeCount);
        try {
          if (args.target === "fast") {
            await new Promise((r) => setTimeout(r, 10));
            fastDone();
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
      ...transport,
      async create(req) {
        capturedRequests.push(structuredClone(req));
        return stream(
          turnCallIdx++ === 0 ? twoCallsStep : finalEvents("g-task-1"),
        );
      },
    };

    const gmBackend = new GeminiBackend(
      store,
      customTransport,
      () => "gm-preempt-turn",
      { localToolDefinitions: TEST_GEMINI_TOOL_DEFS, model: binding.model },
      parallelTools,
    );

    const exec = gmBackend.start(gmBackend.promptInput("并行核对两篇"), {
      session: await store.inspectSession("session"),
    });
    const running = collect(exec);
    await fastReady;
    expect(peakCount).toBe(2);

    const outcome = await exec.interrupt({
      kind: "preempt_step",
      steerItems: gmBackend.promptInput("跳过慢篇，直接根据快篇收束"),
    });
    expect(outcome).toEqual({ kind: "preempted_step", interactionIndex: 0 });

    const outEvents = await running;
    expect(outEvents.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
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

  it("atomically pre-allocates replacement turnId on Gear 1 coalesce and settles pending interrupt waiters when Gemini stream fails", async () => {
    const { store, transport } = await setup();

    // Part A: Gear 1 coalesce immediately reports replacement turnId on outcome and exec.turnId
    let createAttempt = 0;
    const coalesceTransport: GeminiTransport = {
      ...transport,
      async create(_req, signal) {
        createAttempt += 1;
        if (createAttempt === 1) {
          return (async function* () {
            yield {
              event_type: "interaction.created",
              event_id: "c-coal-0",
              interaction: { id: "g-coal-0", status: "in_progress" },
            };
            await new Promise<void>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(new Error("coalesce-aborted")),
                { once: true },
              );
            });
          })();
        }
        return stream(finalEvents("g-coal-1"));
      },
    };

    let gmSeq = 0;
    const coalBackend = new GeminiBackend(
      store,
      coalesceTransport,
      () => `gm-coal-${++gmSeq}`,
      { model: binding.model },
    );
    const coalExec = coalBackend.start(coalBackend.promptInput("半句"), {
      session: await store.inspectSession("session"),
    });
    await coalExec.next();
    expect(coalExec.turnId).toBe("gm-coal-1");

    const coalResult = await coalExec.interrupt({
      kind: "coalesce",
      mergedInput: coalBackend.promptInput("完整提问"),
    });
    expect(coalResult).toEqual({
      kind: "coalesced",
      mergedInput: coalBackend.promptInput("完整提问"),
      turnId: "gm-coal-2",
    });
    expect(coalExec.turnId).toBe("gm-coal-2");
    await collect(coalExec);

    // Part B: Non-retryable Gemini error settles concurrent preempt_step waiter instead of hanging
    let notifyParked!: () => void;
    const parkedInStream = new Promise<void>((resolve) => {
      notifyParked = resolve;
    });
    let failStream!: (err: Error) => void;

    const failingTransport: GeminiTransport = {
      ...transport,
      async create() {
        return (async function* () {
          yield {
            event_type: "interaction.created",
            event_id: "c-err-0",
            interaction: { id: "g-err-0", status: "in_progress" },
          };
          yield {
            event_type: "step.start",
            event_id: "s-err-0",
            index: 0,
            step: { type: "model_output" },
          };
          yield {
            event_type: "step.delta",
            event_id: "d-err-0",
            index: 0,
            delta: { type: "text", text: "Partial" },
          };
          notifyParked();
          await new Promise<void>((_resolve, reject) => {
            failStream = reject;
          });
        })();
      },
    };

    let releaseMetadataCheck!: () => void;
    const enteredFailureCheck = new Promise<void>((resolve) => {
      const origGetMetadata = store.getMetadata.bind(store);
      let intercepted = false;
      vi.spyOn(store, "getMetadata").mockImplementation(async (sid) => {
        if (!intercepted && sid === "session") {
          intercepted = true;
          resolve();
          await new Promise<void>((r) => {
            releaseMetadataCheck = r;
          });
        }
        return origGetMetadata(sid);
      });
    });

    const errBackend = new GeminiBackend(
      store,
      failingTransport,
      () => "gm-err-turn",
      { model: binding.model },
    );
    const errExec = errBackend.start(errBackend.promptInput("触发断连"), {
      session: await store.inspectSession("session"),
    });
    const tailDrain = collect(errExec);
    tailDrain.catch(() => {});

    await parkedInStream;
    failStream(Object.assign(new Error("fatal 401 auth"), { status: 401 }));

    // Wait until #handleFailure is mid-flight, then fire concurrent preempt_step!
    await enteredFailureCheck;
    const pendingInterrupt = errExec.interrupt({ kind: "preempt_step" });
    releaseMetadataCheck();

    await expect(tailDrain).rejects.toBeInstanceOf(RunInterruptedError);
    await expect(pendingInterrupt).resolves.toEqual({
      kind: "rejected",
      phase: "TERMINAL",
      reason: "already_terminal",
    });
  });
});
