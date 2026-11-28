import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { JOURNAL_SCHEMA_VERSION } from "@mas-chat/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureV4DataDirectoryFormat,
  inspectDataDirectoryVersion,
  migrateV3ToV4,
  RunJournalStore,
  SessionStateError,
  StateStore,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-v4-storage-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  StateStore.closeAll();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Schema v4 StateStore, CQS zero-side-effect reads, and lossless v3 -> v4 migration", () => {
  it("enforces strict CQS on uninitialized directories and rejects unmarked non-empty directories", async () => {
    const base = await makeTempDir();
    const uninitializedRoot = path.join(base, "never-created-v4");

    expect(await inspectDataDirectoryVersion(uninitializedRoot)).toBe("empty");

    const stateStore = new StateStore(uninitializedRoot);
    const boardBackend = stateStore.createBoardRevisionBackend();

    expect(stateStore.listBots()).toEqual([]);
    expect(stateStore.listEpochs()).toEqual([]);
    expect(stateStore.listJobs({ limit: 20 })).toEqual([]);
    expect(stateStore.listAllJobsForExport()).toEqual([]);
    expect(stateStore.findEpochIdForTurn("astra", "t-1")).toBeUndefined();
    expect(stateStore.readBoardRevisionState()).toBeUndefined();
    expect(boardBackend.readState()).toBeUndefined();
    expect(stateStore.listSignals({})).toEqual([]);
    expect(stateStore.getBotSignalCounts()).toEqual({});
    expect(stateStore.getOneHopRelatedRefs("job:j1")).toEqual([]);
    expect(stateStore.listUnconsumedFrictionEvents()).toEqual([]);
    expect(stateStore.countUnconsumedFrictionEvents()).toBe(0);
    expect(stateStore.searchTurns("anything")).toEqual([]);
    expect(stateStore.getDailyBackgroundCostUsd()).toBe(0);

    // Zero side effects: neither the root directory, format.json, nor state.sqlite was created!
    expect(existsSync(uninitializedRoot)).toBe(false);

    // Unmarked non-empty directory protection: never silently overwrite user folders!
    const unmarkedDir = await makeTempDir();
    await writeFile(path.join(unmarkedDir, "notes.txt"), "important user file\n");
    await expect(inspectDataDirectoryVersion(unmarkedDir)).rejects.toThrow(
      SessionStateError,
    );
    await expect(ensureV4DataDirectoryFormat(unmarkedDir)).rejects.toThrow(
      SessionStateError,
    );
    await expect(migrateV3ToV4(unmarkedDir)).rejects.toThrow(SessionStateError);
  });

  it("migrates multi-provider v3 sessions, digests, signatures, usage, and BOARD.md losslessly to Schema v4", async () => {
    const root = await makeTempDir();
    await writeFile(
      path.join(root, "format.json"),
      JSON.stringify({ schemaVersion: 3 }),
      "utf8",
    );

    const oaAt = "2026-11-27T01:00:00.000Z";
    const oaTurnUsage = {
      inputTokens: 1_200,
      cachedInputTokens: 800,
      reasoningTokens: 300,
      visibleOutputTokens: 120,
      toolUseTokens: 0,
      totalTokens: 1_620,
    };
    const oaSessionDir = path.join(root, "sessions", "s-openai-1");
    await mkdir(oaSessionDir, { recursive: true });
    const oaLines = [
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: "s-openai-1",
        at: oaAt,
        binding: {
          provider: "openai",
          api: "responses",
          model: "gpt-6-astra",
        },
      }),
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-openai-1",
        turnId: "t-oa-1",
        startedAt: oaAt,
        at: oaAt,
        lineage: { parentTurnId: null },
        configuration: {
          model: "gpt-6-astra",
          stream: true,
          store: false,
          background: true,
          tools: [],
        },
        inputItems: [
          { type: "message", role: "user", content: "核查斯特拉斯堡冬景章节" },
        ],
        responseId: "resp-oa-1",
        status: "completed",
        outputItems: [
          {
            type: "reasoning",
            id: "rs_1",
            encrypted_content: "enc_secret_blob_1",
            summary: [{ type: "summary_text", text: "先查目录" }],
          },
          {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [
              { type: "output_text", text: "第 3907 节写到了初雪与脚步声。" },
            ],
          },
        ],
        usage: {
          interactions: [oaTurnUsage],
          totals: oaTurnUsage,
        },
      }),
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.digest",
        sessionId: "s-openai-1",
        turnId: "t-oa-1",
        at: oaAt,
        digest: "- 核实 3907 节初雪脚印线索",
        usage: {
          inputTokens: 400,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          visibleOutputTokens: 30,
          toolUseTokens: 0,
          totalTokens: 430,
        },
      }),
    ];
    const originalOpenAiBytes = `${oaLines.join("\n")}\n`;
    await writeFile(
      path.join(oaSessionDir, "turns.jsonl"),
      originalOpenAiBytes,
      "utf8",
    );

    // 2. Gemini archived session with cryptographic thought/tool signatures
    const gmAt = "2026-11-27T02:00:00.000Z";
    const gmArchiveDir = path.join(root, "archive", "s-gemini-arch");
    await mkdir(gmArchiveDir, { recursive: true });
    const gmLines = [
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: "s-gemini-arch",
        at: gmAt,
        binding: {
          provider: "gemini",
          api: "interactions",
          model: "gemini-4-argon",
        },
      }),
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-gemini-arch",
        turnId: "t-gm-1",
        startedAt: gmAt,
        at: gmAt,
        lineage: { parentTurnId: null },
        configuration: {
          model: "gemini-4-argon",
          stream: true,
          store: true,
          background: true,
          tools: [],
        },
        inputItems: [
          {
            type: "user_input",
            content: [{ type: "text", text: "曜子的立场变化" }],
          },
        ],
        responseId: "inter-gm-1",
        status: "completed",
        outputItems: [
          {
            type: "thought",
            summary: "对照前后场次",
            signature: "sig_gemini_crypto_99",
          },
          {
            type: "model_output",
            content: [{ type: "text", text: "她在音乐会前选择了沉默退让。" }],
          },
        ],
      }),
    ];
    const originalGeminiBytes = `${gmLines.join("\n")}\n`;
    await writeFile(
      path.join(gmArchiveDir, "turns.jsonl"),
      originalGeminiBytes,
      "utf8",
    );

    // Seed pre-migration v3 BOARD.md + .revisions.json
    const boardDir = path.join(root, "board");
    await mkdir(boardDir, { recursive: true });
    const seededBoard = "# Working Board\n\n## 当前焦点\n- [user] 先对齐 3907 节时间线\n";
    await writeFile(path.join(boardDir, "BOARD.md"), seededBoard, "utf8");
    await writeFile(
      path.join(boardDir, ".revisions.json"),
      JSON.stringify({
        currentRevision: 1,
        history: [
          {
            revision: 1,
            content: seededBoard,
            author: "user",
            updatedAt: "2026-11-27T08:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    // Ensure v4 refuses to start before explicit migration
    const unmigratedState = new StateStore(root);
    await expect(unmigratedState.initialize()).rejects.toThrow("Schema v3");

    // Run explicit v3 -> v4 migration
    const result = await migrateV3ToV4(root);
    expect(result).toEqual({
      alreadyV4: false,
      createdBotIds: ["astra", "argon"],
      migratedEpochs: 2,
      migratedTurns: 2,
    });
    expect(await inspectDataDirectoryVersion(root)).toBe(4);

    // Idempotent second call
    expect(await migrateV3ToV4(root)).toMatchObject({ alreadyV4: true });

    // Original v3 folders are quarantined safely under legacy-v3/, and migrated epoch JSONL bytes are 100% identical!
    expect(existsSync(path.join(root, "legacy-v3", "sessions", "s-openai-1"))).toBe(
      true,
    );
    const migratedOpenAiBytes = await readFile(
      path.join(root, "bots", "astra", "epochs", "s-openai-1", "turns.jsonl"),
      "utf8",
    );
    const migratedGeminiBytes = await readFile(
      path.join(root, "bots", "argon", "epochs", "s-gemini-arch", "turns.jsonl"),
      "utf8",
    );
    expect(migratedOpenAiBytes).toBe(originalOpenAiBytes);
    expect(migratedGeminiBytes).toBe(originalGeminiBytes);

    // Verify StateStore + RunJournalStore + SQLite board revision ring
    const stateStore = new StateStore(root);
    await stateStore.initialize();
    const journalStore = new RunJournalStore({ stateStore });

    expect(stateStore.getBot("astra")?.activeEpochId).toBe("s-openai-1");
    expect(stateStore.getEpoch("s-gemini-arch")?.status).toBe("archived");
    expect(stateStore.getCurrentBoardRevision()).toBe(1);

    // Both 2-char CJK substring and >=3-char FTS5 trigram queries hit turns_fts!
    expect(stateStore.searchTurns("初雪")).toHaveLength(1);
    expect(stateStore.searchTurns("斯特拉斯堡")).toHaveLength(1);
    expect(stateStore.searchTurns("音乐会", { includeArchived: false })).toEqual(
      [],
    );
    expect(
      stateStore.searchTurns("音乐会", { includeArchived: true }),
    ).toHaveLength(1);

    expect(await journalStore.readJournal("s-openai-1")).toHaveLength(3);
    expect(stateStore.summarizeUsageByRole().map((r) => r.role)).toEqual([
      "bot",
      "sidecar",
    ]);
  });

  it("coalesces deduplicated signals, tracks bidirectional entity_edges, and rolls up daily background USD", async () => {
    const root = await makeTempDir();
    const store = new StateStore(root);
    await store.initialize();

    store.enqueueSignal({
      source: "board",
      kind: "board_changed",
      targetKind: "bot",
      targetId: "astra",
      deliveryPolicy: "notify",
      dedupeKey: "board:astra",
      payload: { rev: 1 },
    });
    store.enqueueSignal({
      source: "board",
      kind: "board_changed",
      targetKind: "bot",
      targetId: "astra",
      deliveryPolicy: "notify",
      dedupeKey: "board:astra",
      payload: { rev: 2 },
    });
    const staged = store.enqueueSignal({
      source: "worker",
      kind: "worker_deliverable",
      targetKind: "bot",
      targetId: "astra",
      deliveryPolicy: "stage_silent",
      ref: "job:j-silent",
      payload: { summary: "Silent prep" },
    });

    // Dedupe collapsed the two board_changed signals into 1 pending item; staged stays separate
    const drained = store.drainPendingSignals("bot", "astra");
    expect(drained).toHaveLength(1);
    expect(drained[0]!.payload).toEqual({ rev: 2 });
    expect(store.listSignals({ status: "staged" })).toHaveLength(1);

    store.promoteStagedSignal(staged.signalId);
    expect(store.drainPendingSignals("bot", "astra")).toHaveLength(1);

    store.recordEntityEdges([
      {
        fromRef: "job:j-1",
        relation: "spawned_by",
        toRef: "turn:astra/t-1",
      },
      {
        fromRef: "job:j-1",
        relation: "cites",
        toRef: "doc:snap-3907",
      },
    ]);
    expect(store.getOneHopRelatedRefs("job:j-1")).toEqual(
      expect.arrayContaining(["turn:astra/t-1", "doc:snap-3907"]),
    );
    expect(store.getOneHopRelatedRefs("doc:snap-3907")).toEqual(["job:j-1"]);

    store.recordUsage({
      role: "bot",
      ownerId: "astra",
      provider: "openai",
      model: "gpt-6-astra",
      usage: {
        inputTokens: 1000,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        visibleOutputTokens: 100,
        toolUseTokens: 0,
        totalTokens: 1100,
      },
      estimatedCostUsd: 0.5,
      createdAt: "2026-11-27T10:00:00.000Z",
    });
    store.recordUsage({
      role: "worker",
      ownerId: "j-1",
      provider: "gemini",
      model: "gemini-4-carbon",
      usage: {
        inputTokens: 2000,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        visibleOutputTokens: 200,
        toolUseTokens: 0,
        totalTokens: 2200,
      },
      estimatedCostUsd: 0.12,
      createdAt: "2026-11-27T10:05:00.000Z",
    });

    // Daily background cost counts ONLY worker + handover, never foreground bot!
    expect(store.getDailyBackgroundCostUsd("2026-11-27")).toBeCloseTo(0.12, 6);

    // Verify shared JournalTurnEngine duplicate-callId idempotency & ephemeral run isolation on RunJournalStore
    const journalStore = new RunJournalStore({ stateStore: store });
    const scratchDir = path.join(root, "scratch-ephemeral-run");
    const unregister = journalStore.registerEphemeralRun("ephem-1", scratchDir);
    await journalStore.createRunJournal(
      "ephem-1",
      { provider: "openai", api: "responses", model: "gpt-6-astra" },
      { directory: scratchDir },
    );
    await journalStore.beginTurn(
      "ephem-1",
      "t-ephem-1",
      [{ role: "user", content: "hi" }],
      {
        model: "gpt-6-astra",
        stream: true,
        store: false,
        background: true,
        tools: [],
      },
    );
    const firstToolMeta = await journalStore.recordToolResult(
      "ephem-1",
      "t-ephem-1",
      0,
      "call-dup-1",
      { type: "function_call_output", call_id: "call-dup-1", output: "{}" },
    );
    const duplicateToolMeta = await journalStore.recordToolResult(
      "ephem-1",
      "t-ephem-1",
      0,
      "call-dup-1",
      { type: "function_call_output", call_id: "call-dup-1", output: "{}" },
    );
    expect(duplicateToolMeta.lastEventIndex).toBe(firstToolMeta.lastEventIndex);
    await journalStore.recordTurnOutput("ephem-1", "t-ephem-1", {
      responseId: "resp-ephem-1",
      status: "completed",
      items: [],
    });
    expect(store.listEpochs()).toEqual([]);
    expect(store.listJobs({ limit: 20 })).toEqual([]);
    unregister();
  });
});
