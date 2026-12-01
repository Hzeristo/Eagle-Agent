import { readFile } from "node:fs/promises";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analyzeTurn,
  resolveTurns,
  RunInterruptedError,
  runTurnChannel,
  TurnChannelMode,
  type JsonObject,
} from "@mas-chat/protocol";
import {
  cancelOrphanedGeminiInflight,
  MemoryTurnJournal,
  resumeGeminiAdapterTurn,
  runGeminiAdapterTurn,
} from "../test/memory-journal.js";
import { GeminiProviderAdapter } from "./backend.js";
import { ForegroundInteractionNotResumableError } from "./errors.js";
import { GeminiAssembler } from "./reducer.js";
import type { GeminiTransport } from "./transport.js";

const fixture: JsonObject[] = (
  await readFile(
    new URL("../test/fixtures/search.jsonl", import.meta.url),
    "utf8",
  )
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as JsonObject);

const assembled = new GeminiAssembler();
fixture.forEach((event, index) => assembled.accept(event, index));
const complete = {
  id: "interaction-1",
  status: "completed",
  steps: assembled.output(),
};

const events = async function* (items: JsonObject[]) {
  yield* structuredClone(items);
};

function setup(
  initial = fixture.slice(0, 14),
  reconnectDelayMs = 5,
) {
  const journal = new MemoryTurnJournal();
  journal.createThread("thread", {
    provider: "gemini",
    api: "interactions",
    model: "gemini-4-argon",
  });
  const create = vi.fn<GeminiTransport["create"]>(async () => events(initial));
  const resume = vi.fn<GeminiTransport["resume"]>(async () =>
    events(fixture.slice(13)),
  );
  const retrieve = vi.fn<GeminiTransport["retrieve"]>(async () => ({
    id: "interaction-1",
    status: "in_progress",
  }));
  const cancel = vi.fn<GeminiTransport["cancel"]>(async () => ({
    ...complete,
    status: "cancelled",
  }));
  const transport = { create, resume, retrieve, cancel };
  const adapter = new GeminiProviderAdapter(transport, { reconnectDelayMs });
  return { journal, adapter, transport, create, resume, retrieve, cancel };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Gemini background task lifecycle", () => {
  it("restores a failed terminal diagnostic from its trusted inflight checkpoint after a commit crash", async () => {
    const { journal, adapter, retrieve, create } = setup(fixture.slice(0, -1));
    retrieve.mockResolvedValue({
      id: "interaction-1",
      status: "failed",
      errors: [{ code: "UNAUTHENTICATED" }],
    });
    const commit = vi
      .spyOn(journal, "recordTurnOutput")
      .mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(
      runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn",
        adapter,
        journal,
        inputItems: adapter.promptInput("Question"),
      }),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    commit.mockRestore();

    const reads = retrieve.mock.calls.length;
    const restored = new GeminiProviderAdapter({
      create,
      retrieve,
      resume: vi.fn(),
      cancel: vi.fn(),
    });
    const { events: recovered } = await resumeGeminiAdapterTurn({
      threadId: "thread",
      adapter: restored,
      journal,
    });
    expect(recovered[0]).toMatchObject({
      kind: "error",
      error: {
        code: "UNAUTHENTICATED",
        stage: "task",
        taskId: "interaction-1",
      },
    });
    expect(recovered.at(-1)).toMatchObject({
      kind: "terminal",
      status: "failed",
    });
    expect(retrieve).toHaveBeenCalledTimes(reads);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("publishes a safe remote-task diagnostic after persisting a failed terminal without regenerating", async () => {
    const { journal, adapter, retrieve, create } = setup(fixture.slice(0, -1));
    retrieve.mockResolvedValue({
      id: "interaction-1",
      status: "failed",
      errors: [{ code: "UNAUTHENTICATED", message: "secret" }],
    });
    const { events: emitted } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn",
      adapter,
      journal,
      inputItems: adapter.promptInput("Question"),
      onEvent: (event) => {
        if (event.kind === "error") {
          expect(journal.readJournal("thread").at(-1)?.kind).toBe(
            "turn.committed",
          );
        }
      },
    });
    expect(emitted).toContainEqual(
      expect.objectContaining({
        kind: "error",
        error: expect.objectContaining({
          stage: "task",
          code: "UNAUTHENTICATED",
          credentialValidity: "unknown",
        }),
      }),
    );
    expect(emitted.at(-1)).toMatchObject({
      kind: "terminal",
      status: "failed",
    });
    expect(JSON.stringify(emitted)).not.toContain("secret");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([3, 8, 14])(
    "resumes after event %s, deduplicates the boundary and commits before terminal",
    async (count) => {
      const { journal, adapter, create, resume } = setup(
        fixture.slice(0, count),
      );
      resume.mockImplementation(async () => events(fixture.slice(count - 1)));
      const { events: result } = await runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn",
        adapter,
        journal,
        inputItems: adapter.promptInput("Question"),
        onEvent: (event) => {
          if (event.kind === "terminal") {
            expect(journal.readJournal("thread").at(-1)?.kind).toBe(
              "turn.committed",
            );
          }
        },
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith(
        "interaction-1",
        fixture[count - 1]!.event_id,
        expect.any(AbortSignal),
      );
      expect(
        result
          .filter((event) => event.kind === "assistant_text")
          .map((event) => event.delta)
          .join(""),
      ).toBe("The answer.");
      const records = journal.readJournal("thread");
      expect(records).toHaveLength(2);
      expect(records.at(-1)).toMatchObject({
        kind: "turn.committed",
        status: "completed",
        outputItems: complete.steps,
      });
    },
  );

  it("recovers a lost terminal from output-only retrieval without starting another generation", async () => {
    const { journal, adapter, create, retrieve, resume } = setup(
      fixture.slice(0, -1),
    );
    retrieve.mockResolvedValue(complete);
    const { events: result } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn",
      adapter,
      journal,
      inputItems: adapter.promptInput("Question"),
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    expect(
      result
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("The answer.");
    expect(result.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
  });

  it("removes verified echoed input from retrieved snapshots on every turn", async () => {
    const { journal, adapter, retrieve, create } = setup();
    const firstInput = adapter.promptInput("Question");
    retrieve.mockResolvedValueOnce({
      ...complete,
      steps: [...firstInput, ...complete.steps],
    });
    await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "first",
      adapter,
      journal,
      inputItems: firstInput,
    });

    const nextInput = adapter.promptInput("Follow-up");
    const history = [...firstInput, ...complete.steps, ...nextInput];
    retrieve.mockResolvedValueOnce({
      ...complete,
      steps: [...history, ...complete.steps],
    });
    await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "second",
      adapter,
      journal,
      inputItems: nextInput,
    });
    expect(create.mock.calls[1]![0].input).toEqual(history);
    const committed = journal
      .readJournal("thread")
      .filter((record) => record.kind === "turn.committed");
    expect(committed.map((record) => record.outputItems)).toEqual([
      complete.steps,
      complete.steps,
    ]);
    expect(
      committed.every((record) =>
        record.outputItems.every((step) => step.type !== "user_input"),
      ),
    ).toBe(true);
  });

  it("rejects an echoed input prefix that belongs to a different request", async () => {
    const { journal, adapter, retrieve } = setup();
    retrieve.mockResolvedValue({
      ...complete,
      steps: [
        { type: "user_input", content: [{ type: "text", text: "different" }] },
        ...complete.steps,
      ],
    });
    await expect(
      runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn",
        adapter,
        journal,
        inputItems: adapter.promptInput("Question"),
      }),
    ).rejects.toThrow("input history does not match");
    expect((await journal.getMetadata("thread")).status).toBe("in_progress");
    expect(
      journal
        .readJournal("thread")
        .some((record) => record.kind === "turn.committed"),
    ).toBe(false);
  });

  it("polls snapshots via virtual TestClock when event IDs are absent without replaying cursorless text", async () => {
    const initial = fixture
      .slice(0, 14)
      .map(({ event_id: _id, ...event }) => event);
    const { journal, adapter, retrieve, resume } = setup(initial, 1_000);
    const hitFirstPoll = Deferred.makeUnsafe<void>();
    let pollCalls = 0;
    retrieve.mockImplementation(async () => {
      pollCalls += 1;
      if (pollCalls === 1) {
        Deferred.doneUnsafe(hitFirstPoll, Exit.void);
        return { id: "interaction-1", status: "in_progress" };
      }
      return complete;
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
                  turnId: "turn",
                  turns: [],
                  inputItems: adapter.promptInput("Question"),
                }),
              }),
            );
            yield* Deferred.await(hitFirstPoll);
            yield* Effect.promise(() => Promise.resolve());
            yield* TestClock.adjust("1 second");
            return yield* Fiber.join(fiber);
          }),
        ),
        TestClock.layer(),
      ),
    );

    expect(resume).not.toHaveBeenCalled();
    expect(outcome.status).toBe("completed");
    const turns = resolveTurns(journal.readJournal("thread"));
    expect(analyzeTurn(turns[0]!, "gemini").finalAnswers[0]?.text).toBe(
      "The answer.",
    );
  });

  it("resumes after restart using trusted inflight state without validating the old stream again", async () => {
    const { journal, adapter, retrieve, create } = setup();
    retrieve.mockRejectedValueOnce(
      Object.assign(new Error("not reachable"), { status: 403 }),
    );
    await expect(
      runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn",
        adapter,
        journal,
        inputItems: adapter.promptInput("Question"),
      }),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    expect((await journal.getMetadata("thread")).activeTurnId).toBe("turn");

    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const { events: result } = await resumeGeminiAdapterTurn({
      threadId: "thread",
      adapter,
      journal,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls.map(([event]) => event)).toEqual(
      fixture.slice(13),
    );
    const records = journal.readJournal("thread");
    expect(
      analyzeTurn(resolveTurns(records)[0]!, "gemini").finalAnswers[0]?.text,
    ).toBe("The answer.");
    expect(
      result
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("");
    expect(records.at(-1)).toMatchObject({ outputItems: complete.steps });
  });

  it("finishes an already checkpointed terminal after a crash without accessing Google", async () => {
    const { journal, adapter, create, retrieve } = setup();
    const commit = vi
      .spyOn(journal, "recordTurnOutput")
      .mockRejectedValueOnce(new Error("disk unavailable"));
    retrieve.mockResolvedValue(complete);
    await expect(
      runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn",
        adapter,
        journal,
        inputItems: adapter.promptInput("Question"),
      }),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    expect(journal.inspectFlushedSession("thread").inflight?.status).toBe(
      "completed",
    );
    commit.mockRestore();
    const calls = retrieve.mock.calls.length;
    await resumeGeminiAdapterTurn({ threadId: "thread", adapter, journal });
    expect(retrieve).toHaveBeenCalledTimes(calls);
    expect(create).toHaveBeenCalledTimes(1);
    expect(journal.readJournal("thread").at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "completed",
    });
  });

  it("confirms server cancellation, retains completed output if completion wins, and handles requires_action on cancel", async () => {
    // 1. Completion wins during cancel
    const s1 = setup();
    const sawCreated1 = Deferred.makeUnsafe<void>();
    s1.create.mockImplementation(async () =>
      (async function* () {
        yield fixture[0]!;
        Deferred.doneUnsafe(sawCreated1, Exit.void);
        await new Promise<void>(() => {});
      })(),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const f = yield* Effect.forkIn(
          Scope.provide(scope)(
            runTurnChannel({
              threadId: "thread",
              adapter: s1.adapter,
              journal: s1.journal,
              mode: TurnChannelMode.Start({
                turnId: "turn",
                turns: [],
                inputItems: s1.adapter.promptInput("Question"),
              }),
            }),
          ),
          scope,
        );
        yield* Deferred.await(sawCreated1);
        yield* Scope.close(scope, Exit.void);
        yield* Effect.ignore(Fiber.await(f));
      }),
    );

    s1.cancel.mockResolvedValue(complete);
    expect(
      await cancelOrphanedGeminiInflight({
        threadId: "thread",
        adapter: s1.adapter,
        journal: s1.journal,
      }),
    ).toMatchObject({
      sourceType: "interaction.cancel",
      status: "completed",
    });
    expect(s1.journal.readJournal("thread").at(-1)).toMatchObject({
      status: "completed",
      outputItems: complete.steps,
    });

    // 2. Cancel rejects with 503 and retrieve is still in_progress -> retains ownership via RunInterruptedError!
    const s2 = setup();
    const sawCreated2 = Deferred.makeUnsafe<void>();
    s2.create.mockImplementation(async () =>
      (async function* () {
        yield fixture[0]!;
        Deferred.doneUnsafe(sawCreated2, Exit.void);
        await new Promise<void>(() => {});
      })(),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const f = yield* Effect.forkIn(
          Scope.provide(scope)(
            runTurnChannel({
              threadId: "thread",
              adapter: s2.adapter,
              journal: s2.journal,
              mode: TurnChannelMode.Start({
                turnId: "turn",
                turns: [],
                inputItems: s2.adapter.promptInput("Question"),
              }),
            }),
          ),
          scope,
        );
        yield* Deferred.await(sawCreated2);
        yield* Scope.close(scope, Exit.void);
        yield* Effect.ignore(Fiber.await(f));
      }),
    );

    s2.cancel.mockRejectedValue(
      Object.assign(new Error("unavailable"), { status: 503 }),
    );
    await expect(
      cancelOrphanedGeminiInflight({
        threadId: "thread",
        adapter: s2.adapter,
        journal: s2.journal,
      }),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    expect((await s2.journal.getMetadata("thread")).activeTurnId).toBe("turn");

    // 3. Cancel rejects with 400 and retrieve returns requires_action -> seals cancelled cleanly!
    s2.cancel.mockRejectedValue(
      Object.assign(new Error("cannot cancel interaction in requires_action"), {
        status: 400,
      }),
    );
    s2.retrieve.mockResolvedValue({
      id: "interaction-1",
      status: "requires_action",
      steps: [
        {
          type: "function_call",
          id: "c1",
          name: "read_web",
          arguments: { urls: ["https://example.com"] },
          signature: "sig-c1",
        },
      ],
    });
    expect(
      await cancelOrphanedGeminiInflight({
        threadId: "thread",
        adapter: s2.adapter,
        journal: s2.journal,
      }),
    ).toMatchObject({ status: "cancelled" });
    expect(s2.journal.hasInflightFile("thread")).toBe(false);
    expect(s2.journal.readJournal("thread").at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "cancelled",
    });
  });

  it("rejects foreground Gemini resume with ForegroundInteractionNotResumableError", async () => {
    const { journal, adapter } = setup();
    await journal.beginTurn(
      "thread",
      "fg-turn",
      adapter.promptInput("Question"),
      {
        model: "gemini-4-argon",
        background: false,
        stream: true,
        store: true,
        tools: [],
      },
    );
    await journal.checkpointTurn("thread", "fg-turn", {
      responseId: "fg-task",
      status: "in_progress",
      flush: true,
    });
    await expect(
      resumeGeminiAdapterTurn({ threadId: "thread", adapter, journal }),
    ).rejects.toBeInstanceOf(ForegroundInteractionNotResumableError);
  });

  it.each(["failed", "incomplete", "cancelled"])(
    "queries a provider stream error and closes remote %s even when its snapshot drops streamed output",
    async (status) => {
      const { journal, adapter, retrieve, create } = setup([
        ...fixture.slice(0, 14),
        {
          event_type: "error",
          error: { code: "UNAUTHENTICATED", message: "synthetic-private" },
        },
      ]);
      const input = adapter.promptInput("Question");
      retrieve.mockResolvedValue({
        id: "interaction-1",
        status,
        steps: input,
        errors: [{ code: "UNAUTHENTICATED" }],
      });
      const { events: result } = await runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn",
        adapter,
        journal,
        inputItems: input,
      });
      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(result.at(-1)).toMatchObject({ kind: "terminal", status });
      const snapshot = journal.inspectSession("thread");
      expect(snapshot.metadata).toMatchObject({ status });
      expect(snapshot.metadata.activeTurnId).toBeUndefined();
      const committed = snapshot.records.find(
        (record) => record.kind === "turn.committed",
      )!;
      expect(committed.outputItems.at(-1)).toMatchObject({
        type: "model_output",
        content: [{ type: "text", text: "The answer." }],
      });
      expect(committed.outputItems[0]).toMatchObject({
        signature: "synthetic-thought-signature",
      });
      expect(JSON.stringify(snapshot.records)).not.toContain(
        "synthetic-private",
      );
    },
  );
});
