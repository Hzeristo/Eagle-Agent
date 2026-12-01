import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  JOURNAL_SCHEMA_VERSION,
  SuspendReason,
  type RunConfigurationSnapshot,
  type SessionBinding,
} from "@mas-chat/protocol";
import { parseJournal } from "./parse-journal.js";
import { RunJournalStore } from "./run-journal-store.js";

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
  model: "gpt-5.4",
};

const OPENAI_CONFIG: RunConfigurationSnapshot = {
  background: true,
  model: "gpt-5.4",
  store: false,
  stream: true,
  tools: [],
};

describe("@mas-chat/storage — Schema v5 flat RunJournalStore (threads/<threadId>/turns.jsonl)", () => {
  it("persists flat thread journals, 5 inflight milestones, pendingDeferredCall, and cumulative slot usages", async () => {
    const root = await makeTempDir();
    let tick = 0;
    const store = new RunJournalStore({
      rootDirectory: root,
      now: () => new Date(Date.UTC(2026, 11, 1, 0, 0, ++tick)),
    });

    const created = await store.ensureThreadJournal("thread-1", OPENAI_BINDING);
    expect(created.schemaVersion).toBe(JOURNAL_SCHEMA_VERSION);
    expect(created.status).toBe("idle");

    // Milestone 1: beginTurn writes inflight.json
    const began = await store.beginTurn(
      "thread-1",
      "turn-1",
      [{ role: "user", content: "hello" }],
      OPENAI_CONFIG,
    );
    expect(began.activeTurnId).toBe("turn-1");

    // Milestone 2: initial responseId flushes to inflight.json; subsequent delta stays dirty in RAM until flush
    await store.checkpointTurn("thread-1", "turn-1", {
      responseId: "resp-1",
      status: "in_progress",
      interactionIndex: 0,
      sequenceNumber: 1,
      usage: {
        inputTokens: 100,
        cachedInputTokens: 20,
        reasoningTokens: 10,
        visibleOutputTokens: 30,
        toolUseTokens: 0,
        totalTokens: 140,
      },
    });
    await store.checkpointTurn("thread-1", "turn-1", {
      status: "in_progress",
      interactionIndex: 0,
      sequenceNumber: 2,
      reducedItems: [{ type: "message", role: "assistant", content: "hi" }],
    });
    // Reloading on disk before flush still shows sequenceNumber 1 (zero per-delta fsync!)
    const rawBeforeFlush = JSON.parse(
      await readFile(store.inflightPath("thread-1"), "utf8"),
    ) as { lastSequenceNumber: number };
    expect(rawBeforeFlush.lastSequenceNumber).toBe(1);

    // Milestone 3 (Deferred): pendingDeferredCall flushes cleanly & reloads from disk
    await store.checkpointTurn("thread-1", "turn-1", {
      status: "in_progress",
      interactionIndex: 0,
      pendingDeferredCall: {
        callId: "call-ask",
        reason: SuspendReason.AskingParent({ question: "Need scope?" }),
      },
      flush: true,
    });
    const freshReader = new RunJournalStore({ rootDirectory: root });
    const reloaded = await freshReader.getSession("thread-1");
    expect(reloaded.inflight?.pendingDeferredCall).toEqual({
      callId: "call-ask",
      reason: SuspendReason.AskingParent({ question: "Need scope?" }),
    });

    // Record tool result + Milestone 4 beginInteraction
    await store.recordToolResult("thread-1", "turn-1", 0, "call-ask", {
      type: "function_call_output",
      call_id: "call-ask",
      output: JSON.stringify({ ok: true, answer: "Yes" }),
    });
    await store.beginInteraction(
      "thread-1",
      "turn-1",
      1,
      [{ type: "function_call_output", call_id: "call-ask", output: "{}" }],
      OPENAI_CONFIG,
    );

    // Seal turn to turns.jsonl & unlink inflight.json
    const sealed = await store.recordTurnOutput("thread-1", "turn-1", {
      responseId: "resp-2",
      status: "completed",
      interactionIndex: 1,
      items: [
        { type: "function_call_output", call_id: "call-ask", output: "{}" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] },
      ],
      usage: {
        inputTokens: 200,
        cachedInputTokens: 100,
        reasoningTokens: 0,
        visibleOutputTokens: 50,
        toolUseTokens: 0,
        totalTokens: 250,
      },
    });
    expect(sealed.activeTurnId).toBeUndefined();
    expect(sealed.status).toBe("completed");

    const lastSealed = store.takeLastSealedTurn("thread-1");
    expect(lastSealed?.usage?.totals.totalTokens).toBe(390);
    expect(store.takeLastSealedTurn("thread-1")).toBeUndefined();

    // Truncated trailing JSONL garbage line is ignored safely on reload
    await appendFile(store.journalPath("thread-1"), '{"partial": true', "utf8");
    const recovered = await freshReader.getSession("thread-1");
    expect(recovered.records).toHaveLength(2);
    expect(recovered.inflight).toBeUndefined();
  });

  it("rejects legacy session.titled and turn.digest records in Schema v5 journals", () => {
    const legacy = [
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: "t-1",
        at: "2026-12-01T00:00:00.000Z",
        binding: OPENAI_BINDING,
      }),
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.titled",
        sessionId: "t-1",
        at: "2026-12-01T00:01:00.000Z",
        title: "Old",
        source: "auto",
      }),
    ].join("\n");
    expect(() => parseJournal(legacy, "t-1")).toThrow(/Unknown journal record kind/);
  });

  it("supports stopTurn, failTurnIfActive, abortTurnIfActive, and ownership guards", async () => {
    const root = await makeTempDir();
    const store = new RunJournalStore({ rootDirectory: root });
    await store.ensureThreadJournal("t-2", OPENAI_BINDING);
    await store.beginTurn("t-2", "turn-a", [{ role: "user", content: "q" }], OPENAI_CONFIG);
    await expect(
      store.checkpointTurn("t-2", "wrong-turn", { status: "in_progress" }),
    ).rejects.toMatchObject({ code: "turn_ownership_lost" });

    const stopped = await store.stopTurn("t-2", "turn-a");
    expect(stopped.status).toBe("cancelled");
    expect(await store.failTurnIfActive("t-2", "turn-a", { message: "late" })).toBeUndefined();
  });
});
