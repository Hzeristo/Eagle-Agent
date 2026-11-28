import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analyzeTurn,
  buildFoldedHistoryFromTurns,
  composeLocalToolHost,
  resolveTurns,
  RunInterruptedError,
  type JsonObject,
  type NormalizedEvent,
  type SessionBinding,
} from "@mas-chat/protocol";
import { RunJournalStore, StateStore } from "@mas-chat/storage";
import { GeminiBackend } from "./backend.js";
import { createGeminiBackend } from "./factory.js";
import { GeminiAssembler } from "./reducer.js";
import { buildGeminiRequest } from "./request.js";
import type { GeminiTransport } from "./transport.js";

const codeFixture: JsonObject[] = (
  await readFile(
    new URL("../test/fixtures/code-execution.jsonl", import.meta.url),
    "utf8",
  )
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as JsonObject);
const fixture: JsonObject[] = (
  await readFile(
    new URL("../test/fixtures/search.jsonl", import.meta.url),
    "utf8",
  )
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as JsonObject);
const roots: string[] = [];
const binding = {
  provider: "gemini",
  api: "interactions",
  model: "gemini-4-argon",
} as const;
const options = {
  developerPrompt: "base",
  sessionFollowingInstruction: "follow",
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

async function setup(stream: JsonObject[] = fixture) {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-gemini-"));
  roots.push(root);
  const store = new TestRunStore(root);
  await store.createSession("session", binding);
  const requests: ReturnType<typeof buildGeminiRequest>[] = [];
  let next = stream;
  const transport: GeminiTransport = {
    resume: vi.fn(async () =>
      (async function* () {
        yield* structuredClone(next);
      })(),
    ),
    retrieve: vi.fn(async (): Promise<JsonObject> => {
      throw Object.assign(new Error("fixture unavailable"), { status: 404 });
    }),
    cancel: vi.fn(
      async (): Promise<JsonObject> => ({
        id: "interaction-1",
        status: "cancelled",
        steps: [],
      }),
    ),
    async create(request) {
      requests.push(structuredClone(request));
      return (async function* () {
        for (const event of next) yield structuredClone(event);
      })();
    },
  };
  let turn = 0;
  return {
    store,
    requests,
    transport,
    backend: new GeminiBackend(store, transport, () => `turn-${++turn}`),
    next: (events: JsonObject[]) => {
      next = events;
    },
  };
}
async function collect(stream: AsyncIterable<NormalizedEvent>) {
  const events: NormalizedEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
afterEach(async () => {
  vi.restoreAllMocks();
  StateStore.closeAll();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Gemini native background backend", () => {
  it.each([
    {
      webSearch: true,
      codeExecution: true,
      tools: ["google_search", "code_execution"],
    },
    { webSearch: false, codeExecution: true, tools: ["code_execution"] },
    { webSearch: true, codeExecution: false, tools: ["google_search"] },
    { webSearch: false, codeExecution: false, tools: [] },
    {
      webSearch: true,
      codeExecution: true,
      urlContext: true,
      tools: ["google_search", "code_execution", "url_context"],
    },
    {
      webSearch: false,
      codeExecution: false,
      urlContext: true,
      tools: ["url_context"],
    },
  ])(
    "binds hosted tools independently in the factory: $tools",
    async (settings) => {
      const { store, transport, requests } = await setup(codeFixture);
      const backend = createGeminiBackend(
        {
          apiKey: "fixture-key",
          baseURL: "https://example.com",
          model: binding.model,
          webSearch: settings.webSearch,
          codeExecution: settings.codeExecution,
          ...("urlContext" in settings
            ? { urlContext: settings.urlContext }
            : {}),
        },
        { store, transport },
      );
      await collect(
        backend.start(backend.promptInput("Calculate"), {
          ...options,
          session: await store.inspectSession("session"),
        }),
      );
      expect(requests[0]!.tools.map((tool) => tool.type)).toEqual(
        settings.tools,
      );
      const committed = (await store.readJournal("session")).find(
        (record) => record.kind === "turn.committed",
      )!;
      expect(committed.configuration.tools).toEqual(requests[0]!.tools);
      expect(committed.configuration.idleTimeoutMs).toBe(1_800_000);
    },
  );

  it("persists code, results and signatures before terminal, then replays them after restart", async () => {
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const { store, backend, transport, requests } = await setup([
      ...codeFixture.slice(0, 11),
      codeFixture[10]!,
      ...codeFixture.slice(11),
    ]);
    const events: NormalizedEvent[] = [];
    for await (const event of backend.start(backend.promptInput("Calculate"), {
      ...options,
      session: await store.inspectSession("session"),
    })) {
      const snapshot = await store.inspectSession("session");
      if (event.kind === "terminal") {
        expect(snapshot.records.at(-1)?.kind).toBe("turn.committed");
      } else {
        expect(snapshot.metadata.lastEventIndex).toBe(event.eventIndex);
      }
      analyzeTurn(
        resolveTurns(snapshot.records, snapshot.inflight)[0]!,
        "gemini",
      );
      events.push(event);
    }
    expect(accept).toHaveBeenCalledTimes(codeFixture.length + 1);
    const records = await store.readJournal("session");
    expect(records).toHaveLength(2);
    const committed = records.find(
      (record) => record.kind === "turn.committed",
    )!;
    expect(committed.outputItems[1]).toMatchObject({
      type: "code_execution_call",
      id: "code-1",
      arguments: { code: "print(total)", language: "python" },
      signature: "synthetic-code-call-1-signature",
    });
    expect(committed.outputItems[2]).toMatchObject({
      type: "code_execution_result",
      call_id: "code-1",
      is_error: true,
      result: "NameError: name 'total' is not defined\n",
    });
    expect(committed.outputItems[3]).toMatchObject({
      type: "code_execution_call",
      arguments: { code: "print(sum(range(1, 11)))" },
    });
    expect(committed.outputItems[4]).toMatchObject({
      type: "code_execution_result",
      call_id: "code-2",
      result: "55\n",
      signature: "synthetic-code-result-2-signature",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        toolType: "code_execution_result",
        status: "failed",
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
    ).toBe("55");
    expect(JSON.stringify(events)).not.toMatch(
      /synthetic-code|print\(|NameError/,
    );
    store.close();
    const reopened = new TestRunStore(store.rootDirectory);
    const snapshot = await reopened.inspectSession("session");
    const next = createGeminiBackend(
      {
        apiKey: "fixture-key",
        baseURL: "https://example.com",
        model: binding.model,
        codeExecution: true,
      },
      { store: reopened, transport },
    );
    await collect(
      next.start(next.promptInput("Recall"), { ...options, session: snapshot }),
    );
    expect(requests[1]!.input).toEqual([
      ...committed.inputItems,
      ...committed.outputItems,
      ...next.promptInput("Recall"),
    ]);
    expect(
      analyzeTurn(resolveTurns(snapshot.records)[0]!, "gemini").finalAnswers[0]
        ?.text,
    ).toBe("55");
  });

  it("accepts code steps supplied only by a terminal snapshot", async () => {
    const { store, backend } = await setup([
      codeFixture[0]!,
      {
        event_type: "interaction.completed",
        interaction: {
          status: "completed",
          steps: [
            {
              type: "code_execution_call",
              id: "code",
              arguments: { language: "python", code: "print(55)" },
              signature: "synthetic-call",
            },
            {
              type: "code_execution_result",
              call_id: "code",
              result: "55\n",
              signature: "synthetic-result",
            },
            { type: "model_output", content: [{ type: "text", text: "55" }] },
          ],
        },
      },
    ]);
    const events = await collect(
      backend.start(backend.promptInput("Calculate"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        toolType: "code_execution_call",
        status: "completed",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        toolType: "code_execution_result",
        status: "completed",
      }),
    );
    expect(events.at(-1)).toMatchObject({ status: "completed" });
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      kind: "turn.committed",
      outputItems: expect.any(Array),
    });
  });

  it("accepts each provider event once even while projecting every live update", async () => {
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const { backend, store } = await setup();
    for await (const _event of backend.start(backend.promptInput("Question"), {
      ...options,
      session: await store.inspectSession("session"),
    })) {
      const snapshot = await store.inspectSession("session");
      analyzeTurn(
        resolveTurns(snapshot.records, snapshot.inflight)[0]!,
        "gemini",
      );
    }
    expect(accept.mock.calls.map(([event]) => event)).toEqual(fixture);
  });

  it("supports stateless streams that omit provider IDs and the initial status", async () => {
    const events = (
      await readFile(
        new URL("../test/fixtures/stateless-no-id.jsonl", import.meta.url),
        "utf8",
      )
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JsonObject);
    const { backend, store, requests } = await setup(events);
    const first = await collect(
      backend.start(backend.promptInput("Question"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    const snapshot = await store.inspectSession("session");
    expect(snapshot.metadata.status).toBe("completed");
    expect(snapshot.metadata.responseId).toBeUndefined();
    expect(first.every((event) => event.responseId === undefined)).toBe(true);
    const answer = first.find((event) => event.kind === "assistant_text")!;
    expect(answer).toMatchObject({ itemId: "turn-1:step:1", delta: "OK" });
    const projected = analyzeTurn(resolveTurns(snapshot.records)[0]!, "gemini");
    expect(projected.finalAnswers[0]?.id).toBe(answer.itemId);
    await collect(
      backend.start(backend.promptInput("Again"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    expect((requests[1]!.input as unknown[]).slice(1, 3)).toEqual([
      { type: "thought", signature: "synthetic-stateless-signature" },
      { type: "model_output", content: [{ type: "text", text: "OK" }] },
    ]);
  });

  it("commits complete steps before the terminal and replays signatures verbatim on turn two", async () => {
    const { backend, store, requests } = await setup();
    const input = backend.promptInput("Question");
    const emitted: NormalizedEvent[] = [];
    for await (const event of backend.start(input, {
      ...options,
      session: await store.inspectSession("session"),
    })) {
      const snapshot = await store.inspectSession("session");
      if (event.kind === "terminal") {
        expect(snapshot.records.at(-1)?.kind).toBe("turn.committed");
      } else {
        expect(snapshot.metadata.lastEventIndex).toBe(event.eventIndex);
      }
      emitted.push(event);
    }
    const records = await store.readJournal("session");
    const committed = records.find(
      (record) => record.kind === "turn.committed",
    )!;
    expect(committed.outputItems.map((step) => step.type)).toEqual([
      "thought",
      "google_search_call",
      "google_search_result",
      "model_output",
    ]);
    expect(
      committed.outputItems.slice(0, 3).map((step) => step.signature),
    ).toEqual([
      "synthetic-thought-signature",
      "synthetic-call-signature",
      "synthetic-result-signature",
    ]);
    expect(
      emitted
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("The answer.");
    expect(
      emitted
        .filter((event) => event.kind === "reasoning")
        .map((event) => event.delta)
        .join(""),
    ).toBe("Check the source.");
    expect(emitted.filter((event) => event.kind === "annotation")).toHaveLength(
      1,
    );
    expect(JSON.stringify(emitted)).not.toContain(
      "synthetic-thought-signature",
    );
    await collect(
      backend.start(backend.promptInput("Follow-up"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    expect(requests[1]?.input).toEqual([
      ...input,
      ...committed.outputItems,
      ...backend.promptInput("Follow-up"),
    ]);
    expect(requests.map((request) => request.system_instruction)).toEqual([
      "base\n\nfollow",
      "base\n\nfollow",
    ]);
    expect(
      requests.every(
        (request) =>
          request.store === true &&
          request.background === true &&
          request.stream === true,
      ),
    ).toBe(true);
    expect(
      requests.every((request) => !("previous_interaction_id" in request)),
    ).toBe(true);
  });

  it("ignores repeated opaque event IDs without duplicating native or visible text", async () => {
    const { backend, store } = await setup([
      ...fixture.slice(0, 14),
      fixture[13]!,
      ...fixture.slice(14),
    ]);
    const events = await collect(
      backend.start(backend.promptInput("Question"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    expect(
      events
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("The answer.");
    expect(await store.readJournal("session")).toHaveLength(2);
  });

  it.each(["failed", "incomplete", "cancelled", "budget_exceeded"])(
    "does not replay partial output for %s",
    async (terminal) => {
      const events = structuredClone(fixture);
      events[events.length - 1] = {
        event_type: "interaction.completed",
        interaction: { id: "interaction-1", status: terminal },
      };
      const { backend, store } = await setup(events);
      await collect(
        backend.start(backend.promptInput("Question"), {
          ...options,
          session: await store.inspectSession("session"),
        }),
      );
      const records = await store.readJournal("session");
      expect((await store.getMetadata("session")).status).toBe(
        terminal === "budget_exceeded" ? "incomplete" : terminal,
      );
      expect(
        buildFoldedHistoryFromTurns(
          resolveTurns(records),
          "gemini",
          "turn-1",
          null,
        ).history,
      ).toEqual(backend.promptInput("Question"));
      expect(
        analyzeTurn(resolveTurns(records)[0]!, "gemini").finalAnswers[0]?.text,
      ).toBe("The answer.");
    },
  );

  it.each([
    { label: "EOF", events: fixture.slice(0, -1) },
    {
      label: "error",
      events: [
        ...fixture.slice(0, 3),
        { event_type: "error", error: { message: "synthetic-secret" } },
      ],
    },
    {
      label: "unknown delta",
      events: [
        ...fixture.slice(0, 3),
        {
          event_type: "step.delta",
          index: 0,
          delta: { type: "future_native_state", signature: "synthetic-secret" },
        },
      ],
    },
    {
      label: "requires action",
      events: [
        fixture[0]!,
        {
          event_type: "interaction.status_update",
          interaction_id: "interaction-1",
          status: "requires_action",
        },
      ],
    },
  ])(
    "preserves the task for attach/cancel after $label",
    async ({ label, events }) => {
      const { backend, store } = await setup(events as JsonObject[]);
      await expect(
        collect(
          backend.start(backend.promptInput("Question"), {
            ...options,
            session: await store.inspectSession("session"),
          }),
        ),
      ).rejects.toThrow(RunInterruptedError);
      const snapshot = await store.inspectSession("session");
      expect(snapshot.metadata.activeTurnId).toBe("turn-1");
      expect(snapshot.metadata.responseId).toBe("interaction-1");
      expect(
        snapshot.records.some((record) => record.kind === "turn.committed"),
      ).toBe(false);
      expect(() =>
        buildFoldedHistoryFromTurns(
          resolveTurns(snapshot.records, snapshot.inflight),
          "gemini",
          "turn-1",
          null,
        ),
      ).toThrow("active");
      if (label === "EOF") {
        const view = analyzeTurn(
          resolveTurns(snapshot.records, snapshot.inflight)[0]!,
          "gemini",
        );
        expect(view.finalAnswers[0]).toMatchObject({
          text: "The answer.",
        });
        expect(view.finalAnswers[0]?.citations).toHaveLength(1);
      }
    },
  );

  it("can stop before any provider ID without inventing an ID or replaying partial output", async () => {
    const { store, transport } = await setup();
    const abort = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const backend = new GeminiBackend(
      store,
      {
        ...transport,
        async create(_request, signal) {
          entered();
          return (async function* () {
            await new Promise<void>((_resolve, reject) =>
              signal!.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              ),
            );
            yield {};
          })();
        },
      },
      () => "stop-turn",
    );
    const running = collect(
      backend.start(backend.promptInput("Question"), {
        ...options,
        session: await store.inspectSession("session"),
        signal: abort.signal,
      }),
    );
    await started;
    const stopped = await backend.cancelOrphaned(await store.inspectSession("session"));
    abort.abort();
    await running;
    expect(stopped).toMatchObject({
      status: "cancelled",
      sourceType: "local.abort",
    });
    const metadata = await store.getMetadata("session");
    expect(metadata.responseId).toBeUndefined();
    expect(metadata.status).toBe("cancelled");
    expect(metadata.activeTurnId).toBeUndefined();
  });

  it("preserves a thought with an empty summary and only a signature", () => {
    const assembler = new GeminiAssembler();
    const events = [
      fixture[0]!,
      fixture[1]!,
      fixture[4]!,
      fixture[5]!,
      fixture.at(-1)!,
    ];
    events.forEach((event, index) => assembler.accept(event, index));
    expect(assembler.output()).toEqual([
      { type: "thought", signature: "synthetic-thought-signature" },
    ]);
  });

  it("keeps unknown metadata locally without emitting raw native state to the UI", () => {
    const assembler = new GeminiAssembler();
    assembler.accept(fixture[0]!, 0);
    expect(
      assembler.accept(
        { event_type: "provider.metadata", signature: "private" },
        1,
      ).events,
    ).toEqual([]);
  });

  it("preserves metadata on streamed thought summary content", () => {
    const assembler = new GeminiAssembler();
    assembler.accept(fixture[0]!, 0);
    assembler.accept(fixture[1]!, 1);
    assembler.accept(
      {
        event_type: "step.delta",
        index: 0,
        delta: {
          type: "thought_summary",
          content: {
            type: "text",
            text: "Summary",
            annotations: [{ type: "url_citation", url: "https://example.com" }],
          },
        },
      },
      2,
    );
    expect(assembler.output()[0]?.summary).toEqual([
      {
        type: "text",
        text: "Summary",
        annotations: [{ type: "url_citation", url: "https://example.com" }],
      },
    ]);
  });

  it("uses native terminal steps when the provider emits no step deltas", () => {
    const assembler = new GeminiAssembler();
    assembler.accept(fixture[0]!, 0);
    const steps = [
      { type: "thought", signature: "signed-state" },
      {
        type: "model_output",
        content: [{ type: "text", text: "Snapshot answer" }],
      },
    ];
    const result = assembler.accept(
      {
        event_type: "interaction.completed",
        interaction: { id: "interaction-1", status: "completed", steps },
      },
      1,
    );
    expect(assembler.output()).toEqual(steps);
    expect(
      result.events.filter((event) => event.kind === "assistant_text"),
    ).toHaveLength(1);
    expect(result.events.at(-1)?.kind).toBe("terminal");
  });

  it("accepts pre-ID metadata without publishing it or inventing a provider ID", async () => {
    const metadata: JsonObject = {
      event_type: "provider.metadata",
      event_id: "sideband",
      diagnostics: { internal: true },
    };
    const { backend, store } = await setup([metadata, metadata, ...fixture]);
    const events = await collect(
      backend.start(backend.promptInput("Question"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    expect(events[0]?.eventIndex).toBe(1);
    expect(
      events.some((event) => event.sourceType === "provider.metadata"),
    ).toBe(false);
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("commits the terminal native snapshot despite different summary segmentation or added native fields", async () => {
    const complete: JsonObject[] = [
      {
        type: "thought",
        signature: "final-signature",
        summary: [{ type: "text", text: "Check the source." }],
        native_metadata: { retained: true },
      },
      {
        type: "google_search_call",
        id: "search-1",
        arguments: { queries: ["official source"] },
        signature: "final-tool-signature",
      },
      {
        type: "google_search_result",
        call_id: "search-1",
        result: [{ search_suggestions: "synthetic search result" }],
        signature: "final-result-signature",
      },
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "The answer.",
            annotations: [
              {
                type: "url_citation",
                url: "https://example.com/final",
                title: "Final source",
              },
            ],
          },
        ],
      },
    ];
    const final: JsonObject = {
      event_type: "interaction.completed",
      interaction: {
        id: "interaction-1",
        status: "completed",
        steps: complete,
      },
    };
    const { backend, store, requests } = await setup([
      ...fixture.slice(0, -1),
      final,
    ]);
    const events = await collect(
      backend.start(backend.promptInput("Question"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    expect(
      events
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("The answer.");
    expect(
      events.filter((event) => event.kind === "citations").at(-1),
    ).toMatchObject({
      citations: [{ url: "https://example.com/final", title: "Final source" }],
    });
    const committed = (await store.readJournal("session")).find(
      (record) => record.kind === "turn.committed",
    )!;
    expect(committed.outputItems).toEqual(complete);
    await collect(
      backend.start(backend.promptInput("Again"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    expect((requests[1]!.input as unknown[]).slice(1, 5)).toEqual(complete);
  });

  it("still rejects a genuinely conflicting terminal answer", async () => {
    const events = [
      fixture[0]!,
      {
        event_type: "step.start",
        index: 0,
        step: {
          type: "model_output",
          content: [{ type: "text", text: "Streamed" }],
        },
      },
      {
        event_type: "interaction.completed",
        interaction: {
          id: "interaction-1",
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: "Different" }],
            },
          ],
        },
      },
    ];
    const { backend, store } = await setup(events as JsonObject[]);
    await expect(
      collect(
        backend.start(backend.promptInput("Question"), {
          ...options,
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toThrow("terminal text disagrees");
    const snapshot = await store.inspectSession("session");
    expect(snapshot.metadata.activeTurnId).toBe("turn-1");
    expect(
      analyzeTurn(
        resolveTurns(snapshot.records, snapshot.inflight)[0]!,
        "gemini",
      ).finalAnswers[0]?.text,
    ).toBe("Streamed");
  });

  it("does not concatenate repeated signatures or cumulative native tool arrays", () => {
    const assembler = new GeminiAssembler();
    const events: JsonObject[] = [
      fixture[0]!,
      {
        event_type: "step.start",
        index: 0,
        step: { type: "google_search_call", id: "search", arguments: {} },
      },
      ...[1, 2].map(() => ({
        event_type: "step.delta",
        index: 0,
        delta: {
          type: "google_search_call",
          arguments: { queries: ["query"] },
          signature: "whole-signature",
        },
      })),
      { event_type: "step.stop", index: 0 },
      {
        event_type: "interaction.completed",
        interaction: { id: "interaction-1", status: "completed" },
      },
    ];
    events.forEach((event, index) => assembler.accept(event, index));
    expect(assembler.output()).toEqual([
      {
        type: "google_search_call",
        id: "search",
        arguments: { queries: ["query"] },
        signature: "whole-signature",
      },
    ]);
  });

  it("requires a terminal snapshot to disambiguate conflicting tool arrays", () => {
    const assembler = new GeminiAssembler();
    [
      fixture[0]!,
      {
        event_type: "step.start",
        index: 0,
        step: { type: "google_search_result", call_id: "search", result: [] },
      },
      {
        event_type: "step.delta",
        index: 0,
        delta: {
          type: "google_search_result",
          result: [{ search_suggestions: "one" }],
        },
      },
      {
        event_type: "step.delta",
        index: 0,
        delta: {
          type: "google_search_result",
          result: [{ search_suggestions: "two" }],
        },
      },
      { event_type: "step.stop", index: 0 },
    ].forEach((event, index) => assembler.accept(event as JsonObject, index));
    expect(() =>
      assembler.accept(
        {
          event_type: "interaction.completed",
          interaction: { id: "interaction-1", status: "completed" },
        },
        5,
      ),
    ).toThrow("require a terminal native snapshot");
    const output = [
      {
        type: "google_search_result",
        call_id: "search",
        result: [{ search_suggestions: "one" }, { search_suggestions: "two" }],
        signature: "final",
      },
    ];
    assembler.accept(
      {
        event_type: "interaction.completed",
        interaction: {
          id: "interaction-1",
          status: "completed",
          steps: output,
        },
      },
      6,
    );
    expect(assembler.output()).toEqual(output);
  });

  it("preserves sanitized stream error diagnostics while excluding echoed credentials from inflight state", async () => {
    const { backend, store } = await setup([
      fixture[0]!,
      {
        event_type: "error",
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "echo-secret-key request payload",
        },
      },
    ]);
    await expect(
      collect(
        backend.start(backend.promptInput("Question"), {
          ...options,
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toThrow(RunInterruptedError);
    const rawInflight = await readFile(store.inflightPath("session"), "utf8");
    expect(rawInflight).not.toContain("echo-secret-key");
    expect(JSON.parse(rawInflight)).toMatchObject({
      diagnostic: {
        category: "rate_limit",
        stage: "stream",
        status: 429,
        code: "RESOURCE_EXHAUSTED",
      },
    });
  });

  it("retains a streamed signature when the terminal snapshot omits that optional field", () => {
    const assembler = new GeminiAssembler();
    [fixture[0]!, fixture[1]!, fixture[4]!, fixture[5]!].forEach(
      (event, index) => assembler.accept(event, index),
    );
    assembler.accept(
      {
        event_type: "interaction.completed",
        interaction: {
          id: "interaction-1",
          status: "completed",
          steps: [{ type: "thought", summary: [] }],
        },
      },
      4,
    );
    expect(assembler.output()).toEqual([
      {
        type: "thought",
        summary: [],
        signature: "synthetic-thought-signature",
      },
    ]);
  });

  it("folds cold Gemini tool turns across Epochs without polluting model_output and preserves attach prefix stripping", async () => {
    const { store, requests, transport, next } = await setup(codeFixture);
    let turnSeq = 0;
    const backend = new GeminiBackend(store, transport, () => `gturn-${++turnSeq}`);

    // Turn 1: hosted code_execution tool turn (cold candidate once T2..T3 fill hot tail)
    await collect(
      backend.start(backend.promptInput("Turn 1 tool check"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    await store.setTurnDigest(
      "session",
      "gturn-1",
      "- 已通过演算脚本核验计数，无额外异常。",
    );

    // Turn 2 & Turn 3: fill HOT_TURNS = 2 tail
    next(fixture);
    await collect(
      backend.start(backend.promptInput("Turn 2"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    await collect(
      backend.start(backend.promptInput("Turn 3"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );

    // Turn 4 with low foldTriggerChars = 10: folds gturn-1, keeps gturn-2 & gturn-3 hot!
    // Simulate a stream interruption after task ID acquisition, then attach() via retrieve()!
    next([
      fixture[0]!,
      {
        event_type: "error",
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "stream drop after task id",
        },
      },
    ]);
    await expect(
      collect(
        backend.start(backend.promptInput("Turn 4 after fold"), {
          ...options,
          foldTriggerChars: 10,
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toThrow(RunInterruptedError);

    const turn4Req = requests.at(-1)!;
    const firstStep = turn4Req.input[0] as unknown as JsonObject;
    const secondStep = turn4Req.input[1] as unknown as JsonObject;
    expect(firstStep.type).toBe("user_input");
    expect(JSON.stringify(firstStep)).toContain("<folded_tool_trace>");
    expect(JSON.stringify(firstStep)).toContain("已通过演算脚本核验计数");
    expect(secondStep.type).toBe("model_output");
    expect(JSON.stringify(secondStep)).not.toContain("folded_tool_trace");

    // Verify attach() reconstructs the exact folded submittedInput so retrieve() prefix-stripping succeeds!
    const createdTaskId = (await store.getMetadata("session")).responseId!;
    vi.mocked(transport.retrieve).mockResolvedValueOnce({
      id: createdTaskId,
      status: "completed",
      steps: [
        ...(turn4Req.input as unknown as JsonObject[]),
        {
          type: "thought",
          signature: "sig-4",
          summary: [{ type: "text", text: "Resumed" }],
        },
        {
          type: "model_output",
          content: [{ type: "text", text: "Recovered answer 4" }],
        },
      ],
    });
    const attachedEvents = await collect(
      backend.attach(await store.inspectSession("session")),
    );
    expect(attachedEvents.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    const allTurns = resolveTurns(await store.readJournal("session"));
    const committed4 = allTurns.find((t) => t.turnId === "gturn-4")!;
    expect(committed4.configuration.foldedThroughTurnId).toBe("gturn-1");
    expect(committed4.outputItems).toHaveLength(2);
  });

  it("skips GeminiAssembler.toCheckpoint and output on non-flushing streaming deltas (P1-2 O(1) memory)", async () => {
    const deltaCount = 20;
    const manyDeltasStream: JsonObject[] = [
      {
        event_type: "interaction.created",
        event_id: "ev-created",
        interaction: { id: "interaction-o1", status: "in_progress" },
      },
      {
        event_type: "step.start",
        event_id: "ev-start",
        index: 0,
        step: { type: "model_output" },
      },
      ...Array.from({ length: deltaCount }, (_, idx) => ({
        event_type: "step.delta",
        event_id: `ev-delta-${idx}`,
        index: 0,
        delta: { type: "text", text: `chunk-${idx} ` },
      })),
      { event_type: "step.stop", event_id: "ev-stop", index: 0 },
      {
        event_type: "interaction.completed",
        event_id: "ev-done",
        interaction: {
          id: "interaction-o1",
          status: "completed",
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: Array.from(
                    { length: deltaCount },
                    (_, idx) => `chunk-${idx} `,
                  ).join(""),
                },
              ],
            },
          ],
        },
      },
    ];
    const { backend, store } = await setup(manyDeltasStream);
    const toCheckpointSpy = vi.spyOn(GeminiAssembler.prototype, "toCheckpoint");
    const outputSpy = vi.spyOn(GeminiAssembler.prototype, "output");

    const emitted = await collect(
      backend.start(backend.promptInput("Stream 20 chunks"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );

    expect(emitted.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    // Only materialized at initial responseId acquisition + terminal milestone (2 times, never per delta!).
    expect(toCheckpointSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(outputSpy.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("threads custom toolHost.specs into cold-turn folding across start() and attach() (P1-1)", async () => {
    const customToolHost = composeLocalToolHost([
      {
        name: "custom-archive-pack",
        definitions: [
          {
            name: "archive_lookup",
            capability: "public_web",
            mutability: "read_only",
            description: "Lookup archive item",
            parameters: {
              type: "object",
              properties: { entry_key: { type: "string" } },
              required: ["entry_key"],
            },
          },
        ],
        specs: {
          archive_lookup: {
            kind: "local",
            name: "archive_lookup",
            formatMechanicalStub: (part) =>
              `custom_archive(${String(part.arguments?.entry_key ?? "?")})`,
            foldHint: "自定义档案工具提示：可通过 archive_lookup 重查。",
          },
        },
        execute: async () => ({
          ok: true,
          body: "x".repeat(400),
        }),
      },
    ]);

    const toolTurnEvents: JsonObject[] = [
      {
        event_type: "interaction.created",
        event_id: "tc-0",
        interaction: { id: "spec-task-0", status: "in_progress" },
      },
      {
        event_type: "step.start",
        event_id: "ts-0",
        index: 0,
        step: {
          type: "function_call",
          id: "acall-1",
          name: "archive_lookup",
          arguments: { entry_key: "MS-42" },
          signature: "sig-archive",
        },
      },
      { event_type: "step.stop", event_id: "tst-0", index: 0 },
      {
        event_type: "interaction.completed",
        event_id: "td-0",
        interaction: { id: "spec-task-0", status: "requires_action" },
      },
    ];

    const { store, requests, transport } = await setup(fixture);
    let createCall = 0;
    const specTransport: GeminiTransport = {
      ...transport,
      async create(req) {
        requests.push(structuredClone(req));
        createCall += 1;
        if (createCall === 1) {
          return (async function* () {
            yield* structuredClone(toolTurnEvents);
          })();
        }
        if (createCall === 5) {
          return (async function* () {
            yield fixture[0]!;
            yield {
              event_type: "error",
              error: { code: 503, status: "UNAVAILABLE", message: "drop" },
            };
          })();
        }
        return (async function* () {
          yield* structuredClone(fixture);
        })();
      },
    };

    let seq = 0;
    const backend = new GeminiBackend(
      store,
      specTransport,
      () => `sturn-${++seq}`,
      {},
      customToolHost,
    );

    // Turn 1 (calls archive_lookup -> continuation -> completes)
    await collect(
      backend.start(backend.promptInput("Turn 1 archive"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    // Turn 2 & Turn 3 fill HOT_TURNS = 2
    await collect(
      backend.start(backend.promptInput("Turn 2"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );
    await collect(
      backend.start(backend.promptInput("Turn 3"), {
        ...options,
        session: await store.inspectSession("session"),
      }),
    );

    // Turn 4 folds sturn-1 using customToolHost.specs, then drops after task ID so attach() must match!
    await expect(
      collect(
        backend.start(backend.promptInput("Turn 4 folded"), {
          ...options,
          foldTriggerChars: 10,
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toThrow(RunInterruptedError);

    const turn4Req = requests.at(-1)!;
    const foldedText = JSON.stringify(turn4Req.input[0]);
    expect(foldedText).toContain("custom_archive(MS-42)");
    expect(foldedText).toContain("自定义档案工具提示");

    vi.mocked(specTransport.retrieve).mockResolvedValueOnce({
      id: "interaction-1",
      status: "completed",
      steps: [
        ...(turn4Req.input as unknown as JsonObject[]),
        {
          type: "model_output",
          content: [{ type: "text", text: "Attached with custom specs" }],
        },
      ],
    });
    const attached = await collect(
      backend.attach(await store.inspectSession("session")),
    );
    expect(attached.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
  });
});
