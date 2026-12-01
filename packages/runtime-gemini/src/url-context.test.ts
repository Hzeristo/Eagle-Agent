import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analyzeTurn,
  resolveTurns,
  RunInterruptedError,
  type JsonObject,
} from "@mas-chat/protocol";
import {
  MemoryTurnJournal,
  resumeGeminiAdapterTurn,
  runGeminiAdapterTurn,
} from "../test/memory-journal.js";
import { createGeminiProviderAdapter } from "./factory.js";
import { GeminiAssembler } from "./reducer.js";
import type { buildGeminiRequest } from "./request.js";
import type { GeminiTransport } from "./transport.js";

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
  reconnectDelayMs: 5,
};
const stream = async function* (values: JsonObject[]) {
  yield* structuredClone(values);
};

function setup(initial = fixture) {
  const journal = new MemoryTurnJournal();
  journal.createThread("thread", binding);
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
  const adapter = createGeminiProviderAdapter(config, { transport });
  return { journal, transport, adapter, requests };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Gemini URL Context", () => {
  it("preserves retrieval statuses and signatures, exposes citations, and replays native results after restart", async () => {
    const { journal, adapter, transport, requests } = setup([
      ...fixture.slice(0, 14),
      fixture[13]!,
      ...fixture.slice(14),
    ]);
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    const input = adapter.promptInput("Read this URL");
    const { events } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn-1",
      adapter,
      journal,
      inputItems: input,
      onEvent: (event) => {
        const snapshot = journal.inspectSession("thread");
        if (event.kind === "terminal") {
          expect(snapshot.records.at(-1)?.kind).toBe("turn.committed");
        } else {
          expect(event.eventIndex).toBe(snapshot.metadata.lastEventIndex);
        }
        analyzeTurn(
          resolveTurns(snapshot.records, snapshot.inflight)[0]!,
          "gemini",
        );
      },
    });
    expect(accept).toHaveBeenCalledTimes(fixture.length + 1);
    const snapshot = journal.inspectSession("thread");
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
      analyzeTurn(resolveTurns(snapshot.records)[0]!, "gemini").finalAnswers[0],
    ).toMatchObject({
      text: "Read source.",
      citations: [{ url: "https://example.com/source", title: "Source" }],
    });
    expect(requests[0]!.tools).toEqual([
      { type: "google_search" },
      { type: "code_execution" },
      { type: "url_context" },
    ]);

    const next = createGeminiProviderAdapter(config, { transport });
    await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn-2",
      adapter: next,
      journal,
      inputItems: next.promptInput("Recall the source"),
    });
    expect(requests[1]!.input).toEqual([
      ...input,
      ...committed.outputItems,
      ...next.promptInput("Recall the source"),
    ]);
  });

  it("restores an interrupted URL result without rerunning validation on prior events", async () => {
    const { journal, adapter, transport } = setup(fixture.slice(0, 14));
    vi.mocked(transport.retrieve).mockRejectedValueOnce(
      Object.assign(new Error("unavailable"), { status: 403 }),
    );
    await expect(
      runGeminiAdapterTurn({
        threadId: "thread",
        turnId: "turn-1",
        adapter,
        journal,
        inputItems: adapter.promptInput("Read"),
      }),
    ).rejects.toBeInstanceOf(RunInterruptedError);

    const next = createGeminiProviderAdapter(config, { transport });
    const accept = vi.spyOn(GeminiAssembler.prototype, "accept");
    await resumeGeminiAdapterTurn({
      threadId: "thread",
      adapter: next,
      journal,
    });
    expect(vi.mocked(transport.resume)).toHaveBeenCalledWith(
      "interaction-url",
      "url:source-status",
      expect.any(AbortSignal),
    );
    expect(accept.mock.calls.map(([event]) => event)).toEqual(
      fixture.slice(13),
    );
    const committed = journal.readJournal("thread").at(-1)!;
    expect(committed).toMatchObject({
      kind: "turn.committed",
      outputItems: expected.output(),
      status: "completed",
    });
  });

  it("accepts a terminal-only native URL snapshot without flattening tool data", async () => {
    const { journal, adapter } = setup([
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
    const { events } = await runGeminiAdapterTurn({
      threadId: "thread",
      turnId: "turn-1",
      adapter,
      journal,
      inputItems: adapter.promptInput("Read"),
    });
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
    expect(journal.readJournal("thread").at(-1)).toMatchObject({
      outputItems: expected.output(),
    });
  });
});
