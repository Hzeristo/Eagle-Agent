import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CellState,
  SuspendReason,
  ThreadGateSpec,
  type ThreadMountPolicy,
} from "@mas-chat/protocol";
import {
  inspectDataDirectoryVersion,
  SCHEMA_VERSION_V5,
  SessionStateError,
  StateStore,
  toThreadSummarySnapshot,
} from "./state-store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-storage-v5-"));
  tempDirs.push(dir);
  return dir;
}

const ROOT_POLICY: ThreadMountPolicy = {
  mountPersonalMemory: true,
  mountWorkingBoardWrite: true,
  mountSubagentControl: true,
};

const SUBAGENT_POLICY: ThreadMountPolicy = {
  mountPersonalMemory: false,
  mountWorkingBoardWrite: false,
  mountSubagentControl: false,
  rubricRefs: ["mem:topics/reading-craft.md"],
};

describe("@mas-chat/storage — Schema v5 StateStore (threads, watches, SAVEPOINT, FTS5, usage)", () => {
  it("enforces clean Schema v5 format.json and rejects unmarked or v4 directories", async () => {
    const emptyDir = await makeTempDir();
    expect(await inspectDataDirectoryVersion(emptyDir)).toBe("empty");

    const store = new StateStore(emptyDir);
    await store.initialize();
    expect(await inspectDataDirectoryVersion(emptyDir)).toBe(SCHEMA_VERSION_V5);
    store.close();

    const unmarkedDir = await makeTempDir();
    await writeFile(path.join(unmarkedDir, "random.txt"), "user data", "utf8");
    await expect(inspectDataDirectoryVersion(unmarkedDir)).rejects.toMatchObject({
      code: "migration_required",
    });

    const v4Dir = await makeTempDir();
    await writeFile(
      path.join(v4Dir, "format.json"),
      JSON.stringify({ schemaVersion: 4 }),
      "utf8",
    );
    await expect(inspectDataDirectoryVersion(v4Dir)).rejects.toMatchObject({
      code: "migration_required",
    });
  });

  it("manages unified root & subagent threads, CAS updates, and thread_watches", async () => {
    const dir = await makeTempDir();
    let tick = 0;
    const store = new StateStore(dir, {
      now: () => new Date(Date.UTC(2026, 11, 1, 0, 0, ++tick)),
    });
    await store.initialize();
    try {
      const root = store.createThread({
        threadId: "root-main",
        parentThreadId: null,
        frozenInstructions: null,
        title: "Resident Thread",
        binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
        mountPolicy: ROOT_POLICY,
        maxToolRounds: 6,
      });
      expect(root.parentThreadId).toBeNull();
      expect(root.titleSource).toBe("user");
      expect(toThreadSummarySnapshot(root)).toMatchObject({
        threadId: "root-main",
        parentThreadId: null,
        title: "Resident Thread",
        titleSource: "user",
        state: { _tag: "Idle", turnCount: 0 },
      });

      const untitledRoot = store.createThread({
        threadId: "root-untitled",
        parentThreadId: null,
        frozenInstructions: null,
        binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
        mountPolicy: ROOT_POLICY,
      });
      expect(untitledRoot.title).toBeUndefined();
      expect(untitledRoot.titleSource).toBeUndefined();

      // Auto-title succeeds when untitled and updates if still 'auto', but NEVER overwrites 'user'
      const autoTitled = store.trySetAutoTitle("root-untitled", "  雪原对勘笔记\n副行  ");
      expect(autoTitled?.title).toBe("雪原对勘笔记 副行");
      expect(autoTitled?.titleSource).toBe("auto");

      const autoUpdated = store.trySetAutoTitle("root-untitled", "雪原对勘笔记（修订自动标题）");
      expect(autoUpdated?.title).toBe("雪原对勘笔记（修订自动标题）");
      expect(autoUpdated?.titleSource).toBe("auto");

      const userRenamed = store.setUserTitle("root-untitled", "冬马雪原定稿");
      expect(userRenamed.title).toBe("冬马雪原定稿");
      expect(userRenamed.titleSource).toBe("user");
      expect(store.trySetAutoTitle("root-untitled", "滞后小模型标题")).toBeUndefined();
      expect(store.getThread("root-untitled")?.title).toBe("冬马雪原定稿");
      expect(store.trySetAutoTitle("root-main", "不应覆盖初始手动标题")).toBeUndefined();

      const sub = store.createThread({
        threadId: "sub-1",
        parentThreadId: "root-main",
        frozenInstructions: null,
        sourceTurnRef: "turn:root-main/t-1",
        objective: "Verify chapter 3907 citations",
        binding: {
          provider: "gemini",
          api: "interactions",
          model: "gemini-3.1-pro-preview",
        },
        mountPolicy: SUBAGENT_POLICY,
        maxToolRounds: 24,
      });
      expect(sub.parentThreadId).toBe("root-main");
      expect(store.listThreads({ parentThreadId: null })).toHaveLength(2);
      expect(store.listThreads({ parentThreadId: "root-main" })).toHaveLength(1);

      // SQL ownership witness check: rejects root threads, foreign children, and self
      expect(store.getOwnedChildThread("root-main", "sub-1")?.threadId).toBe("sub-1");
      expect(store.getOwnedChildThread("root-main", "root-untitled")).toBeUndefined();
      expect(store.getOwnedChildThread("root-untitled", "sub-1")).toBeUndefined();
      expect(store.getOwnedChildThread("root-main", "root-main")).toBeUndefined();

      const gate = ThreadGateSpec.All({ threadIds: ["sub-1"] });
      const suspendedState = CellState.Suspended({
        turnId: "t-1",
        pendingCallId: "call-await-1",
        reason: SuspendReason.AwaitingThreads({ gate }),
      });
      const headCommitted = store.commitTurnHead("root-main", {
        headTurnId: "t-1",
        contextStartTurnId: null,
        turnCount: 1,
        foldedThroughTurnId: null,
        updatedAt: "2026-12-01T00:00:10.000Z",
      });
      const updated = store.transitionCellState("root-main", suspendedState, {
        expectedUpdatedAt: headCommitted.updatedAt,
      });
      expect(updated.state).toEqual(suspendedState);

      // Stale CAS expectedUpdatedAt MUST throw conflict
      expect(() =>
        store.transitionCellState("root-main", CellState.Idle({ turnCount: 1 }), {
          expectedUpdatedAt: headCommitted.updatedAt,
        }),
      ).toThrow(SessionStateError);

      // Frame freeze & reset invariants clear frozenInstructions now and commit contextStartTurnId atomically on commitTurnHead
      const sealed = store.sealFrozenFrame("root-main", "Frozen v1", 3);
      expect(sealed.frozenInstructions).toBe("Frozen v1");
      expect(sealed.seenBoardRev).toBe(3);
      const rolled = store.resetFrameForRollover("root-main");
      expect(rolled.contextStartTurnId).toBeNull();
      expect(rolled.frozenInstructions).toBeNull();
      const rolledCommitted = store.commitTurnHead("root-main", {
        headTurnId: "t-2",
        contextStartTurnId: "t-2",
        turnCount: 2,
        foldedThroughTurnId: null,
        updatedAt: "2026-12-01T00:00:20.000Z",
      });
      expect(rolledCommitted.contextStartTurnId).toBe("t-2");
      expect(rolledCommitted.headTurnId).toBe("t-2");

      const watch = store.createWatch({
        watchId: "watch-1",
        watcherThreadId: "root-main",
        callId: "call-await-1",
        gate,
      });
      expect(store.listActiveWatches("root-main")).toEqual([watch]);
      expect(store.deleteWatch("watch-1")).toBe(true);
      expect(store.listActiveWatches()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("supports reentrant SAVEPOINT rollback and BoardRepo optimistic CAS", async () => {
    const dir = await makeTempDir();
    const store = new StateStore(dir);
    await store.initialize();
    try {
      store.runInTransaction(() => {
        store.setKvMeta("outer", "committed");
        expect(() =>
          store.runInTransaction(() => {
            store.setKvMeta("inner", "should-rollback");
            throw new Error("boom");
          }),
        ).toThrow("boom");
      });
      expect(store.getKvMeta("outer")).toBe("committed");
      expect(store.getKvMeta("inner")).toBeUndefined();

      store.writeBoardRevisionState(
        {
          currentRevision: 1,
          history: [
            {
              revision: 1,
              content: "# Board\n\n## Focus\n- v1\n",
              updatedAt: "2026-12-01T00:00:00.000Z",
              author: "root-main",
            },
          ],
        },
        0,
      );
      expect(store.getCurrentBoardRevision()).toBe(1);
      expect(() =>
        store.writeBoardRevisionState(
          {
            currentRevision: 2,
            history: [
              {
                revision: 2,
                content: "# Board\n",
                updatedAt: "2026-12-01T00:01:00.000Z",
              },
            ],
          },
          0,
        ),
      ).toThrow(SessionStateError);
    } finally {
      store.close();
    }
  });

  it("indexes thread turns for CJK/FTS5 search, tracks per-thread & subagent usage, and enforces strict friction consumption", async () => {
    const dir = await makeTempDir();
    const store = new StateStore(dir);
    await store.initialize();
    try {
      store.createThread({
        threadId: "root-1",
        parentThreadId: null,
        frozenInstructions: null,
        binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
        mountPolicy: ROOT_POLICY,
      });
      store.createThread({
        threadId: "sub-1",
        parentThreadId: "root-1",
        frozenInstructions: null,
        binding: {
          provider: "gemini",
          api: "interactions",
          model: "gemini-3.1-pro-preview",
        },
        mountPolicy: SUBAGENT_POLICY,
      });

      store.indexCommittedTurn({
        threadId: "root-1",
        binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
        turnId: "t-1",
        userText: "核对冬马在雪原的自白",
        assistantText: "已定位到 3907 原文坐标。",
        createdAt: "2026-12-01T01:00:00.000Z",
      });
      expect(store.searchTurns("冬马")).toHaveLength(1);
      expect(store.searchTurns("原文坐标")).toHaveLength(1);

      store.recordUsage({
        threadId: "root-1",
        turnId: "t-1",
        provider: "openai",
        model: "gpt-5.4",
        usage: {
          inputTokens: 1000,
          cachedInputTokens: 200,
          reasoningTokens: 100,
          visibleOutputTokens: 300,
          toolUseTokens: 0,
          totalTokens: 1400,
        },
        estimatedCostUsd: 0.05,
        createdAt: "2026-12-01T01:00:00.000Z",
      });
      store.recordUsage({
        threadId: "sub-1",
        turnId: "st-1",
        provider: "gemini",
        model: "gemini-3.1-pro-preview",
        usage: {
          inputTokens: 500,
          cachedInputTokens: 0,
          reasoningTokens: 50,
          visibleOutputTokens: 150,
          toolUseTokens: 0,
          totalTokens: 700,
        },
        estimatedCostUsd: 0.02,
        createdAt: "2026-12-01T01:05:00.000Z",
      });

      expect(store.getDailySubagentCostUsd("2026-12-01")).toBeCloseTo(0.02);
      const rows = store.summarizeUsageByThread("2026-12-01");
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.threadId === "sub-1")?.parentThreadId).toBe(
        "root-1",
      );

      store.recordEntityEdges([
        {
          fromRef: "turn:root-1/t-1",
          relation: "cites",
          toRef: "doc:3907",
        },
      ]);
      expect(store.getOneHopRelatedRefs("turn:root-1/t-1")).toEqual(["doc:3907"]);

      const fe = store.recordFrictionEvent({
        kind: "user_rewind",
        actorId: "user",
        targetRef: "turn:root-1/t-1",
        detail: { reason: "rephrase" },
      });
      expect(store.countUnconsumedFrictionEvents()).toBe(1);
      expect(store.markFrictionEventsConsumed("dream-1", [fe.eventId])).toBe(1);
      expect(store.countUnconsumedFrictionEvents()).toBe(0);
    } finally {
      store.close();
    }
  });
});
