import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  emptyIdenticalCallLoopState,
  emptyRetiredWork,
  JOURNAL_SCHEMA_VERSION,
  SuspendReason,
  WaitChannel,
  type InflightTurnSnapshot,
  type RunConfigurationSnapshot,
  type SessionBinding,
  type TurnCommittedRecord,
} from "@mas-chat/protocol";
import { parseInflight, parseJournal } from "./parse-journal.js";
import { ThreadJournalFiles } from "./thread-journal.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-journal-v5-"));
  tempDirs.push(dir);
  return dir;
}

const OPENAI_BINDING: SessionBinding = {
  provider: "openai",
  api: "responses",
  model: "gpt-6-astra",
};

const OPENAI_CONFIG: RunConfigurationSnapshot = {
  background: true,
  model: "gpt-6-astra",
  store: false,
  stream: true,
  tools: [],
};

function makeInflight(overrides: Partial<InflightTurnSnapshot> = {}): InflightTurnSnapshot {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: "thread-1",
    turnId: "turn-1",
    stepEpoch: 1,
    startedAt: "2026-12-01T00:00:01.000Z",
    updatedAt: "2026-12-01T00:00:02.000Z",
    authorizedRefs: null,
    lineage: { parentTurnId: null },
    framePlan: {
      kind: "open_fresh",
      startTurnId: "turn-1",
      frozenInstructions: "system prompt",
      seenBoardRev: 0,
    },
    draftPhase: {
      kind: "awaiting_model",
      responseId: null,
      visibleTextEmitted: false,
    },
    configuration: OPENAI_CONFIG,
    inputItems: [{ role: "user", content: "hello" }],
    interactionIndex: 0,
    status: "in_progress",
    lastSequenceNumber: -1,
    prefix: [],
    reducedItems: [],
    toolResults: [],
    stepUsages: [],
    retired: emptyRetiredWork(),
    seenDocRefs: [],
    loopState: emptyIdenticalCallLoopState(),
    pendingSteers: [],
    pendingFollowUps: [],
    wchan: WaitChannel.ProviderTtft(),
    ...overrides,
  };
}

function makeCommitted(overrides: Partial<TurnCommittedRecord> = {}): TurnCommittedRecord {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: "turn.committed",
    sessionId: "thread-1",
    turnId: "turn-1",
    startedAt: "2026-12-01T00:00:01.000Z",
    at: "2026-12-01T00:00:05.000Z",
    lineage: { parentTurnId: null },
    frame: {
      startTurnId: "turn-1",
      frozenInstructions: "system prompt",
      foldedThroughTurnId: null,
      seenBoardRev: 0,
    },
    configuration: OPENAI_CONFIG,
    inputItems: [{ role: "user", content: "hello" }],
    status: "completed",
    outputItems: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] },
    ],
    responseId: "resp-1",
    ...overrides,
  };
}

describe("@mas-chat/storage — Stateless Schema v5 ThreadJournalFiles & strict parsers", () => {
  it("persists flat turns.jsonl and atomic inflight.json with zero RAM state across instances", async () => {
    const root = await makeTempDir();
    const writer = new ThreadJournalFiles(root);
    const reader = new ThreadJournalFiles(root);

    await writer.ensureCreated("thread-1", OPENAI_BINDING, "2026-12-01T00:00:00.000Z");
    // Pure CQS read before any turn
    const initial = await reader.readSession("thread-1");
    expect(initial.records).toHaveLength(1);
    expect(initial.inflight).toBeUndefined();

    // Atomic inflight write with pendingDeferredCall + stepUsages + watchEpoch
    const deferredSnap = makeInflight({
      stepEpoch: 3,
      responseId: "resp-1",
      draftPhase: {
        kind: "awaiting_tools",
        responseId: "resp-1",
        pendingCalls: [
          {
            callId: "call-ask",
            itemId: "fc-ask",
            name: "ask_parent",
            rawArguments: { question: "Need scope?" },
            nativeCallItem: { id: "fc-ask" },
          },
        ],
        stepItems: [{ id: "fc-ask", type: "function_call" }],
        toolResults: [],
      },
      stepUsages: [
        {
          stepEpoch: 1,
          usage: {
            inputTokens: 100,
            cachedInputTokens: 20,
            reasoningTokens: 10,
            visibleOutputTokens: 30,
            toolUseTokens: 0,
            totalTokens: 140,
          },
        },
      ],
      pendingDeferredCall: {
        callId: "call-ask",
        reason: SuspendReason.AskingParent({ question: "Need scope?" }),
        watchEpoch: 0,
        parkedFollowUps: [],
      },
    });
    await writer.writeInflightAtomic("thread-1", deferredSnap);

    const mid = await reader.readSession("thread-1");
    expect(mid.inflight?.stepEpoch).toBe(3);
    expect(mid.inflight?.pendingDeferredCall?.callId).toBe("call-ask");
    expect(mid.inflight?.stepUsages).toHaveLength(1);

    // Committing turn-1 causes stale inflight.json for turn-1 to be ignored on read even before unlink
    await writer.appendCommittedTurn("thread-1", makeCommitted());
    const preUnlink = await reader.readSession("thread-1");
    expect(preUnlink.records).toHaveLength(2);
    expect(preUnlink.inflight).toBeUndefined();

    await writer.removeInflight("thread-1");

    // Truncated trailing JSONL garbage line is ignored safely on reload
    await appendFile(writer.journalPath("thread-1"), '{"partial": true', "utf8");
    const recovered = await reader.readSession("thread-1");
    expect(recovered.records).toHaveLength(2);
    expect(recovered.inflight).toBeUndefined();
  });

  it("rejects legacy session.titled, retired transport_fallback, missing/dangling frame coordinates, and sessionId mismatch", async () => {
    const createdLine = JSON.stringify({
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "session.created",
      sessionId: "t-1",
      at: "2026-12-01T00:00:00.000Z",
      binding: OPENAI_BINDING,
    });

    // Legacy session.titled
    expect(() =>
      parseJournal(
        [
          createdLine,
          JSON.stringify({
            schemaVersion: JOURNAL_SCHEMA_VERSION,
            kind: "session.titled",
            sessionId: "t-1",
            at: "2026-12-01T00:01:00.000Z",
            title: "Old",
            source: "auto",
          }),
        ].join("\n"),
        "t-1",
      ),
    ).toThrow(/Unknown journal record kind/);

    // Retired transport_fallback fork kind
    expect(() =>
      parseJournal(
        [
          createdLine,
          JSON.stringify(
            makeCommitted({
              sessionId: "t-1",
              turnId: "turn-1",
              lineage: {
                parentTurnId: null,
                fork: { kind: "transport_fallback" as "coalesce", sourceTurnId: "turn-0" },
              },
              frame: {
                startTurnId: "turn-1",
                frozenInstructions: "sys",
                foldedThroughTurnId: null,
                seenBoardRev: 0,
              },
            }),
          ),
        ].join("\n"),
        "t-1",
      ),
    ).toThrow(/references an unknown parent|Invalid persisted/);

    // Dangling frame.startTurnId referencing unknown turn
    expect(() =>
      parseJournal(
        [
          createdLine,
          JSON.stringify(
            makeCommitted({
              sessionId: "t-1",
              turnId: "turn-1",
              frame: {
                startTurnId: "ghost-turn",
                frozenInstructions: "sys",
                foldedThroughTurnId: null,
                seenBoardRev: 0,
              },
            }),
          ),
        ].join("\n"),
        "t-1",
      ),
    ).toThrow(/invalid self-contained frame coordinates/);

    // Dangling frame.foldedThroughTurnId referencing unknown turn
    expect(() =>
      parseJournal(
        [
          createdLine,
          JSON.stringify(
            makeCommitted({
              sessionId: "t-1",
              turnId: "turn-1",
              frame: {
                startTurnId: "turn-1",
                frozenInstructions: "sys",
                foldedThroughTurnId: "ghost-fold",
                seenBoardRev: 0,
              },
            }),
          ),
        ].join("\n"),
        "t-1",
      ),
    ).toThrow(/invalid self-contained frame coordinates/);

    // parseInflight rejects dangling framePlan.startTurnId AND dangling framePlan.foldedThroughTurnId
    expect(() =>
      parseInflight(
        JSON.stringify(
          makeInflight({
            sessionId: "t-1",
            turnId: "turn-2",
            framePlan: {
              kind: "advance_sealed",
              startTurnId: "ghost-start",
              frozenInstructions: "sys",
              foldedThroughTurnId: null,
              seenBoardRev: 0,
            },
          }),
        ),
        "t-1",
        "openai",
        new Set(),
      ),
    ).toThrow(/unknown frame startTurnId/);
    expect(() =>
      parseInflight(
        JSON.stringify(
          makeInflight({
            sessionId: "t-1",
            turnId: "turn-2",
            lineage: { parentTurnId: "turn-1" },
            framePlan: {
              kind: "advance_sealed",
              startTurnId: "turn-1",
              frozenInstructions: "sys",
              foldedThroughTurnId: "ghost-fold",
              seenBoardRev: 0,
            },
          }),
        ),
        "t-1",
        "openai",
        new Set(["turn-1"]),
      ),
    ).toThrow(/unknown foldedThroughTurnId/);

    // parseInflight rejects legacy non-in_progress status values
    expect(() =>
      parseInflight(
        JSON.stringify({ ...makeInflight({ sessionId: "t-1" }), status: "queued" }),
        "t-1",
        "openai",
        new Set(),
      ),
    ).toThrow(/Invalid persisted inflight turn state/);
    expect(() =>
      parseInflight(
        JSON.stringify({ ...makeInflight({ sessionId: "t-1" }), status: "completed" }),
        "t-1",
        "openai",
        new Set(),
      ),
    ).toThrow(/Invalid persisted inflight turn state/);

    // SessionId mismatch guard on writes
    const root = await makeTempDir();
    const files = new ThreadJournalFiles(root);
    await files.ensureCreated("t-1", OPENAI_BINDING, "2026-12-01T00:00:00.000Z");
    await expect(
      files.writeInflightAtomic("t-1", makeInflight({ sessionId: "other-thread" })),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      files.appendCommittedTurn("t-1", makeCommitted({ sessionId: "other-thread" })),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});
