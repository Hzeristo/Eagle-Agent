import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyModelStepError,
  applyModelStepResult,
  applyThreadCommand,
  applyToolStepOutcome,
  applyUserTitle,
  buildFoldedHistoryFromTurns,
  buildInflightSnapshotFromThread,
  canonicalJsonStringify,
  CellState,
  committedBaseCoords,
  createThread,
  decideThreadCommand,
  deriveFramePlan,
  emptyIdenticalCallLoopState,
  FramePlan,
  inspectSessionContext,
  ModelStepError,
  ModelStepResult,
  projectSanitizedTurns,
  projectThreadCellState,
  recordModelResponseId,
  ResolvedThreadCommand,
  resolveRewindTargetFromJournal,
  resolveTurns,
  RunningPhase,
  SuspendReason,
  ThreadCommand,
  threadCommittedBase,
  ThreadGateSpec,
  ThreadTitleState,
  ToolStepOutcome,
  TrajectoryState,
  tryApplyAutoTitle,
  turnPathFromTurns,
  type DraftStartInput,
  type EntityRef,
  type JsonObject,
  type NativeItem,
  type ProviderFunctionCall,
  type RewindTarget,
  type RunConfigurationSnapshot,
  type Thread,
  type TokenUsage,
  type TurnCommittedRecord,
} from "@mas-chat/protocol";
import {
  inspectDataDirectoryVersion,
  SCHEMA_VERSION_V5,
  SessionStateError,
  StateStore,
  toThreadSummarySnapshot,
} from "./state-store.js";
import { ThreadsRepo } from "./repos/threads-repo.js";
import { ThreadJournalFiles } from "./thread-journal.js";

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

const NOW = "2026-12-01T00:00:00.000Z";
const OPENAI_BINDING = { provider: "openai", api: "responses", model: "gpt-6-astra" } as const;
const GEMINI_BINDING = { provider: "gemini", api: "interactions", model: "gemini-4-argon" } as const;
const OPENAI_CFG: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  tools: [],
};

const fmtOpenAiOut = (call: ProviderFunctionCall, output: JsonObject): NativeItem => ({
  type: "function_call_output",
  call_id: call.callId,
  output,
});

const fmtGeminiOut = (call: ProviderFunctionCall, output: JsonObject): NativeItem => ({
  type: "function_result",
  call_id: call.callId,
  result: output,
});

function startDraft(
  thread: Thread,
  draftStart: DraftStartInput,
  refs: readonly EntityRef[] | undefined,
  at: string,
  rollover = false,
): { readonly stepEpoch: number; readonly thread: Thread } {
  const decision = decideThreadCommand(
    thread,
    ThreadCommand.Submit({
      commandId: `cmd-${draftStart.turnId}`,
      prompt: "go",
      source: thread.identity.parentThreadId !== null ? "parent" : "user",
      busyPolicy: "coalesce_or_steer",
      ...(rollover ? { rollover: true } : {}),
      ...(refs ? { refs } : {}),
    }),
  );
  if (decision._tag !== "StartTurn") throw new Error(`Expected StartTurn, got ${decision._tag}`);
  const outcome = applyThreadCommand(
    thread,
    ResolvedThreadCommand.StartTurn({
      commandId: decision.commandId,
      command: decision.command,
      draftStart,
    }),
    at,
  );
  if (outcome._tag !== "TurnStarted") throw new Error(`Expected TurnStarted, got ${outcome._tag}`);
  return { stepEpoch: outcome.stepEpoch, thread: outcome.thread };
}

const makeUsage = (inputTokens: number, visibleOutputTokens: number): TokenUsage => ({
  inputTokens,
  cachedInputTokens: 0,
  reasoningTokens: 0,
  toolUseTokens: 0,
  visibleOutputTokens,
  totalTokens: inputTokens + visibleOutputTokens,
});

function makeRoot(threadId: string, title: string | null = "Resident Thread"): Thread {
  return createThread({
    threadId,
    parentThreadId: null,
    sourceTurnRef: null,
    binding: OPENAI_BINDING,
    title,
    objective: null,
    mountPersonalMemory: true,
    mountWorkingBoardWrite: true,
    mountSubagentControl: true,
    allowedRefs: null,
    rubricRefs: [],
    maxToolRounds: 6,
    createdAt: NOW,
  });
}

function makeSub(threadId: string, parentThreadId: string): Thread {
  return createThread({
    threadId,
    parentThreadId,
    sourceTurnRef: `turn:${parentThreadId}/t-1` as EntityRef,
    binding: GEMINI_BINDING,
    title: null,
    objective: "Verify chapter 3907 citations",
    mountPersonalMemory: false,
    mountWorkingBoardWrite: false,
    mountSubagentControl: false,
    allowedRefs: ["doc:seed_3907"],
    rubricRefs: ["mem:topics/reading-craft.md"],
    maxToolRounds: 24,
    createdAt: NOW,
  });
}

describe("@mas-chat/storage — Unified Schema v5 StateStore (threads, watches, idempotent usage, crash reconciliation, 3-way PBT)", () => {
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

  it("persists single-source authorizedRefs, atomic sourceTurnRef spawns edge, lossless hydratedThread across restart, OwnedChild witness, UserTitled lock, and atomic thread_watches lifecycle", async () => {
    const dir = await makeTempDir();
    let tick = 0;
    const store = new StateStore(dir, {
      now: () => new Date(Date.UTC(2026, 11, 1, 0, 0, ++tick)),
    });
    await store.initialize();
    let expectedSubBeforeRestart!: Thread;
    try {
      let root = makeRoot("root-main", "Resident Thread");
      const rootRow = await store.createThread(root);
      expect(rootRow.parentThreadId).toBeNull();
      expect(rootRow.authorizedRefs).toBeNull();
      expect(toThreadSummarySnapshot(rootRow)).toMatchObject({
        threadId: "root-main",
        title: "Resident Thread",
        titleSource: "user",
        state: { _tag: "Idle", turnCount: 0 },
      });

      expect("setUserTitle" in store).toBe(false);
      expect("trySetAutoTitle" in store).toBe(false);
      expect("indexCommittedTurn" in store).toBe(false);
      expect("readBoardRevisionState" in store).toBe(false);
      expect("writeBoardRevisionState" in store).toBe(false);
      expect("setUserTitle" in ThreadsRepo.prototype).toBe(false);
      expect("trySetAutoTitle" in ThreadsRepo.prototype).toBe(false);

      let untitledRoot = makeRoot("root-untitled", null);
      await store.createThread(untitledRoot);
      const autoRes = tryApplyAutoTitle(untitledRoot, "  雪原对勘笔记\n副行  ", "2026-12-01T00:00:05.000Z");
      expect(autoRes.applied).toBe(true);
      untitledRoot = autoRes.thread;
      expect(store.saveThreadSnapshot(untitledRoot).titleState).toEqual(
        ThreadTitleState.AutoTitled({ title: "雪原对勘笔记 副行" }),
      );

      const userRes = applyUserTitle(untitledRoot, "冬马雪原定稿", "2026-12-01T00:00:06.000Z");
      expect(userRes.applied).toBe(true);
      untitledRoot = userRes.thread;
      expect(store.saveThreadSnapshot(untitledRoot).titleState).toEqual(
        ThreadTitleState.UserTitled({ title: "冬马雪原定稿" }),
      );
      expect(tryApplyAutoTitle(untitledRoot, "滞后小模型标题", "2026-12-01T00:00:07.000Z").applied).toBe(false);
      expect(tryApplyAutoTitle(root, "不应覆盖初始手动标题", "2026-12-01T00:00:08.000Z").applied).toBe(false);

      let sub = makeSub("sub-1", "root-main");
      await store.createThread(sub);
      // Atomic spawns edge created inside createThread transaction
      expect(store.getOneHopRelatedRefs("turn:root-main/t-1")).toContain("thread:sub-1");

      // OwnedChild SQL witness negative tests
      expect(store.getOwnedChildThread("root-main", "sub-1")?.threadId).toBe("sub-1");
      expect(store.getOwnedChildThread("root-main", "root-untitled")).toBeUndefined();
      expect(store.getOwnedChildThread("root-untitled", "sub-1")).toBeUndefined();
      expect(store.getOwnedChildThread("root-main", "root-main")).toBeUndefined();

      // Multi-call AwaitingTools + parkedFollowUps + mintedRefs -> Suspended -> Restart!
      sub = startDraft(
        sub,
        {
          turnId: "st-1",
          inputItems: [{ type: "user_input", content: "Check 3907" }],
          configuration: { ...OPENAI_CFG, store: true, model: GEMINI_BINDING.model },
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "st-1", frozenInstructions: "sub", seenBoardRev: 0 }),
        },
        ["doc:submit_grant"],
        "2026-12-01T00:00:10.000Z",
      ).thread;
      const sFc = applyModelStepResult(
        sub,
        ModelStepResult.FunctionCalls({
          turnId: "st-1",
          stepEpoch: 1,
          responseId: "gm-resp-0",
          calls: [
            { callId: "call-ask", itemId: "fc-ask", name: "ask_parent", rawArguments: { question: "Which?" }, nativeCallItem: { id: "fc-ask" } },
            { callId: "call-sib", itemId: "fc-sib", name: "read_web", rawArguments: { url: "https://example.com" }, nativeCallItem: { id: "fc-sib" } },
          ],
          stepItems: [{ id: "fc-ask", type: "function_call" }, { id: "fc-sib", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T00:00:11.000Z",
      );
      if (sFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");

      const parkedDec = decideThreadCommand(
        sFc.thread,
        ThreadCommand.Submit({
          commandId: "cmd-parked-fu",
          prompt: "Follow up after answer",
          source: "parent",
          busyPolicy: "queue",
        }),
      );
      if (parkedDec._tag !== "EnqueueFollowUp") throw new Error("expected EnqueueFollowUp");
      const parkedCmd = applyThreadCommand(
        sFc.thread,
        ResolvedThreadCommand.EnqueueFollowUp({
          commandId: parkedDec.commandId,
          command: parkedDec.command,
        }),
        "2026-12-01T00:00:11.500Z",
      );
      if (parkedCmd._tag !== "FollowUpEnqueued") throw new Error("expected FollowUpEnqueued");

      const sSusp = applyToolStepOutcome(
        parkedCmd.thread,
        ToolStepOutcome.Deferred({
          turnId: "st-1",
          stepEpoch: sFc.stepEpoch,
          callId: "call-ask",
          reason: SuspendReason.AskingParent({ question: "Which edition?" }),
          deadlineAt: "2026-12-01T00:05:00.000Z",
          completedToolResults: [],
          mintedRefs: ["doc:minted_in_step"],
          newlySeenDocRefs: ["doc:minted_in_step"],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T00:00:12.000Z",
      );
      if (sSusp._tag !== "Suspended") throw new Error("expected Suspended");
      sub = sSusp.thread;
      expectedSubBeforeRestart = sub;
      await store.writeInflightCheckpoint("sub-1", buildInflightSnapshotFromThread(sub)!);
      store.saveThreadSnapshot(sub);

      const rawDb = new DatabaseSync(store.dbPath, { readOnly: true });
      const rawRow = rawDb
        .prepare("SELECT mount_policy_json, authorized_refs_json FROM threads WHERE thread_id = ?")
        .get("sub-1") as { authorized_refs_json: string; mount_policy_json: string };
      rawDb.close();
      expect("allowedRefs" in (JSON.parse(rawRow.mount_policy_json) as Record<string, unknown>)).toBe(false);
      expect(JSON.parse(rawRow.authorized_refs_json)).toEqual([
        "doc:minted_in_step",
        "doc:seed_3907",
        "doc:submit_grant",
        "mem:topics/reading-craft.md",
      ]);

      // Atomic thread_watches materialization & retirement on root-main
      root = startDraft(
        root,
        {
          turnId: "rt-1",
          inputItems: [{ role: "user", content: "Await sub-1" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "rt-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T00:00:15.000Z",
      ).thread;
      const rFc = applyModelStepResult(
        root,
        ModelStepResult.FunctionCalls({
          turnId: "rt-1",
          stepEpoch: 1,
          responseId: "r-resp-0",
          calls: [{ callId: "call-await-1", itemId: "fc-aw", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-aw" } }],
          stepItems: [{ id: "fc-aw", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T00:00:16.000Z",
      );
      if (rFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const rSusp = applyToolStepOutcome(
        rFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "rt-1",
          stepEpoch: rFc.stepEpoch,
          callId: "call-await-1",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-1"] }) }),
          deadlineAt: "2026-12-01T00:10:00.000Z",
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T00:00:17.000Z",
      );
      if (rSusp._tag !== "Suspended") throw new Error("expected Suspended");
      root = rSusp.thread;
      store.saveThreadSnapshot(root);

      const watches = store.listActiveWatches("root-main");
      expect(watches).toHaveLength(1);
      expect(watches[0]).toMatchObject({
        watcherThreadId: "root-main",
        callId: "call-await-1",
        watchEpoch: 1,
      });

      const abortRootDec = decideThreadCommand(
        root,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-abort-root", mode: "abort_turn" }),
      );
      if (abortRootDec._tag !== "AbortTurn") throw new Error("expected AbortTurn");
      const abortedRoot = applyThreadCommand(
        root,
        ResolvedThreadCommand.AbortTurn({
          commandId: abortRootDec.commandId,
          auditReason: abortRootDec.auditReason,
        }),
        "2026-12-01T00:00:20.000Z",
      );
      if (abortedRoot._tag !== "TurnAborted") throw new Error("expected TurnAborted");
      await store.commitTurnAndSaveSnapshot({
        thread: abortedRoot.thread,
        record: abortedRoot.cancelledRecord,
      });
      expect(store.listActiveWatches("root-main")).toEqual([]);
    } finally {
      store.close();
    }

    // Reopen fresh StateStore -> verify sub-1 hydratedThread preserves 100% of multi-call pendingCalls & parkedFollowUps,
    // then answer AskingParent with parent refs, save snapshot, and verify full survival across a SECOND restart!
    const reopened = new StateStore(dir);
    await reopened.initialize();
    try {
      const reconciled = await reopened.reconcileOnStartup();
      const subEntry = reconciled.find((e) => e.record.threadId === "sub-1")!;
      expect(subEntry.inflightDisposition).toBe("suspended");
      expect(subEntry.hydratedThread).toEqual(expectedSubBeforeRestart);
      if (TrajectoryState.$is("Suspended")(subEntry.hydratedThread.trajectory)) {
        expect(subEntry.hydratedThread.trajectory.paused.phase.pendingCalls.map((c) => c.callId)).toEqual([
          "call-ask",
          "call-sib",
        ]);
        expect(subEntry.hydratedThread.trajectory.gate.parkedFollowUps.map((f) => f.commandId)).toEqual([
          "cmd-parked-fu",
        ]);
      }

      const ansDec = decideThreadCommand(
        subEntry.hydratedThread,
        ThreadCommand.Submit({
          commandId: "cmd-parent-ans",
          prompt: "Use 1998 edition",
          source: "parent",
          busyPolicy: "coalesce_or_steer",
          refs: ["doc:parent_resume_grant"],
        }),
      );
      if (ansDec._tag !== "Resume") throw new Error("expected Resume");
      const ansApplied = applyThreadCommand(
        subEntry.hydratedThread,
        ResolvedThreadCommand.Resume({
          commandId: ansDec.commandId,
          callId: ansDec.call.callId,
          source: ansDec.source,
          refs: ansDec.refs,
          resolvedItem: fmtGeminiOut(ansDec.call, ansDec.output),
        }),
        "2026-12-01T00:00:25.000Z",
      );
      if (ansApplied._tag !== "Resumed") throw new Error("expected Resumed");
      const resumedSub = ansApplied.thread;
      await reopened.writeInflightCheckpoint("sub-1", buildInflightSnapshotFromThread(resumedSub)!);
      reopened.saveThreadSnapshot(resumedSub);
    } finally {
      reopened.close();
    }

    const reopened2 = new StateStore(dir);
    await reopened2.initialize();
    try {
      const reconciled2 = await reopened2.reconcileOnStartup();
      const subEntry2 = reconciled2.find((e) => e.record.threadId === "sub-1")!;
      expect(subEntry2.record.authorizedRefs?.has("doc:parent_resume_grant")).toBe(true);
      expect(subEntry2.record.authorizedRefs?.has("doc:minted_in_step")).toBe(true);
      expect(subEntry2.hydratedThread.authorizedRefs?.has("doc:parent_resume_grant")).toBe(true);
    } finally {
      reopened2.close();
    }
  });

  it("enforces idempotent (thread_id, turn_id, step_epoch) billing, crash-window roll-forward, NEVER undoes Rewind on Idle, and eliminates cross-turn responseId bleed", async () => {
    const dir = await makeTempDir();
    const store = new StateStore(dir);
    await store.initialize();
    try {
      let root = makeRoot("root-crash");
      await store.createThread(root);

      const s1 = startDraft(
        root,
        {
          turnId: "t-1",
          inputItems: [{ role: "user", content: "核对冬马在雪原的自白 doc:3907" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-1", frozenInstructions: "FRAME-1", seenBoardRev: 2 }),
        },
        undefined,
        "2026-12-01T01:00:00.000Z",
      );
      const done1 = applyModelStepResult(
        s1.thread,
        ModelStepResult.Completed({
          turnId: "t-1",
          stepEpoch: s1.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "已定位 3907 原文。" }],
          responseId: "resp-t1",
          response: null,
          diagnostic: null,
          usage: makeUsage(1000, 300),
        }),
        "2026-12-01T01:00:05.000Z",
      );
      if (done1._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      root = done1.thread;

      // Pre-book stepEpoch 2 BEFORE commitTurnAndSaveSnapshot AND pass BOTH stepEpoch 1 (0.05) & stepEpoch 2 (0.01)
      // in commitTurnAndSaveSnapshot.usageEntries -> proves commitTurnAndSaveSnapshot uses INSERT OR IGNORE without UNIQUE error!
      expect(
        store.recordUsageIdempotent({
          threadId: "root-crash",
          turnId: "t-1",
          stepEpoch: 2,
          provider: "openai",
          model: OPENAI_BINDING.model,
          usage: makeUsage(200, 50),
          estimatedCostUsd: 0.01,
          createdAt: "2026-12-01T01:00:04.000Z",
        }),
      ).toBe(true);
      // Duplicate call for same (threadId, turnId, stepEpoch) with CONFLICTING usage/cost MUST be ignored
      // without overwriting the first booked row, and half-key calls MUST throw SessionStateError!
      expect(
        store.recordUsageIdempotent({
          threadId: "root-crash",
          turnId: "t-1",
          stepEpoch: 2,
          provider: "openai",
          model: OPENAI_BINDING.model,
          usage: makeUsage(9999, 9999),
          estimatedCostUsd: 99.0,
          createdAt: "2026-12-01T01:00:04.500Z",
        }),
      ).toBe(false);
      expect(() =>
        store.recordUsageIdempotent({
          threadId: "root-crash",
          turnId: "t-1",
          provider: "openai",
          model: OPENAI_BINDING.model,
          usage: makeUsage(10, 10),
          estimatedCostUsd: 0.01,
        }),
      ).toThrow(SessionStateError);

      await store.commitTurnAndSaveSnapshot({
        thread: root,
        record: done1.committedRecord,
        usageEntries: [
          { stepEpoch: 1, usage: makeUsage(1000, 300), estimatedCostUsd: 0.05 },
          { stepEpoch: 2, usage: makeUsage(8888, 8888), estimatedCostUsd: 50.0 },
        ],
        edges: [{ fromRef: "turn:root-crash/t-1", relation: "cites", toRef: "doc:3907" }],
      });

      expect(
        store.recordUsageIdempotent({
          threadId: "root-crash",
          turnId: "t-1",
          stepEpoch: 1,
          provider: "openai",
          model: OPENAI_BINDING.model,
          usage: makeUsage(1000, 300),
          estimatedCostUsd: 0.05,
          createdAt: "2026-12-01T01:00:05.000Z",
        }),
      ).toBe(false);
      expect(store.summarizeUsageByThread("2026-12-01")[0]?.estimatedCostUsd).toBeCloseTo(0.06);

      // Turn 2: simulate CRASH WINDOW — SQLite saved Running("t-2"), turns.jsonl ALREADY has committed t-2 + stale inflight.json still on disk!
      const s2 = startDraft(
        root,
        {
          turnId: "t-2",
          inputItems: [{ role: "user", content: "分析第 2 幕 doc:3908" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(root), {
            turnId: "t-2",
            freshInstructions: "IGNORED",
            currentBoardRev: 4,
            nextFoldedThroughTurnId: "t-1",
            rollover: false,
          }),
        },
        undefined,
        "2026-12-01T01:01:00.000Z",
      );
      store.saveThreadSnapshot(s2.thread);
      await store.writeInflightCheckpoint("root-crash", {
        ...buildInflightSnapshotFromThread(s2.thread)!,
        stepEpoch: 9,
      });

      const done2 = applyModelStepResult(
        s2.thread,
        ModelStepResult.Completed({
          turnId: "t-2",
          stepEpoch: s2.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "第 2 幕核对完成。" }],
          responseId: "resp-t2",
          response: null,
          diagnostic: null,
          usage: makeUsage(500, 100),
        }),
        "2026-12-01T01:01:10.000Z",
      );
      if (done2._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      expect(done2.committedRecord.stepUsages).toEqual([
        { stepEpoch: s2.stepEpoch, usage: makeUsage(500, 100) },
      ]);
      // Pre-book s2.stepEpoch (0.03), AND include a SECOND unrecorded stepUsage (stepEpoch: s2.stepEpoch + 1 -> 0.04)
      // on committedRecord so reconcileOnStartup MUST both skip the duplicate 0.03 AND genuinely book the missing 0.04!
      expect(
        store.recordUsageIdempotent({
          threadId: "root-crash",
          turnId: "t-2",
          stepEpoch: s2.stepEpoch,
          provider: "openai",
          model: OPENAI_BINDING.model,
          usage: makeUsage(500, 100),
          estimatedCostUsd: 0.03,
          createdAt: "2026-12-01T01:01:10.000Z",
        }),
      ).toBe(true);
      const recordWithTwoSteps: TurnCommittedRecord = {
        ...done2.committedRecord,
        stepUsages: [
          ...(done2.committedRecord.stepUsages ?? []),
          { stepEpoch: s2.stepEpoch + 1, usage: makeUsage(600, 200) },
        ],
      };
      await new ThreadJournalFiles(dir).appendCommittedTurn("root-crash", recordWithTwoSteps);
    } finally {
      store.close();
    }

    const afterCrash = new StateStore(dir);
    await afterCrash.initialize();
    try {
      const entries = await afterCrash.reconcileOnStartup({
        estimateCostUsd: (_binding, u) => (u.inputTokens === 600 ? 0.04 : 0.03),
      });
      const entry = entries.find((e) => e.record.threadId === "root-crash")!;
      expect(entry.rolledForwardTurnId).toBe("t-2");
      expect(entry.inflight).toBeNull();
      expect(entry.record.state).toEqual(CellState.Idle({ turnCount: 2 }));
      expect(committedBaseCoords(entry.record.base)).toEqual({
        headTurnId: "t-2",
        turnCount: 2,
        rolloverArmed: false,
        sealed: {
          startTurnId: "t-1",
          frozenInstructions: "FRAME-1",
          foldedThroughTurnId: "t-1",
          seenBoardRev: 4,
        },
      });
      expect(entry.record.nextStepEpoch).toBeGreaterThanOrEqual(10);
      // 0.06 (t-1) + 0.03 (s2.stepEpoch pre-booked, not duplicated) + 0.04 (s2.stepEpoch+1 booked on roll-forward) = 0.13!
      expect(afterCrash.summarizeUsageByThread("2026-12-01")[0]?.estimatedCostUsd).toBeCloseTo(0.13);
      expect(afterCrash.searchTurns("核对完成")).toHaveLength(1);
      expect(afterCrash.getOneHopRelatedRefs("turn:root-crash/t-2")).toEqual(["doc:3908"]);

      // Complete a 3rd turn t-2b with foldedThroughTurnId="t-2", seenBoardRev=7 so we also test Rewind to t-2 (NON-NULL foldedThroughTurnId="t-1")!
      const s2b = startDraft(
        entry.hydratedThread,
        {
          turnId: "t-2b",
          inputItems: [{ role: "user", content: "分析第 3 幕" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(entry.hydratedThread), {
            turnId: "t-2b",
            freshInstructions: "IGNORED",
            currentBoardRev: 7,
            nextFoldedThroughTurnId: "t-2",
            rollover: false,
          }),
        },
        undefined,
        "2026-12-01T01:01:20.000Z",
      );
      const done2b = applyModelStepResult(
        s2b.thread,
        ModelStepResult.Completed({
          turnId: "t-2b",
          stepEpoch: s2b.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "第 3 幕核对完成。" }],
          responseId: "resp-t2b",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        "2026-12-01T01:01:25.000Z",
      );
      if (done2b._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await afterCrash.commitTurnAndSaveSnapshot({ thread: done2b.thread, record: done2b.committedRecord });

      // Rewind WHILE Suspended(AwaitingThreads) back to t-2 (NON-NULL foldedThroughTurnId="t-1", seenBoardRev=4), then to t-1!
      const sw = startDraft(
        done2b.thread,
        {
          turnId: "t-susp-rew",
          inputItems: [{ role: "user", content: "Wait before rewind" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(done2b.thread), {
            turnId: "t-susp-rew",
            freshInstructions: "FRAME-1",
            currentBoardRev: 8,
            nextFoldedThroughTurnId: "t-2",
            rollover: false,
          }),
        },
        undefined,
        "2026-12-01T01:01:30.000Z",
      );
      const swFc = applyModelStepResult(
        sw.thread,
        ModelStepResult.FunctionCalls({
          turnId: "t-susp-rew",
          stepEpoch: sw.stepEpoch,
          responseId: "resp-sw",
          calls: [{ callId: "c-sw", itemId: "fc-sw", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-sw" } }],
          stepItems: [{ id: "fc-sw", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:01:31.000Z",
      );
      if (swFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const swSusp = applyToolStepOutcome(
        swFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "t-susp-rew",
          stepEpoch: swFc.stepEpoch,
          callId: "c-sw",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-z"] }) }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:01:32.000Z",
      );
      if (swSusp._tag !== "Suspended") throw new Error("expected Suspended");
      afterCrash.saveThreadSnapshot(swSusp.thread);
      expect(afterCrash.listActiveWatches("root-crash")).toHaveLength(1);

      const session = await afterCrash.readThreadJournal("root-crash");
      const t2Rec = session.records.find(
        (r): r is TurnCommittedRecord => r.kind === "turn.committed" && r.turnId === "t-2",
      )!;
      const rewToT2Dec = decideThreadCommand(
        swSusp.thread,
        ThreadCommand.Rewind({ commandId: "rew-t2", toTurnId: "t-2", resetContextStart: false }),
      );
      if (rewToT2Dec._tag !== "Rewind") throw new Error("expected Rewind");
      const rewToT2 = applyThreadCommand(
        swSusp.thread,
        ResolvedThreadCommand.Rewind({
          commandId: rewToT2Dec.commandId,
          toTurnId: rewToT2Dec.toTurnId,
          resetContextStart: false,
          target: { turnId: "t-2", turnCount: 2, frame: t2Rec.frame },
        }),
        "2026-12-01T01:01:45.000Z",
      );
      if (rewToT2._tag !== "Rewound") throw new Error("expected Rewound");
      expect(rewToT2.cancelledRecord?.status).toBe("cancelled");
      await afterCrash.commitTurnAndSaveSnapshot({
        thread: rewToT2.thread,
        record: rewToT2.cancelledRecord!,
      });
      expect(afterCrash.listActiveWatches("root-crash")).toEqual([]);
      const t2Coords = committedBaseCoords(threadCommittedBase(rewToT2.thread));
      expect(t2Coords.sealed).toEqual({
        startTurnId: "t-1",
        frozenInstructions: "FRAME-1",
        foldedThroughTurnId: "t-1",
        seenBoardRev: 4,
      });
      const postRewT2Records = (await afterCrash.readThreadJournal("root-crash")).records;
      const inspectT2 = inspectSessionContext(
        postRewT2Records,
        OPENAI_BINDING,
        { headTurnId: t2Coords.headTurnId, contextStartTurnId: t2Coords.sealed?.startTurnId ?? null },
      );
      expect(inspectT2.turns.map((t) => t.turnId)).toEqual(["t-1", "t-2"]);
      expect(inspectT2.watermark.persistedFoldedThroughTurnId).toBe("t-1");
      const t2Path = turnPathFromTurns(resolveTurns(postRewT2Records), "t-2");
      expect(
        buildFoldedHistoryFromTurns(t2Path, "openai", "t-2", t2Coords.sealed?.startTurnId ?? null, 10)
          .foldedThroughTurnId,
      ).toBe("t-1");
      expect(
        projectSanitizedTurns("root-crash", "openai", postRewT2Records, null, t2Coords.headTurnId).map(
          (t) => t.turnId,
        ),
      ).toEqual(["t-1", "t-2"]);

      // Cross-frame Rewind: open rollover Frame 2 on t-roll-f2, commit it, then Rewind back to t-2 in Frame 1!
      const sRollF2 = startDraft(
        rewToT2.thread,
        {
          turnId: "t-roll-f2",
          inputItems: [{ role: "user", content: "Open Frame 2" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(rewToT2.thread), {
            turnId: "t-roll-f2",
            freshInstructions: "FRAME-2",
            currentBoardRev: 12,
            nextFoldedThroughTurnId: null,
            rollover: true,
          }),
        },
        undefined,
        "2026-12-01T01:01:50.000Z",
      );
      const doneRollF2 = applyModelStepResult(
        sRollF2.thread,
        ModelStepResult.Completed({
          turnId: "t-roll-f2",
          stepEpoch: sRollF2.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Frame 2 done" }],
          responseId: "resp-roll-f2",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        "2026-12-01T01:01:52.000Z",
      );
      if (doneRollF2._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await afterCrash.commitTurnAndSaveSnapshot({ thread: doneRollF2.thread, record: doneRollF2.committedRecord });
      expect(committedBaseCoords(threadCommittedBase(doneRollF2.thread)).sealed).toEqual({
        startTurnId: "t-roll-f2",
        frozenInstructions: "FRAME-2",
        foldedThroughTurnId: null,
        seenBoardRev: 12,
      });

      // Start an active Running draft on Frame 2 and Rewind across frames back to t-2 (asserting cancelledRecord !== null AND Frame 1 restored)!
      const sActiveBeforeCrossRew = startDraft(
        doneRollF2.thread,
        {
          turnId: "t-active-rew",
          inputItems: [{ role: "user", content: "Active when rewinding" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(doneRollF2.thread), {
            turnId: "t-active-rew",
            freshInstructions: "FRAME-2",
            currentBoardRev: 12,
            nextFoldedThroughTurnId: null,
            rollover: false,
          }),
        },
        undefined,
        "2026-12-01T01:01:54.000Z",
      );
      const crossRewDec = decideThreadCommand(
        sActiveBeforeCrossRew.thread,
        ThreadCommand.Rewind({ commandId: "rew-cross-f1", toTurnId: "t-2", resetContextStart: false }),
      );
      if (crossRewDec._tag !== "Rewind") throw new Error("expected Rewind");
      const crossRewound = applyThreadCommand(
        sActiveBeforeCrossRew.thread,
        ResolvedThreadCommand.Rewind({
          commandId: crossRewDec.commandId,
          toTurnId: crossRewDec.toTurnId,
          resetContextStart: false,
          target: { turnId: "t-2", turnCount: 2, frame: t2Rec.frame },
        }),
        "2026-12-01T01:01:55.000Z",
      );
      if (crossRewound._tag !== "Rewound") throw new Error("expected Rewound");
      expect(crossRewound.cancelledRecord?.turnId).toBe("t-active-rew");
      expect(crossRewound.cancelledRecord?.status).toBe("cancelled");
      await afterCrash.commitTurnAndSaveSnapshot({
        thread: crossRewound.thread,
        record: crossRewound.cancelledRecord!,
      });
      const postCrossRewRecords = (await afterCrash.readThreadJournal("root-crash")).records;
      expect(resolveRewindTargetFromJournal(postCrossRewRecords, "ghost-turn")).toBeNull();
      expect(resolveRewindTargetFromJournal(postCrossRewRecords, "t-active-rew")).toBeNull();
      expect(resolveRewindTargetFromJournal(postCrossRewRecords, "t-2")).toEqual({
        turnId: "t-2",
        turnCount: 2,
        frame: t2Rec.frame,
      });
      expect(committedBaseCoords(threadCommittedBase(crossRewound.thread)).sealed).toEqual({
        startTurnId: "t-1",
        frozenInstructions: "FRAME-1",
        foldedThroughTurnId: "t-1",
        seenBoardRev: 4,
      });

      const t1Rec = session.records.find(
        (r): r is TurnCommittedRecord => r.kind === "turn.committed" && r.turnId === "t-1",
      )!;
      const target: RewindTarget = { turnId: "t-1", turnCount: 1, frame: t1Rec.frame };
      const rewDec = decideThreadCommand(
        crossRewound.thread,
        ThreadCommand.Rewind({
          commandId: "rew-t1",
          toTurnId: "t-1",
          resetContextStart: false,
        }),
      );
      if (rewDec._tag !== "Rewind") throw new Error("expected Rewind");
      const rewound = applyThreadCommand(
        crossRewound.thread,
        ResolvedThreadCommand.Rewind({
          commandId: rewDec.commandId,
          toTurnId: rewDec.toTurnId,
          resetContextStart: false,
          target,
        }),
        "2026-12-01T01:02:00.000Z",
      );
      if (rewound._tag !== "Rewound") throw new Error("expected Rewound");
      afterCrash.saveThreadSnapshot(rewound.thread);

      // Verify Rewind + inspectSessionContext + buildFoldedHistoryFromTurns parity (Live === Inspect)!
      const postRewSession = await afterCrash.readThreadJournal("root-crash");
      const rewCoords = committedBaseCoords(threadCommittedBase(rewound.thread));
      const inspection = inspectSessionContext(postRewSession.records, OPENAI_BINDING, {
        headTurnId: rewCoords.headTurnId,
        contextStartTurnId: rewCoords.sealed?.startTurnId ?? null,
      });
      expect(inspection.headTurnId).toBe("t-1");
      expect(inspection.turns.map((t) => t.turnId)).toEqual(["t-1"]);
      const folded = buildFoldedHistoryFromTurns(
        resolveTurns(postRewSession.records).filter((t) => t.turnId === "t-1"),
        "openai",
        "t-1",
        rewCoords.sealed?.startTurnId ?? null,
      );
      expect(folded.foldedThroughTurnId).toBeNull();

      // Write uncommitted inflight for t-3 WITHOUT responseId on a thread whose t-1 had resp-t1
      // AND create a second thread root-attach whose SQLite row is still Idle while inflight.json HAS responseId!
      const s3 = startDraft(
        rewound.thread,
        {
          turnId: "t-3",
          inputItems: [{ role: "user", content: "Before responseId arrives" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(rewound.thread), {
            turnId: "t-3",
            freshInstructions: "FRAME-1",
            currentBoardRev: 2,
            nextFoldedThroughTurnId: null,
            rollover: false,
          }),
        },
        undefined,
        "2026-12-01T01:03:00.000Z",
      );
      await afterCrash.writeInflightCheckpoint("root-crash", {
        ...buildInflightSnapshotFromThread(s3.thread)!,
        stepEpoch: 25,
      });

      // Deterministic watch retirement via ResolveCall(Resume) and Archive on Suspended(AwaitingThreads), plus Archive from Running!
      const watchLifeRoot = makeRoot("root-watch-life");
      await afterCrash.createThread(watchLifeRoot);
      const wl1 = startDraft(
        watchLifeRoot,
        {
          turnId: "twl-1",
          inputItems: [{ role: "user", content: "Watch lifecycle" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "twl-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:02.000Z",
      );
      const wlFc = applyModelStepResult(
        wl1.thread,
        ModelStepResult.FunctionCalls({
          turnId: "twl-1",
          stepEpoch: wl1.stepEpoch,
          responseId: "resp-wl",
          calls: [{ callId: "c-wl", itemId: "fc-wl", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-wl" } }],
          stepItems: [{ id: "fc-wl", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:03:03.000Z",
      );
      if (wlFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const wlSusp = applyToolStepOutcome(
        wlFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "twl-1",
          stepEpoch: wlFc.stepEpoch,
          callId: "c-wl",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-z"] }) }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:03:04.000Z",
      );
      if (wlSusp._tag !== "Suspended") throw new Error("expected Suspended");
      afterCrash.saveThreadSnapshot(wlSusp.thread);
      expect(afterCrash.listActiveWatches("root-watch-life")).toHaveLength(1);

      // Materialize a SECOND concurrent active watch on root-arch-susp BEFORE retiring root-watch-life,
      // proving saveThreadSnapshot / commitTurnAndSaveSnapshot isolate DELETE FROM thread_watches by watcher_thread_id!
      const archSuspRoot = makeRoot("root-arch-susp");
      await afterCrash.createThread(archSuspRoot);
      const as1 = startDraft(
        archSuspRoot,
        {
          turnId: "tas-1",
          inputItems: [{ role: "user", content: "UniqueArchSuspToken991" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tas-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:06.100Z",
      );
      const as1Done = applyModelStepResult(
        as1.thread,
        ModelStepResult.Completed({
          turnId: "tas-1",
          stepEpoch: as1.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Indexed UniqueArchSuspToken991" }],
          responseId: "resp-tas-1",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        "2026-12-01T01:03:06.200Z",
      );
      if (as1Done._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await afterCrash.commitTurnAndSaveSnapshot({ thread: as1Done.thread, record: as1Done.committedRecord });
      expect(afterCrash.searchTurns("UniqueArchSuspToken991", { includeArchived: false })).toHaveLength(1);
      const as2 = startDraft(
        as1Done.thread,
        {
          turnId: "tas-2",
          inputItems: [{ role: "user", content: "Suspend then archive" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(as1Done.thread), {
            turnId: "tas-2",
            freshInstructions: "sys",
            currentBoardRev: 1,
            nextFoldedThroughTurnId: null,
            rollover: false,
          }),
        },
        undefined,
        "2026-12-01T01:03:06.300Z",
      );
      const as2Fc = applyModelStepResult(
        as2.thread,
        ModelStepResult.FunctionCalls({
          turnId: "tas-2",
          stepEpoch: as2.stepEpoch,
          responseId: "resp-tas-2",
          calls: [{ callId: "c-tas", itemId: "fc-tas", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-tas" } }],
          stepItems: [{ id: "fc-tas", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:03:06.400Z",
      );
      if (as2Fc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const as2Susp = applyToolStepOutcome(
        as2Fc.thread,
        ToolStepOutcome.Deferred({
          turnId: "tas-2",
          stepEpoch: as2Fc.stepEpoch,
          callId: "c-tas",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-z"] }) }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:03:06.500Z",
      );
      if (as2Susp._tag !== "Suspended") throw new Error("expected Suspended");
      afterCrash.saveThreadSnapshot(as2Susp.thread);
      expect(afterCrash.listActiveWatches("root-arch-susp")).toHaveLength(1);
      expect(afterCrash.listActiveWatches("root-watch-life")).toHaveLength(1);

      // Retiring root-watch-life via saveThreadSnapshot(Resume) AND commitTurnAndSaveSnapshot(Archive) MUST leave root-arch-susp's watch intact!
      const wlResumeDec = decideThreadCommand(
        wlSusp.thread,
        ThreadCommand.ResolveCall({
          commandId: "res-wl",
          callId: "c-wl",
          output: { ok: true },
          source: "watch",
        }),
      );
      if (wlResumeDec._tag !== "Resume") throw new Error("expected Resume");
      const wlResumeApplied = applyThreadCommand(
        wlSusp.thread,
        ResolvedThreadCommand.Resume({
          commandId: wlResumeDec.commandId,
          callId: wlResumeDec.call.callId,
          source: wlResumeDec.source,
          refs: wlResumeDec.refs,
          resolvedItem: fmtOpenAiOut(wlResumeDec.call, wlResumeDec.output),
        }),
        "2026-12-01T01:03:05.000Z",
      );
      if (wlResumeApplied._tag !== "Resumed") throw new Error("expected Resumed");
      const wlRunning = wlResumeApplied.thread;
      afterCrash.saveThreadSnapshot(wlRunning);
      expect(afterCrash.listActiveWatches("root-watch-life")).toEqual([]);
      expect(afterCrash.listActiveWatches("root-arch-susp")).toHaveLength(1);
      const wlArchDec = decideThreadCommand(
        wlRunning,
        ThreadCommand.Archive({ commandId: "arch-wl-run", exitKind: "cancelled" }),
      );
      if (wlArchDec._tag !== "Archive") throw new Error("expected Archive");
      const wlArchFromRun = applyThreadCommand(
        wlRunning,
        ResolvedThreadCommand.Archive({
          commandId: wlArchDec.commandId,
          exitKind: wlArchDec.exitKind,
          diagnostic: null,
        }),
        "2026-12-01T01:03:06.000Z",
      );
      if (wlArchFromRun._tag !== "Archived") throw new Error("expected Archived");
      expect(wlArchFromRun.cancelledRecord?.status).toBe("cancelled");
      await afterCrash.commitTurnAndSaveSnapshot({
        thread: wlArchFromRun.thread,
        record: wlArchFromRun.cancelledRecord!,
      });
      expect(afterCrash.listActiveWatches("root-arch-susp")).toHaveLength(1);

      const archFromSuspDec = decideThreadCommand(
        as2Susp.thread,
        ThreadCommand.Archive({ commandId: "arch-from-susp", exitKind: "cancelled" }),
      );
      if (archFromSuspDec._tag !== "Archive") throw new Error("expected Archive");
      const archFromSusp = applyThreadCommand(
        as2Susp.thread,
        ResolvedThreadCommand.Archive({
          commandId: archFromSuspDec.commandId,
          exitKind: archFromSuspDec.exitKind,
          diagnostic: null,
        }),
        "2026-12-01T01:03:06.600Z",
      );
      if (archFromSusp._tag !== "Archived") throw new Error("expected Archived");
      expect(archFromSusp.cancelledRecord?.status).toBe("cancelled");
      await afterCrash.commitTurnAndSaveSnapshot({
        thread: archFromSusp.thread,
        record: archFromSusp.cancelledRecord!,
      });
      expect(afterCrash.listActiveWatches("root-arch-susp")).toEqual([]);
      expect(afterCrash.searchTurns("UniqueArchSuspToken991", { includeArchived: false })).toEqual([]);
      expect(
        (await afterCrash.readThreadJournal("root-arch-susp")).records.some(
          (r) => r.kind === "turn.committed" && r.turnId === "tas-2" && r.status === "cancelled",
        ),
      ).toBe(true);

      // Crash-window roll-forward for OpenFreshFrame (rollover: true) on Branched threads:
      // (a) completed rollover advances SealedFrame; (b) failed/incomplete/cancelled rollover preserves prior SealedFrame!
      for (const [tid, terminalMode] of [
        ["root-roll-complete", "completed"],
        ["root-roll-failed", "failed"],
        ["root-roll-incomplete", "incomplete"],
        ["root-roll-cancelled", "cancelled"],
      ] as const) {
        const rRoot = makeRoot(tid);
        await afterCrash.createThread(rRoot);
        const r1 = startDraft(
          rRoot,
          {
            turnId: `${tid}-t1`,
            inputItems: [{ role: "user", content: "Turn 1" }],
            configuration: OPENAI_CFG,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: `${tid}-t1`, frozenInstructions: "F1", seenBoardRev: 3 }),
          },
          undefined,
          "2026-12-01T01:03:06.700Z",
        );
        const r1Done = applyModelStepResult(
          r1.thread,
          ModelStepResult.Completed({
            turnId: `${tid}-t1`,
            stepEpoch: r1.stepEpoch,
            status: "completed",
            items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Done 1" }],
            responseId: `resp-${tid}-1`,
            response: null,
            diagnostic: null,
            usage: null,
          }),
          "2026-12-01T01:03:06.750Z",
        );
        if (r1Done._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
        await afterCrash.commitTurnAndSaveSnapshot({ thread: r1Done.thread, record: r1Done.committedRecord });

        const r2 = startDraft(
          r1Done.thread,
          {
            turnId: `${tid}-t2`,
            inputItems: [{ role: "user", content: "Rollover Turn 2" }],
            configuration: OPENAI_CFG,
            framePlan: deriveFramePlan(threadCommittedBase(r1Done.thread), {
              turnId: `${tid}-t2`,
              freshInstructions: "F2-ROLLOVER",
              currentBoardRev: 11,
              nextFoldedThroughTurnId: null,
              rollover: true,
            }),
          },
          undefined,
          "2026-12-01T01:03:06.800Z",
        );
        afterCrash.saveThreadSnapshot(r2.thread); // SQLite left in Running on Branched(F1)!
        if (terminalMode === "completed" || terminalMode === "incomplete") {
          const r2Done = applyModelStepResult(
            r2.thread,
            ModelStepResult.Completed({
              turnId: `${tid}-t2`,
              stepEpoch: r2.stepEpoch,
              status: terminalMode,
              items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Done 2" }],
              responseId: `resp-${tid}-2`,
              response: null,
              diagnostic: null,
              usage: null,
            }),
            "2026-12-01T01:03:06.850Z",
          );
          if (r2Done._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
          await new ThreadJournalFiles(dir).appendCommittedTurn(tid, r2Done.committedRecord);
        } else if (terminalMode === "cancelled") {
          const r2Abort = applyThreadCommand(
            r2.thread,
            ResolvedThreadCommand.AbortTurn({
              commandId: `ab-${tid}`,
              auditReason: { localStop: true },
            }),
            "2026-12-01T01:03:06.850Z",
          );
          if (r2Abort._tag !== "TurnAborted") throw new Error("expected TurnAborted");
          await new ThreadJournalFiles(dir).appendCommittedTurn(tid, r2Abort.cancelledRecord);
        } else {
          const r2Fail = applyModelStepError(
            r2.thread,
            new ModelStepError({
              turnId: `${tid}-t2`,
              stepEpoch: r2.stepEpoch,
              responseId: null,
              reducedItems: [],
              diagnostic: { message: "502 rollover fail" },
              usage: makeUsage(333, 44),
            }),
            "2026-12-01T01:03:06.850Z",
          );
          if (r2Fail._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
          await new ThreadJournalFiles(dir).appendCommittedTurn(tid, r2Fail.committedRecord);
        }
      }

      // Crash AFTER appendCommittedTurn & BEFORE SQLite tx (inflight.json holds minted authorizedRefs for a committed turnId),
      // AND crash AFTER SQLite Idle commit & BEFORE removeInflight (leftover committed inflight.json on Idle row)!
      const subRollRefs = createThread({
        threadId: "sub-roll-refs",
        parentThreadId: "root-crash",
        sourceTurnRef: "turn:root-crash/t-1",
        binding: OPENAI_BINDING,
        title: null,
        objective: "Recover inflight refs on roll-forward",
        mountPersonalMemory: false,
        mountWorkingBoardWrite: false,
        mountSubagentControl: false,
        allowedRefs: ["doc:seed_3907"],
        rubricRefs: ["mem:topics/reading-craft.md"],
        maxToolRounds: 24,
        createdAt: "2026-12-01T01:03:06.900Z",
      });
      await afterCrash.createThread(subRollRefs);
      const srr1 = startDraft(
        subRollRefs,
        {
          turnId: "tsrr-1",
          inputItems: [{ role: "user", content: "Sub roll" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tsrr-1", frozenInstructions: "sub", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:06.910Z",
      );
      afterCrash.saveThreadSnapshot(srr1.thread); // SQLite Running WITHOUT minted ref!
      await afterCrash.writeInflightCheckpoint("sub-roll-refs", {
        ...buildInflightSnapshotFromThread(srr1.thread)!,
        stepEpoch: 17,
        authorizedRefs: ["doc:only_in_inflight_on_roll", "doc:seed_3907", "mem:topics/reading-craft.md"],
      });
      const srrDone = applyModelStepResult(
        srr1.thread,
        ModelStepResult.Completed({
          turnId: "tsrr-1",
          stepEpoch: srr1.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Done sub roll" }],
          responseId: "resp-srr-1",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        "2026-12-01T01:03:06.920Z",
      );
      if (srrDone._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await new ThreadJournalFiles(dir).appendCommittedTurn("sub-roll-refs", srrDone.committedRecord);

      const idleLeftoverRoot = makeRoot("root-idle-leftover-inflight");
      await afterCrash.createThread(idleLeftoverRoot);
      const il1 = startDraft(
        idleLeftoverRoot,
        {
          turnId: "til-1",
          inputItems: [{ role: "user", content: "Leftover inflight after SQLite commit" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "til-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:06.950Z",
      );
      const ilDone = applyModelStepResult(
        il1.thread,
        ModelStepResult.Completed({
          turnId: "til-1",
          stepEpoch: il1.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Committed" }],
          responseId: "resp-il-1",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        "2026-12-01T01:03:06.960Z",
      );
      if (ilDone._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await afterCrash.commitTurnAndSaveSnapshot({ thread: ilDone.thread, record: ilDone.committedRecord });
      // Re-plant stale inflight.json for already-committed til-1 (simulating crash right before removeInflight)!
      await afterCrash.writeInflightCheckpoint("root-idle-leftover-inflight", {
        ...buildInflightSnapshotFromThread(il1.thread)!,
        stepEpoch: 31,
      });
      expect(existsSync(afterCrash.inflightPath("root-idle-leftover-inflight"))).toBe(true);

      // Crash between writeInflightCheckpoint (with newly minted authorizedRefs) and saveThreadSnapshot on a subagent!
      const subCrashRefs = createThread({
        threadId: "sub-crash-refs",
        parentThreadId: "root-crash",
        sourceTurnRef: "turn:root-crash/t-1",
        binding: OPENAI_BINDING,
        title: null,
        objective: "Mint ref before crash",
        mountPersonalMemory: false,
        mountWorkingBoardWrite: false,
        mountSubagentControl: false,
        allowedRefs: ["doc:seed_3907"],
        rubricRefs: ["mem:topics/reading-craft.md"],
        maxToolRounds: 24,
        createdAt: "2026-12-01T01:03:07.000Z",
      });
      await afterCrash.createThread(subCrashRefs);
      const scr1 = startDraft(
        subCrashRefs,
        {
          turnId: "tscr-1",
          inputItems: [{ role: "user", content: "Subagent work" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tscr-1", frozenInstructions: "sub", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:08.000Z",
      );
      const scrFc = applyModelStepResult(
        scr1.thread,
        ModelStepResult.FunctionCalls({
          turnId: "tscr-1",
          stepEpoch: scr1.stepEpoch,
          responseId: "resp-scr",
          calls: [{ callId: "c-scr", itemId: "fc-scr", name: "ask_parent", rawArguments: {}, nativeCallItem: { id: "fc-scr" } }],
          stepItems: [{ id: "fc-scr", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:03:08.500Z",
      );
      if (scrFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const scrSusp = applyToolStepOutcome(
        scrFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "tscr-1",
          stepEpoch: scrFc.stepEpoch,
          callId: "c-scr",
          reason: SuspendReason.AskingParent({ question: "Need guidance" }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: ["doc:crash_minted"],
          newlySeenDocRefs: ["doc:crash_minted"],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:03:09.000Z",
      );
      if (scrSusp._tag !== "Suspended") throw new Error("expected Suspended");
      // Crash right after writeInflightCheckpoint BEFORE saveThreadSnapshot updates SQLite authorized_refs_json!
      await afterCrash.writeInflightCheckpoint("sub-crash-refs", buildInflightSnapshotFromThread(scrSusp.thread)!);

      // SQLite row stuck in Suspended(AwaitingThreads) while inflight.json is missing -> must reset to Idle AND retire watches!
      const missRoot = makeRoot("root-missing-inflight");
      await afterCrash.createThread(missRoot);
      const ms1 = startDraft(
        missRoot,
        {
          turnId: "tms-1",
          inputItems: [{ role: "user", content: "Missing inflight" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tms-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:09.200Z",
      );
      const msFc = applyModelStepResult(
        ms1.thread,
        ModelStepResult.FunctionCalls({
          turnId: "tms-1",
          stepEpoch: ms1.stepEpoch,
          responseId: "resp-ms",
          calls: [{ callId: "c-ms", itemId: "fc-ms", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-ms" } }],
          stepItems: [{ id: "fc-ms", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:03:09.400Z",
      );
      if (msFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const msSusp = applyToolStepOutcome(
        msFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "tms-1",
          stepEpoch: msFc.stepEpoch,
          callId: "c-ms",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-z"] }) }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:03:09.600Z",
      );
      if (msSusp._tag !== "Suspended") throw new Error("expected Suspended");
      afterCrash.saveThreadSnapshot(msSusp.thread);
      expect(afterCrash.listActiveWatches("root-missing-inflight")).toHaveLength(1);

      // 1) Pure Idle post-Rewind thread (NO new inflight.json) whose turns.jsonl still retains rewound tail turns MUST stay at rewound headTurnId across restart!
      const rewIdleRoot = makeRoot("root-rew-idle-restart");
      await afterCrash.createThread(rewIdleRoot);
      const ri1 = startDraft(
        rewIdleRoot,
        {
          turnId: "tri-1",
          inputItems: [{ role: "user", content: "R1" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tri-1", frozenInstructions: "F-RI", seenBoardRev: 2 }),
        },
        undefined,
        "2026-12-01T01:03:09.700Z",
      );
      const ri1Done = applyModelStepResult(
        ri1.thread,
        ModelStepResult.Completed({
          turnId: "tri-1",
          stepEpoch: ri1.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "A1" }],
          responseId: "resp-ri-1",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        "2026-12-01T01:03:09.710Z",
      );
      if (ri1Done._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await afterCrash.commitTurnAndSaveSnapshot({ thread: ri1Done.thread, record: ri1Done.committedRecord });
      const ri2 = startDraft(
        ri1Done.thread,
        {
          turnId: "tri-2",
          inputItems: [{ role: "user", content: "R2" }],
          configuration: OPENAI_CFG,
          framePlan: deriveFramePlan(threadCommittedBase(ri1Done.thread), {
            turnId: "tri-2",
            freshInstructions: "F-RI",
            currentBoardRev: 5,
            nextFoldedThroughTurnId: "tri-1",
            rollover: false,
          }),
        },
        undefined,
        "2026-12-01T01:03:09.720Z",
      );
      const ri2Done = applyModelStepResult(
        ri2.thread,
        ModelStepResult.Completed({
          turnId: "tri-2",
          stepEpoch: ri2.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "A2" }],
          responseId: "resp-ri-2",
          response: null,
          diagnostic: null,
          usage: null,
        }),
        "2026-12-01T01:03:09.730Z",
      );
      if (ri2Done._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await afterCrash.commitTurnAndSaveSnapshot({ thread: ri2Done.thread, record: ri2Done.committedRecord });
      const riTarget = resolveRewindTargetFromJournal(
        (await afterCrash.readThreadJournal("root-rew-idle-restart")).records,
        "tri-1",
      )!;
      const riRewDec = decideThreadCommand(
        ri2Done.thread,
        ThreadCommand.Rewind({ commandId: "rew-ri-1", toTurnId: "tri-1", resetContextStart: false }),
      );
      if (riRewDec._tag !== "Rewind") throw new Error("expected Rewind");
      const riRewOut = applyThreadCommand(
        ri2Done.thread,
        ResolvedThreadCommand.Rewind({
          commandId: riRewDec.commandId,
          toTurnId: riRewDec.toTurnId,
          resetContextStart: false,
          target: riTarget,
        }),
        "2026-12-01T01:03:09.740Z",
      );
      if (riRewOut._tag !== "Rewound") throw new Error("expected Rewound");
      afterCrash.saveThreadSnapshot(riRewOut.thread);

      // 2) SQLite row still in Suspended(AwaitingThreads) (with active watch) while inflight.json was overwritten by unrecoverable AwaitingModel(responseId: null) after Resume!
      const suspUnrecRoot = makeRoot("root-susp-unrec-watch");
      await afterCrash.createThread(suspUnrecRoot);
      const su1 = startDraft(
        suspUnrecRoot,
        {
          turnId: "tsu-1",
          inputItems: [{ role: "user", content: "Suspend then crash post-resume" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tsu-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:09.800Z",
      );
      const suFc = applyModelStepResult(
        su1.thread,
        ModelStepResult.FunctionCalls({
          turnId: "tsu-1",
          stepEpoch: su1.stepEpoch,
          responseId: "resp-su-1",
          calls: [{ callId: "c-su", itemId: "fc-su", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-su" } }],
          stepItems: [{ id: "fc-su", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:03:09.810Z",
      );
      if (suFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const suSusp = applyToolStepOutcome(
        suFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "tsu-1",
          stepEpoch: suFc.stepEpoch,
          callId: "c-su",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-z"] }) }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:03:09.820Z",
      );
      if (suSusp._tag !== "Suspended") throw new Error("expected Suspended");
      afterCrash.saveThreadSnapshot(suSusp.thread);
      expect(afterCrash.listActiveWatches("root-susp-unrec-watch")).toHaveLength(1);
      const suResumeDec = decideThreadCommand(
        suSusp.thread,
        ThreadCommand.ResolveCall({ commandId: "res-su", callId: "c-su", output: { ok: true }, source: "watch" }),
      );
      if (suResumeDec._tag !== "Resume") throw new Error("expected Resume");
      const suResumeOut = applyThreadCommand(
        suSusp.thread,
        ResolvedThreadCommand.Resume({
          commandId: suResumeDec.commandId,
          callId: suResumeDec.call.callId,
          source: suResumeDec.source,
          refs: suResumeDec.refs,
          resolvedItem: fmtOpenAiOut(suResumeDec.call, suResumeDec.output),
        }),
        "2026-12-01T01:03:09.830Z",
      );
      if (suResumeOut._tag !== "Resumed") throw new Error("expected Resumed");
      const suResumedRunning = suResumeOut.thread;
      // Crash after writing unrecoverable AwaitingModel(responseId: null) inflight.json BEFORE saveThreadSnapshot clears SQLite watch!
      await afterCrash.writeInflightCheckpoint("root-susp-unrec-watch", buildInflightSnapshotFromThread(suResumedRunning)!);

      // 4) SQLite row stuck in Suspended(AwaitingThreads) (with an active thread_watches row) while inflight.json is an ATTACHABLE
      // post-Resume Running checkpoint (responseId !== null) -> reconcileOnStartup MUST promote SQLite to Running AND retire the watch!
      const suspAttachWatchRoot = makeRoot("root-susp-attach-watch");
      await afterCrash.createThread(suspAttachWatchRoot);
      const saw1 = startDraft(
        suspAttachWatchRoot,
        {
          turnId: "tsaw-1",
          inputItems: [{ role: "user", content: "Suspend then attachable resume" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tsaw-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:09.850Z",
      );
      const sawFc = applyModelStepResult(
        saw1.thread,
        ModelStepResult.FunctionCalls({
          turnId: "tsaw-1",
          stepEpoch: saw1.stepEpoch,
          responseId: "resp-saw-0",
          calls: [{ callId: "c-saw", itemId: "fc-saw", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-saw" } }],
          stepItems: [{ id: "fc-saw", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:03:09.860Z",
      );
      if (sawFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const sawSusp = applyToolStepOutcome(
        sawFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "tsaw-1",
          stepEpoch: sawFc.stepEpoch,
          callId: "c-saw",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-z"] }) }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:03:09.870Z",
      );
      if (sawSusp._tag !== "Suspended") throw new Error("expected Suspended");
      afterCrash.saveThreadSnapshot(sawSusp.thread);
      expect(afterCrash.listActiveWatches("root-susp-attach-watch")).toHaveLength(1);
      const sawResOut = applyThreadCommand(
        sawSusp.thread,
        ResolvedThreadCommand.Resume({
          commandId: "res-saw",
          callId: "c-saw",
          source: "watch",
          refs: undefined,
          resolvedItem: fmtOpenAiOut(
            { callId: "c-saw", itemId: "fc-saw", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-saw" } },
            { ok: true },
          ),
        }),
        "2026-12-01T01:03:09.880Z",
      );
      if (sawResOut._tag !== "Resumed") throw new Error("expected Resumed");
      await afterCrash.writeInflightCheckpoint("root-susp-attach-watch", {
        ...buildInflightSnapshotFromThread(sawResOut.thread)!,
        draftPhase: { kind: "awaiting_model", responseId: "resp-saw-attach", visibleTextEmitted: false },
      });

      // 5) Subagent Coalesce granting new refs persisted via commitTurnAndSaveSnapshot -> rotates inflight.json & persists merged authorizedRefs!
      const subCoalPersist = createThread({
        threadId: "sub-coal-persist",
        parentThreadId: "root-crash",
        sourceTurnRef: "turn:root-crash/t-1",
        binding: OPENAI_BINDING,
        title: null,
        objective: "Subagent coalesce persistence",
        mountPersonalMemory: false,
        mountWorkingBoardWrite: false,
        mountSubagentControl: false,
        allowedRefs: ["doc:seed_coal"],
        rubricRefs: ["mem:topics/reading-craft.md"],
        maxToolRounds: 24,
        createdAt: "2026-12-01T01:03:09.900Z",
      });
      await afterCrash.createThread(subCoalPersist);
      const scpStart = applyThreadCommand(
        subCoalPersist,
        ResolvedThreadCommand.StartTurn({
          commandId: "cmd-scp-1",
          command: ThreadCommand.Submit({
            commandId: "cmd-scp-1",
            prompt: "Initial sub prompt",
            source: "parent",
            busyPolicy: "coalesce_or_steer",
            refs: ["doc:start_coal"],
          }),
          draftStart: {
            turnId: "tscp-1",
            inputItems: [{ role: "user", content: "Initial sub prompt" }],
            configuration: OPENAI_CFG,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tscp-1", frozenInstructions: "sub", seenBoardRev: 0 }),
          },
        }),
        "2026-12-01T01:03:09.910Z",
      );
      if (scpStart._tag !== "TurnStarted") throw new Error("expected TurnStarted");
      const scpCoal = applyThreadCommand(
        scpStart.thread,
        ResolvedThreadCommand.Coalesce({
          commandId: "cmd-scp-2",
          source: "parent",
          refs: ["doc:coalesced_new_ref"],
          draftStart: {
            turnId: "tscp-2",
            inputItems: [{ role: "user", content: "Initial sub prompt\n\nExpanded prompt" }],
            configuration: OPENAI_CFG,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tscp-2", frozenInstructions: "sub", seenBoardRev: 0 }),
          },
        }),
        "2026-12-01T01:03:09.920Z",
      );
      if (scpCoal._tag !== "Coalesced") throw new Error("expected Coalesced");
      const scpSnap = await afterCrash.commitTurnAndSaveSnapshot({
        thread: scpCoal.thread,
        record: scpCoal.cancelledRecord,
      });
      expect(scpSnap.state._tag).toBe("Running");
      expect([...(scpSnap.authorizedRefs ?? [])].sort()).toEqual([
        "doc:coalesced_new_ref",
        "doc:seed_coal",
        "doc:start_coal",
        "mem:topics/reading-craft.md",
      ]);
      const scpJournal = await afterCrash.readThreadJournal("sub-coal-persist");
      expect(scpJournal.records.some((r) => r.kind === "turn.committed" && r.turnId === "tscp-1" && r.status === "cancelled")).toBe(true);
      expect(scpJournal.inflight?.turnId).toBe("tscp-2");
      expect(scpJournal.inflight?.authorizedRefs).toEqual([
        "doc:coalesced_new_ref",
        "doc:seed_coal",
        "doc:start_coal",
        "mem:topics/reading-craft.md",
      ]);

      const attachRoot = makeRoot("root-attach");
      await afterCrash.createThread(attachRoot); // SQLite row stays Idle!
      const sa = startDraft(
        attachRoot,
        {
          turnId: "ta-1",
          inputItems: [{ role: "user", content: "Crash before saveThreadSnapshot" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "ta-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:10.000Z",
      );
      await afterCrash.writeInflightCheckpoint("root-attach", {
        ...buildInflightSnapshotFromThread(sa.thread)!,
        draftPhase: { kind: "awaiting_model", responseId: "resp-attach-ok", visibleTextEmitted: false },
      });

      // Foreground (background: false) inflight.json WITH a non-null responseId MUST still be classified
      // "unrecoverable" on startup, reset SQLite to Idle, bump nextStepEpoch, and unlink inflight.json!
      const fgUnrecRoot = makeRoot("root-fg-with-resp");
      await afterCrash.createThread(fgUnrecRoot);
      const sFg = startDraft(
        fgUnrecRoot,
        {
          turnId: "tfg-1",
          inputItems: [{ role: "user", content: "Foreground stream crashed" }],
          configuration: { ...OPENAI_CFG, background: false },
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tfg-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:12.000Z",
      );
      afterCrash.saveThreadSnapshot(sFg.thread);
      await afterCrash.writeInflightCheckpoint("root-fg-with-resp", {
        ...buildInflightSnapshotFromThread(sFg.thread)!,
        stepEpoch: 19,
        draftPhase: { kind: "awaiting_model", responseId: "resp-fg-cannot-attach", visibleTextEmitted: true },
      });

      // Create a third thread root-cancel-watch in Suspended(AwaitingThreads) whose turn.committed(cancelled) landed before crash!
      const cwRoot = makeRoot("root-cancel-watch");
      await afterCrash.createThread(cwRoot);
      const cw1 = startDraft(
        cwRoot,
        {
          turnId: "tcw-1",
          inputItems: [{ role: "user", content: "Cancel while suspended" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tcw-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:03:20.000Z",
      );
      const cwFc = applyModelStepResult(
        cw1.thread,
        ModelStepResult.FunctionCalls({
          turnId: "tcw-1",
          stepEpoch: cw1.stepEpoch,
          responseId: "resp-cw",
          calls: [{ callId: "c-cw", itemId: "fc-cw", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-cw" } }],
          stepItems: [{ id: "fc-cw", type: "function_call" }],
          response: null,
          usage: null,
        }),
        "2026-12-01T01:03:21.000Z",
      );
      if (cwFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const cwSusp = applyToolStepOutcome(
        cwFc.thread,
        ToolStepOutcome.Deferred({
          turnId: "tcw-1",
          stepEpoch: cwFc.stepEpoch,
          callId: "c-cw",
          reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-z"] }) }),
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        "2026-12-01T01:03:22.000Z",
      );
      if (cwSusp._tag !== "Suspended") throw new Error("expected Suspended");
      afterCrash.saveThreadSnapshot(cwSusp.thread);
      const cwAbortDec = decideThreadCommand(
        cwSusp.thread,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "ab-cw", mode: "abort_turn" }),
      );
      if (cwAbortDec._tag !== "AbortTurn") throw new Error("expected AbortTurn");
      const cwAbort = applyThreadCommand(
        cwSusp.thread,
        ResolvedThreadCommand.AbortTurn({
          commandId: cwAbortDec.commandId,
          auditReason: cwAbortDec.auditReason,
        }),
        "2026-12-01T01:03:25.000Z",
      );
      if (cwAbort._tag !== "TurnAborted") throw new Error("expected TurnAborted");
      await new ThreadJournalFiles(dir).appendCommittedTurn("root-cancel-watch", cwAbort.cancelledRecord);
    } finally {
      afterCrash.close();
    }

    const afterRewindRestart = new StateStore(dir);
    await afterRewindRestart.initialize();
    try {
      const entries = await afterRewindRestart.reconcileOnStartup();
      const entry = entries.find((e) => e.record.threadId === "root-crash")!;
      expect(entry.rolledForwardTurnId).toBeNull();
      expect(committedBaseCoords(entry.record.base).headTurnId).toBe("t-1");
      expect(committedBaseCoords(entry.record.base).sealed?.seenBoardRev).toBe(2);
      expect(entry.inflightDisposition).toBe("unrecoverable");
      expect(entry.record.nextStepEpoch).toBeGreaterThanOrEqual(26);
      expect(entry.hydratedThread.nextStepEpoch).toBe(entry.record.nextStepEpoch);
      // Unrecoverable inflight.json MUST be unlinked and hydratedThread cleanly Idle!
      expect((await afterRewindRestart.readThreadJournal("root-crash")).inflight).toBeUndefined();
      expect(entry.hydratedThread.trajectory._tag).toBe("Idle");

      // Subagent crash between writeInflightCheckpoint and saveThreadSnapshot MUST preserve newly minted authorizedRefs!
      const scrEntry = entries.find((e) => e.record.threadId === "sub-crash-refs")!;
      expect(scrEntry.hydratedThread.trajectory._tag).toBe("Suspended");
      expect(scrEntry.record.authorizedRefs).toContain("doc:crash_minted");
      expect(scrEntry.hydratedThread.authorizedRefs?.has("doc:crash_minted")).toBe(true);

      // Missing inflight.json on Suspended(AwaitingThreads) SQLite row MUST reset to Idle and retire watches!
      const missEntry = entries.find((e) => e.record.threadId === "root-missing-inflight")!;
      expect(missEntry.record.state._tag).toBe("Idle");
      expect(missEntry.hydratedThread.trajectory._tag).toBe("Idle");
      expect(afterRewindRestart.listActiveWatches("root-missing-inflight")).toEqual([]);

      // Pure Idle post-Rewind thread (no inflight.json) MUST preserve rewound headTurnId="tri-1" even when turns.jsonl tail has tri-2!
      const rewIdleEntry = entries.find((e) => e.record.threadId === "root-rew-idle-restart")!;
      expect(rewIdleEntry.rolledForwardTurnId).toBeNull();
      expect(committedBaseCoords(rewIdleEntry.record.base)).toEqual({
        headTurnId: "tri-1",
        turnCount: 1,
        rolloverArmed: false,
        sealed: {
          startTurnId: "tri-1",
          frozenInstructions: "F-RI",
          foldedThroughTurnId: null,
          seenBoardRev: 2,
        },
      });

      // Suspended(AwaitingThreads) SQLite row + unrecoverable post-Resume inflight.json MUST reset to Idle, unlink inflight.json, AND retire watches!
      const suspUnrecEntry = entries.find((e) => e.record.threadId === "root-susp-unrec-watch")!;
      expect(suspUnrecEntry.inflightDisposition).toBe("unrecoverable");
      expect(suspUnrecEntry.record.state._tag).toBe("Idle");
      expect(suspUnrecEntry.hydratedThread.trajectory._tag).toBe("Idle");
      expect(afterRewindRestart.listActiveWatches("root-susp-unrec-watch")).toEqual([]);
      expect(existsSync(afterRewindRestart.inflightPath("root-susp-unrec-watch"))).toBe(false);

      // Suspended(AwaitingThreads) SQLite row + ATTACHABLE post-Resume Running inflight.json MUST promote SQLite to Running, keep inflight.json, AND retire watches!
      const suspAttachEntry = entries.find((e) => e.record.threadId === "root-susp-attach-watch")!;
      expect(suspAttachEntry.inflightDisposition).toBe("attachable");
      expect(suspAttachEntry.record.state._tag).toBe("Running");
      expect(suspAttachEntry.hydratedThread.trajectory._tag).toBe("Running");
      expect(afterRewindRestart.listActiveWatches("root-susp-attach-watch")).toEqual([]);
      expect(existsSync(afterRewindRestart.inflightPath("root-susp-attach-watch"))).toBe(true);

      // Subagent Coalesce whose rotated inflight.json had responseId: null resets to Idle on restart while preserving coalesced authorizedRefs!
      const scpEntry = entries.find((e) => e.record.threadId === "sub-coal-persist")!;
      expect(scpEntry.inflightDisposition).toBe("unrecoverable");
      expect(scpEntry.record.state._tag).toBe("Idle");
      expect([...(scpEntry.record.authorizedRefs ?? [])].sort()).toEqual([
        "doc:coalesced_new_ref",
        "doc:seed_coal",
        "doc:start_coal",
        "mem:topics/reading-craft.md",
      ]);

      // Verify resolveRewindTargetFromJournal also rejects failed, incomplete, and cancelled committed turns!
      expect(
        resolveRewindTargetFromJournal(
          (await afterRewindRestart.readThreadJournal("root-roll-failed")).records,
          "root-roll-failed-t2",
        ),
      ).toBeNull();
      expect(
        resolveRewindTargetFromJournal(
          (await afterRewindRestart.readThreadJournal("root-roll-incomplete")).records,
          "root-roll-incomplete-t2",
        ),
      ).toBeNull();
      expect(
        resolveRewindTargetFromJournal(
          (await afterRewindRestart.readThreadJournal("root-roll-cancelled")).records,
          "root-roll-cancelled-t2",
        ),
      ).toBeNull();

      // Stale-Idle SQLite row with attachable inflight.json MUST be promoted to Running!
      const attachEntry = entries.find((e) => e.record.threadId === "root-attach")!;
      expect(attachEntry.inflightDisposition).toBe("attachable");
      expect(attachEntry.record.state._tag).toBe("Running");
      expect(attachEntry.hydratedThread.trajectory._tag).toBe("Running");

      // Foreground inflight.json with responseId MUST be classified unrecoverable, reset to Idle, bump nextStepEpoch, and unlink inflight.json!
      const fgUnrecEntry = entries.find((e) => e.record.threadId === "root-fg-with-resp")!;
      expect(fgUnrecEntry.inflightDisposition).toBe("unrecoverable");
      expect(fgUnrecEntry.record.state._tag).toBe("Idle");
      expect(fgUnrecEntry.hydratedThread.trajectory._tag).toBe("Idle");
      expect(fgUnrecEntry.record.nextStepEpoch).toBeGreaterThanOrEqual(20);
      expect(existsSync(afterRewindRestart.inflightPath("root-fg-with-resp"))).toBe(false);

      // Cross-branch DAG Rewind via resolveRewindTargetFromJournal + applyThreadCommand:
      // root-crash was rewound to t-1 (turnCount=1), while turns.jsonl still retains completed t-roll-f2 (turnCount=3 > 1).
      // Rewinding from t-1 forward to historical branch node t-roll-f2 MUST succeed and restore FRAME-2!
      const crossDagRecords = (await afterRewindRestart.readThreadJournal("root-crash")).records;
      const rollF2Target = resolveRewindTargetFromJournal(crossDagRecords, "t-roll-f2")!;
      expect(rollF2Target.turnCount).toBe(3);
      const crossDagDec = decideThreadCommand(
        entry.hydratedThread,
        ThreadCommand.Rewind({ commandId: "rew-cross-dag-f2", toTurnId: "t-roll-f2", resetContextStart: false }),
      );
      if (crossDagDec._tag !== "Rewind") throw new Error("expected Rewind");
      const crossDagOut = applyThreadCommand(
        entry.hydratedThread,
        ResolvedThreadCommand.Rewind({
          commandId: crossDagDec.commandId,
          toTurnId: crossDagDec.toTurnId,
          resetContextStart: false,
          target: rollF2Target,
        }),
        "2026-12-01T01:04:30.000Z",
      );
      expect(crossDagOut._tag).toBe("Rewound");
      if (crossDagOut._tag === "Rewound") {
        expect(committedBaseCoords(threadCommittedBase(crossDagOut.thread)).sealed).toEqual({
          startTurnId: "t-roll-f2",
          frozenInstructions: "FRAME-2",
          foldedThroughTurnId: null,
          seenBoardRev: 12,
        });
      }

      // Rolled-forward cancelled turn from Suspended(AwaitingThreads) MUST keep Genesis base AND retire watches!
      const cwEntry = entries.find((e) => e.record.threadId === "root-cancel-watch")!;
      expect(cwEntry.rolledForwardTurnId).toBe("tcw-1");
      expect(committedBaseCoords(cwEntry.record.base).headTurnId).toBeNull();
      expect(afterRewindRestart.listActiveWatches("root-cancel-watch")).toEqual([]);

      // Rolled-forward OpenFreshFrame (rollover=true) on Branched: completed advances to F2-ROLLOVER, failed preserves F1!
      const rollOkEntry = entries.find((e) => e.record.threadId === "root-roll-complete")!;
      expect(rollOkEntry.rolledForwardTurnId).toBe("root-roll-complete-t2");
      expect(committedBaseCoords(rollOkEntry.record.base)).toEqual({
        headTurnId: "root-roll-complete-t2",
        turnCount: 2,
        rolloverArmed: false,
        sealed: {
          startTurnId: "root-roll-complete-t2",
          frozenInstructions: "F2-ROLLOVER",
          foldedThroughTurnId: null,
          seenBoardRev: 11,
        },
      });
      const rollFailEntry = entries.find((e) => e.record.threadId === "root-roll-failed")!;
      expect(rollFailEntry.rolledForwardTurnId).toBe("root-roll-failed-t2");
      expect(committedBaseCoords(rollFailEntry.record.base)).toEqual({
        headTurnId: "root-roll-failed-t1",
        turnCount: 1,
        rolloverArmed: false,
        sealed: {
          startTurnId: "root-roll-failed-t1",
          frozenInstructions: "F1",
          foldedThroughTurnId: null,
          seenBoardRev: 3,
        },
      });
      // Rolled-forward failed turn MUST also book its stepUsages into usage_ledger!
      expect(
        afterRewindRestart
          .summarizeUsageByThread("2026-12-01")
          .find((s) => s.threadId === "root-roll-failed")?.totals.totalTokens,
      ).toBe(377);

      const rollIncEntry = entries.find((e) => e.record.threadId === "root-roll-incomplete")!;
      expect(rollIncEntry.rolledForwardTurnId).toBe("root-roll-incomplete-t2");
      expect(committedBaseCoords(rollIncEntry.record.base)).toEqual({
        headTurnId: "root-roll-incomplete-t1",
        turnCount: 1,
        rolloverArmed: false,
        sealed: {
          startTurnId: "root-roll-incomplete-t1",
          frozenInstructions: "F1",
          foldedThroughTurnId: null,
          seenBoardRev: 3,
        },
      });

      const rollCancelEntry = entries.find((e) => e.record.threadId === "root-roll-cancelled")!;
      expect(rollCancelEntry.rolledForwardTurnId).toBe("root-roll-cancelled-t2");
      expect(committedBaseCoords(rollCancelEntry.record.base)).toEqual({
        headTurnId: "root-roll-cancelled-t1",
        turnCount: 1,
        rolloverArmed: false,
        sealed: {
          startTurnId: "root-roll-cancelled-t1",
          frozenInstructions: "F1",
          foldedThroughTurnId: null,
          seenBoardRev: 3,
        },
      });

      // Rolled-forward subagent MUST recover authorizedRefs from raw inflight.json AND unlink inflight.json!
      const srrEntry = entries.find((e) => e.record.threadId === "sub-roll-refs")!;
      expect(srrEntry.rolledForwardTurnId).toBe("tsrr-1");
      expect(srrEntry.record.authorizedRefs).toContain("doc:only_in_inflight_on_roll");
      expect(srrEntry.hydratedThread.authorizedRefs?.has("doc:only_in_inflight_on_roll")).toBe(true);
      expect(srrEntry.record.nextStepEpoch).toBeGreaterThanOrEqual(18);
      expect(srrEntry.hydratedThread.nextStepEpoch).toBe(srrEntry.record.nextStepEpoch);
      expect(existsSync(afterRewindRestart.inflightPath("sub-roll-refs"))).toBe(false);

      // Leftover committed inflight.json on an already-Idle SQLite row MUST bump nextStepEpoch AND be unlinked on disk!
      const ilEntry = entries.find((e) => e.record.threadId === "root-idle-leftover-inflight")!;
      expect(ilEntry.record.nextStepEpoch).toBeGreaterThanOrEqual(32);
      expect(ilEntry.hydratedThread.nextStepEpoch).toBe(ilEntry.record.nextStepEpoch);
      expect(existsSync(afterRewindRestart.inflightPath("root-idle-leftover-inflight"))).toBe(false);

      // Archiving root-crash via saveThreadSnapshot MUST update turns_fts_meta.archived = 1 so includeArchived=false excludes it!
      expect(afterRewindRestart.searchTurns("3907", { includeArchived: false }).length).toBeGreaterThan(0);
      const archCrashDec = decideThreadCommand(
        entry.hydratedThread,
        ThreadCommand.Archive({ commandId: "arch-crash", exitKind: "completed" }),
      );
      if (archCrashDec._tag !== "Archive") throw new Error("expected Archive");
      const archPlan = applyThreadCommand(
        entry.hydratedThread,
        ResolvedThreadCommand.Archive({
          commandId: archCrashDec.commandId,
          exitKind: archCrashDec.exitKind,
          diagnostic: null,
        }),
        "2026-12-01T01:05:00.000Z",
      );
      if (archPlan._tag !== "Archived") throw new Error("expected Archived");
      afterRewindRestart.saveThreadSnapshot(archPlan.thread);
      expect(afterRewindRestart.searchTurns("3907", { includeArchived: false })).toEqual([]);
      expect(afterRewindRestart.searchTurns("3907", { includeArchived: true }).length).toBeGreaterThan(0);
    } finally {
      afterRewindRestart.close();
    }
  });

  it("supports reentrant SAVEPOINT rollback, BoardRepo CAS, FTS5 search, subagent daily cost, and friction consumption", async () => {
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

      const boardBackend = store.createBoardRevisionBackend();
      boardBackend.writeState(
        {
          currentRevision: 1,
          history: [{ revision: 1, content: "# Board\n\n## Focus\n- v1\n", updatedAt: NOW, author: "root-1" }],
        },
        0,
      );
      expect(store.getCurrentBoardRevision()).toBe(1);
      expect(boardBackend.readState()?.currentRevision).toBe(1);
      expect(() =>
        boardBackend.writeState(
          { currentRevision: 2, history: [{ revision: 2, content: "# Board\n", updatedAt: NOW }] },
          0,
        ),
      ).toThrow(SessionStateError);

      // Deterministic Coalesce test: commitTurnAndSaveSnapshot on a Running coalesced thread MUST
      // write the new turn's inflight.json automatically (zero temporal-coupling gap)!
      const coalRoot = makeRoot("root-coal-sync");
      await store.createThread(coalRoot);
      const coalS1 = startDraft(
        coalRoot,
        {
          turnId: "t-coal-0",
          inputItems: [{ role: "user", content: "First draft" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-coal-0", frozenInstructions: "sys", seenBoardRev: 1 }),
        },
        undefined,
        "2026-12-01T01:04:00.000Z",
      );
      await store.writeInflightCheckpoint("root-coal-sync", buildInflightSnapshotFromThread(coalS1.thread)!);
      store.saveThreadSnapshot(coalS1.thread);
      const coalDec = decideThreadCommand(
        coalS1.thread,
        ThreadCommand.Submit({
          commandId: "cmd-coal-sync",
          prompt: "Merged draft",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
      );
      if (coalDec._tag !== "Coalesce") throw new Error("expected Coalesce");
      const coalApplied = applyThreadCommand(
        coalS1.thread,
        ResolvedThreadCommand.Coalesce({
          commandId: coalDec.commandId,
          source: coalDec.source,
          refs: coalDec.refs,
          draftStart: {
            turnId: "t-coal-1",
            inputItems: [{ role: "user", content: "Merged draft" }],
            configuration: OPENAI_CFG,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-coal-1", frozenInstructions: "sys", seenBoardRev: 1 }),
          },
        }),
        "2026-12-01T01:04:01.000Z",
      );
      if (coalApplied._tag !== "Coalesced") throw new Error("expected Coalesced");
      await store.commitTurnAndSaveSnapshot({
        thread: coalApplied.thread,
        record: coalApplied.cancelledRecord,
      });
      const coalSession = await store.readThreadJournal("root-coal-sync");
      expect(coalSession.inflight?.turnId).toBe("t-coal-1");
      expect(coalSession.inflight?.lineage).toEqual({
        parentTurnId: null,
        fork: { kind: "coalesce", sourceTurnId: "t-coal-0" },
      });

      await store.createThread(makeRoot("root-1"));
      await store.createThread(makeSub("sub-1", "root-1"));
      store.recordUsageIdempotent({
        threadId: "sub-1",
        turnId: "st-1",
        stepEpoch: 1,
        provider: "gemini",
        model: GEMINI_BINDING.model,
        usage: makeUsage(500, 150),
        estimatedCostUsd: 0.02,
        createdAt: "2026-12-01T01:05:00.000Z",
      });
      expect(store.getDailySubagentCostUsd("2026-12-01")).toBeCloseTo(0.02);

      // Multi-table atomic rollback on commitTurnAndSaveSnapshot when a nested step fails mid-transaction:
      const txRoot = makeRoot("root-tx-rollback", "Initial Title");
      await store.createThread(txRoot);
      const txS1 = startDraft(
        txRoot,
        {
          turnId: "t-tx-1",
          inputItems: [{ role: "user", content: "Should rollback SQLite tables" }],
          configuration: OPENAI_CFG,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-tx-1", frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        "2026-12-01T01:06:00.000Z",
      );
      const txDone = applyModelStepResult(
        txS1.thread,
        ModelStepResult.Completed({
          turnId: "t-tx-1",
          stepEpoch: txS1.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "UniqueRollbackToken" }],
          responseId: "resp-tx",
          response: null,
          diagnostic: null,
          usage: makeUsage(100, 50),
        }),
        "2026-12-01T01:06:01.000Z",
      );
      if (txDone._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
      await expect(
        store.commitTurnAndSaveSnapshot({
          thread: applyUserTitle(txDone.thread, "Mutated Title Before Failure", "2026-12-01T01:06:02.000Z").thread,
          record: txDone.committedRecord,
          usageEntries: [{ stepEpoch: 1, usage: makeUsage(100, 50), estimatedCostUsd: 9.99 }],
          edges: [{ fromRef: "INVALID ENTITY REF WITH SPACES" as EntityRef, relation: "cites", toRef: "doc:1" }],
        }),
      ).rejects.toThrow();
      // SQLite threads, turns_fts, and usage_ledger MUST all have rolled back atomically!
      expect(store.getThread("root-tx-rollback")?.titleState).toEqual(
        ThreadTitleState.UserTitled({ title: "Initial Title" }),
      );
      expect(committedBaseCoords(store.getThread("root-tx-rollback")!.base).headTurnId).toBeNull();
      expect(store.searchTurns("UniqueRollbackToken")).toEqual([]);
      expect(
        store.summarizeUsageByThread("2026-12-01").find((r) => r.threadId === "root-tx-rollback"),
      ).toBeUndefined();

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

  it("PBT: guarantees 3-way consistency (Memory Thread === state.sqlite === turns.jsonl) and lossless hydratedThread across random command sequences and restarts", async () => {
    const opArb = Arbitrary.all({
      kind: Arbitrary.schema(
        Schema.Literals([
          "start",
          "coalesce",
          "record_resp",
          "steer",
          "preempt",
          "model_complete",
          "model_fail",
          "model_fc",
          "tool_complete",
          "tool_defer_watch",
          "resume_call",
          "abort",
          "rewind",
          "rename",
          "restart",
          "archive",
        ]),
      ),
      rollover: Arbitrary.schema(Schema.Boolean),
      resetContextStart: Arbitrary.schema(Schema.Boolean),
      boardRev: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 }))),
      idx: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
    });

    const seqArb = Arbitrary.all({
      isSubagent: Arbitrary.schema(Schema.Boolean),
      ops: Arbitrary.array(opArb, { minLength: 6, maxLength: 20 }),
    });

    const result = await Effect.runPromise(
      Arbitrary.checkEffect(
        seqArb,
        ({ isSubagent, ops }) =>
          Effect.promise(async () => {
            const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-pbt-3way-"));
            let store = new StateStore(dir);
            try {
              await store.initialize();
              if (isSubagent) {
                await store.createThread(makeRoot("parent-pbt", null));
              }
              const targetId = isSubagent ? "sub-pbt" : "root-pbt";
              let thread = isSubagent
                ? createThread({
                    threadId: targetId,
                    parentThreadId: "parent-pbt",
                    sourceTurnRef: "turn:parent-pbt/t-0",
                    binding: OPENAI_BINDING,
                    title: null,
                    objective: "PBT subagent",
                    mountPersonalMemory: false,
                    mountWorkingBoardWrite: false,
                    mountSubagentControl: true,
                    mountApprovalGate: true,
                    allowedRefs: ["doc:seed"],
                    rubricRefs: ["mem:topics/reading-craft.md"],
                    maxToolRounds: 24,
                    createdAt: NOW,
                  })
                : createThread({
                    threadId: targetId,
                    parentThreadId: null,
                    sourceTurnRef: null,
                    binding: OPENAI_BINDING,
                    title: null,
                    objective: null,
                    mountPersonalMemory: true,
                    mountWorkingBoardWrite: true,
                    mountSubagentControl: true,
                    mountApprovalGate: true,
                    allowedRefs: null,
                    rubricRefs: ["mem:topics/reading-craft.md"],
                    createdAt: NOW,
                  });
              await store.createThread(thread);
              const completedFrames = new Map<string, { frame: TurnCommittedRecord["frame"]; turnCount: number }>();
              const expectedCancelledTurnIds = new Set<string>();
              const expectedFailedTurnIds = new Set<string>();
              let turnSeq = 0;
              let ts = 1;
              const nextIso = () => new Date(Date.UTC(2026, 11, 1, 0, 0, ++ts)).toISOString();

              const assertThreeWayConsistent = async (): Promise<boolean> => {
                const sqlRow = store.getThread(targetId);
                if (!sqlRow) return false;
                if (canonicalJsonStringify(sqlRow.base) !== canonicalJsonStringify(threadCommittedBase(thread))) return false;
                if (canonicalJsonStringify(sqlRow.state) !== canonicalJsonStringify(projectThreadCellState(thread))) return false;
                if (canonicalJsonStringify(sqlRow.titleState) !== canonicalJsonStringify(thread.titleState)) return false;
                if (sqlRow.nextStepEpoch !== thread.nextStepEpoch) return false;
                if (sqlRow.nextWatchEpoch !== thread.nextWatchEpoch) return false;

                const sqlRefs = sqlRow.authorizedRefs ? [...sqlRow.authorizedRefs].sort() : null;
                const memRefs = thread.authorizedRefs ? [...thread.authorizedRefs].sort() : null;
                if (canonicalJsonStringify(sqlRefs) !== canonicalJsonStringify(memRefs)) return false;

                const watches = store.listActiveWatches(targetId);
                const expectsWatch =
                  TrajectoryState.$is("Suspended")(thread.trajectory) &&
                  SuspendReason.$is("AwaitingThreads")(thread.trajectory.gate.reason);
                if (watches.length !== (expectsWatch ? 1 : 0)) return false;
                if (expectsWatch && TrajectoryState.$is("Suspended")(thread.trajectory)) {
                  const gate = thread.trajectory.gate;
                  const expectedGate = SuspendReason.$is("AwaitingThreads")(gate.reason)
                    ? gate.reason.gate
                    : null;
                  if (
                    watches[0]?.watchEpoch !== gate.watchEpoch ||
                    watches[0]?.callId !== gate.pendingCallId ||
                    canonicalJsonStringify(watches[0]?.gate) !== canonicalJsonStringify(expectedGate)
                  ) {
                    return false;
                  }
                }

                const session = await store.readThreadJournal(targetId);
                const expectedInflight = buildInflightSnapshotFromThread(thread);
                const normInflight = (inf: typeof expectedInflight) =>
                  inf === null ? null : { ...inf, updatedAt: "" };
                if (
                  canonicalJsonStringify(normInflight(session.inflight ?? null)) !==
                  canonicalJsonStringify(normInflight(expectedInflight))
                ) {
                  return false;
                }
                const coords = committedBaseCoords(sqlRow.base);
                for (const cId of expectedCancelledTurnIds) {
                  const foundCancelled = session.records.some(
                    (r) => r.kind === "turn.committed" && r.turnId === cId && r.status === "cancelled",
                  );
                  if (!foundCancelled) return false;
                }
                for (const fId of expectedFailedTurnIds) {
                  const foundFailed = session.records.some(
                    (r) => r.kind === "turn.committed" && r.turnId === fId && r.status === "failed",
                  );
                  if (!foundFailed) return false;
                }
                if (coords.headTurnId !== null) {
                  const turns = resolveTurns(session.records);
                  const headTurn = turns.find((t) => t.turnId === coords.headTurnId);
                  if (!headTurn || headTurn.status !== "completed") return false;
                  if (turnPathFromTurns(turns, coords.headTurnId).length !== coords.turnCount) return false;
                  if (coords.sealed !== null && canonicalJsonStringify(headTurn.frame) !== canonicalJsonStringify(coords.sealed)) {
                    return false;
                  }
                }
                return true;
              };

              for (const op of ops) {
                const nowIso = nextIso();
                switch (op.kind) {
                  case "start": {
                    const cmdDec = decideThreadCommand(
                      thread,
                      ThreadCommand.Submit({
                        commandId: `s_${ts}`,
                        prompt: `Q_${ts}`,
                        source: isSubagent ? "parent" : "user",
                        busyPolicy: "queue",
                        refs: [`doc:g_${op.idx}` as EntityRef],
                        ...(op.rollover ? { rollover: true } : {}),
                      }),
                    );
                    if (cmdDec._tag === "StartTurn") {
                      turnSeq += 1;
                      const turnId = `t_${turnSeq}`;
                      const lastCompletedId = [...completedFrames.keys()].at(-1) ?? null;
                      const framePlan = deriveFramePlan(threadCommittedBase(thread), {
                        turnId,
                        freshInstructions: `sys_${turnSeq}`,
                        currentBoardRev: op.boardRev,
                        nextFoldedThroughTurnId: lastCompletedId,
                        rollover: cmdDec.rollover,
                      });
                      const out = applyThreadCommand(
                        thread,
                        ResolvedThreadCommand.StartTurn({
                          commandId: cmdDec.commandId,
                          command: cmdDec.command,
                          draftStart: {
                            turnId,
                            inputItems: [{ role: "user", content: `Q${turnSeq}` }],
                            configuration: OPENAI_CFG,
                            framePlan,
                          },
                        }),
                        nowIso,
                      );
                      if (out._tag === "TurnStarted") {
                        thread = out.thread;
                        await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                        store.saveThreadSnapshot(thread);
                      }
                    } else if (cmdDec._tag === "EnqueueFollowUp") {
                      const out = applyThreadCommand(
                        thread,
                        ResolvedThreadCommand.EnqueueFollowUp({
                          commandId: cmdDec.commandId,
                          command: cmdDec.command,
                        }),
                        nowIso,
                      );
                      if (out._tag === "FollowUpEnqueued") {
                        thread = out.thread;
                        await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                        store.saveThreadSnapshot(thread);
                      }
                    }
                    break;
                  }
                  case "coalesce": {
                    const cmdDec = decideThreadCommand(
                      thread,
                      ThreadCommand.Interrupt({ actorId: "user", commandId: `c_${ts}`, mode: "coalesce", text: `M_${ts}` }),
                    );
                    if (cmdDec._tag === "Coalesce") {
                      turnSeq += 1;
                      const turnId = `t_${turnSeq}`;
                      const lastCompletedId = [...completedFrames.keys()].at(-1) ?? null;
                      const framePlan = deriveFramePlan(threadCommittedBase(thread), {
                        turnId,
                        freshInstructions: `sys_${turnSeq}`,
                        currentBoardRev: op.boardRev,
                        nextFoldedThroughTurnId: lastCompletedId,
                        rollover: op.rollover,
                      });
                      const res = applyThreadCommand(
                        thread,
                        ResolvedThreadCommand.Coalesce({
                          commandId: cmdDec.commandId,
                          source: cmdDec.source,
                          refs: cmdDec.refs,
                          draftStart: {
                            turnId,
                            inputItems: [{ role: "user", content: `M${turnSeq}` }],
                            configuration: OPENAI_CFG,
                            framePlan,
                          },
                        }),
                        nowIso,
                      );
                      if (res._tag === "Coalesced") {
                        thread = res.thread;
                        expectedCancelledTurnIds.add(res.cancelledRecord.turnId);
                        // commitTurnAndSaveSnapshot MUST atomically persist the new Running turn's inflight.json
                        // without requiring a separate writeInflightCheckpoint call!
                        await store.commitTurnAndSaveSnapshot({ thread, record: res.cancelledRecord });
                      }
                    }
                    break;
                  }
                  case "record_resp": {
                    if (TrajectoryState.$is("Running")(thread.trajectory)) {
                      const d = thread.trajectory.draft;
                      const res = recordModelResponseId(thread, d.turnId, d.stepEpoch, `resp_${d.stepEpoch}`, nowIso);
                      if (res.applied) {
                        thread = res.thread;
                        await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                        store.saveThreadSnapshot(thread);
                      }
                    }
                    break;
                  }
                  case "steer": {
                    const cmdDec = decideThreadCommand(
                      thread,
                      ThreadCommand.Submit({
                        commandId: `st_${ts}`,
                        prompt: `Steer_${ts}`,
                        source: isSubagent ? "parent" : "user",
                        busyPolicy: "steer",
                        refs: [`doc:st_${op.idx}` as EntityRef],
                      }),
                    );
                    if (cmdDec._tag === "Steer") {
                      const out = applyThreadCommand(
                        thread,
                        ResolvedThreadCommand.Steer({
                          commandId: cmdDec.commandId,
                          source: cmdDec.source,
                          refs: cmdDec.refs,
                          steerItems: [{ role: "user", content: `<steer_update>${cmdDec.prompt}</steer_update>` }],
                        }),
                        nowIso,
                      );
                      if (out._tag === "Steered") {
                        thread = out.thread;
                        await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                        store.saveThreadSnapshot(thread);
                      }
                    }
                    break;
                  }
                  case "preempt": {
                    const cmdDec = decideThreadCommand(
                      thread,
                      ThreadCommand.Interrupt({ actorId: "user", commandId: `pr_${ts}`, mode: "preempt_step", text: `P_${ts}` }),
                    );
                    if (cmdDec._tag === "Preempt") {
                      const out = applyThreadCommand(
                        thread,
                        ResolvedThreadCommand.Preempt({
                          commandId: cmdDec.commandId,
                          source: cmdDec.source,
                          refs: cmdDec.refs,
                          steerItems: [{ role: "user", content: `<steer_update>P_${ts}</steer_update>` }],
                          synthesizedToolResults: cmdDec.missingCalls.map((c) => ({
                            callId: c.callId,
                            item: fmtOpenAiOut(c, { ok: false, preempted: true }),
                          })),
                        }),
                        nowIso,
                      );
                      if (out._tag === "Preempted") {
                        thread = out.thread;
                        await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                        store.saveThreadSnapshot(thread);
                      }
                    }
                    break;
                  }
                  case "tool_complete": {
                    if (TrajectoryState.$is("Running")(thread.trajectory)) {
                      const d = thread.trajectory.draft;
                      if (RunningPhase.$is("AwaitingTools")(d.phase) && d.phase.pendingCalls.length > 0) {
                        const res = applyToolStepOutcome(
                          thread,
                          ToolStepOutcome.Completed({
                            turnId: d.turnId,
                            stepEpoch: d.stepEpoch,
                            toolResults: d.phase.pendingCalls.map((c) => ({
                              callId: c.callId,
                              item: fmtOpenAiOut(c, { ok: true }),
                            })),
                            mintedRefs: [`doc:tc_${op.idx}` as EntityRef],
                            newlySeenDocRefs: [`doc:tc_${op.idx}`],
                            retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
                            nextLoopState: emptyIdenticalCallLoopState(),
                            loopSteerItems: [],
                            terminateIncomplete: null,
                          }),
                          nowIso,
                        );
                        if (res._tag === "Continue") {
                          thread = res.thread;
                          await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                          store.saveThreadSnapshot(thread);
                        }
                      }
                    }
                    break;
                  }
                  case "model_complete": {
                    if (TrajectoryState.$is("Running")(thread.trajectory)) {
                      const d = thread.trajectory.draft;
                      const res = applyModelStepResult(
                        thread,
                        ModelStepResult.Completed({
                          turnId: d.turnId,
                          stepEpoch: d.stepEpoch,
                          status: "completed",
                          items: [{ type: "message", role: "assistant", phase: "final_answer", content: `A_${d.turnId}` }],
                          responseId: `resp_${d.stepEpoch}`,
                          response: null,
                          diagnostic: null,
                          usage: makeUsage(10, 5),
                        }),
                        nowIso,
                      );
                      if (res._tag === "FinishedTurn") {
                        if (!res.bookedUsage) return false;
                        thread = res.thread;
                        await store.commitTurnAndSaveSnapshot({
                          thread,
                          record: res.committedRecord,
                          usageEntries: [
                            {
                              stepEpoch: res.bookedUsage.stepEpoch,
                              usage: res.bookedUsage.usage,
                              estimatedCostUsd: 0.001,
                            },
                          ],
                        });
                        if (res.advancesBase) {
                          completedFrames.set(res.committedRecord.turnId, {
                            frame: res.committedRecord.frame,
                            turnCount: committedBaseCoords(threadCommittedBase(thread)).turnCount,
                          });
                        }
                      }
                    }
                    break;
                  }
                  case "model_fail": {
                    if (TrajectoryState.$is("Running")(thread.trajectory)) {
                      const d = thread.trajectory.draft;
                      const res = applyModelStepError(
                        thread,
                        new ModelStepError({
                          turnId: d.turnId,
                          stepEpoch: d.stepEpoch,
                          responseId: null,
                          reducedItems: [],
                          diagnostic: { message: "err" },
                          usage: null,
                        }),
                        nowIso,
                      );
                      if (res._tag === "FinishedTurn") {
                        thread = res.thread;
                        expectedFailedTurnIds.add(res.committedRecord.turnId);
                        await store.commitTurnAndSaveSnapshot({ thread, record: res.committedRecord });
                      }
                    }
                    break;
                  }
                  case "model_fc": {
                    if (TrajectoryState.$is("Running")(thread.trajectory)) {
                      const d = thread.trajectory.draft;
                      const res = applyModelStepResult(
                        thread,
                        ModelStepResult.FunctionCalls({
                          turnId: d.turnId,
                          stepEpoch: d.stepEpoch,
                          responseId: `resp_${d.stepEpoch}`,
                          calls: [{ callId: `c_${d.stepEpoch}`, itemId: `fc_${d.stepEpoch}`, name: "await_threads", rawArguments: {}, nativeCallItem: { id: `fc_${d.stepEpoch}` } }],
                          stepItems: [{ id: `fc_${d.stepEpoch}`, type: "function_call" }],
                          response: null,
                          usage: null,
                        }),
                        nowIso,
                      );
                      if (res._tag === "DispatchTools") {
                        thread = res.thread;
                        await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                        store.saveThreadSnapshot(thread);
                      }
                    }
                    break;
                  }
                  case "tool_defer_watch": {
                    if (TrajectoryState.$is("Running")(thread.trajectory)) {
                      const d = thread.trajectory.draft;
                      if (RunningPhase.$is("AwaitingTools")(d.phase)) {
                        const cid = d.phase.pendingCalls[0]!.callId;
                        const reason = isSubagent
                          ? op.idx % 3 === 0
                            ? SuspendReason.AskingParent({ question: "Need guidance?" })
                            : op.idx % 3 === 1
                              ? SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-x"] }) })
                              : SuspendReason.AwaitingApproval({
                                  ticketId: `tkt_${op.idx}`,
                                  actionSummary: "Approve action",
                                })
                          : op.idx % 3 === 0
                            ? SuspendReason.AskingUser({ question: "Confirm?" })
                            : op.idx % 3 === 1
                              ? SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-x"] }) })
                              : SuspendReason.AwaitingApproval({
                                  ticketId: `tkt_${op.idx}`,
                                  actionSummary: "Approve action",
                                });
                        const res = applyToolStepOutcome(
                          thread,
                          ToolStepOutcome.Deferred({
                            turnId: d.turnId,
                            stepEpoch: d.stepEpoch,
                            callId: cid,
                            reason,
                            deadlineAt: null,
                            completedToolResults: [],
                            mintedRefs: [`doc:m_${op.idx}` as EntityRef],
                            newlySeenDocRefs: [],
                            retiredDelta: { artifactsWritten: 1, stateCommits: 1 },
                            nextLoopState: emptyIdenticalCallLoopState(),
                          }),
                          nowIso,
                        );
                        if (res._tag === "Suspended") {
                          thread = res.thread;
                          await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                          store.saveThreadSnapshot(thread);
                        }
                      }
                    }
                    break;
                  }
                  case "resume_call": {
                    if (TrajectoryState.$is("Suspended")(thread.trajectory)) {
                      const g = thread.trajectory.gate;
                      const cid = g.pendingCallId;
                      const matchingSource =
                        g.reason._tag === "AskingParent"
                          ? ("parent" as const)
                          : g.reason._tag === "AskingUser"
                            ? ("user" as const)
                            : g.reason._tag === "AwaitingThreads"
                              ? ("watch" as const)
                              : ("approval" as const);
                      const cmdDec = decideThreadCommand(
                        thread,
                        ThreadCommand.ResolveCall({
                          commandId: `res_${ts}`,
                          callId: cid,
                          output: { ok: true },
                          refs: [`doc:r_${op.idx}` as EntityRef],
                          source: matchingSource,
                        }),
                      );
                      if (cmdDec._tag === "Resume") {
                        const out = applyThreadCommand(
                          thread,
                          ResolvedThreadCommand.Resume({
                            commandId: cmdDec.commandId,
                            callId: cmdDec.call.callId,
                            source: cmdDec.source,
                            refs: cmdDec.refs,
                            resolvedItem: fmtOpenAiOut(cmdDec.call, cmdDec.output),
                          }),
                          nowIso,
                        );
                        if (out._tag === "Resumed") {
                          thread = out.thread;
                          await store.writeInflightCheckpoint(targetId, buildInflightSnapshotFromThread(thread)!);
                          store.saveThreadSnapshot(thread);
                        }
                      }
                    }
                    break;
                  }
                  case "abort": {
                    const cmdDec = decideThreadCommand(
                      thread,
                      ThreadCommand.Interrupt({ actorId: "user", commandId: `ab_${ts}`, mode: "abort_turn" }),
                    );
                    if (cmdDec._tag === "AbortTurn") {
                      const out = applyThreadCommand(
                        thread,
                        ResolvedThreadCommand.AbortTurn({
                          commandId: cmdDec.commandId,
                          auditReason: cmdDec.auditReason,
                        }),
                        nowIso,
                      );
                      if (out._tag === "TurnAborted") {
                        thread = out.thread;
                        expectedCancelledTurnIds.add(out.cancelledRecord.turnId);
                        await store.commitTurnAndSaveSnapshot({ thread, record: out.cancelledRecord });
                      }
                    }
                    break;
                  }
                  case "rewind": {
                    const ids = [...completedFrames.keys()];
                    if (ids.length > 0) {
                      const tId = ids[op.idx % ids.length]!;
                      const meta = completedFrames.get(tId)!;
                      const cmdDec = decideThreadCommand(
                        thread,
                        ThreadCommand.Rewind({
                          commandId: `rw_${ts}`,
                          toTurnId: tId,
                          resetContextStart: op.resetContextStart,
                        }),
                      );
                      if (cmdDec._tag === "Rewind") {
                        const res = applyThreadCommand(
                          thread,
                          ResolvedThreadCommand.Rewind({
                            commandId: cmdDec.commandId,
                            toTurnId: cmdDec.toTurnId,
                            resetContextStart: cmdDec.resetContextStart,
                            target: { turnId: tId, turnCount: meta.turnCount, frame: meta.frame },
                          }),
                          nowIso,
                        );
                        if (res._tag === "Rewound") {
                          thread = res.thread;
                          if (res.cancelledRecord) {
                            expectedCancelledTurnIds.add(res.cancelledRecord.turnId);
                            await store.commitTurnAndSaveSnapshot({ thread, record: res.cancelledRecord });
                          } else {
                            store.saveThreadSnapshot(thread);
                          }
                        }
                      }
                    }
                    break;
                  }
                  case "rename": {
                    const res = applyUserTitle(thread, `Title ${op.idx}`, nowIso);
                    if (res.applied) {
                      thread = res.thread;
                      store.saveThreadSnapshot(thread);
                    }
                    break;
                  }
                  case "archive": {
                    const cmdDec = decideThreadCommand(
                      thread,
                      ThreadCommand.Archive({ commandId: `ar_${ts}`, exitKind: "completed" }),
                    );
                    if (cmdDec._tag === "Archive") {
                      const out = applyThreadCommand(
                        thread,
                        ResolvedThreadCommand.Archive({
                          commandId: cmdDec.commandId,
                          exitKind: cmdDec.exitKind,
                          diagnostic: null,
                        }),
                        nowIso,
                      );
                      if (out._tag === "Archived") {
                        thread = out.thread;
                        if (out.cancelledRecord) {
                          expectedCancelledTurnIds.add(out.cancelledRecord.turnId);
                          await store.commitTurnAndSaveSnapshot({ thread, record: out.cancelledRecord });
                        } else {
                          store.saveThreadSnapshot(thread);
                        }
                      }
                    }
                    break;
                  }
                  case "restart": {
                    const preRestartUnrecoverableEpoch =
                      TrajectoryState.$is("Running")(thread.trajectory) &&
                      RunningPhase.$is("AwaitingModel")(thread.trajectory.draft.phase) &&
                      thread.trajectory.draft.phase.responseId === null
                        ? thread.trajectory.draft.stepEpoch
                        : null;
                    store.close();
                    store = new StateStore(dir);
                    await store.initialize();
                    const reconciled = await store.reconcileOnStartup();
                    const entry = reconciled.find((e) => e.record.threadId === targetId);
                    if (!entry || entry.rolledForwardTurnId !== null) return false;
                    if (entry.hydratedThread.nextStepEpoch !== entry.record.nextStepEpoch) return false;
                    const entryRefs = entry.hydratedThread.authorizedRefs ? [...entry.hydratedThread.authorizedRefs].sort() : null;
                    const memRefs = thread.authorizedRefs ? [...thread.authorizedRefs].sort() : null;
                    if (canonicalJsonStringify(entryRefs) !== canonicalJsonStringify(memRefs)) return false;
                    if (preRestartUnrecoverableEpoch !== null) {
                      if (entry.inflightDisposition !== "unrecoverable") return false;
                      if (!TrajectoryState.$is("Idle")(entry.hydratedThread.trajectory)) return false;
                      if (entry.hydratedThread.nextStepEpoch < preRestartUnrecoverableEpoch + 1) return false;
                      thread = entry.hydratedThread;
                    } else if (
                      canonicalJsonStringify({ ...entry.hydratedThread, authorizedRefs: null, updatedAt: "" }) !==
                      canonicalJsonStringify({ ...thread, authorizedRefs: null, updatedAt: "" })
                    ) {
                      return false;
                    }
                    break;
                  }
                }

                if (!(await assertThreeWayConsistent())) return false;
              }
              return true;
            } finally {
              store.close();
              await rm(dir, { recursive: true, force: true });
            }
          }),
        { runs: 30, seed: 20260508 },
      ),
    );
    const failure = Arbitrary.formatCheckFailure(result);
    expect(failure, failure).toBeUndefined();
  });

  it("strictly rejects corrupt SQLite CommittedBase column combinations in ThreadsRepo.decodeBase (zero silent coercion to RolloverArmed)", async () => {
    const dir = await makeTempDir();
    const store = new StateStore(dir);
    await store.initialize();
    try {
      await store.createThread(makeRoot("t-genesis-corrupt"));
      await store.createThread(makeRoot("t-branched-null-frame"));
      await store.createThread(makeRoot("t-rollover-residual"));
    } finally {
      store.close();
    }

    const rawDb = new DatabaseSync(path.join(dir, "state.sqlite"));
    try {
      rawDb
        .prepare("UPDATE threads SET frozen_instructions = 'dangling' WHERE thread_id = ?")
        .run("t-genesis-corrupt");
      rawDb
        .prepare(
          "UPDATE threads SET head_turn_id = 't1', turn_count = 1, rollover_armed = 0, context_start_turn_id = NULL, frozen_instructions = NULL WHERE thread_id = ?",
        )
        .run("t-branched-null-frame");
      rawDb
        .prepare(
          "UPDATE threads SET head_turn_id = 't1', turn_count = 1, rollover_armed = 1, frozen_instructions = 'stale' WHERE thread_id = ?",
        )
        .run("t-rollover-residual");
    } finally {
      rawDb.close();
    }

    const reader = new StateStore(dir);
    await reader.initialize();
    try {
      expect(() => reader.getThread("t-genesis-corrupt")).toThrowError(
        expect.objectContaining({ name: "SessionStateError", code: "corrupt_state" }),
      );
      expect(() => reader.getThread("t-branched-null-frame")).toThrowError(
        expect.objectContaining({ name: "SessionStateError", code: "corrupt_state" }),
      );
      expect(() => reader.getThread("t-rollover-residual")).toThrowError(
        expect.objectContaining({ name: "SessionStateError", code: "corrupt_state" }),
      );
    } finally {
      reader.close();
    }
  });
});
