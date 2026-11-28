import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analyzeTurn,
  resolveTurns,
  RunInterruptedError,
  type JsonObject,
  type NormalizedEvent,
  type SessionBinding,
} from "@mas-chat/protocol";
import { RunJournalStore, StateStore } from "@mas-chat/storage";
import { createGeminiBackend } from "./factory.js";
import { GeminiAssembler } from "./reducer.js";
import type { GeminiTransport } from "./transport.js";
import type { buildGeminiRequest } from "./request.js";

const fixture: JsonObject[] = (
  await readFile(
    new URL("../test/fixtures/url-context.jsonl", import.meta.url),
    "utf8",
  )
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as JsonObject);
const expected = new GeminiAssembler();
fixture.forEach((event, index) => expected.accept(event, index));
const roots: string[] = [];
const binding = {
  provider: "gemini",
  api: "interactions",
  model: "gemini-4-argon",
} as const;
const config = {
  apiKey: "fixture-key",
  baseURL: "https://example.com",
  model: binding.model,
  webSearch: true,
  codeExecution: true,
  urlContext: true,
};
const stream = async function* (values: JsonObject[]) {
  yield* structuredClone(values);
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

async function setup(initial = fixture) {
  const directory = await mkdtemp(path.join(tmpdir(), "chatter-url-context-"));
  roots.push(directory);
  const store = new TestRunStore(directory);
  await store.createSession("session", binding);
  const requests: ReturnType<typeof buildGeminiRequest>[] = [];
  const transport: GeminiTransport = {
    create: vi.fn(async (request) => {
      requests.push(structuredClone(request));
      return stream(initial);
    }),
    resume: vi.fn(async () => stream(fixture.slice(13))),
    retrieve: vi.fn(async () => ({
      id: "interaction-url",
      status: "in_progress",
    })),
    cancel: vi.fn(async () => ({
      id: "interaction-url",
      status: "cancelled",
      steps: [],
    })),
  };
  let id = 0;
  const backend = createGeminiBackend(config, {
    store,
    transport,
    ids: () => `turn-${++id}`,
  });
  return { store, transport, backend, requests };
}
async function collect(events: AsyncIterable<NormalizedEvent>) {
  const result: NormalizedEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}
afterEach(async () => {
  vi.restoreAllMocks();
  StateStore.closeAll();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Gemini URL Context", () => {
  it("preserves retrieval statuses and signatures, exposes citations, and replays native results after restart", async () => {
    const { store, backend, transport, requests } = await setup([
      ...fixture.slice(0, 14),
      fixture[13]!,
      ...fixture.slice(14),
    ]);
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const input = backend.promptInput("Read this URL");
    const events: NormalizedEvent[] = [];
    for await (const event of backend.start(input, {
      session: await store.inspectSession("session"),
    })) {
      const snapshot = await store.inspectSession("session");
      if (event.kind === "terminal") {
        expect(snapshot.records.at(-1)?.kind).toBe("turn.committed");
      } else {
        expect(event.eventIndex).toBe(snapshot.metadata.lastEventIndex);
      }
      analyzeTurn(
        resolveTurns(snapshot.records, snapshot.inflight)[0]!,
        "gemini",
      );
      events.push(event);
    }
    expect(accept).toHaveBeenCalledTimes(fixture.length + 1);
    const snapshot = await store.inspectSession("session");
    const committed = snapshot.records.find(
      (record) => record.kind === "turn.committed",
    )!;
    expect(committed.outputItems).toEqual(expected.output());
    expect(snapshot.records).toHaveLength(2);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        toolType: "url_context_result",
        status: "failed",
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(JSON.stringify(events)).not.toMatch(
      /synthetic-url|future_metadata|paywall|preserve-verbatim/,
    );
    expect(
      analyzeTurn(resolveTurns(snapshot.records)[0]!, "gemini")
        .finalAnswers[0],
    ).toMatchObject({
      text: "Read source.",
      citations: [{ url: "https://example.com/source", title: "Source" }],
    });
    expect(requests[0]!.tools).toEqual([
      { type: "google_search" },
      { type: "code_execution" },
      { type: "url_context" },
    ]);
    store.close();
    const reopened = new TestRunStore(store.rootDirectory);
    const next = createGeminiBackend(config, { store: reopened, transport });
    await collect(
      next.start(next.promptInput("Recall the source"), {
        session: await reopened.inspectSession("session"),
      }),
    );
    expect(requests[1]!.input).toEqual([
      ...input,
      ...committed.outputItems,
      ...next.promptInput("Recall the source"),
    ]);
  });

  it("restores an interrupted URL result without rerunning validation on prior events", async () => {
    const { store, backend, transport } = await setup(fixture.slice(0, 14));
    vi.mocked(transport.retrieve).mockRejectedValueOnce(
      Object.assign(new Error("unavailable"), { status: 403 }),
    );
    await expect(
      collect(
        backend.start(backend.promptInput("Read"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toBeInstanceOf(RunInterruptedError);
    store.close();

    const reopened = new TestRunStore(store.rootDirectory);
    const next = createGeminiBackend(config, { store: reopened, transport });
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    await collect(next.attach!(await reopened.inspectSession("session")));
    expect(vi.mocked(transport.resume)).toHaveBeenCalledWith(
      "interaction-url",
      "url:source-status",
      expect.any(AbortSignal),
    );
    expect(accept.mock.calls.map(([event]) => event)).toEqual(
      fixture.slice(13),
    );
    const committed = (await reopened.readJournal("session")).at(-1)!;
    expect(committed).toMatchObject({
      kind: "turn.committed",
      outputItems: expected.output(),
      status: "completed",
    });
  });

  it("accepts a terminal-only native URL snapshot without flattening tool data", async () => {
    const { store, backend } = await setup([
      fixture[0]!,
      {
        event_type: "interaction.completed",
        interaction: {
          id: "interaction-url",
          status: "completed",
          steps: expected.output(),
        },
      },
    ]);
    const events = await collect(
      backend.start(backend.promptInput("Read"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        toolType: "url_context_call",
        status: "completed",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "tool",
        toolType: "url_context_result",
        status: "failed",
      }),
    );
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      outputItems: expected.output(),
    });
  });
});
