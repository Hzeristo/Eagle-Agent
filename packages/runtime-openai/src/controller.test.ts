import { readFile } from "node:fs/promises";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";

import {
  analyzeTurn,
  buildFoldedHistoryFromTurns,
  composeLocalToolHost,
  InterruptOutcome,
  InterruptRequest,
  isCodedDomainError,
  makeTurnChannelController,
  resolveTurns,
  runTurnChannel,
  TurnChannelMode,
  TurnProgressUpdate,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type RunConfigurationSnapshot,
} from "@mas-chat/protocol";

import {
  MemoryTurnJournal,
  resumeAdapterTurn,
  runAdapterTurn,
} from "../test/memory-journal.js";
import { OpenAIProviderAdapter } from "./backend.js";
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

function createTestJournal(): MemoryTurnJournal {
  const journal = new MemoryTurnJournal();
  journal.createThread("thread-1", {
    provider: "openai",
    api: "responses",
    model: "gpt-6-astra",
  });
  return journal;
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OpenAIProviderAdapter + TurnChannel", () => {
  it("accepts each provider event once without per-delta disk flushes and seals 1 line in turns.jsonl", async () => {
    const fixture = await loadFixture();
    const accept = vi.spyOn(streamBoundary, "reduceResponseEvent");
    const journal = createTestJournal();
    const adapter = new OpenAIProviderAdapter(
      new FakeTransport({ createEvents: fixture }),
    );

    await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-1",
      adapter,
      journal,
      inputItems: [{ role: "user", content: "Question" }],
      onEvent: () => {
        const snapshot = journal.inspectSession("thread-1");
        analyzeTurn(
          resolveTurns(snapshot.records, snapshot.inflight)[0]!,
          "openai",
        );
      },
    });

    expect(accept.mock.calls.map(([, event]) => event)).toEqual(fixture);
    expect(journal.hasInflightFile("thread-1")).toBe(false);
    // Only Milestone 1 (beginTurn), Milestone 2 (Created), and terminal checkpoint flush!
    expect(journal.flushWrites).toBeLessThanOrEqual(4);
    expect(journal.readJournal("thread-1")).toHaveLength(2);
  });

  it("ignores unsequenced Codex sideband events before and during a response", async () => {
    const journal = createTestJournal();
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
    const adapter = new OpenAIProviderAdapter(transport);
    const { events: normalized } = await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-rate-limits",
      adapter,
      journal,
      inputItems: [{ role: "user", content: "Question" }],
    });

    expect(normalized.map((event) => event.sequenceNumber)).toEqual([0, 1]);
    expect(await journal.getMetadata("thread-1")).toMatchObject({
      status: "completed",
      lastSequenceNumber: 1,
    });
  });

  it("accepts a terminal event after unsequenced transport timing telemetry", async () => {
    const journal = createTestJournal();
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
    const adapter = new OpenAIProviderAdapter(transport);
    const { events: normalized } = await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-timing",
      adapter,
      journal,
      inputItems: [{ role: "user", content: "Question" }],
    });

    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      sequenceNumber: 41,
      status: "completed",
    });
    expect(await journal.getMetadata("thread-1")).toMatchObject({
      status: "completed",
      lastSequenceNumber: 41,
    });
    expect(journal.readJournal("thread-1").at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "completed",
      outputItems: [expect.objectContaining({ id: "msg-timing" })],
    });
  });

  it("commits a terminal response when the provider omits its sequence number", async () => {
    const journal = createTestJournal();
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
    const adapter = new OpenAIProviderAdapter(transport);
    const { events: normalized } = await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-unsequenced-failed",
      adapter,
      journal,
      inputItems: [{ role: "user", content: "Question" }],
    });

    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      status: "failed",
    });
    expect(normalized.at(-1)?.sequenceNumber).toBeUndefined();
    expect(await journal.getMetadata("thread-1")).toMatchObject({
      status: "failed",
      lastSequenceNumber: 1,
    });
  });

  it("resumes an unsequenced bootstrap before zero and ignores duplicate delivery", async () => {
    const journal = createTestJournal();
    await journal.beginTurn(
      "thread-1",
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
    await journal.checkpointTurn("thread-1", "turn-bootstrap", {
      responseId: "resp-bootstrap",
      status: "in_progress",
      flush: true,
    });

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
    const accept = vi.spyOn(streamBoundary, "reduceResponseEvent");
    const adapter = new OpenAIProviderAdapter(transport);
    const { events: normalized } = await resumeAdapterTurn({
      threadId: "thread-1",
      adapter,
      journal,
    });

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
    const records = journal.readJournal("thread-1");
    expect(records).toHaveLength(2);
    expect(await journal.getMetadata("thread-1")).toMatchObject({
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
    const journal = createTestJournal();
    const transport = new FakeTransport({
      createEvents: [{ type: "error", message: "upstream unavailable" }],
    });
    const adapter = new OpenAIProviderAdapter(transport);

    await expect(
      runAdapterTurn({
        threadId: "thread-1",
        turnId: "turn-error",
        adapter,
        journal,
        inputItems: [{ role: "user", content: "Question" }],
      }),
    ).rejects.toMatchObject({
      name: "ResponseStreamError",
      message: "Response stream error: upstream unavailable",
    });
    expect(journal.readJournal("thread-1").at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      error: { name: "ResponseStreamError" },
    });
  });

  it("records an invalid event shape without persisting its payload", async () => {
    const journal = createTestJournal();
    const transport = new FakeTransport({
      createEvents: [
        { type: "response.output_text.delta", delta: "private content" },
      ],
    });
    const adapter = new OpenAIProviderAdapter(transport);

    await expect(
      runAdapterTurn({
        threadId: "thread-1",
        turnId: "turn-invalid",
        adapter,
        journal,
        inputItems: [{ role: "user", content: "Question" }],
      }),
    ).rejects.toMatchObject({ name: "ResponseSequenceError" });

    const failure = journal.readJournal("thread-1").at(-1);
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
    const journal = createTestJournal();
    const transport = new FakeTransport({ createEvents: await loadFixture() });
    const adapter = new OpenAIProviderAdapter(transport);
    const input: NativeItem[] = [
      { role: "user", content: "Find the state guidance" },
    ];
    const seenCursors: Array<{ eventSeq: number; metaSeq: number }> = [];

    const { events: normalized } = await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-1",
      adapter,
      journal,
      inputItems: input,
      onEvent: async (event) => {
        const metadata = await journal.getMetadata("thread-1");
        seenCursors.push({
          eventSeq: event.sequenceNumber!,
          metaSeq: metadata.lastSequenceNumber,
        });
      },
    });

    for (const entry of seenCursors) {
      expect(entry.metaSeq).toBeGreaterThanOrEqual(entry.eventSeq);
    }
    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });

    const metadata = await journal.getMetadata("thread-1");
    expect(metadata.activeTurnId).toBeUndefined();
    expect(metadata.status).toBe("completed");
    const history = buildFoldedHistoryFromTurns(
      resolveTurns(journal.readJournal("thread-1")),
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

  it("freezes single-body instructions byte-for-byte across turns with deterministic prompt_cache_key", async () => {
    const journal = createTestJournal();
    const transport = new FakeTransport({ createEvents: await loadFixture() });
    const adapter = new OpenAIProviderAdapter(transport);

    await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-1",
      adapter,
      journal,
      developerPrompt: "Frozen context frame instructions",
      inputItems: [{ role: "user", content: "First" }],
    });
    await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-2",
      adapter,
      journal,
      developerPrompt: "Frozen context frame instructions",
      inputItems: [{ role: "user", content: "Second" }],
    });

    expect(transport.requests[0]?.instructions).toBe(
      "Frozen context frame instructions",
    );
    expect(transport.requests[1]?.instructions).toBe(
      "Frozen context frame instructions",
    );
    expect(transport.requests[0]?.prompt_cache_key).toMatch(/^[0-9a-f]{32}$/);
    expect(transport.requests[1]?.prompt_cache_key).toBe(
      transport.requests[0]?.prompt_cache_key,
    );

    const records = journal.readJournal("thread-1");
    const turns = records.filter((record) => record.kind === "turn.committed");
    expect(turns).toHaveLength(2);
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
    const journal = createTestJournal();
    const fixture = await loadFixture();
    const transport = new FakeTransport({
      createEvents: fixture.slice(0, 10),
    });
    const adapter = new OpenAIProviderAdapter(transport);

    await expect(
      runAdapterTurn({
        threadId: "thread-1",
        turnId: "turn-1",
        adapter,
        journal,
        inputItems: [{ role: "user", content: "Question" }],
      }),
    ).rejects.toBeInstanceOf(StreamEndedWithoutTerminalError);

    const interrupted = await journal.getMetadata("thread-1");
    expect(interrupted).toMatchObject({
      responseId: "resp_fixture",
      lastSequenceNumber: 9,
      status: "failed",
    });
    expect(interrupted.activeTurnId).toBeUndefined();
    expect(journal.readJournal("thread-1").at(-1)).toMatchObject({
      kind: "turn.committed",
      status: "failed",
      turnId: "turn-1",
    });
  });

  it("aborts a local turn when request creation fails before a response exists", async () => {
    const journal = createTestJournal();
    const transport = new FakeTransport({
      createError: new Error("offline fixture failure"),
    });
    const adapter = new OpenAIProviderAdapter(transport);

    await expect(
      runAdapterTurn({
        threadId: "thread-1",
        turnId: "turn-failed",
        adapter,
        journal,
        inputItems: [{ role: "user", content: "Never sent" }],
      }),
    ).rejects.toThrow("offline fixture failure");

    const metadata = await journal.getMetadata("thread-1");
    expect(metadata.status).toBe("failed");
    expect(metadata.activeTurnId).toBeUndefined();
    const committed = journal.readJournal("thread-1").at(-1);
    expect(committed).toMatchObject({
      kind: "turn.committed",
      aborted: true,
      status: "failed",
    });
  });

  it("falls back once to foreground only for an explicit unsupported-background error", async () => {
    const journal = createTestJournal();
    const transport = new FakeTransport({
      createEvents: await loadFixture(),
      rejectBackground: true,
    });
    const adapter = new OpenAIProviderAdapter(transport, {
      backgroundFallback: "on_unsupported",
    });

    const { events: normalized } = await runAdapterTurn({
      threadId: "thread-1",
      turnId: "turn-background",
      nextTurnId: () => "turn-foreground",
      adapter,
      journal,
      developerPrompt: "Frozen prompt",
      inputItems: [{ role: "user", content: "Question" }],
    });

    expect(normalized.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(transport.requests.map((request) => request.background)).toEqual([
      true,
      undefined,
    ]);
    const records = journal.readJournal("thread-1");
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
    const journal = createTestJournal();
    const error = Object.assign(new Error("400 Unsupported model"), {
      status: 400,
    });
    const transport = new FakeTransport({ createError: error });
    const adapter = new OpenAIProviderAdapter(transport, {
      backgroundFallback: "on_unsupported",
    });

    await expect(
      runAdapterTurn({
        threadId: "thread-1",
        turnId: "turn-1",
        adapter,
        journal,
        inputItems: [{ role: "user", content: "Question" }],
      }),
    ).rejects.toThrow("Unsupported model");
    expect(transport.requests).toHaveLength(1);
  });

  it("rejects resume and server cancellation for an active foreground turn", async () => {
    const journal = createTestJournal();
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
    await journal.beginTurn(
      "thread-1",
      "turn-foreground",
      [{ role: "user", content: "Question" }],
      configuration,
    );
    await journal.checkpointTurn("thread-1", "turn-foreground", {
      responseId: "resp-foreground",
      status: "in_progress",
      sequenceNumber: 0,
      flush: true,
    });
    const adapter = new OpenAIProviderAdapter(new FakeTransport({}));

    await expect(
      resumeAdapterTurn({ threadId: "thread-1", adapter, journal }),
    ).rejects.toBeInstanceOf(ForegroundResponseNotResumableError);

    await expect(
      Effect.runPromise(
        adapter.cancelStep({
          threadId: "thread-1",
          turnId: "turn-foreground",
          background: false,
          interactionIndex: 0,
          configuration,
          baseInput: [],
          prefix: [],
          responseId: "resp-foreground",
        }),
      ),
    ).rejects.toBeInstanceOf(ForegroundResponseNotCancellableError);
  });

  it("cancels an active background turn via abort_turn and commits terminal status", async () => {
    const accept = vi.spyOn(streamBoundary, "acceptCancellation");
    const journal = createTestJournal();
    const sawCreated = Deferred.makeUnsafe<void>();
    const transport: ResponsesTransport = {
      async create(_req, signal) {
        return (async function* () {
          yield {
            type: "response.created",
            sequence_number: 0,
            response: { id: "resp_cancel", status: "in_progress", output: [] },
          };
          Deferred.doneUnsafe(sawCreated, Exit.void);
          await new Promise<void>((_r, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            );
          });
        })();
      },
      async cancel() {
        return { id: "resp_cancel", status: "cancelled", output: [] };
      },
      async resume() {
        return events([]);
      },
    };

    const adapter = new OpenAIProviderAdapter(transport);
    const ctrl = makeTurnChannelController();

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkScoped(
            runTurnChannel({
              threadId: "thread-1",
              adapter,
              journal,
              controller: ctrl,
              mode: TurnChannelMode.Start({
                turnId: "turn-cancel",
                turns: [],
                inputItems: [{ role: "user", content: "Long task" }],
              }),
            }),
          );
          yield* Deferred.await(sawCreated);
          const interruptRes = yield* ctrl.interrupt(
            InterruptRequest.AbortTurn({}),
          );
          const channelRes = yield* Fiber.join(fiber);
          return { interruptRes, channelRes };
        }),
      ),
    );

    expect(accept).toHaveBeenCalledTimes(1);
    expect(outcome.interruptRes).toEqual(
      InterruptOutcome.AbortedTurn({
        status: "cancelled",
        event: expect.objectContaining({
          kind: "terminal",
          status: "cancelled",
        }),
      }),
    );
    expect(outcome.channelRes.status).toBe("cancelled");
    const after = await journal.getMetadata("thread-1");
    expect(after.lastSequenceNumber).toBe(0);
    expect(after.status).toBe("cancelled");
    expect(after.activeTurnId).toBeUndefined();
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

  it("threads toolHost.specs custom mechanical stubs into cold-turn folding", async () => {
    const journal = createTestJournal();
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
            formatMechanicalStub: () =>
              "custom_lookup(custom-stub-marker) -> ok",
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
      await journal.beginTurn(
        "thread-1",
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
      await journal.recordTurnOutput("thread-1", turnId, {
        responseId: `resp_${turnId}`,
        status: "completed",
        items: outputItems,
      });
    };

    await recordCompletedTurn("t1", null, true);
    await recordCompletedTurn("t2", "t1", false);
    await recordCompletedTurn("t3", "t2", false);

    const transport = new FakeTransport({ createEvents: await loadFixture() });
    const adapter = new OpenAIProviderAdapter(transport);
    await runAdapterTurn({
      threadId: "thread-1",
      turnId: "t4",
      adapter,
      journal,
      toolHost: customHost,
      foldTriggerChars: 100,
      inputItems: [{ role: "user", content: "Turn 4" }],
    });

    const serializedInput = JSON.stringify(transport.requests[0]?.input ?? []);
    expect(serializedInput).toContain("custom_lookup(custom-stub-marker) -> ok");
    expect(serializedInput).toContain(
      "re-invoke custom_lookup(ref) to recover raw lines",
    );
  });

  it("lazily flushes dirty streamed partial items on Scope interruption and stream failure, then resumes cleanly from cursor", async () => {
    const journal = createTestJournal();
    const fixture = await loadFixture();
    const reachedSeq12 = Deferred.makeUnsafe<void>();
    const transport: ResponsesTransport = {
      async create() {
        return (async function* () {
          for (const ev of fixture) {
            yield ev;
            if (ev.sequence_number === 12) {
              Deferred.doneUnsafe(reachedSeq12, Exit.void);
              await new Promise<void>(() => {});
            }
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
    const adapter = new OpenAIProviderAdapter(transport);

    // 1. Interrupt Scope mid-stream after seq 12 -> Milestone 5 flushes partial items & cursor!
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const fiber = yield* Effect.forkIn(
          Scope.provide(scope)(
            runTurnChannel({
              threadId: "thread-1",
              adapter,
              journal,
              mode: TurnChannelMode.Start({
                turnId: "turn-dirty",
                turns: [],
                inputItems: [{ role: "user", content: "Question" }],
              }),
              onProgress: (u) =>
                TurnProgressUpdate.$match(u, {
                  State: () => Effect.void,
                  Delta: () => Effect.void,
                  Event: () => Effect.void,
                }),
            }),
          ),
          scope,
        );
        yield* Deferred.await(reachedSeq12);
        yield* Scope.close(scope, Exit.void);
        yield* Effect.ignore(Fiber.await(fiber));
      }),
    );

    const inflightSnap = journal.inspectFlushedSession("thread-1");
    expect(inflightSnap.metadata).toMatchObject({
      activeTurnId: "turn-dirty",
      responseId: "resp_fixture",
      lastSequenceNumber: 12,
      status: "in_progress",
    });
    expect(
      JSON.stringify(inflightSnap.inflight?.reducedItems ?? []),
    ).toContain("I found the relevant state guidance.");

    const { events: resumed } = await resumeAdapterTurn({
      threadId: "thread-1",
      adapter,
      journal,
      session: inflightSnap,
    });
    expect(resumed.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });

    const turns = resolveTurns(journal.readJournal("thread-1"));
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
    const failAdapter = new OpenAIProviderAdapter(failTransport);
    await expect(
      runAdapterTurn({
        threadId: "thread-1",
        turnId: "turn-dirty-fail",
        adapter: failAdapter,
        journal,
        inputItems: [{ role: "user", content: "Question 2" }],
      }),
    ).rejects.toThrow("socket hang up");

    const allTurns = resolveTurns(journal.readJournal("thread-1"));
    expect(allTurns.at(-1)?.status).toBe("failed");
    expect(JSON.stringify(allTurns.at(-1)?.outputItems ?? [])).toContain(
      "I found the relevant state guidance.",
    );
  });
});
