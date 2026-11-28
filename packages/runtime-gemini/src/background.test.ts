import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analyzeTurn,
  isCodedDomainError,
  resolveTurns,
  RunInterruptedError,
  type JsonObject,
  type NormalizedEvent,
  type SessionBinding,
} from "@mas-chat/protocol";
import { RunJournalStore, StateStore } from "@mas-chat/storage";
import { GeminiBackend } from "./backend.js";
import { ForegroundInteractionNotResumableError } from "./errors.js";
import { GeminiAssembler } from "./reducer.js";
import type { GeminiTransport } from "./transport.js";

const fixture: JsonObject[] = (
  await readFile(new URL("../test/fixtures/search.jsonl", import.meta.url), "utf8")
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
const roots: string[] = [];
const events = async function* (items: JsonObject[]) {
  yield* structuredClone(items);
};
const collect = async (stream: AsyncIterable<NormalizedEvent>) => {
  const result: NormalizedEvent[] = [];
  for await (const event of stream) result.push(event);
  return result;
};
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

async function setup(initial = fixture.slice(0, 14)) {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-background-"));
  roots.push(root);
  const store = new TestRunStore(root);
  await store.createSession("session", {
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
  const backend = new GeminiBackend(store, transport, () => "turn");
  return { store, backend, transport, create, resume, retrieve, cancel };
}
afterEach(async () => {
  vi.restoreAllMocks();
  StateStore.closeAll();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Gemini background task lifecycle", () => {
  it("restores a failed terminal diagnostic from its trusted inflight checkpoint after a commit crash", async () => {
    const { store, backend, retrieve, create } = await setup(
      fixture.slice(0, -1),
    );
    retrieve.mockResolvedValue({
      id: "interaction-1",
      status: "failed",
      errors: [{ code: "UNAUTHENTICATED" }],
    });
    const commit = vi
      .spyOn(store, "recordTurnOutput")
      .mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(
      collect(
        backend.start(backend.promptInput("Question"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    commit.mockRestore();
    store.close();
    const reads = retrieve.mock.calls.length;
    const reopened = new TestRunStore(store.rootDirectory);
    const restored = new GeminiBackend(reopened, {
      create,
      retrieve,
      resume: vi.fn(),
      cancel: vi.fn(),
    });
    const events = await collect(
      restored.attach(await reopened.inspectSession("session")),
    );
    expect(events[0]).toMatchObject({
      kind: "error",
      error: {
        code: "UNAUTHENTICATED",
        stage: "task",
        taskId: "interaction-1",
      },
    });
    expect(events.at(-1)).toMatchObject({ kind: "terminal", status: "failed" });
    expect(retrieve).toHaveBeenCalledTimes(reads);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("publishes a safe remote-task diagnostic after persisting a failed terminal without regenerating", async () => {
    const { store, backend, retrieve, create } = await setup(
      fixture.slice(0, -1),
    );
    retrieve.mockResolvedValue({
      id: "interaction-1",
      status: "failed",
      errors: [{ code: "UNAUTHENTICATED", message: "secret" }],
    });
    const events: NormalizedEvent[] = [];
    for await (const event of backend.start(backend.promptInput("Question"), {
      session: await store.inspectSession("session"),
    })) {
      if (event.kind === "error") {
        expect((await store.readJournal("session")).at(-1)?.kind).toBe(
          "turn.committed",
        );
      }
      events.push(event);
    }
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "error",
        error: expect.objectContaining({
          stage: "task",
          code: "UNAUTHENTICATED",
          credentialValidity: "unknown",
        }),
      }),
    );
    expect(events.at(-1)).toMatchObject({ kind: "terminal", status: "failed" });
    expect(JSON.stringify(events)).not.toContain("secret");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([3, 8, 14])(
    "resumes after event %s, deduplicates the boundary and commits before terminal",
    async (count) => {
      const { store, backend, create, resume } = await setup(
        fixture.slice(0, count),
      );
      resume.mockImplementation(async () => events(fixture.slice(count - 1)));
      const result: NormalizedEvent[] = [];
      for await (const event of backend.start(backend.promptInput("Question"), {
        session: await store.inspectSession("session"),
      })) {
        if (event.kind === "terminal") {
          expect((await store.readJournal("session")).at(-1)?.kind).toBe(
            "turn.committed",
          );
        }
        result.push(event);
      }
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
      const records = await store.readJournal("session");
      expect(records).toHaveLength(2);
      expect(records.at(-1)).toMatchObject({
        kind: "turn.committed",
        status: "completed",
        outputItems: complete.steps,
      });
    },
  );

  it("recovers a lost terminal from output-only retrieval without starting another generation", async () => {
    const { store, backend, create, retrieve, resume } = await setup(
      fixture.slice(0, -1),
    );
    retrieve.mockResolvedValue(complete);
    const result = await collect(
      backend.start(backend.promptInput("Question"), {
        session: await store.inspectSession("session"),
      }),
    );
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
    const { store, backend, transport, retrieve, create } = await setup();
    const firstInput = backend.promptInput("Question");
    retrieve.mockResolvedValueOnce({
      ...complete,
      steps: [...firstInput, ...complete.steps],
    });
    await collect(
      backend.start(firstInput, {
        session: await store.inspectSession("session"),
      }),
    );
    const next = new GeminiBackend(store, transport, () => "second");
    const nextInput = next.promptInput("Follow-up");
    const history = [...firstInput, ...complete.steps, ...nextInput];
    retrieve.mockResolvedValueOnce({
      ...complete,
      steps: [...history, ...complete.steps],
    });
    await collect(
      next.start(nextInput, { session: await store.inspectSession("session") }),
    );
    expect(create.mock.calls[1]![0].input).toEqual(history);
    const committed = (await store.readJournal("session")).filter(
      (record) => record.kind === "turn.committed",
    );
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
    const { store, backend, retrieve } = await setup();
    retrieve.mockResolvedValue({
      ...complete,
      steps: [
        { type: "user_input", content: [{ type: "text", text: "different" }] },
        ...complete.steps,
      ],
    });
    await expect(
      collect(
        backend.start(backend.promptInput("Question"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toThrow("input history does not match");
    expect((await store.getMetadata("session")).status).toBe("in_progress");
    expect(
      (await store.readJournal("session")).some(
        (record) => record.kind === "turn.committed",
      ),
    ).toBe(false);
  });

  it("polls snapshots when event IDs are absent without replaying cursorless text", async () => {
    const initial = fixture.slice(0, 14).map(({ event_id, ...event }) => event);
    const { store, backend, retrieve, resume } = await setup(initial);
    retrieve
      .mockResolvedValueOnce({ id: "interaction-1", status: "in_progress" })
      .mockResolvedValue(complete);
    const result = await collect(
      backend.start(backend.promptInput("Question"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(resume).not.toHaveBeenCalled();
    expect(
      result
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("The answer.");
  });

  it("attaches after restart using trusted inflight state without validating the old stream again", async () => {
    const { store, backend, transport, retrieve, create } = await setup();
    retrieve.mockRejectedValueOnce(
      Object.assign(new Error("not reachable"), { status: 403 }),
    );
    await expect(
      collect(
        backend.start(backend.promptInput("Question"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    expect((await store.getMetadata("session")).activeTurnId).toBe("turn");
    store.close();

    const reopened = new TestRunStore(store.rootDirectory);
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const restored = new GeminiBackend(reopened, transport);
    const snapshot = await reopened.inspectSession("session");
    const result = await collect(restored.attach(snapshot));
    expect(create).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls.map(([event]) => event)).toEqual([
      ...fixture.slice(13),
    ]);
    const records = await reopened.readJournal("session");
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
    const { store, backend, create, retrieve } = await setup();
    const commit = vi
      .spyOn(store, "recordTurnOutput")
      .mockRejectedValueOnce(new Error("disk unavailable"));
    retrieve.mockResolvedValue(complete);
    await expect(
      collect(
        backend.start(backend.promptInput("Question"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    expect((await store.inspectSession("session")).inflight?.status).toBe(
      "completed",
    );
    commit.mockRestore();
    const calls = retrieve.mock.calls.length;
    await collect(backend.attach(await store.inspectSession("session")));
    expect(retrieve).toHaveBeenCalledTimes(calls);
    expect(create).toHaveBeenCalledTimes(1);
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "completed",
    });
  });

  it.each(["failed", "incomplete", "cancelled"])(
    "preserves remote terminal %s after a read disconnect",
    async (status) => {
      const { store, backend, retrieve } = await setup();
      retrieve.mockResolvedValue({ ...complete, status });
      const result = await collect(
        backend.start(backend.promptInput("Question"), {
          session: await store.inspectSession("session"),
        }),
      );
      expect(result.at(-1)).toMatchObject({ kind: "terminal", status });
      expect((await store.getMetadata("session")).activeTurnId).toBeUndefined();
    },
  );

  it("confirms server cancellation and retains completed output if completion wins", async () => {
    const { store, backend, cancel } = await setup();
    const iterator = backend.start(backend.promptInput("Question"), {
      session: await store.inspectSession("session"),
    });
    await iterator.next();
    await iterator.return(undefined);
    const snapshot = await store.inspectSession("session");
    cancel.mockResolvedValue(complete);
    expect(await backend.cancelOrphaned(snapshot)).toMatchObject({
      sourceType: "interaction.cancel",
      status: "completed",
    });
    expect(cancel).toHaveBeenCalledWith("interaction-1");
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      status: "completed",
      outputItems: complete.steps,
    });
  });

  it("retains ownership after a failed cancellation so retry cannot silently duplicate work", async () => {
    const { store, backend, cancel } = await setup();
    const iterator = backend.start(backend.promptInput("Question"), {
      session: await store.inspectSession("session"),
    });
    await iterator.next();
    await iterator.return(undefined);
    cancel.mockRejectedValue(
      Object.assign(new Error("unavailable"), { status: 503 }),
    );
    await expect(
      backend.cancelOrphaned(await store.inspectSession("session")),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    expect((await store.getMetadata("session")).activeTurnId).toBe("turn");
    expect(
      (await store.readJournal("session")).some(
        (record) => record.kind === "turn.committed",
      ),
    ).toBe(false);
  });

  it("retrieves completed output when the server rejects cancellation of an already completed task", async () => {
    const { store, backend, cancel, retrieve } = await setup();
    const iterator = backend.start(backend.promptInput("Question"), {
      session: await store.inspectSession("session"),
    });
    await iterator.next();
    await iterator.return(undefined);
    cancel.mockRejectedValue(
      Object.assign(new Error("already completed"), { status: 400 }),
    );
    retrieve.mockResolvedValue(complete);
    expect(await backend.cancelOrphaned(await store.inspectSession("session"))).toMatchObject(
      { status: "completed" },
    );
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      status: "completed",
      outputItems: complete.steps,
    });
  });

  it("retries a transient retrieval failure without repeating create", async () => {
    const { store, backend, create, retrieve } = await setup(
      fixture.slice(0, -1),
    );
    retrieve
      .mockRejectedValueOnce(
        Object.assign(new Error("unavailable"), { status: 503 }),
      )
      .mockResolvedValue(complete);
    await collect(
      backend.start(backend.promptInput("Question"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledTimes(2);
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("preserves local event indices when a rejected provider error is followed by successful retrieval", async () => {
    const { store, backend, retrieve, create } = await setup([
      fixture[0]!,
      {
        event_type: "error",
        error: {
          code: 503,
          status: "UNAVAILABLE",
          message: "synthetic-private",
        },
      },
    ]);
    retrieve.mockResolvedValue(complete);
    const seenIndices: number[] = [];
    for await (const event of backend.start(backend.promptInput("Question"), {
      session: await store.inspectSession("session"),
    })) {
      if (event.eventIndex !== undefined) seenIndices.push(event.eventIndex);
    }
    const records = await store.readJournal("session");
    expect(create).toHaveBeenCalledTimes(1);
    expect(seenIndices[0]).toBe(0);
    expect(seenIndices.at(-1)).toBe(2);
    expect(JSON.stringify(records)).not.toContain("synthetic-private");
    expect(records.at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "completed",
    });
  });

  it.each(["failed", "incomplete", "cancelled"])(
    "queries a provider stream error and closes remote %s even when its snapshot drops streamed output",
    async (status) => {
      const { store, backend, retrieve, create } = await setup([
        ...fixture.slice(0, 14),
        {
          event_type: "error",
          error: { code: "UNAUTHENTICATED", message: "synthetic-private" },
        },
      ]);
      const input = backend.promptInput("Question");
      retrieve.mockResolvedValue({
        id: "interaction-1",
        status,
        steps: input,
        errors: [{ code: "UNAUTHENTICATED" }],
      });
      const result = await collect(
        backend.start(input, {
          session: await store.inspectSession("session"),
        }),
      );
      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(result.at(-1)).toMatchObject({ kind: "terminal", status });
      const snapshot = await store.inspectSession("session");
      expect(snapshot.metadata).toMatchObject({ status });
      expect(snapshot.metadata.activeTurnId).toBeUndefined();
      expect(snapshot.records.at(-1)).toMatchObject({
        kind: "turn.committed",
        status,
        response: { errors: [{ code: "UNAUTHENTICATED" }] },
      });
      const turns = resolveTurns(snapshot.records);
      expect(analyzeTurn(turns[0]!, "gemini").finalAnswers[0]?.text).toBe(
        "The answer.",
      );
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

  it("seals turns.jsonl as cancelled and unlinks inflight.json when cancel rejects and retrieve returns requires_action (P0-2)", async () => {
    const { store, backend, cancel, retrieve } = await setup();
    const iterator = backend.start(backend.promptInput("Question"), {
      session: await store.inspectSession("session"),
    });
    await iterator.next();
    await iterator.return(undefined);

    cancel.mockRejectedValue(
      Object.assign(new Error("cannot cancel interaction in requires_action"), {
        status: 400,
      }),
    );
    retrieve.mockResolvedValue({
      id: "interaction-1",
      status: "requires_action",
      steps: [
        {
          type: "function_call",
          id: "call-1",
          name: "read_web",
          arguments: { urls: ["https://example.com"] },
          signature: "sig-requires-action",
        },
      ],
    });

    const terminal = await backend.cancelOrphaned(await store.inspectSession("session"));
    expect(terminal).toMatchObject({
      kind: "terminal",
      status: "cancelled",
      responseId: "interaction-1",
    });

    await expect(access(store.inflightPath("session"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const snapshot = await store.inspectSession("session");
    expect(snapshot.inflight).toBeUndefined();
    expect(snapshot.metadata.activeTurnId).toBeUndefined();
    expect(snapshot.metadata.status).toBe("cancelled");
    expect(snapshot.records.at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "cancelled",
      responseId: "interaction-1",
      outputItems: [
        {
          type: "function_call",
          id: "call-1",
          name: "read_web",
          signature: "sig-requires-action",
        },
      ],
    });
  });

  it("seals live abort_turn as cancelled and unlinks inflight.json when cancel rejects and retrieve returns requires_action (P0-2)", async () => {
    const { store, cancel, retrieve } = await setup();
    let notifyCreated!: () => void;
    const createdReady = new Promise<void>((resolve) => {
      notifyCreated = resolve;
    });

    const liveTransport: GeminiTransport = {
      async create(_req, signal) {
        return (async function* () {
          yield {
            event_type: "interaction.created",
            event_id: "c-live-0",
            interaction: { id: "interaction-1", status: "in_progress" },
          };
          notifyCreated();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new Error("abort-turn")),
              { once: true },
            );
          });
        })();
      },
      resume: vi.fn(async () => events([])),
      retrieve,
      cancel,
    };

    cancel.mockRejectedValue(
      Object.assign(new Error("cannot cancel interaction in requires_action"), {
        status: 400,
      }),
    );
    retrieve.mockResolvedValue({
      id: "interaction-1",
      status: "requires_action",
      steps: [
        {
          type: "function_call",
          id: "call-live",
          name: "read_web",
          arguments: { urls: ["https://example.com/live"] },
          signature: "sig-live",
        },
      ],
    });

    const liveBackend = new GeminiBackend(
      store,
      liveTransport,
      () => "live-cancel-turn",
    );
    const exec = liveBackend.start(liveBackend.promptInput("Live cancel"), {
      session: await store.inspectSession("session"),
    });
    const streamDrain = collect(exec);
    await createdReady;

    const outcome = await exec.interrupt({ kind: "abort_turn" });
    const emitted = await streamDrain;

    expect(outcome).toMatchObject({
      kind: "aborted_turn",
      status: "cancelled",
      event: {
        kind: "terminal",
        status: "cancelled",
        responseId: "interaction-1",
      },
    });
    expect(emitted.at(-1)).toMatchObject({
      kind: "terminal",
      status: "cancelled",
      responseId: "interaction-1",
    });
    await expect(access(store.inflightPath("session"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const snapshot = await store.inspectSession("session");
    expect(snapshot.inflight).toBeUndefined();
    expect(snapshot.metadata.status).toBe("cancelled");
    expect(snapshot.records.at(-1)).toMatchObject({
      kind: "turn.committed",
      turnId: "live-cancel-turn",
      status: "cancelled",
    });
  });

  it("classifies legacy foreground attach as CodedDomainError conflict and seals cleanly on cancel", async () => {
    const { store, backend } = await setup();
    await store.beginTurn(
      "session",
      "fg-turn",
      backend.promptInput("Foreground"),
      {
        model: "gemini-4-argon",
        background: false,
        stream: true,
        store: false,
        tools: [],
      },
    );
    await store.checkpointTurn("session", "fg-turn", {
      status: "in_progress",
      responseId: "fg-task-1",
      flush: true,
    });

    let attachErr: unknown;
    try {
      await collect(backend.attach(await store.inspectSession("session")));
    } catch (error) {
      attachErr = error;
    }
    expect(attachErr).toBeInstanceOf(ForegroundInteractionNotResumableError);
    expect(isCodedDomainError(attachErr)).toBe(true);
    if (isCodedDomainError(attachErr)) {
      expect(attachErr.code).toBe("foreground_not_resumable");
      expect(attachErr.domainCategory).toBe("conflict");
    }

    const cancelled = await backend.cancelOrphaned(await store.inspectSession("session"));
    expect(cancelled).toMatchObject({
      kind: "terminal",
      status: "cancelled",
      sourceType: "local.abort",
    });
    await expect(access(store.inflightPath("session"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
