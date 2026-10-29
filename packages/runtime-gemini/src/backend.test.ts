import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BackendStartOptions,
  JsonObject,
  NativeItem,
  NormalizedEvent,
} from "@mas-chat/protocol";
import { SessionStore } from "@mas-chat/storage";
import { GeminiBackend, projectGeminiTurn } from "./backend.js";
import { GeminiAssembler } from "./reducer.js";
import { GeminiRunError } from "./errors.js";
import { buildGeminiRequest } from "./request.js";
import { buildNativeHistory } from "@mas-chat/protocol";
import { resolveTurns } from "@mas-chat/protocol";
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
const roots: string[] = [];
const binding = {
  provider: "gemini",
  api: "interactions",
  model: "gemini-4-argon",
} as const;
const options: BackendStartOptions = {
  sessionId: "session",
  developerPrompt: "base",
  sessionFollowingInstruction: "follow",
};
async function setup(stream: JsonObject[] = fixture) {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-gemini-"));
  roots.push(root);
  const store = new SessionStore(root);
  await store.createSession("session", binding);
  const requests: ReturnType<typeof buildGeminiRequest>[] = [];
  let next = stream;
  const transport: GeminiTransport = {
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
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("Gemini native foreground backend", () => {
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
      backend.start(backend.promptInput("Question"), options),
    );
    const snapshot = await store.inspectSession("session");
    expect(snapshot.metadata.status).toBe("completed");
    expect(snapshot.metadata.responseId).toBeUndefined();
    expect(snapshot.metadata.lastSequenceNumber).toBe(-1);
    expect(first.every((event) => event.responseId === undefined)).toBe(true);
    const answer = first.find((event) => event.kind === "assistant_text")!;
    expect(answer).toMatchObject({ itemId: "turn-1:step:1", delta: "OK" });
    const projected = projectGeminiTurn(
      resolveTurns(snapshot.records)[0]!,
      snapshot.records,
    );
    expect(projected.assistantMessages[0]?.id).toBe(answer.itemId);
    expect(
      snapshot.records
        .filter((record) => record.kind === "response.event")
        .every((record) => record.responseId === undefined),
    ).toBe(true);
    await collect(backend.start(backend.promptInput("Again"), options));
    expect((requests[1]!.input as unknown[]).slice(1, 3)).toEqual([
      { type: "thought", signature: "synthetic-stateless-signature" },
      { type: "model_output", content: [{ type: "text", text: "OK" }] },
    ]);
  });

  it("commits complete steps before the terminal and replays signatures verbatim on turn two", async () => {
    const { backend, store, requests } = await setup();
    const input = backend.promptInput("Question");
    const emitted: NormalizedEvent[] = [];
    for await (const event of backend.start(input, options)) {
      const snapshot = await store.inspectSession("session");
      expect(snapshot.metadata.lastEventIndex).toBe(event.eventIndex);
      if (event.kind === "terminal")
        expect(snapshot.records.at(-1)?.kind).toBe("turn.output");
      emitted.push(event);
    }
    const records = await store.readJournal("session");
    const output = records.find((record) => record.kind === "turn.output")!;
    expect(output.kind).toBe("turn.output");
    if (output.kind !== "turn.output") throw new Error("missing output");
    expect(output.items.map((step) => step.type)).toEqual([
      "thought",
      "google_search_call",
      "google_search_result",
      "model_output",
    ]);
    expect(output.items.slice(0, 3).map((step) => step.signature)).toEqual([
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
    expect((await store.loadMetadata("session")).lastSequenceNumber).toBe(-1);
    await collect(backend.start(backend.promptInput("Follow-up"), options));
    expect(requests[1]?.input).toEqual([
      ...input,
      ...output.items,
      ...backend.promptInput("Follow-up"),
    ]);
    expect(requests.map((request) => request.system_instruction)).toEqual([
      "base\n\nfollow",
      "follow",
    ]);
    expect(
      requests.every(
        (request) =>
          request.store === false &&
          request.background === false &&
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
      backend.start(backend.promptInput("Question"), options),
    );
    expect(
      events
        .filter((event) => event.kind === "assistant_text")
        .map((event) => event.delta)
        .join(""),
    ).toBe("The answer.");
    expect(
      (await store.readJournal("session")).filter(
        (record) => record.kind === "response.event",
      ),
    ).toHaveLength(fixture.length);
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
      await collect(backend.start(backend.promptInput("Question"), options));
      const records = await store.readJournal("session");
      expect((await store.loadMetadata("session")).status).toBe(
        terminal === "budget_exceeded" ? "incomplete" : terminal,
      );
      expect(buildNativeHistory(records, "turn-1")).toEqual(
        backend.promptInput("Question"),
      );
      expect(
        projectGeminiTurn(resolveTurns(records)[0]!, records)
          .assistantMessages[0]?.text,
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
  ])("fails safely after $label", async ({ events }) => {
    const { backend, store } = await setup(events as JsonObject[]);
    await expect(
      collect(backend.start(backend.promptInput("Question"), options)),
    ).rejects.toThrow(GeminiRunError);
    const snapshot = await store.inspectSession("session");
    expect(snapshot.metadata.status).toBe("failed");
    expect(snapshot.metadata.activeTurnId).toBeUndefined();
    expect(snapshot.records.at(-1)?.kind).toBe("turn.failed");
    expect(JSON.stringify(snapshot.records.at(-1))).not.toContain(
      "synthetic-secret",
    );
    expect(buildNativeHistory(snapshot.records, "turn-1")).toEqual(
      backend.promptInput("Question"),
    );
  });

  it("can stop before any provider ID without inventing an ID or replaying partial output", async () => {
    const { store } = await setup();
    const abort = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const backend = new GeminiBackend(
      store,
      {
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
        signal: abort.signal,
      }),
    );
    await started;
    const stopped = await backend.cancel("session");
    abort.abort();
    await running;
    expect(stopped).toMatchObject({
      status: "cancelled",
      sourceType: "local.abort",
    });
    const metadata = await store.loadMetadata("session");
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
      backend.start(backend.promptInput("Question"), options),
    );
    const records = await store.readJournal("session");
    const raw = records.filter((record) => record.kind === "response.event");
    expect(raw[0]).toMatchObject({
      event: metadata,
      status: "queued",
      eventIndex: 0,
    });
    expect(raw[0]!.responseId).toBeUndefined();
    expect(raw).toHaveLength(fixture.length + 1);
    expect(events[0]?.eventIndex).toBe(1);
    expect(
      events.some((event) => event.sourceType === "provider.metadata"),
    ).toBe(false);
    expect((await store.loadMetadata("session")).status).toBe("completed");
    expect((await store.loadMetadata("session")).lastSequenceNumber).toBe(-1);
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
      backend.start(backend.promptInput("Question"), options),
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
    const output = (await store.readJournal("session")).find(
      (record) => record.kind === "turn.output",
    )!;
    if (output.kind !== "turn.output") throw new Error("missing output");
    expect(output.items).toEqual(complete);
    await collect(backend.start(backend.promptInput("Again"), options));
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
      collect(backend.start(backend.promptInput("Question"), options)),
    ).rejects.toThrow("terminal text disagrees");
    expect((await store.inspectSession("session")).metadata.status).toBe(
      "failed",
    );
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

  it("preserves sanitized stream error diagnostics while excluding echoed credentials from the journal", async () => {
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
      collect(backend.start(backend.promptInput("Question"), options)),
    ).rejects.toThrow("HTTP 429, RESOURCE_EXHAUSTED");
    const journal = await store.readJournal("session");
    expect(JSON.stringify(journal)).not.toContain("echo-secret-key");
    expect(journal.at(-1)).toMatchObject({
      error: {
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
});
