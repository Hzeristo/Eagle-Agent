import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";

import {
  analyzeTurn,
  buildFoldedHistoryFromTurns,
  composeLocalToolHost,
  isCodedDomainError,
  resolveTurns,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type RunConfigurationSnapshot,
  type SessionBinding,
} from "@mas-chat/protocol";
import { RunJournalStore, StateStore } from "@mas-chat/storage";

import { OpenAIBackend } from "./backend.js";
import {
  ForegroundResponseNotAttachableError,
  ForegroundResponseNotCancellableError,
  ForegroundResponseNotResumableError,
  ResponseIdentityError,
  ResponseSequenceError,
  ResponseStreamError,
  StreamEndedWithoutTerminalError,
} from "./errors.js";
import * as streamBoundary from "./reducer.js";
import type { ResponsesTransport } from "./transport.js";

const temporaryDirectories: string[] = [];

class TestRunStore extends RunJournalStore {
  readonly #stateStore: StateStore;
  #seq = 0;

  constructor(rootDirectory: string) {
    const stateStore = new StateStore(rootDirectory);
    super({ stateStore });
    this.#stateStore = stateStore;
    this.#seq = stateStore.listEpochs().length;
  }

  async createSession(sessionId: string, binding: SessionBinding) {
    await this.#stateStore.initialize();
    const botId = `bot-${sessionId}`;
    this.#stateStore.upsertBot({
      botId,
      displayName: botId,
      binding,
      maxToolRounds: 6,
    });
    this.#stateStore.createEpoch({
      epochId: sessionId,
      botId,
      seq: ++this.#seq,
      binding,
      status: "active",
      initialBoardRev: 0,
      seenBoardRev: 0,
    });
    return this.createRunJournal(sessionId, binding);
  }

  inspectSession(sessionId: string) {
    return this.inspectRun(sessionId);
  }

  close(): void {
    this.#stateStore.close();
  }
}

async function temporaryStore(): Promise<TestRunStore> {
  const directory = await mkdtemp(path.join(tmpdir(), "mas-chat-controller-"));
  temporaryDirectories.push(directory);
  const store = new TestRunStore(directory);
  await store.createSession("session-1", {
    provider: "openai",
    api: "responses",
    model: "gpt-6-astra",
  });
  return store;
}

async function loadFixture(): Promise<JsonObject[]> {
  const text = await readFile(
    new URL("../test/fixtures/interleaved-web-search.jsonl", import.meta.url),
    "utf8",
  );
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as JsonObject);
}

async function* events(values: JsonObject[]): AsyncGenerator<JsonObject> {
  yield* values;
}

async function* eventsThenError(
  values: JsonObject[],
  error: Error,
): AsyncGenerator<JsonObject> {
  yield* values;
  throw error;
}

async function collect(
  stream: AsyncIterable<NormalizedEvent>,
): Promise<NormalizedEvent[]> {
  const collected: NormalizedEvent[] = [];
  for await (const event of stream) {
    collected.push(event);
  }
  return collected;
}

class FakeTransport implements ResponsesTransport {
  readonly createEvents: JsonObject[];
  readonly resumeEvents: JsonObject[];
  readonly createError: Error | undefined;
  readonly resumeError: Error | undefined;
  readonly streamError: Error | undefined;
  readonly rejectBackground: boolean;
  readonly requests: ResponseCreateParamsStreaming[] = [];
  readonly resumeCalls: Array<{ responseId: string; startingAfter: number }> =
    [];
  cancelResponse: JsonObject = {
    id: "resp_fixture",
    status: "cancelled",
    output: [],
  };

  constructor(options: {
    createError?: Error;
    createEvents?: JsonObject[];
    rejectBackground?: boolean;
    resumeError?: Error;
    resumeEvents?: JsonObject[];
    streamError?: Error;
  }) {
    this.createEvents = options.createEvents ?? [];
    this.resumeEvents = options.resumeEvents ?? [];
    this.createError = options.createError;
    this.resumeError = options.resumeError;
    this.streamError = options.streamError;
    this.rejectBackground = options.rejectBackground ?? false;
  }

  async create(
    request: ResponseCreateParamsStreaming,
  ): Promise<AsyncIterable<JsonObject>> {
    this.requests.push(request);
    if (request.background === true && this.rejectBackground) {
      throw Object.assign(new Error("400 Unsupported parameter: background"), {
        status: 400,
      });
    }
    if (this.createError !== undefined) {
      throw this.createError;
    }
    return this.streamError === undefined
      ? events(this.createEvents)
      : eventsThenError(this.createEvents, this.streamError);
  }

  async cancel(_responseId: string): Promise<JsonObject> {
    return this.cancelResponse;
  }

  async resume(
    responseId: string,
    startingAfter: number,
  ): Promise<AsyncIterable<JsonObject>> {
    this.resumeCalls.push({ responseId, startingAfter });
    if (this.resumeError !== undefined) {
      throw this.resumeError;
    }
    return events(this.resumeEvents);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  StateStore.closeAll();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("OpenAIBackend", () => {
  it("accepts each provider event once while projecting live in-memory updates and sealing 1 line in turns.jsonl", async () => {
    const fixture = await loadFixture();
    const accept = vi.spyOn(streamBoundary, "reduceResponseEvent");
    const store = await temporaryStore();
    const backend = new OpenAIBackend(
      store,
      new FakeTransport({ createEvents: fixture }),
    );
    for await (const _event of backend.start(
      [{ role: "user", content: "Question" }],
      { session: await store.inspectSession("session-1") },
    )) {
      const snapshot = await store.inspectSession("session-1");
      analyzeTurn(
        resolveTurns(snapshot.records, snapshot.inflight)[0]!,
        "openai",
      );
    }
    expect(accept.mock.calls.map(([, event]) => event)).toEqual(fixture);
    await expect(stat(store.inflightPath("session-1"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await store.readJournal("session-1")).toHaveLength(2);
  });

  it("ignores unsequenced Codex sideband events before and during a response", async () => {
    const store = await temporaryStore();
    const rateLimits = {
      type: "codex.rate_limits",
      plan_type: "plus",
      rate_limits: { allowed: true },
    };
    const responseMetadata = {
      type: "codex.response.metadata",
      headers: { "x-codex-turn-state": "sensitive-state" },
    };
    const otherSideband = { type: "codex.other_metadata", detail: "sideband" };
    const transport = new FakeTransport({
      createEvents: [
        rateLimits,
        responseMetadata,
        otherSideband,
        {
          type: "response.created",
          sequence_number: 0,
          response: { id: "resp-rate-limits", status: "queued", output: [] },
        },
        rateLimits,
        responseMetadata,
        otherSideband,
        {
          type: "response.completed",
          sequence_number: 1,
          response: { id: "resp-rate-limits", status: "completed", output: [] },
        },
      ],
    });
    const backend = new OpenAIBackend(
      store,
      transport,
      {},
      () => "turn-rate-limits",
    );

    const normalized = await collect(
      backend.start([{ role: "user", content: "Question" }], {
        session: await store.inspectSession("session-1"),
      }),
    );

    expect(normalized.map((event) => event.sequenceNumber)).toEqual([0, 1]);
    expect(await store.getMetadata("session-1")).toMatchObject({
      status: "completed",
      lastSequenceNumber: 1,
    });
  });

  it("accepts a terminal event after unsequenced transport timing telemetry", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createEvents: [
        {
          type: "response.created",
          sequence_number: 0,
          response: { id: "resp-timing", status: "in_progress", output: [] },
        },
        {
          type: "response.output_item.done",
          sequence_number: 40,
          output_index: 0,
          item: {
            id: "msg-timing",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [],
          },
        },
        {
          type: "responsesapi.websocket_timing",
          timing_metrics: { elapsed_ms: 10 },
        },
        {
          type: "response.completed",
          sequence_number: 41,
          response: {
            id: "resp-timing",
            status: "completed",
            output: [
              {
                id: "msg-timing",
                type: "message",
                role: "assistant",
                content: [],
              },
            ],
          },
        },
      ],
    });
    const backend = new OpenAIBackend(store, transport, {}, () => "turn-timing");

    const normalized = await collect(
      backend.start([{ role: "user", content: "Question" }], {
        session: await store.inspectSession("session-1"),
      }),
    );

    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      sequenceNumber: 41,
      status: "completed",
    });
    expect(await store.getMetadata("session-1")).toMatchObject({
      status: "completed",
      lastSequenceNumber: 41,
    });
    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "completed",
      outputItems: [expect.objectContaining({ id: "msg-timing" })],
    });
  });

  it("commits a terminal response when the provider omits its sequence number", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createEvents: [
        {
          type: "response.created",
          sequence_number: 0,
          response: {
            id: "resp-unsequenced-failed",
            status: "in_progress",
            output: [],
          },
        },
        {
          type: "response.in_progress",
          sequence_number: 1,
          response: {
            id: "resp-unsequenced-failed",
            status: "in_progress",
            output: [],
          },
        },
        {
          type: "response.failed",
          response: {
            id: "resp-unsequenced-failed",
            status: "failed",
            output: [],
          },
        },
      ],
    });
    const backend = new OpenAIBackend(
      store,
      transport,
      {},
      () => "turn-unsequenced-failed",
    );

    const normalized = await collect(
      backend.start([{ role: "user", content: "Question" }], {
        session: await store.inspectSession("session-1"),
      }),
    );

    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      status: "failed",
    });
    expect(normalized.at(-1)?.sequenceNumber).toBeUndefined();
    expect(await store.getMetadata("session-1")).toMatchObject({
      status: "failed",
      lastSequenceNumber: 1,
    });
  });

  it("resumes an unsequenced bootstrap before zero and ignores duplicate delivery", async () => {
    const store = await temporaryStore();
    await store.beginTurn(
      "session-1",
      "turn-bootstrap",
      [{ role: "user", content: "Question" }],
      {
        model: "test-model",
        background: true,
        stream: true,
        store: false,
        reasoning: {},
        text: {},
        tools: [],
        include: [],
      },
    );
    await store.checkpointTurn("session-1", "turn-bootstrap", {
      responseId: "resp-bootstrap",
      status: "in_progress",
    });
    store.close();

    const delta: JsonObject = {
      type: "response.output_text.delta",
      sequence_number: 0,
      item_id: "msg-bootstrap",
      output_index: 0,
      content_index: 0,
      delta: "Recovered",
    };
    const transport = new FakeTransport({
      resumeEvents: [
        delta,
        delta,
        {
          type: "response.completed",
          sequence_number: 1,
          response: {
            id: "resp-bootstrap",
            status: "completed",
            output: [
              {
                id: "msg-bootstrap",
                type: "message",
                role: "assistant",
                content: [
                  { type: "output_text", text: "Recovered", annotations: [] },
                ],
              },
            ],
          },
        },
      ],
    });
    const reopened = new TestRunStore(store.rootDirectory);
    const accept = vi.spyOn(streamBoundary, "reduceResponseEvent");
    const normalized = await collect(
      new OpenAIBackend(reopened, transport).attach(
        await reopened.inspectSession("session-1"),
      ),
    );

    expect(accept.mock.calls.map(([, event]) => event)).toEqual(
      transport.resumeEvents,
    );
    expect(transport.resumeCalls).toEqual([
      { responseId: "resp-bootstrap", startingAfter: -1 },
    ]);
    expect(
      normalized.filter((event) => event.kind === "assistant_text"),
    ).toEqual([
      expect.objectContaining({ sequenceNumber: 0, delta: "Recovered" }),
    ]);
    const records = await reopened.readJournal("session-1");
    expect(records).toHaveLength(2);
    expect(await reopened.getMetadata("session-1")).toMatchObject({
      status: "completed",
      lastSequenceNumber: 1,
    });
    expect(
      buildFoldedHistoryFromTurns(resolveTurns(records), "openai", undefined, null)
        .history.at(-1),
    ).toMatchObject({
      id: "msg-bootstrap",
      content: [{ type: "output_text", text: "Recovered", annotations: [] }],
    });
  });

  it("reports an unsequenced upstream error as a stream failure", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createEvents: [{ type: "error", message: "upstream unavailable" }],
    });
    const backend = new OpenAIBackend(store, transport, {}, () => "turn-error");

    await expect(
      collect(
        backend.start([{ role: "user", content: "Question" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toMatchObject({
      name: "ResponseStreamError",
      message: "Response stream error: upstream unavailable",
    });
    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      error: { name: "ResponseStreamError" },
    });
  });

  it("records an invalid event shape without persisting its payload", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createEvents: [
        { type: "response.output_text.delta", delta: "private content" },
      ],
    });
    const backend = new OpenAIBackend(
      store,
      transport,
      {},
      () => "turn-invalid",
    );

    await expect(
      collect(
        backend.start([{ role: "user", content: "Question" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toMatchObject({ name: "ResponseSequenceError" });

    const failure = (await store.readJournal("session-1")).at(-1);
    expect(failure).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      error: {
        eventType: "response.output_text.delta",
        eventKeys: ["delta", "type"],
      },
    });
    expect(JSON.stringify(failure)).not.toContain("private content");
  });

  it("updates active cursor before exposing each event and commits replayable output", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({ createEvents: await loadFixture() });
    const backend = new OpenAIBackend(store, transport, {}, () => "turn-1");
    const input: NativeItem[] = [
      { role: "user", content: "Find the state guidance" },
    ];
    const normalized: NormalizedEvent[] = [];

    for await (const event of backend.start(input, {
      session: await store.inspectSession("session-1"),
    })) {
      const metadata = await store.getMetadata("session-1");
      expect(metadata.lastSequenceNumber).toBeGreaterThanOrEqual(
        event.sequenceNumber!,
      );
      normalized.push(event);
    }

    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });

    const metadata = await store.getMetadata("session-1");
    expect(metadata.activeTurnId).toBeUndefined();
    expect(metadata.status).toBe("completed");
    const history = buildFoldedHistoryFromTurns(
      resolveTurns(await store.readJournal("session-1")),
      "openai",
      undefined,
      null,
    ).history;
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "reasoning",
          encrypted_content: "encrypted-fixture",
        }),
        expect.objectContaining({ type: "web_search_call" }),
      ]),
    );
  });

  it("uses the base prompt once and sends exactly one following cue on later turns", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({ createEvents: await loadFixture() });
    const turnIds = ["turn-1", "turn-2"];
    const backend = new OpenAIBackend(
      store,
      transport,
      {},
      () => turnIds.shift()!,
    );
    const options = {
      developerPrompt: "Base behavior",
      sessionFollowingInstruction: "Follow the established thread",
    } as const;

    await collect(
      backend.start([{ role: "user", content: "First" }], {
        ...options,
        session: await store.inspectSession("session-1"),
      }),
    );
    await collect(
      backend.start([{ role: "user", content: "Second" }], {
        ...options,
        session: await store.inspectSession("session-1"),
      }),
    );

    expect(transport.requests[0]?.instructions).toBe(
      "Base behavior\n\nFollow the established thread",
    );
    expect(transport.requests[1]?.instructions).toBe(
      "Base behavior\n\nFollow the established thread",
    );
    expect(transport.requests[0]?.prompt_cache_key).toMatch(/^[0-9a-f]{32}$/);
    expect(transport.requests[1]?.prompt_cache_key).toBe(
      transport.requests[0]?.prompt_cache_key,
    );

    const records = await store.readJournal("session-1");
    const turns = records.filter((record) => record.kind === "turn.committed");
    expect(turns).toHaveLength(2);
    expect(turns[0]!.configuration.instructions).toBe(
      "Base behavior\n\nFollow the established thread",
    );
    expect(turns[1]!.configuration.instructions).toBe(
      "Base behavior\n\nFollow the established thread",
    );
    expect(turns[0]!.inputItems).toEqual([{ role: "user", content: "First" }]);
    expect(turns[1]!.inputItems).toEqual([{ role: "user", content: "Second" }]);
    expect(
      buildFoldedHistoryFromTurns(
        resolveTurns(records),
        "openai",
        undefined,
        null,
      ).history.some((item) => item.role === "developer"),
    ).toBe(false);
  });

  it("fails when a response stream ends without a terminal event", async () => {
    const store = await temporaryStore();
    const fixture = await loadFixture();
    const transport = new FakeTransport({
      createEvents: fixture.slice(0, 10),
    });
    const backend = new OpenAIBackend(store, transport, {}, () => "turn-1");

    await expect(
      collect(
        backend.start([{ role: "user", content: "Question" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toBeInstanceOf(StreamEndedWithoutTerminalError);

    const interrupted = await store.getMetadata("session-1");
    expect(interrupted).toMatchObject({
      responseId: "resp_fixture",
      lastSequenceNumber: 9,
      status: "failed",
    });
    expect(interrupted.activeTurnId).toBeUndefined();
    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      turnId: "turn-1",
    });
  });

  it("aborts a local turn when request creation fails before a response exists", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createError: new Error("offline fixture failure"),
    });
    const backend = new OpenAIBackend(
      store,
      transport,
      {},
      () => "turn-failed",
    );

    await expect(
      collect(
        backend.start([{ role: "user", content: "Never sent" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toThrow("offline fixture failure");

    const metadata = await store.getMetadata("session-1");
    expect(metadata.status).toBe("failed");
    expect(metadata.activeTurnId).toBeUndefined();
    expect(
      buildFoldedHistoryFromTurns(
        resolveTurns(await store.readJournal("session-1")),
        "openai",
        undefined,
        null,
      ).history,
    ).toEqual([]);
  });

  it("falls back once to foreground only for an explicit unsupported-background error", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createEvents: await loadFixture(),
      rejectBackground: true,
    });
    const turnIds = ["turn-background", "turn-foreground"];
    const backend = new OpenAIBackend(
      store,
      transport,
      { backgroundFallback: "on_unsupported" },
      () => turnIds.shift()!,
    );

    const normalized = await collect(
      backend.start([{ role: "user", content: "Question" }], {
        session: await store.inspectSession("session-1"),
      }),
    );

    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(transport.requests.map((request) => request.background)).toEqual([
      true,
      undefined,
    ]);
    const records = await store.readJournal("session-1");
    const committed = records.filter(
      (record) => record.kind === "turn.committed",
    );
    expect(committed.map((turn) => turn.configuration.background)).toEqual([
      true,
      false,
    ]);
    expect(committed[0]?.aborted).toBe(true);
    expect(transport.requests[0]?.instructions).toBe(
      transport.requests[1]?.instructions,
    );
    expect(committed.at(-1)!.lineage).toEqual({
      parentTurnId: null,
      fork: {
        kind: "transport_fallback",
        sourceTurnId: "turn-background",
      },
    });
  });

  it("does not fallback for other 400 responses", async () => {
    const store = await temporaryStore();
    const error = Object.assign(new Error("400 Unsupported model"), {
      status: 400,
    });
    const transport = new FakeTransport({ createError: error });
    const backend = new OpenAIBackend(
      store,
      transport,
      { backgroundFallback: "on_unsupported" },
      () => "turn-1",
    );

    await expect(
      collect(
        backend.start([{ role: "user", content: "Question" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toThrow("Unsupported model");
    expect(transport.requests).toHaveLength(1);
  });

  it("marks a disconnected foreground fallback failed instead of leaving it attachable", async () => {
    const store = await temporaryStore();
    const fixture = await loadFixture();
    const transport = new FakeTransport({
      createEvents: fixture.slice(0, 2),
      rejectBackground: true,
    });
    const turnIds = ["turn-background", "turn-foreground"];
    const backend = new OpenAIBackend(
      store,
      transport,
      { backgroundFallback: "on_unsupported" },
      () => turnIds.shift()!,
    );

    await expect(
      collect(
        backend.start([{ role: "user", content: "Question" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toBeInstanceOf(StreamEndedWithoutTerminalError);

    const metadata = await store.getMetadata("session-1");
    expect(metadata.status).toBe("failed");
    expect(metadata.activeTurnId).toBeUndefined();
    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      responseId: "resp_fixture",
    });
    expect(
      buildFoldedHistoryFromTurns(
        resolveTurns(await store.readJournal("session-1")),
        "openai",
        undefined,
        null,
      ).history,
    ).toEqual([]);
  });

  it("rejects attach and server cancellation for an active foreground turn", async () => {
    const store = await temporaryStore();
    const configuration: RunConfigurationSnapshot = {
      model: "gpt-6-astra",
      background: false,
      stream: true,
      store: false,
      instructions: "test",
      reasoning: { effort: "max", summary: "auto", context: "all_turns" },
      text: { verbosity: "medium" },
      tools: [],
      include: ["reasoning.encrypted_content"],
    };
    await store.beginTurn(
      "session-1",
      "turn-foreground",
      [{ role: "user", content: "Question" }],
      configuration,
    );
    await store.checkpointTurn("session-1", "turn-foreground", {
      responseId: "resp-foreground",
      status: "in_progress",
      sequenceNumber: 0,
    });
    const backend = new OpenAIBackend(store, new FakeTransport({}));

    await expect(
      collect(backend.attach(await store.inspectSession("session-1"))),
    ).rejects.toBeInstanceOf(ForegroundResponseNotResumableError);
    await expect(
      backend.cancelOrphaned(await store.inspectSession("session-1")),
    ).rejects.toBeInstanceOf(ForegroundResponseNotCancellableError);
  });

  it.each([
    {
      label: "HTTP",
      streamError: Object.assign(new Error("429 rate limited"), {
        status: 429,
      }),
      expected: { status: 429 },
    },
    {
      label: "non-HTTP",
      streamError: new Error("socket closed during stream"),
      expected: { message: "socket closed during stream" },
    },
  ])(
    "commits $label streaming errors as failed instead of leaving background work attachable",
    async ({ streamError, expected }) => {
      const store = await temporaryStore();
      const transport = new FakeTransport({
        streamError,
        createEvents: [
          {
            type: "response.created",
            sequence_number: 0,
            response: {
              id: "resp-stream-error",
              status: "in_progress",
              output: [],
            },
          },
        ],
      });
      const backend = new OpenAIBackend(
        store,
        transport,
        {},
        () => "turn-stream-error",
      );

      await expect(
        collect(
          backend.start([{ role: "user", content: "Question" }], {
            session: await store.inspectSession("session-1"),
          }),
        ),
      ).rejects.toMatchObject(expected);

      const metadata = await store.getMetadata("session-1");
      expect(metadata.status).toBe("failed");
      expect(metadata.activeTurnId).toBeUndefined();
      expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
        kind: "turn.committed",
        status: "failed",
        turnId: "turn-stream-error",
        responseId: "resp-stream-error",
      });
    },
  );

  it("fails immediately on an upstream response stream error event", async () => {
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createEvents: [
        {
          type: "response.created",
          sequence_number: 0,
          response: {
            id: "resp-error-event",
            status: "in_progress",
            output: [],
          },
        },
        {
          type: "error",
          sequence_number: 1,
          code: "server_error",
          message: "upstream stream failed",
          param: null,
        },
      ],
    });
    const backend = new OpenAIBackend(
      store,
      transport,
      {},
      () => "turn-error-event",
    );

    await expect(
      collect(
        backend.start([{ role: "user", content: "Question" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toMatchObject({
      name: "ResponseStreamError",
      message: "Response stream error: upstream stream failed",
    });

    const metadata = await store.getMetadata("session-1");
    expect(metadata.status).toBe("failed");
    expect(metadata.activeTurnId).toBeUndefined();
    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      turnId: "turn-error-event",
      responseId: "resp-error-event",
    });
  });

  it("records cancellation as a terminal snapshot without inventing an SSE cursor", async () => {
    const accept = vi.spyOn(streamBoundary, "acceptCancellation");
    const store = await temporaryStore();
    const transport = new FakeTransport({
      createEvents: [
        {
          type: "response.created",
          sequence_number: 0,
          response: { id: "resp_cancel", status: "in_progress", output: [] },
        },
      ],
    });
    transport.cancelResponse = {
      id: "resp_cancel",
      status: "cancelled",
      output: [],
    };
    const backend = new OpenAIBackend(store, transport, {}, () => "turn-cancel");

    const stream = backend.start([{ role: "user", content: "Long task" }], {
      session: await store.inspectSession("session-1"),
    });
    const first = await stream.next();
    expect(first.value).toMatchObject({ kind: "lifecycle", status: "queued" });
    const before = await store.getMetadata("session-1");
    expect(before.lastSequenceNumber).toBe(0);

    const terminal = await backend.cancelOrphaned(
      await store.inspectSession("session-1"),
    );
    expect(accept).toHaveBeenCalledTimes(1);
    expect(terminal).toMatchObject({
      kind: "terminal",
      sourceType: "response.cancel",
      sequenceNumber: 0,
      status: "cancelled",
    });
    const after = await store.getMetadata("session-1");
    expect(after.lastSequenceNumber).toBe(0);
    expect(after.status).toBe("cancelled");
    expect(after.activeTurnId).toBeUndefined();

    const output = (await store.readJournal("session-1")).at(-1);
    expect(output).toMatchObject({
      kind: "turn.committed",
      status: "cancelled",
      response: { status: "cancelled" },
    });
  });

  it("carries CodedDomainError metadata across all OpenAI runtime domain errors", () => {
    const cases = [
      [
        new ForegroundResponseNotResumableError("s1"),
        "foreground_response_not_resumable",
        "conflict",
      ],
      [
        new ForegroundResponseNotAttachableError("s1"),
        "foreground_response_not_resumable",
        "conflict",
      ],
      [
        new ForegroundResponseNotCancellableError("s1"),
        "foreground_response_not_cancellable",
        "conflict",
      ],
      [
        new ResponseSequenceError(1, -1),
        "response_sequence_error",
        "upstream_failure",
      ],
      [
        new ResponseIdentityError("r1", "r2"),
        "response_identity_mismatch",
        "upstream_failure",
      ],
      [
        new ResponseStreamError("boom"),
        "response_stream_error",
        "upstream_failure",
      ],
      [
        new StreamEndedWithoutTerminalError(2, "r1"),
        "stream_ended_without_terminal",
        "upstream_failure",
      ],
    ] as const;

    for (const [err, code, category] of cases) {
      expect(isCodedDomainError(err)).toBe(true);
      expect(err.code).toBe(code);
      expect(err.domainCategory).toBe(category);
    }
  });

  it("seals foreground fallback inflight.json cleanly when consumer detaches mid-stream or mid-read", async () => {
    const store = await temporaryStore();
    const fixture = await loadFixture();
    const transport = new FakeTransport({
      createEvents: fixture,
      rejectBackground: true,
    });
    const turnIds = [
      "turn-bg-1",
      "turn-fg-1",
      "turn-bg-2",
      "turn-fg-2",
    ];
    const backend = new OpenAIBackend(
      store,
      transport,
      { backgroundFallback: "on_unsupported" },
      () => turnIds.shift()!,
    );

    // 1. Consumer breaks out mid-stream during foreground fallback (`!run.background`).
    const seen: NormalizedEvent[] = [];
    for await (const event of backend.start(
      [{ role: "user", content: "Detach mid-stream" }],
      { session: await store.inspectSession("session-1") },
    )) {
      seen.push(event);
      if (event.kind === "assistant_text" && event.delta) {
        break;
      }
    }
    expect(seen.length).toBeGreaterThan(0);

    const afterDetach = await store.getMetadata("session-1");
    expect(afterDetach.activeTurnId).toBeUndefined();
    expect(afterDetach.status).toBe("cancelled");
    await expect(stat(store.inflightPath("session-1"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await store.readJournal("session-1")).at(-1)).toMatchObject({
      kind: "turn.committed",
      turnId: "turn-fg-1",
      status: "cancelled",
      responseId: "resp_fixture",
      response: { localStop: true },
    });

    // 2. Subsequent turn on the same session starts and completes cleanly (not bricked!).
    const followUp = await collect(
      backend.start([{ role: "user", content: "Follow-up after detach" }], {
        session: await store.inspectSession("session-1"),
      }),
    );
    expect(followUp.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });

    // 3. Consumer detaches while foreground stream is actively blocked inside network read.
    let notifyEnteredBlockedRead!: () => void;
    const enteredBlockedRead = new Promise<void>((resolve) => {
      notifyEnteredBlockedRead = resolve;
    });
    const blockedTransport: ResponsesTransport = {
      async create(req, signal) {
        if (req.background === true) {
          throw Object.assign(
            new Error("400 Unsupported parameter: background"),
            { status: 400 },
          );
        }
        return (async function* () {
          yield {
            type: "response.created",
            sequence_number: 0,
            response: { id: "resp_fg_blocked", status: "in_progress", output: [] },
          };
          notifyEnteredBlockedRead();
          await new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error("foreground-aborted"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(new Error("foreground-aborted")),
              { once: true },
            );
          });
        })();
      },
      cancel: async (id) => ({ id, status: "cancelled", output: [] }),
      resume: async () => events([]),
    };
    const blockedTurnIds = ["turn-bg-blocked", "turn-fg-blocked"];
    const blockedBackend = new OpenAIBackend(
      store,
      blockedTransport,
      { backgroundFallback: "on_unsupported" },
      () => blockedTurnIds.shift()!,
    );
    const exec = blockedBackend.start(
      [{ role: "user", content: "Blocked foreground" }],
      { session: await store.inspectSession("session-1") },
    );
    const first = await exec.next();
    expect(first.value).toMatchObject({
      kind: "lifecycle",
      responseId: "resp_fg_blocked",
    });
    const pendingNext = exec.next();
    await enteredBlockedRead;
    await exec.return(undefined);
    await expect(pendingNext).resolves.toMatchObject({ done: true });

    const finalMeta = await store.getMetadata("session-1");
    expect(finalMeta.activeTurnId).toBeUndefined();
    expect(finalMeta.status).toBe("cancelled");
    await expect(stat(store.inflightPath("session-1"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("threads toolHost.specs custom mechanical stubs and foldHints into cold-turn folding", async () => {
    const store = await temporaryStore();
    const customHost = composeLocalToolHost([
      {
        name: "custom-pack",
        definitions: [
          {
            name: "custom_lookup",
            capability: "public_web",
            mutability: "read_only",
            description: "Custom lookup",
            parameters: { type: "object", properties: {} },
          },
        ],
        specs: {
          custom_lookup: {
            name: "custom_lookup",
            kind: "local",
            foldHint: "re-invoke custom_lookup(ref) to recover raw lines",
            formatMechanicalStub: () => "custom_lookup(custom-stub-marker) -> ok",
          },
        },
        execute: async () => ({ ok: true }),
      },
    ]);

    const config: RunConfigurationSnapshot = {
      model: "gpt-6-astra",
      background: true,
      stream: true,
      store: false,
      tools: [],
    };
    const recordCompletedTurn = async (
      turnId: string,
      parentTurnId: string | null,
      withCustomTool: boolean,
    ) => {
      await store.beginTurn(
        "session-1",
        turnId,
        [{ role: "user", content: `Prompt ${turnId}` }],
        config,
        { parentTurnId },
      );
      const outputItems: NativeItem[] = withCustomTool
        ? [
            {
              id: `fc_${turnId}`,
              type: "function_call",
              call_id: `call_${turnId}`,
              name: "custom_lookup",
              arguments: JSON.stringify({ q: "x" }),
              status: "completed",
            },
            {
              type: "function_call_output",
              call_id: `call_${turnId}`,
              output: JSON.stringify({ ok: true, blob: "x".repeat(500) }),
            },
            {
              id: `msg_${turnId}`,
              type: "message",
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              content: [{ type: "output_text", text: `Answer ${turnId}` }],
            },
          ]
        : [
            {
              id: `msg_${turnId}`,
              type: "message",
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              content: [{ type: "output_text", text: `Answer ${turnId}` }],
            },
          ];
      await store.recordTurnOutput("session-1", turnId, {
        responseId: `resp_${turnId}`,
        status: "completed",
        items: outputItems,
      });
    };

    await recordCompletedTurn("t1", null, true);
    await recordCompletedTurn("t2", "t1", false);
    await recordCompletedTurn("t3", "t2", false);

    const transport = new FakeTransport({ createEvents: await loadFixture() });
    const backend = new OpenAIBackend(
      store,
      transport,
      {},
      () => "t4",
      customHost,
    );

    await collect(
      backend.start([{ role: "user", content: "Turn 4" }], {
        session: await store.inspectSession("session-1"),
        foldTriggerChars: 100,
      }),
    );

    const serializedInput = JSON.stringify(transport.requests[0]?.input ?? []);
    expect(serializedInput).toContain("custom_lookup(custom-stub-marker) -> ok");
    expect(serializedInput).toContain(
      "re-invoke custom_lookup(ref) to recover raw lines",
    );
  });

  it("lazily flushes dirty streamed prefix items on consumer detach and stream failure without losing partial output", async () => {
    const store = await temporaryStore();
    const fixture = await loadFixture();
    // 1. Consumer detaches (`break`) mid-stream after partial text deltas (`sequence_number <= 8`), then `attach` resumes only `> 8`!
    const transport: ResponsesTransport = {
      async create() {
        return (async function* () {
          for (const ev of fixture) {
            yield ev;
          }
        })();
      },
      async resume(_responseId, startingAfter) {
        return (async function* () {
          for (const ev of fixture) {
            const seq =
              typeof ev.sequence_number === "number" ? ev.sequence_number : -1;
            if (seq > startingAfter) {
              yield ev;
            }
          }
        })();
      },
      async cancel(id) {
        return { id, status: "cancelled", output: [] };
      },
    };
    const backend = new OpenAIBackend(store, transport, {}, () => "turn-dirty");

    const execution = backend.start([{ role: "user", content: "Question" }], {
      session: await store.inspectSession("session-1"),
    });
    for await (const ev of execution.events) {
      if (ev.sequenceNumber === 12) {
        break;
      }
    }

    const inflightSnap = await store.inspectSession("session-1");
    expect(inflightSnap.metadata).toMatchObject({
      activeTurnId: "turn-dirty",
      responseId: "resp_fixture",
      lastSequenceNumber: 12,
      status: "in_progress",
    });
    expect(
      JSON.stringify(inflightSnap.inflight?.reducedItems ?? []),
    ).toContain("I found the relevant state guidance.");

    const resumed = await collect(backend.attach(inflightSnap));
    expect(resumed.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });

    const turns = resolveTurns(await store.readJournal("session-1"));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.status).toBe("completed");
    expect(JSON.stringify(turns[0]?.outputItems ?? [])).toContain(
      "Replay every native output item.",
    );

    // 2. Mid-stream network failure also flushes dirty partial items before sealing failed turn!
    const failTransport: ResponsesTransport = {
      async create() {
        return (async function* () {
          for (const ev of fixture.slice(0, 13)) {
            yield ev;
          }
          throw new Error("socket hang up");
        })();
      },
      async resume() {
        throw new Error("unused");
      },
      async cancel(id) {
        return { id, status: "cancelled", output: [] };
      },
    };
    const failBackend = new OpenAIBackend(
      store,
      failTransport,
      {},
      () => "turn-dirty-fail",
    );
    await expect(
      collect(
        failBackend.start([{ role: "user", content: "Question 2" }], {
          session: await store.inspectSession("session-1"),
        }),
      ),
    ).rejects.toThrow("socket hang up");

    const allTurns = resolveTurns(await store.readJournal("session-1"));
    expect(allTurns.at(-1)?.status).toBe("failed");
    expect(JSON.stringify(allTurns.at(-1)?.outputItems ?? [])).toContain(
      "I found the relevant state guidance.",
    );

    // 3. Consumer detaches from a BACKGROUND stream while blocked in an idle network read (`stream.next()`):
    // `exec.return()` must abort the local stream socket, flush dirty partial items to `inflight.json`,
    // and settle the old driver BEFORE resolving so immediate `attach()` sees the prefix with zero race!
    let notifyBgBlockedRead!: () => void;
    const enteredBgBlockedRead = new Promise<void>((resolve) => {
      notifyBgBlockedRead = resolve;
    });
    const stalledBgTransport: ResponsesTransport = {
      async create(_req, signal) {
        return (async function* () {
          for (const ev of fixture.slice(0, 13)) {
            yield ev;
          }
          notifyBgBlockedRead();
          await new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error("local-stream-detached"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(new Error("local-stream-detached")),
              { once: true },
            );
          });
        })();
      },
      async resume(_responseId, startingAfter) {
        return (async function* () {
          for (const ev of fixture) {
            const seq =
              typeof ev.sequence_number === "number" ? ev.sequence_number : -1;
            if (seq > startingAfter) {
              yield ev;
            }
          }
        })();
      },
      async cancel(id) {
        return { id, status: "cancelled", output: [] };
      },
    };
    const stalledBgBackend = new OpenAIBackend(
      store,
      stalledBgTransport,
      {},
      () => "turn-bg-stalled-detach",
    );
    const bgExec = stalledBgBackend.start(
      [{ role: "user", content: "Question 3" }],
      { session: await store.inspectSession("session-1") },
    );
    while (true) {
      const step = await bgExec.next();
      if (step.done || step.value?.sequenceNumber === 12) break;
    }
    const pendingRead = bgExec.next();
    await enteredBgBlockedRead;
    await bgExec.return(undefined);
    await expect(pendingRead).resolves.toMatchObject({ done: true });

    const bgInflight = await store.inspectSession("session-1");
    expect(bgInflight.metadata).toMatchObject({
      activeTurnId: "turn-bg-stalled-detach",
      responseId: "resp_fixture",
      lastSequenceNumber: 12,
      status: "in_progress",
    });
    expect(
      JSON.stringify(bgInflight.inflight?.reducedItems ?? []),
    ).toContain("I found the relevant state guidance.");

    const bgResumed = await collect(stalledBgBackend.attach(bgInflight));
    expect(bgResumed.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
  });
});
