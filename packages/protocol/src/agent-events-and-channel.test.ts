import { Cause, Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import {
  CellState,
  CellStateSchema,
  emptyRetiredWork,
  evaluateThreadGate,
  SuspendReason,
  ThreadCommand,
  ThreadCommandSchema,
  ThreadGateSpec,
  ThreadSummarySnapshotSchema,
  ToolOutcome,
  TurnStreamDeltaPayloadSchema,
  UserThreadCommandSchema,
  WaitChannel,
  WorkspaceEvent,
  workspaceEventSeq,
  type TurnStreamDeltaPayload,
} from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import {
  ProviderFrame,
  type ProviderAdapter,
  type ProviderFunctionCall,
} from "./provider-adapter.js";
import { forkScopedHeartbeat, makeTransientRetrySchedule } from "./schedules.js";
import {
  runModelStep,
  runToolBatchStep,
  type ModelStepInterruptedSettlement,
} from "./step-operators.js";
import {
  applyModelStepError,
  applyModelStepExit,
  applyModelStepResult,
  applyToolStepOutcome,
  applyUserTitle,
  applyWatchStepResolved,
  CommittedBase,
  CommittedFrame,
  createThread,
  decideThreadCommand,
  deriveFramePlan,
  FramePlan,
  ModelStepError,
  ModelStepResult,
  recordFirstVisibleText,
  recordModelResponseId,
  RunningPhase,
  threadCommittedBase,
  ToolStepOutcome,
  TrajectoryState,
  tryApplyAutoTitle,
  validateSuspendReasonForIdentity,
  type DraftStartInput,
  type RewindTarget,
  type Thread,
} from "./thread-algebra.js";
import {
  appendStepUsageRecord,
  buildInflightSnapshotFromThread,
  hydrateThreadFromPersistence,
  projectPersistedThreadSnapshot,
  projectThreadCellState,
  projectThreadSummary,
} from "./thread-projections.js";
import { emptyIdenticalCallLoopState } from "./tool-batch-driver.js";
import { defineTool } from "./schema.js";
import { composeLocalToolHost } from "./tool-host.js";
import type { JsonObject, NativeItem, RunConfigurationSnapshot } from "./types.js";
import type { TokenUsage } from "./usage.js";

const NOW = "2026-12-01T00:00:00.000Z";
const makeUsage = (inputTokens: number, visibleOutputTokens: number): TokenUsage => ({
  inputTokens,
  cachedInputTokens: 0,
  reasoningTokens: 0,
  toolUseTokens: 0,
  visibleOutputTokens,
  totalTokens: inputTokens + visibleOutputTokens,
});
const cfgOpenAI: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  tools: [],
};

const fmtToolOut = (call: ProviderFunctionCall, output: JsonObject): NativeItem => ({
  type: "function_call_output",
  call_id: call.callId,
  output,
});

function startDraftViaCommand(
  thread: Thread,
  draftStart: DraftStartInput,
  refs?: readonly EntityRef[],
  rollover = false,
  at = NOW,
): { readonly stepEpoch: number; readonly thread: Thread } {
  const plan = decideThreadCommand(
    thread,
    ThreadCommand.Submit({
      commandId: `cmd-${draftStart.turnId}`,
      prompt: "go",
      source: thread.identity.parentThreadId !== null ? "parent" : "user",
      busyPolicy: "coalesce_or_steer",
      ...(rollover ? { rollover: true } : {}),
      ...(refs ? { refs } : {}),
    }),
    at,
  );
  if (plan._tag !== "StartTurn") throw new Error(`Expected StartTurn, got ${plan._tag}`);
  return plan.apply(draftStart);
}

function rewindViaCommand(
  thread: Thread,
  target: RewindTarget,
  resetContextStart: boolean,
  at = NOW,
) {
  const plan = decideThreadCommand(
    thread,
    ThreadCommand.Rewind({
      commandId: `rew-${target.turnId}`,
      toTurnId: target.turnId,
      resetContextStart,
    }),
    at,
  );
  if (plan._tag !== "Rewind") throw new Error(`Expected Rewind, got ${plan._tag}`);
  return plan.apply(target);
}

function makeRootThread(overrides: Partial<Parameters<typeof createThread>[0]> = {}): Thread {
  return createThread({
    threadId: "root-astra",
    parentThreadId: null,
    sourceTurnRef: null,
    binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    title: null,
    objective: null,
    mountPersonalMemory: true,
    mountWorkingBoardWrite: true,
    mountSubagentControl: true,
    mountApprovalGate: false,
    allowedRefs: null,
    rubricRefs: [],
    createdAt: NOW,
    ...overrides,
  });
}

function makeSubagentThread(overrides: Partial<Parameters<typeof createThread>[0]> = {}): Thread {
  return createThread({
    threadId: "sub-1",
    parentThreadId: "root-astra",
    sourceTurnRef: "turn:root-astra/t1",
    binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    title: "Verify chapter 3907",
    objective: "Verify snow scene dialogue",
    mountPersonalMemory: false,
    mountWorkingBoardWrite: false,
    mountSubagentControl: false,
    mountApprovalGate: false,
    allowedRefs: ["doc:seed_1"],
    rubricRefs: ["mem:topics/reading-craft.md"],
    createdAt: NOW,
    ...overrides,
  });
}

function makeSyntheticAdapter(overrides: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return {
    provider: "openai",
    promptInput: (p) => [{ role: "user", content: p }],
    countVisibleChars: () => 0,
    prepareInitialStep: ({ inputItems }) => ({
      background: true,
      baseInput: inputItems,
      configuration: cfgOpenAI,
      supportsForegroundFallback: true,
    }),
    prepareContinuationStep: ({ baseInput, configuration }) => ({
      background: configuration.background,
      baseInput,
      configuration,
      supportsForegroundFallback: false,
    }),
    restoreStepFromInflight: ({ inflight }) => ({
      background: inflight.configuration.background,
      baseInput: inflight.inputItems,
      configuration: inflight.configuration,
      pendingCalls: [],
      reducedItems: inflight.reducedItems,
      stepItems: inflight.reducedItems,
    }),
    parseToolCallArguments: (call) => ({
      ok: true,
      args: (typeof call.rawArguments === "object" && call.rawArguments !== null
        ? call.rawArguments
        : JSON.parse(String(call.rawArguments))) as JsonObject,
    }),
    formatToolResultItem: fmtToolOut,
    isToolBudgetExceededItem: () => false,
    formatErrorDiagnostic: (err) => ({
      message: err instanceof Error ? err.message : String(err),
    }),
    isTransientContinuationCreateError: () => false,
    openStep: () => Stream.empty,
    resumeStep: () => Stream.empty,
    cancelStep: () => Effect.succeed({ status: "cancelled" as const }),
    ...overrides,
  };
}

describe("Schema v5 Coupled Thread Algebra, Single-Step Operators & Virtualized Schedules", () => {
  it("validates 4-state CellState (no Queued), UserThreadCommand ocap narrowing, ThreadGateSpec, and WorkspaceEvent schemas", () => {
    expect(() =>
      Schema.decodeUnknownSync(CellStateSchema)({ _tag: "Queued", pendingCount: 1 }),
    ).toThrow();

    const strippedUserCmd = Schema.decodeUnknownSync(UserThreadCommandSchema)({
      _tag: "Submit",
      commandId: "cmd-forged",
      prompt: "Forge parent source",
      source: "parent",
      autoHop: 99,
      busyPolicy: "coalesce_or_steer",
    });
    expect("source" in strippedUserCmd).toBe(false);
    expect("autoHop" in strippedUserCmd).toBe(false);
    expect(() =>
      Schema.decodeUnknownSync(UserThreadCommandSchema)(
        {
          _tag: "Submit",
          commandId: "cmd-forged",
          prompt: "Forge parent source",
          source: "parent",
          busyPolicy: "coalesce_or_steer",
        },
        { onExcessProperty: "error" },
      ),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(UserThreadCommandSchema)(
        {
          _tag: "ResolveCall",
          commandId: "cmd-forged-res",
          callId: "call-1",
          output: { ok: true },
          refs: ["doc:forged_grant"],
        },
        { onExcessProperty: "error" },
      ),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(UserThreadCommandSchema)(
        {
          _tag: "Interrupt",
          commandId: "cmd-forged-intr",
          mode: "abort_turn",
          actorId: "system",
        },
        { onExcessProperty: "error" },
      ),
    ).toThrow();

    const states = new Map<string, CellState>([
      ["sub-a", CellState.Idle({ turnCount: 1 })],
      [
        "sub-b",
        CellState.Suspended({
          turnId: "tb",
          pendingCallId: "cb",
          reason: SuspendReason.AskingParent({ question: "Clarify?" }),
        }),
      ],
      [
        "sub-c",
        CellState.Running({
          turnId: "tc",
          stepIndex: 1,
          wchan: WaitChannel.ProviderStream({ cursor: 12 }),
          retired: emptyRetiredWork(),
        }),
      ],
    ]);

    expect(
      evaluateThreadGate(ThreadGateSpec.All({ threadIds: ["sub-a", "sub-b"] }), states),
    ).toBe(false);
    expect(
      evaluateThreadGate(
        ThreadGateSpec.Quorum({ threadIds: ["sub-a", "sub-b", "sub-c"], required: 1 }),
        states,
      ),
    ).toBe(true);
    expect(
      evaluateThreadGate(
        ThreadGateSpec.FirstSuspended({ threadIds: ["sub-b", "sub-c"] }),
        states,
      ),
    ).toBe(true);

    const decodedState = Schema.decodeUnknownSync(CellStateSchema)({
      _tag: "Running",
      turnId: "turn-1",
      stepIndex: 0,
      wchan: { _tag: "WaitingPermit" },
      retired: {
        completedSteps: 1,
        uniqueDocsRead: 2,
        artifactsWritten: 0,
        stateCommits: 0,
      },
    });
    expect(decodedState._tag).toBe("Running");

    const decodedCmd = Schema.decodeUnknownSync(ThreadCommandSchema)({
      _tag: "ResolveCall",
      commandId: "cmd-9",
      callId: "call-1",
      output: { ok: true },
      refs: ["doc:3907#L1-L20"],
      source: "parent",
    });
    expect(decodedCmd).toMatchObject({ _tag: "ResolveCall", refs: ["doc:3907#L1-L20"] });

    const decodedSnap = Schema.decodeUnknownSync(ThreadSummarySnapshotSchema)({
      threadId: "root-astra",
      parentThreadId: null,
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
      state: { _tag: "Idle", turnCount: 0 },
      headTurnId: null,
      contextStartTurnId: null,
      seenBoardRev: 0,
      mountPolicy: {
        mountPersonalMemory: true,
        mountWorkingBoardWrite: true,
        mountSubagentControl: true,
      },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(decodedSnap.threadId).toBe("root-astra");

    const delta = Schema.decodeUnknownSync(TurnStreamDeltaPayloadSchema)({
      _tag: "AssistantText",
      stepIndex: 0,
      itemId: "msg-1",
      phase: "final_answer",
      text: "Hello",
    });
    const wsDelta = WorkspaceEvent.TurnStreamDelta({
      at: NOW,
      threadId: "root-astra",
      turnId: "t-1",
      delta,
    });
    expect(workspaceEventSeq(wsDelta)).toBeUndefined();
  });

  it("enforces CommittedBase rollover purity on abort/fail/coalesce, orthogonal drainFollowUps on fail/incomplete, and 1:1 SealedFrame / RolloverArmed restoration on Rewind", () => {
    let thread = makeRootThread();
    const s1 = startDraftViaCommand(thread, {
      turnId: "t1",
      inputItems: [{ role: "user", content: "Q1" }],
      configuration: cfgOpenAI,
      framePlan: deriveFramePlan(threadCommittedBase(thread), {
        turnId: "t1",
        freshInstructions: "FRAME-V1",
        currentBoardRev: 2,
        nextFoldedThroughTurnId: null,
        rollover: false,
      }),
    });
    thread = s1.thread;

    const done1 = applyModelStepResult(
      thread,
      ModelStepResult.Completed({
        turnId: "t1",
        stepEpoch: s1.stepEpoch,
        status: "completed",
        items: [{ type: "message", role: "assistant", phase: "final_answer", content: "A1" }],
        responseId: "resp-1",
        response: null,
        diagnostic: null,
        usage: makeUsage(100, 20),
      }),
      NOW,
    );
    expect(done1._tag).toBe("FinishedTurn");
    if (done1._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
    expect(done1.advancesBase).toBe(true);
    expect(done1.bookedUsage).toEqual({ stepEpoch: s1.stepEpoch, usage: makeUsage(100, 20) });
    expect(
      appendStepUsageRecord([{ stepEpoch: 1, usage: makeUsage(10, 5) }], 1, makeUsage(99, 99)),
    ).toEqual([{ stepEpoch: 1, usage: makeUsage(10, 5) }]);
    expect(done1.committedRecord.frame).toEqual({
      startTurnId: "t1",
      frozenInstructions: "FRAME-V1",
      foldedThroughTurnId: null,
      seenBoardRev: 2,
    });
    thread = done1.thread;

    const s2 = startDraftViaCommand(thread, {
      turnId: "t2",
      inputItems: [{ role: "user", content: "Q2" }],
      configuration: cfgOpenAI,
      framePlan: deriveFramePlan(threadCommittedBase(thread), {
        turnId: "t2",
        freshInstructions: "SHOULD-NOT-REPLACE-SEALED",
        currentBoardRev: 5,
        nextFoldedThroughTurnId: "t1",
        rollover: false,
      }),
    });
    thread = s2.thread;
    const done2 = applyModelStepResult(
      thread,
      ModelStepResult.Completed({
        turnId: "t2",
        stepEpoch: s2.stepEpoch,
        status: "completed",
        items: [{ type: "message", role: "assistant", phase: "final_answer", content: "A2" }],
        responseId: "resp-2",
        response: null,
        diagnostic: null,
        usage: null,
      }),
      NOW,
    );
    if (done2._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
    expect(done2.committedRecord.frame).toEqual({
      startTurnId: "t1",
      frozenInstructions: "FRAME-V1",
      foldedThroughTurnId: "t1",
      seenBoardRev: 5,
    });
    thread = done2.thread;
    const sealedAfterT2 = threadCommittedBase(thread);

    // Turn 3 attempts rollover to FRAME-V2, gets coalesced via decideThreadCommand -> then ABORTED: base stays sealedAfterT2
    const s3 = startDraftViaCommand(
      thread,
      {
        turnId: "t3",
        inputItems: [{ role: "user", content: "Rollover attempt" }],
        configuration: cfgOpenAI,
        framePlan: deriveFramePlan(threadCommittedBase(thread), {
          turnId: "t3",
          freshInstructions: "FRAME-V2",
          currentBoardRev: 9,
          nextFoldedThroughTurnId: null,
          rollover: true,
        }),
      },
      undefined,
      true,
    );
    thread = s3.thread;

    // Guard against silent steer loss: if a steer arrived before TTFT, canCoalesceDraft MUST be false!
    const preTtftSteer = decideThreadCommand(
      thread,
      ThreadCommand.Submit({
        commandId: "cmd-pre-steer",
        prompt: "Keep this steer",
        source: "user",
        busyPolicy: "steer",
      }),
      NOW,
    );
    if (preTtftSteer._tag !== "Steer") throw new Error("expected Steer");
    const steeredThread = preTtftSteer.apply([
      { role: "user", content: "<steer_update>Keep this steer</steer_update>" },
    ]).thread;
    expect(
      decideThreadCommand(
        steeredThread,
        ThreadCommand.Submit({
          commandId: "cmd-no-coal-1",
          prompt: "Must not wipe steer",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
        NOW,
      )._tag,
    ).toBe("Steer");
    expect(
      decideThreadCommand(
        steeredThread,
        ThreadCommand.Interrupt({
          actorId: "user",
          commandId: "cmd-no-coal-2",
          mode: "coalesce",
          text: "Degrades to steer instead of wiping buffered steer",
        }),
        NOW,
      )._tag,
    ).toBe("Steer");

    // Running + Submit(rollover: true, busyPolicy: "coalesce_or_steer") MUST enqueue follow-up (NEVER coalesce/steer into current frame)!
    const busyRolloverPlan = decideThreadCommand(
      thread,
      ThreadCommand.Submit({
        commandId: "cmd-busy-rollover",
        prompt: "Open fresh rollover turn after active turn",
        source: "user",
        busyPolicy: "coalesce_or_steer",
        rollover: true,
      }),
      NOW,
    );
    expect(busyRolloverPlan._tag).toBe("FollowUpEnqueued");
    if (busyRolloverPlan._tag === "FollowUpEnqueued" && TrajectoryState.$is("Running")(busyRolloverPlan.thread.trajectory)) {
      expect(busyRolloverPlan.thread.trajectory.draft.pendingFollowUps).toMatchObject([
        { commandId: "cmd-busy-rollover", rollover: true },
      ]);
      // Rewind and Archive from Running with non-empty pendingFollowUps MUST dispose queued follow-ups cleanly!
      const rewDispose = decideThreadCommand(
        busyRolloverPlan.thread,
        ThreadCommand.Rewind({ commandId: "cmd-rew-dispose", toTurnId: "t2", resetContextStart: false }),
        NOW,
      );
      if (rewDispose._tag !== "Rewind") throw new Error("expected Rewind");
      expect(() =>
        rewDispose.apply({
          turnId: "mismatched-turn",
          turnCount: 2,
          frame: done2.committedRecord.frame,
        }),
      ).toThrow(RangeError);
      const rewDisposed = rewDispose.apply({
        turnId: "t2",
        turnCount: 2,
        frame: done2.committedRecord.frame,
      });
      expect(rewDisposed.cancelledRecord?.status).toBe("cancelled");
      expect(rewDisposed.thread.trajectory._tag).toBe("Idle");

      const archDispose = decideThreadCommand(
        busyRolloverPlan.thread,
        ThreadCommand.Archive({ commandId: "cmd-arch-dispose", exitKind: "cancelled" }),
        NOW,
      );
      if (archDispose._tag !== "Archived") throw new Error("expected Archived");
      expect(archDispose.cancelledRecord?.status).toBe("cancelled");
      expect(archDispose.thread.trajectory._tag).toBe("Archived");
    }

    // AwaitingTools + buffered Steer -> applyToolStepOutcome(Completed) MUST flush pendingSteers into draft.prefix and clear pendingSteers!
    const fcSteerFlush = applyModelStepResult(
      thread,
      ModelStepResult.FunctionCalls({
        turnId: "t3",
        stepEpoch: s3.stepEpoch,
        responseId: "resp-t3-fc",
        calls: [{ callId: "c-st-1", itemId: "fc-st-1", name: "read_web", rawArguments: {}, nativeCallItem: { id: "fc-st-1" } }],
        stepItems: [{ id: "fc-st-1", type: "function_call" }],
        response: null,
        usage: null,
      }),
      NOW,
    );
    if (fcSteerFlush._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    // Step 0 AwaitingTools (even with visibleTextEmitted === false) MUST NEVER Coalesce!
    expect(
      decideThreadCommand(
        fcSteerFlush.thread,
        ThreadCommand.Submit({
          commandId: "cmd-tools-no-coal-sub",
          prompt: "Must steer, never coalesce during AwaitingTools",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
        NOW,
      )._tag,
    ).toBe("Steer");
    expect(
      decideThreadCommand(
        fcSteerFlush.thread,
        ThreadCommand.Interrupt({
          actorId: "user",
          commandId: "cmd-tools-no-coal-intr",
          mode: "coalesce",
        }),
        NOW,
      )._tag,
    ).toBe("Ignored");
    const toolsSteerPlan = decideThreadCommand(
      fcSteerFlush.thread,
      ThreadCommand.Submit({
        commandId: "cmd-tools-steer",
        prompt: "Inject after tools",
        source: "user",
        busyPolicy: "steer",
      }),
      NOW,
    );
    if (toolsSteerPlan._tag !== "Steer") throw new Error("expected Steer");
    const toolsWithSteer = toolsSteerPlan.apply([
      { role: "user", content: "<steer_update>Inject after tools</steer_update>" },
    ]).thread;
    const flushedTools = applyToolStepOutcome(
      toolsWithSteer,
      ToolStepOutcome.Completed({
        turnId: "t3",
        stepEpoch: fcSteerFlush.stepEpoch,
        toolResults: [{ callId: "c-st-1", item: { type: "function_call_output", call_id: "c-st-1", output: { ok: true } } }],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
        loopSteerItems: [],
        terminateIncomplete: null,
      }),
      fmtToolOut,
      NOW,
    );
    expect(flushedTools._tag).toBe("Continue");
    if (flushedTools._tag === "Continue" && TrajectoryState.$is("Running")(flushedTools.thread.trajectory)) {
      expect(flushedTools.thread.trajectory.draft.pendingSteers).toEqual([]);
      expect(flushedTools.thread.trajectory.draft.prefix).toContainEqual({
        role: "user",
        content: "<steer_update>Inject after tools</steer_update>",
      });
    }

    const coalPlan = decideThreadCommand(
      thread,
      ThreadCommand.Submit({
        commandId: "cmd-coal",
        prompt: "Rollover merged",
        source: "user",
        busyPolicy: "coalesce_or_steer",
      }),
      NOW,
    );
    expect(coalPlan._tag).toBe("Coalesce");
    if (coalPlan._tag !== "Coalesce") throw new Error("expected Coalesce");
    const coalesced = coalPlan.apply({
      turnId: "t3b",
      inputItems: [{ role: "user", content: "Rollover merged" }],
      configuration: cfgOpenAI,
      framePlan: deriveFramePlan(threadCommittedBase(thread), {
        turnId: "t3b",
        freshInstructions: "FRAME-V2",
        currentBoardRev: 9,
        nextFoldedThroughTurnId: null,
        rollover: true,
      }),
    });
    thread = coalesced.thread;

    // Enqueue a follow-up before explicit abort_turn -> abort_turn MUST clear follow-ups and keep base intact!
    const enqBeforeAbort = decideThreadCommand(
      thread,
      ThreadCommand.Submit({
        commandId: "cmd-fu-abort",
        prompt: "Queued before abort",
        source: "user",
        busyPolicy: "queue",
      }),
      NOW,
    );
    if (enqBeforeAbort._tag !== "FollowUpEnqueued") throw new Error("expected FollowUpEnqueued");
    thread = enqBeforeAbort.thread;

    const abortPlan = decideThreadCommand(
      thread,
      ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-abort", mode: "abort_turn" }),
      NOW,
    );
    expect(abortPlan._tag).toBe("Aborted");
    if (abortPlan._tag !== "Aborted") throw new Error("expected Aborted");
    expect(abortPlan.cancelledRecord.status).toBe("cancelled");
    thread = abortPlan.thread;
    expect(thread.trajectory).toEqual(TrajectoryState.Idle({ base: sealedAfterT2 }));

    // Turn 4 attempts rollover, queues a follow-up, and FAILS via ModelStepError:
    // advancesBase MUST be false, BUT drainFollowUps MUST preserve the queued follow-up!
    const s4 = startDraftViaCommand(
      thread,
      {
        turnId: "t4",
        inputItems: [{ role: "user", content: "Will fail" }],
        configuration: cfgOpenAI,
        framePlan: deriveFramePlan(threadCommittedBase(thread), {
          turnId: "t4",
          freshInstructions: "FRAME-V3",
          currentBoardRev: 10,
          nextFoldedThroughTurnId: null,
          rollover: true,
        }),
      },
      undefined,
      true,
    );
    const queuedOnT4 = decideThreadCommand(
      s4.thread,
      ThreadCommand.Submit({
        commandId: "cmd-fu-on-fail",
        prompt: "Run after failure",
        source: "user",
        busyPolicy: "queue",
      }),
      NOW,
    );
    if (queuedOnT4._tag !== "FollowUpEnqueued") throw new Error("expected FollowUpEnqueued");

    const failed4 = applyModelStepError(
      queuedOnT4.thread,
      new ModelStepError({
        turnId: "t4",
        stepEpoch: s4.stepEpoch,
        responseId: null,
        reducedItems: [],
        diagnostic: { message: "502 upstream" },
        usage: makeUsage(11, 3),
      }),
      NOW,
    );
    if (failed4._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
    expect(failed4.advancesBase).toBe(false);
    expect(failed4.bookedUsage).toEqual({ stepEpoch: s4.stepEpoch, usage: makeUsage(11, 3) });
    expect(failed4.committedRecord.error).toMatchObject({ message: "502 upstream" });
    expect(failed4.drainFollowUps.map((f) => f.commandId)).toEqual(["cmd-fu-on-fail"]);
    expect(failed4.thread.trajectory).toEqual(TrajectoryState.Idle({ base: sealedAfterT2 }));
    thread = failed4.thread;

    // Turn 4b terminates incomplete via tool_round_limit: advancesBase is false, drainFollowUps STILL preserved!
    const s4b = startDraftViaCommand(thread, {
      turnId: "t4b",
      inputItems: [{ role: "user", content: "Hit tool round limit" }],
      configuration: cfgOpenAI,
      framePlan: deriveFramePlan(threadCommittedBase(thread), {
        turnId: "t4b",
        freshInstructions: "FRAME-V1",
        currentBoardRev: 5,
        nextFoldedThroughTurnId: "t1",
        rollover: false,
      }),
    });
    const queuedOnT4b = decideThreadCommand(
      s4b.thread,
      ThreadCommand.Submit({
        commandId: "cmd-fu-on-incomplete",
        prompt: "Run after incomplete",
        source: "user",
        busyPolicy: "queue",
      }),
      NOW,
    );
    if (queuedOnT4b._tag !== "FollowUpEnqueued") throw new Error("expected FollowUpEnqueued");
    const fc4b = applyModelStepResult(
      queuedOnT4b.thread,
      ModelStepResult.FunctionCalls({
        turnId: "t4b",
        stepEpoch: s4b.stepEpoch,
        responseId: "resp-4b",
        calls: [{ callId: "c-lim", itemId: "fc-lim", name: "read_web", rawArguments: {}, nativeCallItem: { id: "fc-lim" } }],
        stepItems: [{ id: "fc-lim", type: "function_call" }],
        response: null,
        usage: null,
      }),
      NOW,
    );
    if (fc4b._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    const inc4b = applyToolStepOutcome(
      fc4b.thread,
      ToolStepOutcome.Completed({
        turnId: "t4b",
        stepEpoch: fc4b.stepEpoch,
        toolResults: [{ callId: "c-lim", item: { type: "function_call_output", call_id: "c-lim", output: { ok: false } } }],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
        loopSteerItems: [],
        terminateIncomplete: "tool_round_limit",
      }),
      fmtToolOut,
      NOW,
    );
    expect(inc4b._tag).toBe("FinishedIncomplete");
    if (inc4b._tag !== "FinishedIncomplete") throw new Error("expected FinishedIncomplete");
    expect(inc4b.drainFollowUps.map((f) => f.commandId)).toEqual(["cmd-fu-on-incomplete"]);
    expect(inc4b.thread.trajectory).toEqual(TrajectoryState.Idle({ base: sealedAfterT2 }));
    thread = inc4b.thread;

    // Complete a 3rd turn (t4c) that advances foldedThroughTurnId to "t2" and seenBoardRev to 9,
    // then Rewind to t2 (NON-NULL foldedThroughTurnId: "t1", seenBoardRev: 5) and verify exact restoration!
    const s4c = startDraftViaCommand(thread, {
      turnId: "t4c",
      inputItems: [{ role: "user", content: "Q3" }],
      configuration: cfgOpenAI,
      framePlan: deriveFramePlan(threadCommittedBase(thread), {
        turnId: "t4c",
        freshInstructions: "SHOULD-NOT-REPLACE",
        currentBoardRev: 9,
        nextFoldedThroughTurnId: "t2",
        rollover: false,
      }),
    });
    // Verify duplicate recordModelResponseId in same (turnId, stepEpoch) cannot overwrite an acquired responseId!
    const firstResp = recordModelResponseId(s4c.thread, "t4c", s4c.stepEpoch, "resp-4c-first", NOW);
    expect(firstResp.applied).toBe(true);
    const dupResp = recordModelResponseId(firstResp.thread, "t4c", s4c.stepEpoch, "resp-4c-overwrite", NOW);
    expect(dupResp.applied).toBe(false);
    if (
      TrajectoryState.$is("Running")(dupResp.thread.trajectory) &&
      RunningPhase.$is("AwaitingModel")(dupResp.thread.trajectory.draft.phase)
    ) {
      expect(dupResp.thread.trajectory.draft.phase.responseId).toBe("resp-4c-first");
    }

    const done4c = applyModelStepResult(
      firstResp.thread,
      ModelStepResult.Completed({
        turnId: "t4c",
        stepEpoch: s4c.stepEpoch,
        status: "completed",
        items: [{ type: "message", role: "assistant", phase: "final_answer", content: "A3" }],
        responseId: "resp-4c-first",
        response: null,
        diagnostic: null,
        usage: null,
      }),
      NOW,
    );
    if (done4c._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
    expect(done4c.committedRecord.frame.foldedThroughTurnId).toBe("t2");

    // Rewind to t2 (NON-NULL foldedThroughTurnId: "t1", seenBoardRev: 5) restores t2's exact SealedFrame!
    const rewNonNullFold = rewindViaCommand(
      done4c.thread,
      { turnId: "t2", turnCount: 2, frame: done2.committedRecord.frame },
      false,
    );
    expect(rewNonNullFold.thread.trajectory).toEqual(
      TrajectoryState.Idle({
        base: CommittedBase.Branched({
          headTurnId: "t2",
          turnCount: 2,
          frame: CommittedFrame.SealedFrame({
            startTurnId: "t1",
            frozenInstructions: "FRAME-V1",
            foldedThroughTurnId: "t1",
            seenBoardRev: 5,
          }),
        }),
      }),
    );

    // Rewind to t1 with resetContextStart=false restores t1's exact SealedFrame 1:1
    const rewExact = rewindViaCommand(
      rewNonNullFold.thread,
      { turnId: "t1", turnCount: 1, frame: done1.committedRecord.frame },
      false,
    );
    expect(rewExact.thread.trajectory).toEqual(
      TrajectoryState.Idle({
        base: CommittedBase.Branched({
          headTurnId: "t1",
          turnCount: 1,
          frame: CommittedFrame.SealedFrame({
            startTurnId: "t1",
            frozenInstructions: "FRAME-V1",
            foldedThroughTurnId: null,
            seenBoardRev: 2,
          }),
        }),
      }),
    );

    // Rewind to t1 with resetContextStart=true arms RolloverArmed -> next turn opens OpenFreshFrame
    const rewRollover = rewindViaCommand(
      rewExact.thread,
      { turnId: "t1", turnCount: 1, frame: done1.committedRecord.frame },
      true,
    );
    expect(rewRollover.thread.trajectory).toEqual(
      TrajectoryState.Idle({
        base: CommittedBase.Branched({
          headTurnId: "t1",
          turnCount: 1,
          frame: CommittedFrame.RolloverArmed(),
        }),
      }),
    );
    const nextPlan = deriveFramePlan(threadCommittedBase(rewRollover.thread), {
      turnId: "t5",
      freshInstructions: "FRESH-AFTER-REWIND",
      currentBoardRev: 12,
      nextFoldedThroughTurnId: "t1",
      rollover: false,
    });
    expect(nextPlan).toEqual(
      FramePlan.OpenFreshFrame({
        startTurnId: "t5",
        frozenInstructions: "FRESH-AFTER-REWIND",
        seenBoardRev: 12,
      }),
    );
  });

  it("enforces SuspendReason x ThreadIdentity negative guards, monotonic authorizedRefs across Suspend -> ResolveCall, lossless persistence roundtrip, watchEpoch fencing, and stale-epoch rejection", () => {
    const root = makeRootThread({ mountSubagentControl: false, mountApprovalGate: false });
    const sub = makeSubagentThread();

    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AskingParent({ question: "No parent" }))).toBe(false);
    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AskingUser({ question: "Ask human" }))).toBe(true);
    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-1"] }) }))).toBe(false);
    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AwaitingApproval({ ticketId: "tkt-1", actionSummary: "rm" }))).toBe(false);

    expect(validateSuspendReasonForIdentity(sub.identity, SuspendReason.AskingParent({ question: "Need scope?" }))).toBe(true);
    expect(validateSuspendReasonForIdentity(sub.identity, SuspendReason.AskingUser({ question: "Bypass parent?" }))).toBe(false);

    // Runtime negative check: root thread receiving Deferred(AskingParent) MUST NOT suspend
    let rThread = startDraftViaCommand(root, {
      turnId: "rt-1",
      inputItems: [{ role: "user", content: "Hi" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "rt-1", frozenInstructions: "sys", seenBoardRev: 0 }),
    }).thread;
    const rFc = applyModelStepResult(
      rThread,
      ModelStepResult.FunctionCalls({
        turnId: "rt-1",
        stepEpoch: 1,
        responseId: "r-fc-1",
        calls: [{ callId: "call-illegal", itemId: "fc-1", name: "ask_parent", rawArguments: {}, nativeCallItem: { id: "fc-1" } }],
        stepItems: [{ id: "fc-1", type: "function_call" }],
        response: null,
        usage: null,
      }),
      NOW,
    );
    if (rFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    rThread = rFc.thread;

    const rejectedSuspend = applyToolStepOutcome(
      rThread,
      ToolStepOutcome.Deferred({
        turnId: "rt-1",
        stepEpoch: rFc.stepEpoch,
        callId: "call-illegal",
        reason: SuspendReason.AskingParent({ question: "Illegal on root" }),
        deadlineAt: null,
        completedToolResults: [],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
      }),
      fmtToolOut,
      NOW,
    );
    expect(rejectedSuspend._tag).toBe("Continue");
    if (rejectedSuspend._tag === "Continue") {
      expect(rejectedSuspend.nextStep).toBe("model");
      expect(projectThreadCellState(rejectedSuspend.thread)._tag).toBe("Running");
    }

    // Valid Subagent Deferred(AskingParent) with multi-call batch -> preserves pendingCalls, mintedRefs + parkedFollowUps across roundtrip
    let sThread = startDraftViaCommand(
      sub,
      {
        turnId: "st-1",
        inputItems: [{ role: "user", content: "Verify 3907" }],
        configuration: cfgOpenAI,
        framePlan: FramePlan.OpenFreshFrame({ startTurnId: "st-1", frozenInstructions: "sub", seenBoardRev: 0 }),
      },
      ["doc:submit_ref"],
    ).thread;
    expect(sThread.authorizedRefs?.has("doc:seed_1")).toBe(true);
    expect(sThread.authorizedRefs?.has("mem:topics/reading-craft.md")).toBe(true);
    expect(sThread.authorizedRefs?.has("doc:submit_ref")).toBe(true);

    const sFc = applyModelStepResult(
      sThread,
      ModelStepResult.FunctionCalls({
        turnId: "st-1",
        stepEpoch: 1,
        responseId: "sub-resp-0",
        calls: [
          { callId: "call-ask-1", itemId: "fc-ask", name: "ask_parent", rawArguments: { question: "Which?" }, nativeCallItem: { id: "fc-ask" } },
          { callId: "call-sib-2", itemId: "fc-sib", name: "read_web", rawArguments: { url: "https://example.com" }, nativeCallItem: { id: "fc-sib" } },
        ],
        stepItems: [{ id: "fc-ask", type: "function_call" }, { id: "fc-sib", type: "function_call" }],
        response: null,
        usage: makeUsage(50, 10),
      }),
      NOW,
    );
    if (sFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    sThread = sFc.thread;

    const parkedPlan = decideThreadCommand(
      sThread,
      ThreadCommand.Submit({
        commandId: "cmd-fu",
        prompt: "After you finish",
        source: "parent",
        busyPolicy: "queue",
      }),
      NOW,
    );
    if (parkedPlan._tag !== "FollowUpEnqueued") throw new Error("expected FollowUpEnqueued");
    sThread = parkedPlan.thread;

    const suspended = applyToolStepOutcome(
      sThread,
      ToolStepOutcome.Deferred({
        turnId: "st-1",
        stepEpoch: sFc.stepEpoch,
        callId: "call-ask-1",
        reason: SuspendReason.AskingParent({ question: "Which edition?" }),
        deadlineAt: "2026-12-01T00:05:00.000Z",
        completedToolResults: [],
        mintedRefs: ["doc:minted_during_step"],
        newlySeenDocRefs: ["doc:minted_during_step"],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
      }),
      fmtToolOut,
      NOW,
    );
    expect(suspended._tag).toBe("Suspended");
    if (suspended._tag !== "Suspended") throw new Error("expected Suspended");
    sThread = suspended.thread;

    // Lossless Persistence Roundtrip on Suspended multi-call draft!
    const snap = buildInflightSnapshotFromThread(sThread);
    expect(snap?.pendingDeferredCall?.callId).toBe("call-ask-1");
    expect(snap?.pendingDeferredCall?.parkedFollowUps).toHaveLength(1);
    expect(snap?.seenDocRefs).toEqual(["doc:minted_during_step"]);
    const hydratedSuspended = hydrateThreadFromPersistence(
      projectPersistedThreadSnapshot(sThread),
      snap,
    );
    expect(hydratedSuspended).toEqual(sThread);

    // Wrong callId is ignored cleanly
    const wrongCallPlan = decideThreadCommand(
      sThread,
      ThreadCommand.ResolveCall({
        commandId: "cmd-wrong",
        callId: "wrong-call",
        output: { ok: true },
        refs: ["doc:should_not_leak"],
        source: "parent",
      }),
      NOW,
    );
    expect(wrongCallPlan).toMatchObject({ _tag: "Ignored", reason: "mismatched_call_id" });
    expect(sThread.authorizedRefs?.has("doc:should_not_leak")).toBe(false);

    // Cross-actor / cross-source negative matrix on Suspended & Idle/Running!
    // 1) User cannot answer AskingParent via Submit OR ResolveCall, nor submit to Idle/Running subagent!
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.Submit({
          commandId: "cmd-user-spoof-sub",
          prompt: "Spoof parent answer",
          source: "user",
          busyPolicy: "coalesce_or_steer",
          refs: ["doc:spoofed_ref"],
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source" });
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.ResolveCall({
          commandId: "cmd-user-spoof-res",
          callId: "call-ask-1",
          output: { ok: true, answer: "spoof" },
          refs: ["doc:spoofed_ref"],
          source: "user",
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source" });
    expect(
      decideThreadCommand(
        sub,
        ThreadCommand.Submit({
          commandId: "cmd-user-idle-sub",
          prompt: "Spoof initial turn",
          source: "user",
          busyPolicy: "queue",
          refs: ["doc:spoofed_ref"],
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source" });
    expect(sThread.authorizedRefs?.has("doc:spoofed_ref")).toBe(false);

    // 2) Parent source cannot target Root thread (Idle or AskingUser)
    expect(
      decideThreadCommand(
        root,
        ThreadCommand.Submit({
          commandId: "cmd-parent-on-root",
          prompt: "Illegal parent source on root",
          source: "parent",
          busyPolicy: "queue",
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source" });

    // Submit with rollover=true on Suspended does NOT answer AskingParent; it parks as follow-up without granting refs early
    const rolloverParked = decideThreadCommand(
      sThread,
      ThreadCommand.Submit({
        commandId: "cmd-roll-park",
        prompt: "Fresh topic",
        source: "parent",
        busyPolicy: "coalesce_or_steer",
        rollover: true,
        refs: ["doc:should_not_leak_yet"],
      }),
      NOW,
    );
    expect(rolloverParked._tag).toBe("FollowUpEnqueued");
    if (rolloverParked._tag !== "FollowUpEnqueued") throw new Error("expected FollowUpEnqueued");
    expect(rolloverParked.thread.authorizedRefs?.has("doc:should_not_leak_yet")).toBe(false);
    // Aborting or Archiving a Suspended thread with parkedFollowUps disposes parked follow-ups cleanly!
    const abSuspFu = decideThreadCommand(
      rolloverParked.thread,
      ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-ab-susp-fu", mode: "abort_turn" }),
      NOW,
    );
    if (abSuspFu._tag !== "Aborted") throw new Error("expected Aborted");
    expect(abSuspFu.thread.trajectory._tag).toBe("Idle");
    const arSuspFu = decideThreadCommand(
      rolloverParked.thread,
      ThreadCommand.Archive({ commandId: "cmd-ar-susp-fu", exitKind: "cancelled" }),
      NOW,
    );
    if (arSuspFu._tag !== "Archived") throw new Error("expected Archived");
    expect(arSuspFu.thread.trajectory._tag).toBe("Archived");

    // FollowUpEnqueued on a Running subagent MUST NOT leak refs into authorizedRefs prior to StartTurn!
    const subRunningStarted = startDraftViaCommand(
      sub,
      {
        turnId: "tsub-run-fu",
        inputItems: [{ role: "user", content: "Initial sub turn" }],
        configuration: cfgOpenAI,
        framePlan: FramePlan.OpenFreshFrame({ startTurnId: "tsub-run-fu", frozenInstructions: "sub", seenBoardRev: 0 }),
      },
      undefined,
      false,
      "parent",
    );
    const subRunningFu = decideThreadCommand(
      subRunningStarted.thread,
      ThreadCommand.Submit({
        commandId: "cmd-sub-run-fu",
        prompt: "Queued for next turn",
        source: "parent",
        busyPolicy: "queue",
        refs: ["doc:queued_not_active_yet"],
      }),
      NOW,
    );
    expect(subRunningFu._tag).toBe("FollowUpEnqueued");
    if (subRunningFu._tag !== "FollowUpEnqueued") throw new Error("expected FollowUpEnqueued");
    expect(subRunningFu.thread.authorizedRefs?.has("doc:queued_not_active_yet")).toBe(false);

    // Explicit negative 4x5 decideThreadCommand cells:
    // - Idle/Running + ResolveCall (with refs) -> Ignored & thread unchanged (zero refs leak);
    // -Genesis + Rewind -> Ignored("cannot_rewind_genesis");
    // - Suspended + Interrupt(coalesce | preempt_step) -> Ignored;
    // - Archived + all 5 commands -> Ignored("already_archived") & thread === archived!
    for (const nonSusp of [sub, subRunningStarted.thread]) {
      const ignoredRes = decideThreadCommand(
        nonSusp,
        ThreadCommand.ResolveCall({
          commandId: "cmd-res-on-nonsusp",
          callId: "call-none",
          output: { ok: true },
          refs: ["doc:must_never_leak_on_ignored"],
          source: "parent",
        }),
        NOW,
      );
      expect(ignoredRes).toMatchObject({ _tag: "Ignored", thread: nonSusp });
    }
    expect(
      decideThreadCommand(
        root,
        ThreadCommand.Rewind({ commandId: "cmd-rew-genesis", toTurnId: "ghost", resetContextStart: false }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "cannot_rewind_genesis", thread: root });
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.Rewind({ commandId: "cmd-rew-sub-forbidden", toTurnId: "st-1", resetContextStart: false }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source", thread: sThread });
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-susp-coal", mode: "coalesce", text: "x" }),
        NOW,
      )._tag,
    ).toBe("Ignored");
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-susp-preempt", mode: "preempt_step", text: "x" }),
        NOW,
      )._tag,
    ).toBe("Ignored");
    for (const cmdOnArchived of [
      ThreadCommand.Submit({ commandId: "ca-1", prompt: "x", source: "parent", busyPolicy: "queue", refs: ["doc:no"] }),
      ThreadCommand.Interrupt({ actorId: "user", commandId: "ca-2", mode: "abort_turn" }),
      ThreadCommand.ResolveCall({ commandId: "ca-3", callId: "c", output: { ok: true }, refs: ["doc:no"], source: "parent" }),
      ThreadCommand.Rewind({ commandId: "ca-4", toTurnId: "t1", resetContextStart: false }),
      ThreadCommand.Archive({ commandId: "ca-5", exitKind: "completed" }),
    ]) {
      const archIgnored = decideThreadCommand(arSuspFu.thread, cmdOnArchived, NOW);
      expect(archIgnored).toMatchObject({ _tag: "Ignored", reason: "already_archived", thread: arSuspFu.thread });
    }

    // Positive Suspended(AskingUser) resume paths on Root: both Submit(source="user") and ResolveCall(source="user")!
    const rootAskStart = startDraftViaCommand(root, {
      turnId: "t-root-ask-user",
      inputItems: [{ role: "user", content: "Need user confirmation" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-root-ask-user", frozenInstructions: "root", seenBoardRev: 0 }),
    });
    const rootAskFc = applyModelStepResult(
      rootAskStart.thread,
      ModelStepResult.FunctionCalls({
        turnId: "t-root-ask-user",
        stepEpoch: rootAskStart.stepEpoch,
        responseId: "resp-ask-u",
        calls: [{ callId: "call-ask-u", itemId: "fc-ask-u", name: "ask_user", rawArguments: {}, nativeCallItem: { id: "fc-ask-u" } }],
        stepItems: [{ id: "fc-ask-u", type: "function_call" }],
        response: null,
        usage: null,
      }),
      NOW,
    );
    if (rootAskFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    const rootAskSusp = applyToolStepOutcome(
      rootAskFc.thread,
      ToolStepOutcome.Deferred({
        turnId: "t-root-ask-user",
        stepEpoch: rootAskFc.stepEpoch,
        callId: "call-ask-u",
        reason: SuspendReason.AskingUser({ question: "Confirm?" }),
        deadlineAt: null,
        completedToolResults: [],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
      }),
      fmtToolOut,
      NOW,
    );
    if (rootAskSusp._tag !== "Suspended") throw new Error("expected Suspended(AskingUser)");
    const rootSubmitAns = decideThreadCommand(
      rootAskSusp.thread,
      ThreadCommand.Submit({
        commandId: "cmd-root-ans-u",
        prompt: "Confirmed by user",
        source: "user",
        busyPolicy: "coalesce_or_steer",
      }),
      NOW,
    );
    expect(rootSubmitAns._tag).toBe("Resume");
    if (rootSubmitAns._tag === "Resume") {
      expect(rootSubmitAns.output).toEqual({ answer: "Confirmed by user", ok: true });
      expect(rootSubmitAns.apply(fmtToolOut(rootSubmitAns.call, rootSubmitAns.output)).nextStep).toBe("model");
    }
    const rootResolveAns = decideThreadCommand(
      rootAskSusp.thread,
      ThreadCommand.ResolveCall({
        commandId: "cmd-root-res-u",
        callId: "call-ask-u",
        output: { ok: true, confirmed: true },
        source: "user",
      }),
      NOW,
    );
    expect(rootResolveAns._tag).toBe("Resume");

    // Non-rollover Submit(source="parent") answers AskingParent, merges refs, and resumes to "tools" because call-sib-2 is still pending!
    const answerPlan = decideThreadCommand(
      sThread,
      ThreadCommand.Submit({
        commandId: "cmd-ans-submit",
        prompt: "Use 1998 Extended Edition",
        source: "parent",
        busyPolicy: "coalesce_or_steer",
        refs: ["doc:submit_answer_ref"],
      }),
      NOW,
    );
    expect(answerPlan._tag).toBe("Resume");
    if (answerPlan._tag !== "Resume") throw new Error("expected Resume");
    const answered = answerPlan.apply(fmtToolOut(answerPlan.call, answerPlan.output));
    expect(answered.nextStep).toBe("tools");
    expect(answered.thread.authorizedRefs?.has("doc:submit_answer_ref")).toBe(true);
    expect(answered.thread.authorizedRefs?.has("doc:minted_during_step")).toBe(true);

    // Valid ResolveCall(source="parent") merges parent refs monotonically and restores parkedFollowUps
    const resolvePlan = decideThreadCommand(
      sThread,
      ThreadCommand.ResolveCall({
        commandId: "cmd-res-ok",
        callId: "call-ask-1",
        output: { ok: true, answer: "1998" },
        refs: ["doc:parent_granted"],
        source: "parent",
      }),
      NOW,
    );
    if (resolvePlan._tag !== "Resume") throw new Error("expected Resume");
    const resumed = resolvePlan.apply(fmtToolOut(resolvePlan.call, resolvePlan.output));
    expect(resumed.nextStep).toBe("tools");
    sThread = resumed.thread;
    expect(sThread.authorizedRefs?.has("doc:minted_during_step")).toBe(true);
    expect(sThread.authorizedRefs?.has("doc:parent_granted")).toBe(true);
    if (TrajectoryState.$is("Running")(sThread.trajectory)) {
      expect(sThread.trajectory.draft.pendingFollowUps).toHaveLength(1);
    }

    // Complete remaining sibling call OR preempt during AwaitingTools:
    // First test Preempt during AwaitingTools on a branched snapshot of sThread (call-ask-1 already in toolResults, call-sib-2 pending):
    const preemptPlan = decideThreadCommand(
      sThread,
      ThreadCommand.Submit({
        commandId: "cmd-preempt-tools",
        prompt: "Skip read_web and conclude now",
        source: "parent",
        busyPolicy: "preempt",
      }),
      NOW,
    );
    expect(preemptPlan._tag).toBe("Preempt");
    if (preemptPlan._tag !== "Preempt") throw new Error("expected Preempt");
    const preemptedTools = preemptPlan.apply(
      [{ role: "user", content: "<steer_update>Skip read_web and conclude now</steer_update>" }],
      preemptPlan.pendingCalls
        .filter((c) => !preemptPlan.toolResults.some((r) => r.callId === c.callId))
        .map((c) => ({ callId: c.callId, item: fmtToolOut(c, { ok: false, preempted: true }) })),
    );
    if (TrajectoryState.$is("Running")(preemptedTools.thread.trajectory)) {
      const pd = preemptedTools.thread.trajectory.draft;
      expect(pd.phase._tag).toBe("AwaitingModel");
      expect(pd.interactionIndex).toBe(1);
      // Prefix contains 2 stepItems + 1 completed call-ask-1 result + 1 preempted call-sib-2 result + 1 steer item = 5 items (zero duplicate call-ask-1!)
      expect(pd.prefix).toHaveLength(5);
      expect(pd.prefix.filter((it) => it.call_id === "call-ask-1")).toHaveLength(1);
      expect(pd.prefix.filter((it) => it.call_id === "call-sib-2")).toHaveLength(1);
    }

    // Also finish preemptedTools via ModelStepResult.Completed and assert drainFollowUps preserves the parked Gear 4 follow-up!
    const completedWithFollowUps = applyModelStepResult(
      preemptedTools.thread,
      ModelStepResult.Completed({
        turnId: "st-1",
        stepEpoch: preemptedTools.nextStepEpoch,
        status: "completed",
        items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Concluded." }],
        responseId: "sub-resp-final",
        response: null,
        diagnostic: null,
        usage: makeUsage(20, 8),
      }),
      NOW,
    );
    expect(completedWithFollowUps._tag).toBe("FinishedTurn");
    if (completedWithFollowUps._tag === "FinishedTurn") {
      expect(completedWithFollowUps.advancesBase).toBe(true);
      expect(completedWithFollowUps.drainFollowUps.map((f) => f.commandId)).toEqual(["cmd-fu"]);
    }

    // Stale (turnId, stepEpoch) fencing across ALL 5 ingress reducers (sThread is now in AwaitingTools at epoch > 1):
    expect(recordModelResponseId(sThread, "st-1", 1, "late-resp", NOW)).toEqual({
      applied: false,
      thread: sThread,
    });
    expect(recordFirstVisibleText(sThread, "st-1", 1)).toEqual({
      applied: false,
      thread: sThread,
    });
    const staleErr = applyModelStepError(
      sThread,
      new ModelStepError({
        turnId: "st-1",
        stepEpoch: 1,
        responseId: "late-err-resp",
        reducedItems: [],
        diagnostic: { message: "late error" },
        usage: makeUsage(4, 1),
      }),
      NOW,
    );
    expect(staleErr).toEqual(
      expect.objectContaining({
        _tag: "Stale",
        thread: sThread,
        lateUsage: { stepEpoch: 1, usage: makeUsage(4, 1) },
      }),
    );
    const staleTool = applyToolStepOutcome(
      sThread,
      ToolStepOutcome.Completed({
        turnId: "st-1",
        stepEpoch: 1,
        toolResults: [],
        mintedRefs: ["doc:late_minted_should_drop"],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 1, stateCommits: 1 },
        nextLoopState: emptyIdenticalCallLoopState(),
        loopSteerItems: [],
        terminateIncomplete: null,
      }),
      fmtToolOut,
      NOW,
    );
    expect(staleTool._tag).toBe("Stale");
    expect(staleTool.thread).toBe(sThread);
    expect(sThread.authorizedRefs?.has("doc:late_minted_should_drop")).toBe(false);

    const staleOutcome = applyModelStepResult(
      sThread,
      ModelStepResult.Completed({
        turnId: "st-1",
        stepEpoch: 1,
        status: "completed",
        items: [],
        responseId: "stale-resp",
        response: null,
        diagnostic: null,
        usage: makeUsage(12, 3),
      }),
      NOW,
    );
    expect(staleOutcome._tag).toBe("Stale");
    if (staleOutcome._tag === "Stale") {
      expect(staleOutcome.thread).toBe(sThread);
      expect(staleOutcome.lateUsage).toEqual({
        stepEpoch: 1,
        usage: makeUsage(12, 3),
      });
    }

    // Stale.lateUsage MUST ALSO be preserved when thread is already Idle (post-Abort), Coalesced (new turnId), or Archived!
    const abortedSub = decideThreadCommand(
      sThread,
      ThreadCommand.Interrupt({ actorId: "user", commandId: "ab-for-late-u", mode: "abort_turn" }),
      NOW,
    );
    if (abortedSub._tag !== "Aborted") throw new Error("expected Aborted");
    const archivedSub = decideThreadCommand(
      abortedSub.thread,
      ThreadCommand.Archive({ commandId: "ar-for-late-u", exitKind: "cancelled" }),
      NOW,
    );
    if (archivedSub._tag !== "Archived") throw new Error("expected Archived");
    const diffTurnRunning = startDraftViaCommand(
      abortedSub.thread,
      {
        turnId: "st-other-turn",
        inputItems: [{ role: "user", content: "New turn" }],
        configuration: cfgOpenAI,
        framePlan: FramePlan.OpenFreshFrame({ startTurnId: "st-other-turn", frozenInstructions: "sub", seenBoardRev: 0 }),
      },
      undefined,
      false,
      "parent",
    ).thread;
    for (const targetStateThread of [abortedSub.thread, archivedSub.thread, diffTurnRunning, rootAskSusp.thread]) {
      expect(recordModelResponseId(targetStateThread, "st-1", 2, "late-r-id", NOW)).toEqual({
        applied: false,
        thread: targetStateThread,
      });
      expect(recordFirstVisibleText(targetStateThread, "st-1", 2)).toEqual({
        applied: false,
        thread: targetStateThread,
      });
      const lateRes = applyModelStepResult(
        targetStateThread,
        ModelStepResult.Completed({
          turnId: "st-1",
          stepEpoch: 2,
          status: "completed",
          items: [],
          responseId: "late-r",
          response: null,
          diagnostic: null,
          usage: makeUsage(19, 4),
        }),
        NOW,
      );
      expect(lateRes).toEqual({
        _tag: "Stale",
        thread: targetStateThread,
        lateUsage: { stepEpoch: 2, usage: makeUsage(19, 4) },
      });
      const lateErr = applyModelStepError(
        targetStateThread,
        new ModelStepError({
          turnId: "st-1",
          stepEpoch: 3,
          responseId: "late-e",
          reducedItems: [],
          diagnostic: { message: "late" },
          usage: makeUsage(8, 2),
        }),
        NOW,
      );
      expect(lateErr).toEqual({
        _tag: "Stale",
        thread: targetStateThread,
        lateUsage: { stepEpoch: 3, usage: makeUsage(8, 2) },
      });
    }

    // Root AskingUser rejects parent source & AwaitingApproval / AwaitingThreads enforce exact source capability!
    const askUserRoot = startDraftViaCommand(makeRootThread({ mountApprovalGate: true }), {
      turnId: "au-1",
      inputItems: [{ role: "user", content: "Ask me or approve" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "au-1", frozenInstructions: "sys", seenBoardRev: 0 }),
    }).thread;
    const auFc = applyModelStepResult(
      askUserRoot,
      ModelStepResult.FunctionCalls({
        turnId: "au-1",
        stepEpoch: 1,
        responseId: "au-resp-0",
        calls: [{ callId: "call-au", itemId: "fc-au", name: "ask_user", rawArguments: {}, nativeCallItem: { id: "fc-au" } }],
        stepItems: [{ id: "fc-au", type: "function_call" }],
        response: null,
        usage: null,
      }),
      NOW,
    );
    if (auFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    const auSusp = applyToolStepOutcome(
      auFc.thread,
      ToolStepOutcome.Deferred({
        turnId: "au-1",
        stepEpoch: auFc.stepEpoch,
        callId: "call-au",
        reason: SuspendReason.AskingUser({ question: "Proceed?" }),
        deadlineAt: null,
        completedToolResults: [],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
      }),
      fmtToolOut,
      NOW,
    );
    if (auSusp._tag !== "Suspended") throw new Error("expected Suspended");
    expect(
      decideThreadCommand(
        auSusp.thread,
        ThreadCommand.ResolveCall({
          commandId: "cmd-parent-spoof-user",
          callId: "call-au",
          output: { ok: true },
          source: "parent",
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source" });

    // Positive AwaitingApproval lifecycle + negative user/parent bypass rejection!
    const apSusp = applyToolStepOutcome(
      auFc.thread,
      ToolStepOutcome.Deferred({
        turnId: "au-1",
        stepEpoch: auFc.stepEpoch,
        callId: "call-au",
        reason: SuspendReason.AwaitingApproval({ ticketId: "tkt-42", actionSummary: "calendar write" }),
        deadlineAt: null,
        completedToolResults: [],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
      }),
      fmtToolOut,
      NOW,
    );
    if (apSusp._tag !== "Suspended") throw new Error("expected Suspended");
    expect(
      decideThreadCommand(
        apSusp.thread,
        ThreadCommand.ResolveCall({
          commandId: "cmd-user-bypass-approval",
          callId: "call-au",
          output: { approved: true },
          source: "user",
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source" });
    // Non-rollover Submit on AwaitingApproval MUST enqueue follow-up (never resume approval gate!)
    expect(
      decideThreadCommand(
        apSusp.thread,
        ThreadCommand.Submit({
          commandId: "cmd-sub-during-approval",
          prompt: "Also check tomorrow",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
        NOW,
      )._tag,
    ).toBe("FollowUpEnqueued");
    const apResolved = decideThreadCommand(
      apSusp.thread,
      ThreadCommand.ResolveCall({
        commandId: "cmd-approval-ok",
        callId: "call-au",
        output: { ok: true, approved: true },
        source: "approval",
      }),
      NOW,
    );
    expect(apResolved._tag).toBe("Resume");
    if (apResolved._tag !== "Resume") throw new Error("expected Resume");
    const apApplied = apResolved.apply(fmtToolOut(apResolved.call, apResolved.output));
    expect(apApplied.nextStep).toBe("model");
    expect(apApplied.cancelledWatchEpoch).toBeNull();
    if (TrajectoryState.$is("Running")(apApplied.thread.trajectory)) {
      expect(apApplied.thread.trajectory.draft.phase._tag).toBe("AwaitingModel");
      expect(apApplied.thread.trajectory.draft.prefix).toContainEqual({
        type: "function_call_output",
        call_id: "call-au",
        output: { ok: true, approved: true },
      });
    }

    // Root thread AwaitingThreads watchEpoch allocation + user/parent ResolveCall spoofing rejection + Archive cancellation
    const watchRoot = startDraftViaCommand(makeRootThread({ mountSubagentControl: true }), {
      turnId: "wt-1",
      inputItems: [{ role: "user", content: "Wait for subagents" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "wt-1", frozenInstructions: "sys", seenBoardRev: 0 }),
    }).thread;
    const wFc = applyModelStepResult(
      watchRoot,
      ModelStepResult.FunctionCalls({
        turnId: "wt-1",
        stepEpoch: 1,
        responseId: "w-resp-0",
        calls: [{ callId: "call-await", itemId: "fc-await", name: "await_threads", rawArguments: {}, nativeCallItem: { id: "fc-await" } }],
        stepItems: [{ id: "fc-await", type: "function_call" }],
        response: null,
        usage: null,
      }),
      NOW,
    );
    if (wFc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    const wSusp = applyToolStepOutcome(
      wFc.thread,
      ToolStepOutcome.Deferred({
        turnId: "wt-1",
        stepEpoch: wFc.stepEpoch,
        callId: "call-await",
        reason: SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-1"] }) }),
        deadlineAt: null,
        completedToolResults: [],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
      }),
      fmtToolOut,
      NOW,
    );
    if (wSusp._tag !== "Suspended") throw new Error("expected Suspended");
    expect(wSusp.gate.watchEpoch).toBe(1);
    expect(
      decideThreadCommand(
        wSusp.thread,
        ThreadCommand.ResolveCall({
          commandId: "cmd-spoof-watch-user",
          callId: "call-await",
          output: { ok: true },
          source: "user",
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Ignored", reason: "unauthorized_source" });
    expect(
      decideThreadCommand(
        wSusp.thread,
        ThreadCommand.Submit({
          commandId: "cmd-sub-during-watch",
          prompt: "Queue until watch finishes",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
        NOW,
      )._tag,
    ).toBe("FollowUpEnqueued");
    expect(applyWatchStepResolved(wSusp.thread, 999, "call-await", fmtToolOut, { ok: true }, NOW).applied).toBe(false);
    // Positive applyWatchStepResolved transition: matching (watchEpoch=1, callId="call-await") resumes to Running, bumps nextWatchEpoch, and fences duplicate watchEpoch=1!
    const watchResolvedOk = applyWatchStepResolved(
      wSusp.thread,
      1,
      "call-await",
      fmtToolOut,
      { ok: true, settled: ["sub-a"] },
      NOW,
    );
    expect(watchResolvedOk.applied).toBe(true);
    expect(watchResolvedOk.nextStep).toBe("model");
    expect(watchResolvedOk.thread.trajectory._tag).toBe("Running");
    expect(watchResolvedOk.thread.nextWatchEpoch).toBe(wSusp.thread.nextWatchEpoch + 1);
    expect(
      applyWatchStepResolved(watchResolvedOk.thread, 1, "call-await", fmtToolOut, { ok: true }, NOW),
    ).toMatchObject({ applied: false, thread: watchResolvedOk.thread });

    const archived = decideThreadCommand(
      wSusp.thread,
      ThreadCommand.Archive({ commandId: "cmd-arch", exitKind: "cancelled" }),
      NOW,
    );
    expect(archived._tag).toBe("Archived");
    if (archived._tag === "Archived") {
      expect(archived.cancelledWatchEpoch).toBe(1);
      expect(archived.cancelledRecord?.status).toBe("cancelled");
      expect(archived.thread.nextWatchEpoch).toBeGreaterThan(wSusp.thread.nextWatchEpoch);
      // Late auto-title MUST NOT mutate an Archived thread, while explicit user rename still works!
      expect(tryApplyAutoTitle(archived.thread, "Late Auto On Archived", "2026-12-01T00:01:00.000Z")).toEqual({
        applied: false,
        thread: archived.thread,
      });
      expect(applyUserTitle(archived.thread, "Archived Manual Name", "2026-12-01T00:01:00.000Z").applied).toBe(true);
    }

    const autoTitled = tryApplyAutoTitle(makeRootThread(), "Auto Title", NOW);
    expect(autoTitled.applied).toBe(true);
    const userTitled = applyUserTitle(autoTitled.thread, "Manual Title", NOW);
    expect(userTitled.applied).toBe(true);
    expect(tryApplyAutoTitle(userTitled.thread, "Late Auto Title", NOW).applied).toBe(false);
    expect(projectThreadSummary(userTitled.thread).title).toBe("Manual Title");
    expect(projectThreadSummary(userTitled.thread).titleSource).toBe("user");
  });

  it("owns remote adapter.cancelStep(responseId) on BOTH Fiber.interrupt and explicit Scope.close(stepScope), preserves Cause.Die on programming bugs, and supports HTTP 400 foreground fallback", async () => {
    // 1) Fiber.interrupt after Created(responseId)
    const cancelledIds: string[] = [];
    const settlements: ModelStepInterruptedSettlement[] = [];
    const acquiredIds: string[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const createdReady = yield* Deferred.make<void>();
        const raceAdapter = makeSyntheticAdapter({
          openStep: () =>
            Stream.concat(
              Stream.make(
                ProviderFrame.Created({
                  responseId: "resp-race-1",
                  status: "in_progress",
                  sequenceNumber: 1,
                }),
              ),
              Stream.fromEffect(
                Effect.gen(function* () {
                  yield* Deferred.succeed(createdReady, undefined);
                  return yield* Effect.never;
                }),
              ),
            ),
          cancelStep: ({ responseId }) => {
            cancelledIds.push(responseId);
            return Effect.succeed({
              status: "cancelled" as const,
              usage: makeUsage(80, 5),
              response: { cancelledRemotely: true },
            });
          },
        });

        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-race",
              stepEpoch: 7,
              interactionIndex: 0,
              mode: "open",
              adapter: raceAdapter,
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onResponseIdAcquired: (snap) =>
                Effect.sync(() => {
                  acquiredIds.push(snap.responseId);
                }),
              onInterruptedSettlement: (settlement) =>
                Effect.sync(() => {
                  settlements.push(settlement);
                }),
            }),
          ),
        );
        yield* Deferred.await(createdReady);
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(acquiredIds).toEqual(["resp-race-1"]);
    expect(cancelledIds).toEqual(["resp-race-1"]);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({
      turnId: "t-race",
      stepEpoch: 7,
      responseId: "resp-race-1",
      status: "cancelled",
      usage: makeUsage(80, 5),
    });

    // 2) CRITICAL LIFO REGRESSION TEST: Explicit `Scope.close(stepScope, Exit.void)` (how AgentCell cancels steps!)
    const scopeCloseCancelled: string[] = [];
    const scopeCloseSettlements: ModelStepInterruptedSettlement[] = [];
    const scopeCloseExit = await Effect.runPromise(
      Effect.gen(function* () {
        const createdReady = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const scopeAdapter = makeSyntheticAdapter({
          openStep: () =>
            Stream.concat(
              Stream.make(
                ProviderFrame.Created({
                  responseId: "resp-scope-close-1",
                  status: "in_progress",
                  sequenceNumber: 2,
                }),
              ),
              Stream.fromEffect(
                Effect.gen(function* () {
                  yield* Deferred.succeed(createdReady, undefined);
                  return yield* Effect.never;
                }),
              ),
            ),
          cancelStep: ({ responseId }) => {
            scopeCloseCancelled.push(responseId);
            return Effect.succeed({
              status: "cancelled" as const,
              usage: makeUsage(40, 2),
            });
          },
        });

        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-scope-close",
              stepEpoch: 9,
              interactionIndex: 0,
              mode: "open",
              adapter: scopeAdapter,
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onInterruptedSettlement: (s) =>
                Effect.sync(() => {
                  scopeCloseSettlements.push(s);
                }),
            }),
          ),
        );
        yield* Deferred.await(createdReady);
        yield* Scope.close(stepScope, Exit.void);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(Exit.isFailure(scopeCloseExit) && Cause.hasInterruptsOnly(scopeCloseExit.cause)).toBe(true);
    expect(scopeCloseCancelled).toEqual(["resp-scope-close-1"]);
    expect(scopeCloseSettlements).toHaveLength(1);

    // 3) Negative race: interrupted BEFORE Created arrives -> cancelStep MUST NOT be called!
    const cancelledBeforeId: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const preIdReady = yield* Deferred.make<void>();
        const preIdAdapter = makeSyntheticAdapter({
          openStep: () =>
            Stream.fromEffect(
              Effect.gen(function* () {
                yield* Deferred.succeed(preIdReady, undefined);
                return yield* Effect.never;
              }),
            ),
          cancelStep: ({ responseId }) => {
            cancelledBeforeId.push(responseId);
            return Effect.succeed({ status: "cancelled" as const });
          },
        });
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-preid",
              stepEpoch: 8,
              interactionIndex: 0,
              mode: "open",
              adapter: preIdAdapter,
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
            }),
          ),
        );
        yield* Deferred.await(preIdReady);
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(cancelledBeforeId).toEqual([]);

    // 4) 4-Channel Discipline: bare JS TypeError / ReferenceError stays on Cause.Die (never laundered into ModelStepError),
    // while Node fetch TypeError("fetch failed", { cause }) maps cleanly to Fail(ModelStepError)!
    let dieSettlementCalls = 0;
    let dieCancelCalls = 0;
    const dieExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-die",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.concat(
                Stream.make(ProviderFrame.Created({ responseId: "resp-die", status: "in_progress" })),
                Stream.fromEffect(
                  Effect.try({
                    try: () => (null as unknown as { brokenProp: ProviderFrame }).brokenProp,
                    catch: (e) => e,
                  }),
                ),
              ),
            cancelStep: () => {
              dieCancelCalls += 1;
              return Effect.succeed({ status: "cancelled" as const });
            },
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
          onInterruptedSettlement: () =>
            Effect.sync(() => {
              dieSettlementCalls += 1;
            }),
        }),
      ),
    );
    expect(Exit.isFailure(dieExit) && dieExit.cause.reasons.some(Cause.isDieReason)).toBe(true);
    expect(dieCancelCalls).toBe(0);
    expect(dieSettlementCalls).toBe(0);
    expect(() => applyModelStepExit(makeRootThread(), dieExit, NOW)).toThrow(TypeError);

    // Synchronous throw directly inside adapter.openStep(req) MUST ALSO escalate to Cause.Die!
    const syncOpenDieExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-sync-open-die",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () => {
              throw new TypeError("sync_open_defect");
            },
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(syncOpenDieExit) && syncOpenDieExit.cause.reasons.some(Cause.isDieReason)).toBe(true);

    // Verify applyModelStepExit across Succeed, Fail(ModelStepError), and Interrupt channels directly:
    const exitDraft = startDraftViaCommand(makeRootThread(), {
      turnId: "t-exit-4ch",
      inputItems: [{ role: "user", content: "4ch" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-exit-4ch", frozenInstructions: "sys", seenBoardRev: 0 }),
    });
    const succeedExitApplied = applyModelStepExit(
      exitDraft.thread,
      Exit.succeed(
        ModelStepResult.Completed({
          turnId: "t-exit-4ch",
          stepEpoch: exitDraft.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Done" }],
          responseId: "resp-4ch",
          response: null,
          diagnostic: null,
          usage: makeUsage(22, 8),
        }),
      ),
      NOW,
    );
    expect(succeedExitApplied._tag).toBe("FinishedTurn");
    if (succeedExitApplied._tag === "FinishedTurn") {
      expect(succeedExitApplied.bookedUsage).toEqual({ stepEpoch: exitDraft.stepEpoch, usage: makeUsage(22, 8) });
    }
    const failExitApplied = applyModelStepExit(
      exitDraft.thread,
      Exit.fail(
        new ModelStepError({
          turnId: "t-exit-4ch",
          stepEpoch: exitDraft.stepEpoch,
          responseId: "resp-4ch-err",
          reducedItems: [{ id: "r-partial" }],
          diagnostic: { code: "upstream_503", message: "Unavailable" },
          usage: makeUsage(15, 1),
        }),
      ),
      NOW,
    );
    expect(failExitApplied._tag).toBe("FinishedTurn");
    if (failExitApplied._tag === "FinishedTurn") {
      expect(failExitApplied.committedRecord.status).toBe("failed");
      expect(failExitApplied.committedRecord.error).toMatchObject({ code: "upstream_503", message: "Unavailable" });
      expect(failExitApplied.bookedUsage).toEqual({ stepEpoch: exitDraft.stepEpoch, usage: makeUsage(15, 1) });
    }
    const interruptExit = await Effect.runPromiseExit(Effect.interrupt);
    const interruptExitApplied = applyModelStepExit(exitDraft.thread, interruptExit, NOW);
    expect(interruptExitApplied._tag).toBe("Stale");
    expect(interruptExitApplied.thread).toBe(exitDraft.thread);

    const fetchErrExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-fetch-err",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.fail(new TypeError("fetch failed", { cause: new Error("ECONNRESET") })),
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(fetchErrExit)).toBe(true);
    if (Exit.isFailure(fetchErrExit)) {
      const failReason = fetchErrExit.cause.reasons.find(Cause.isFailReason);
      expect(failReason?.error).toBeInstanceOf(ModelStepError);
      expect(failReason?.error).toMatchObject({
        turnId: "t-fetch-err",
        stepEpoch: 1,
        responseId: null,
        reducedItems: [],
        usage: null,
      });
    }

    // 5) In-step HTTP 400 unsupported-background foreground fallback
    const seenBackgroundFlags: boolean[] = [];
    const deltas: TurnStreamDeltaPayload[] = [];
    let firstVisibleCount = 0;
    const fallbackAdapter = makeSyntheticAdapter({
      isUnsupportedBackgroundError: (err) => err instanceof Error && err.message === "http_400_no_bg",
      openStep: ({ background }) => {
        seenBackgroundFlags.push(background);
        if (background) return Stream.fail(new Error("http_400_no_bg"));
        return Stream.make(
          ProviderFrame.Created({ responseId: "resp-fg-1", status: "in_progress" }),
          ProviderFrame.TextDelta({
            responseId: "resp-fg-1",
            itemId: "msg-1",
            phase: "final_answer",
            delta: "Hello ",
          }),
          ProviderFrame.TextDelta({
            responseId: "resp-fg-1",
            itemId: "msg-1",
            phase: "final_answer",
            delta: "foreground!",
          }),
          ProviderFrame.StepCompleted({
            responseId: "resp-fg-1",
            status: "completed",
            items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Hello foreground!" }],
          }),
        );
      },
    });

    const fgOutcome = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-fg",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: fallbackAdapter,
          background: true,
          supportsForegroundFallback: true,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Test fallback" }],
          prefix: [],
          resumeCursors: null,
          onFirstVisibleText: () =>
            Effect.sync(() => {
              firstVisibleCount += 1;
            }),
          onDelta: (d) =>
            Effect.sync(() => {
              deltas.push(d);
            }),
        }),
      ),
    );
    expect(seenBackgroundFlags).toEqual([true, false]);
    expect(firstVisibleCount).toBe(1);
    expect(deltas).toHaveLength(2);
    expect(fgOutcome._tag).toBe("Completed");
    if (fgOutcome._tag === "Completed") {
      expect(fgOutcome.fellBackToForeground).toBe(true);
      const started = startDraftViaCommand(makeRootThread(), {
        turnId: "t-fg",
        inputItems: [{ role: "user", content: "Test fallback" }],
        configuration: cfgOpenAI,
        framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-fg", frozenInstructions: "sys", seenBoardRev: 0 }),
      });
      const applied = applyModelStepResult(started.thread, fgOutcome, NOW);
      expect(applied._tag).toBe("FinishedTurn");
      if (applied._tag === "FinishedTurn") {
        expect(applied.committedRecord.configuration.background).toBe(false);
      }
    }

    // 6) Disconnected + trailing Stream.fail (real runtime-openai / runtime-gemini pull N+1 behavior)
    //    -> halts at Disconnected, preserves resumeCursors, and resumes cleanly via mode: "resume" into FunctionCalls!
    let seenResumeArgs: Record<string, unknown> | null = null;
    let cancelAfterTerminalCalls = 0;
    const disconnectResumeAdapter = makeSyntheticAdapter({
      openStep: () =>
        Stream.concat(
          Stream.make(
            ProviderFrame.Created({
              responseId: "resp-disc-1",
              status: "in_progress",
              sequenceNumber: 10,
              providerEventId: "ev-10",
              providerState: { phase: "mid" },
            }),
            ProviderFrame.Disconnected({
              responseId: "resp-disc-1",
              sequenceNumber: 14,
              providerEventId: "ev-14",
              providerState: { phase: "cut" },
              reducedItems: [{ type: "reasoning", id: "r-1" }],
              diagnostic: { code: "socket_eof" },
              usage: makeUsage(30, 4),
            }),
          ),
          Stream.fail(new Error("trailing_pull_error_after_disconnected")),
        ),
      resumeStep: (req) => {
        seenResumeArgs = {
          responseId: req.responseId,
          sequenceNumber: req.sequenceNumber ?? null,
          providerEventId: req.providerEventId ?? null,
          providerState: req.providerState ?? null,
        };
        return Stream.make(
          ProviderFrame.FunctionCalls({
            responseId: req.responseId,
            calls: [
              {
                callId: "call-resumed-1",
                itemId: "fc-resumed-1",
                name: "read_web",
                rawArguments: { url: "https://example.com" },
                nativeCallItem: { id: "fc-resumed-1" },
              },
            ],
            stepItems: [{ id: "fc-resumed-1", type: "function_call" }],
            usage: makeUsage(50, 12),
          }),
        );
      },
      cancelStep: () => {
        cancelAfterTerminalCalls += 1;
        return Effect.succeed({ status: "cancelled" as const });
      },
    });

    const discResult = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-disc",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: disconnectResumeAdapter,
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Stream cut" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(discResult).toMatchObject({
      _tag: "Disconnected",
      canResume: true,
      responseId: "resp-disc-1",
      lastSequenceNumber: 14,
      providerEventId: "ev-14",
      providerState: { phase: "cut" },
    });

    const discStarted = startDraftViaCommand(makeRootThread(), {
      turnId: "t-disc",
      inputItems: [{ role: "user", content: "Stream cut" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-disc", frozenInstructions: "sys", seenBoardRev: 0 }),
    });
    const contApplied = applyModelStepResult(discStarted.thread, discResult, NOW);
    expect(contApplied._tag).toBe("ContinueModel");
    if (contApplied._tag !== "ContinueModel") throw new Error("expected ContinueModel");
    expect(contApplied.mode).toBe("resume");
    expect(contApplied.resumeCursors).toEqual({
      responseId: "resp-disc-1",
      sequenceNumber: 14,
      providerEventId: "ev-14",
      providerState: { phase: "cut" },
    });

    const resumedFc = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-disc",
          stepEpoch: contApplied.stepEpoch,
          interactionIndex: 0,
          mode: "resume",
          adapter: disconnectResumeAdapter,
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Stream cut" }],
          prefix: [],
          resumeCursors: contApplied.resumeCursors,
        }),
      ),
    );
    expect(seenResumeArgs).toEqual({
      responseId: "resp-disc-1",
      sequenceNumber: 14,
      providerEventId: "ev-14",
      providerState: { phase: "cut" },
    });
    expect(resumedFc._tag).toBe("FunctionCalls");
    expect(cancelAfterTerminalCalls).toBe(0);

    // 7) ProviderFrame.Failed, StepCompleted(incomplete), empty stream without terminal, and cancelStep returning "completed"
    const failedFrameExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-frame-fail",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.make(
                ProviderFrame.Created({ responseId: "resp-f", status: "in_progress" }),
                ProviderFrame.Failed({
                  responseId: "resp-f",
                  error: new Error("429"),
                  reducedItems: [{ id: "partial-1" }],
                  diagnostic: { code: "rate_limit", message: "429" },
                  usage: makeUsage(15, 2),
                }),
              ),
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(failedFrameExit)).toBe(true);
    if (Exit.isFailure(failedFrameExit)) {
      const failReason = failedFrameExit.cause.reasons.find(Cause.isFailReason);
      expect(failReason?.error).toBeInstanceOf(ModelStepError);
      expect(failReason?.error).toMatchObject({
        turnId: "t-frame-fail",
        stepEpoch: 1,
        responseId: "resp-f",
        reducedItems: [{ id: "partial-1" }],
        diagnostic: { code: "rate_limit", message: "429" },
        usage: makeUsage(15, 2),
      });
    }

    const incompleteStep = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-inc-step",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.make(
                ProviderFrame.StepCompleted({
                  responseId: "resp-inc",
                  status: "incomplete",
                  items: [{ type: "message", role: "assistant", content: "Cut off" }],
                }),
              ),
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(incompleteStep).toMatchObject({ _tag: "Completed", status: "incomplete" });
    const incStepDraft = startDraftViaCommand(makeRootThread(), {
      turnId: "t-inc-step",
      inputItems: [{ role: "user", content: "Hi" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-inc-step", frozenInstructions: "sys", seenBoardRev: 0 }),
    });
    const incStepApplied = applyModelStepResult(incStepDraft.thread, incompleteStep, NOW);
    expect(incStepApplied._tag).toBe("FinishedTurn");
    if (incStepApplied._tag === "FinishedTurn") {
      expect(incStepApplied.committedRecord.status).toBe("incomplete");
      expect(incStepApplied.advancesBase).toBe(false);
    }

    const unresumableDiscApplied = applyModelStepResult(
      incStepDraft.thread,
      ModelStepResult.Disconnected({
        turnId: "t-inc-step",
        stepEpoch: incStepDraft.stepEpoch,
        canResume: false,
        responseId: null,
        lastSequenceNumber: null,
        providerEventId: null,
        providerState: null,
        reducedItems: [{ id: "cut-0" }],
        diagnostic: { code: "eof_before_id" },
        usage: makeUsage(7, 0),
      }),
      NOW,
    );
    expect(unresumableDiscApplied._tag).toBe("FinishedTurn");
    if (unresumableDiscApplied._tag === "FinishedTurn") {
      expect(unresumableDiscApplied.committedRecord.status).toBe("failed");
      expect(unresumableDiscApplied.advancesBase).toBe(false);
      expect(unresumableDiscApplied.bookedUsage).toEqual({
        stepEpoch: incStepDraft.stepEpoch,
        usage: makeUsage(7, 0),
      });
    }

    const emptyStreamExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-empty",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({ openStep: () => Stream.empty }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(emptyStreamExit)).toBe(true);
    if (Exit.isFailure(emptyStreamExit)) {
      const failReason = emptyStreamExit.cause.reasons.find(Cause.isFailReason);
      expect(failReason?.error).toBeInstanceOf(ModelStepError);
      expect(failReason?.error).toMatchObject({
        turnId: "t-empty",
        stepEpoch: 1,
        responseId: null,
        reducedItems: [],
        diagnostic: { code: "stream_ended_without_terminal" },
      });
    }

    const completedOnCancelSettlements: ModelStepInterruptedSettlement[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-cancel-won",
              stepEpoch: 3,
              interactionIndex: 0,
              mode: "open",
              adapter: makeSyntheticAdapter({
                openStep: () =>
                  Stream.concat(
                    Stream.make(ProviderFrame.Created({ responseId: "resp-won", status: "in_progress" })),
                    Stream.fromEffect(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))),
                  ),
                cancelStep: () =>
                  Effect.succeed({
                    status: "completed" as const,
                    items: [{ type: "message", role: "assistant", content: "Server beat cancel" }],
                    usage: makeUsage(17, 5),
                  }),
              }),
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onInterruptedSettlement: (s) =>
                Effect.sync(() => {
                  completedOnCancelSettlements.push(s);
                }),
            }),
          ),
        );
        yield* Deferred.await(ready);
        yield* Scope.close(stepScope, Exit.void);
        yield* Fiber.await(fiber);
      }),
    );
    expect(completedOnCancelSettlements[0]).toMatchObject({
      status: "completed",
      items: [{ type: "message", role: "assistant", content: "Server beat cancel" }],
      usage: makeUsage(17, 5),
    });

    // 8) Same-step multiple usage frames (latest usage wins) + onResponseIdAcquired -> immediate Scope.close(stepScope, Exit.void) deterministic cancellation + mode="resume" pre-frame cancellation!
    const multiUsageRes = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-multi-usage",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.make(
                ProviderFrame.Created({
                  responseId: "resp-mu",
                  status: "in_progress",
                  usage: makeUsage(10, 0),
                }),
                ProviderFrame.TextDelta({
                  responseId: "resp-mu",
                  itemId: "m-1",
                  phase: "final_answer",
                  delta: "Hi",
                  usage: makeUsage(25, 5),
                }),
                ProviderFrame.StepCompleted({
                  responseId: "resp-mu",
                  status: "completed",
                  items: [{ type: "message", role: "assistant", content: "Hi" }],
                  usage: makeUsage(40, 12),
                }),
              ),
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(multiUsageRes.usage).toEqual(makeUsage(40, 12));

    let concurrentCancelCalls = 0;
    let concurrentAcquired = false;
    await Effect.runPromise(
      Effect.gen(function* () {
        const acquiredSignal = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-concurrent-race",
              stepEpoch: 4,
              interactionIndex: 0,
              mode: "open",
              adapter: makeSyntheticAdapter({
                openStep: () =>
                  Stream.concat(
                    Stream.make(ProviderFrame.Created({ responseId: "resp-concurrent", status: "in_progress" })),
                    Stream.fromEffect(Effect.never),
                  ),
                cancelStep: () => {
                  concurrentCancelCalls += 1;
                  return Effect.succeed({ status: "cancelled" as const });
                },
              }),
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onResponseIdAcquired: () =>
                Effect.sync(() => {
                  concurrentAcquired = true;
                }).pipe(
                  Effect.andThen(Deferred.succeed(acquiredSignal, undefined)),
                  // Park inside onResponseIdAcquired so Scope.close lands MID-callback, proving responseId was latched BEFORE yielding callback!
                  Effect.andThen(Effect.never),
                ),
            }),
          ),
        );
        yield* Deferred.await(acquiredSignal);
        yield* Scope.close(stepScope, Exit.void);
        yield* Fiber.await(fiber);
      }),
    );
    expect(concurrentAcquired).toBe(true);
    expect(concurrentCancelCalls).toBe(1);

    // Interrupting / closing Scope during mode="resume" BEFORE any frame arrives from resumeStep MUST still cancel resumeCursors.responseId!
    const cancelledResumeIds: string[] = [];
    const resumeInterruptSettlements: ModelStepInterruptedSettlement[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const resumeReady = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-resume-cancel",
              stepEpoch: 5,
              interactionIndex: 0,
              mode: "resume",
              adapter: makeSyntheticAdapter({
                resumeStep: () =>
                  Stream.fromEffect(Deferred.succeed(resumeReady, undefined).pipe(Effect.andThen(Effect.never))),
                cancelStep: (req) => {
                  cancelledResumeIds.push(req.responseId);
                  return Effect.succeed({ status: "cancelled" as const });
                },
              }),
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Resume me" }],
              prefix: [],
              resumeCursors: {
                responseId: "resp-seeded-from-cursors",
                sequenceNumber: 7,
                providerEventId: "ev-7",
                providerState: { phase: "resuming" },
              },
              onInterruptedSettlement: (s) =>
                Effect.sync(() => {
                  resumeInterruptSettlements.push(s);
                }),
            }),
          ),
        );
        yield* Deferred.await(resumeReady);
        yield* Scope.close(stepScope, Exit.void);
        yield* Fiber.await(fiber);
      }),
    );
    expect(cancelledResumeIds).toEqual(["resp-seeded-from-cursors"]);
    expect(resumeInterruptSettlements[0]?.responseId).toBe("resp-seeded-from-cursors");

    // supportsForegroundFallback: false MUST reject unsupported-background HTTP 400 without falling back!
    const seenNoFallbackFlags: boolean[] = [];
    const noFallbackExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-no-fb",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            isUnsupportedBackgroundError: (err) => err instanceof Error && err.message === "http_400_no_bg",
            openStep: ({ background }) => {
              seenNoFallbackFlags.push(background);
              return Stream.fail(new Error("http_400_no_bg"));
            },
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "No fallback" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(seenNoFallbackFlags).toEqual([true]);
    expect(Exit.isFailure(noFallbackExit) && noFallbackExit.cause.reasons.some(Cause.isFailReason)).toBe(true);

    // Post-Created(responseId) continuation stream failure MUST NOT retry openStep (neither internal fallback nor transient schedule when responseId !== null)!
    let postIdOpenAttempts = 0;
    const postIdSchedule = makeTransientRetrySchedule<ModelStepError>({
      baseDelayMs: 1,
      maxRetries: 3,
      jitter: false,
      shouldRetry: (err) => err.responseId === null,
    });
    const postIdFailExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-post-id-fail",
          stepEpoch: 1,
          interactionIndex: 1,
          mode: "open",
          adapter: makeSyntheticAdapter({
            isUnsupportedBackgroundError: () => true,
            openStep: () => {
              postIdOpenAttempts += 1;
              return Stream.concat(
                Stream.make(ProviderFrame.Created({ responseId: "resp-post-id", status: "in_progress" })),
                Stream.fail(new Error("ECONNRESET_AFTER_CREATED")),
              );
            },
          }),
          background: true,
          supportsForegroundFallback: true,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Continuation" }],
          prefix: [],
          resumeCursors: null,
        }),
      ).pipe(Effect.retry(postIdSchedule)),
    );
    expect(postIdOpenAttempts).toBe(1);
    expect(Exit.isFailure(postIdFailExit) && postIdFailExit.cause.reasons.some(Cause.isFailReason)).toBe(true);

    // Interrupting / closing Scope after foreground fallback (effectiveBackground === false) aborts local stream cleanly without remote cancelStep!
    let fgCancelCalls = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const fgReady = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-fg-cancel",
              stepEpoch: 6,
              interactionIndex: 0,
              mode: "open",
              adapter: makeSyntheticAdapter({
                isUnsupportedBackgroundError: (err) => err instanceof Error && err.message === "http_400_no_bg",
                openStep: ({ background }) =>
                  background
                    ? Stream.fail(new Error("http_400_no_bg"))
                    : Stream.concat(
                        Stream.make(ProviderFrame.Created({ responseId: "resp-fg-live", status: "in_progress" })),
                        Stream.fromEffect(Deferred.succeed(fgReady, undefined).pipe(Effect.andThen(Effect.never))),
                      ),
                cancelStep: () => {
                  fgCancelCalls += 1;
                  return Effect.succeed({ status: "cancelled" as const });
                },
              }),
              background: true,
              supportsForegroundFallback: true,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Fg interrupt" }],
              prefix: [],
              resumeCursors: null,
            }),
          ),
        );
        yield* Deferred.await(fgReady);
        yield* Scope.close(stepScope, Exit.void);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
    );
    expect(fgCancelCalls).toBe(0);
  });

  it("trips identicalCallStreak >= 3 warning & >= 4 incomplete termination, preserves Cause.Die on ToolPack JS defects, and computes TestClock Deferred deadline in runToolBatchStep", async () => {
    const echoPack = {
      name: "echo",
      definitions: [
        defineTool({
          name: "read_web",
          capability: "public_web",
          mutability: "read_only",
          description: "Read web URL.",
          parameters: Schema.Struct({ url: Schema.String }),
        }),
        defineTool({
          name: "ask_parent",
          capability: "suspend_gate",
          mutability: "state_mutating",
          description: "Ask parent.",
          parameters: Schema.Struct({ question: Schema.String }),
        }),
      ],
      async execute(name: string, args: JsonObject) {
        if (String(args.url ?? "") === "https://bug.invalid") {
          throw new ReferenceError("unmasked_tool_bug");
        }
        if (name === "ask_parent") {
          return ToolOutcome.Deferred({
            reason: SuspendReason.AskingParent({ question: String(args.question) }),
            deadlineMs: 60_000,
          });
        }
        return ToolOutcome.Immediate({
          output: { ok: true, ref: "doc:deadbeef", url: String(args.url ?? "") },
          mintedRefs: ["doc:deadbeef" as EntityRef],
        });
      },
    };
    const host = composeLocalToolHost([echoPack], {
      threadId: "sub-loop",
      allowedCapabilities: ["public_web", "suspend_gate"],
      allowedRefs: [],
    });
    const adapter = makeSyntheticAdapter();

    // Unmasked ReferenceError inside ToolPack MUST escalate to Cause.Die (never laundered into { ok: false }),
    // whereas invalid schema arguments MUST return structured { ok: false } tool result without dying!
    const schemaErrOutcome = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          threadId: "sub-loop",
          turnId: "turn-bad-args",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-bad-schema",
              itemId: "fc-bad-schema",
              name: "read_web",
              rawArguments: { url: 12345 },
              nativeCallItem: { id: "fc-bad-schema" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(schemaErrOutcome._tag).toBe("Completed");
    if (schemaErrOutcome._tag === "Completed") {
      expect(schemaErrOutcome.toolResults).toMatchObject([
        {
          callId: "call-bad-schema",
          item: { output: { ok: false } },
        },
      ]);
    }

    // Calling a tool registered on toolHost ("ask_parent" -> capability "suspend_gate") when runToolBatchStep's allowedCapabilities omits "suspend_gate" MUST fail closed with { ok: false }!
    const capDeniedOutcome = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          threadId: "sub-loop",
          turnId: "turn-cap-deny",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-cap-deny",
              itemId: "fc-cap-deny",
              name: "ask_parent",
              rawArguments: { question: "Should be blocked" },
              nativeCallItem: { id: "fc-cap-deny" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(capDeniedOutcome._tag).toBe("Completed");
    if (capDeniedOutcome._tag === "Completed") {
      expect(capDeniedOutcome.toolResults).toMatchObject([
        {
          callId: "call-cap-deny",
          item: { output: { ok: false, error: { code: "capability_denied" } } },
        },
      ]);
    }

    const toolBugExit = await Effect.runPromiseExit(
      Effect.scoped(
        runToolBatchStep({
          threadId: "sub-loop",
          turnId: "turn-bug",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-bug",
              itemId: "fc-bug",
              name: "read_web",
              rawArguments: { url: "https://bug.invalid" },
              nativeCallItem: { id: "fc-bug" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(Exit.isFailure(toolBugExit) && toolBugExit.cause.reasons.some(Cause.isDieReason)).toBe(true);

    let loopState = emptyIdenticalCallLoopState();
    let seenDocRefs: readonly string[] = [];
    for (let step = 0; step < 4; step += 1) {
      const res = await Effect.runPromise(
        Effect.scoped(
          runToolBatchStep({
            threadId: "sub-loop",
            turnId: "turn-loop",
            stepEpoch: step + 1,
            interactionIndex: step,
            adapter,
            toolHost: host,
            allowedCapabilities: new Set(["public_web", "suspend_gate"]),
            authorizedRefs: new Set(),
            calls: [
              {
                callId: `call-${step}`,
                itemId: `fc-${step}`,
                name: "read_web",
                rawArguments: { url: "https://example.com/same" },
                nativeCallItem: { id: `fc-${step}` },
              },
            ],
            existingToolResults: [],
            loopState,
            maxToolRounds: 24,
            priorPrefixHasBudgetExceeded: false,
            priorToolResultCount: step,
            seenDocRefs,
          }),
        ),
      );
      expect(res._tag).toBe("Completed");
      if (res._tag === "Completed") {
        loopState = res.nextLoopState;
        seenDocRefs = [...new Set([...seenDocRefs, ...res.newlySeenDocRefs])];
        if (step < 2) {
          expect(res.terminateIncomplete).toBeNull();
          expect(res.loopSteerItems).toHaveLength(0);
        } else if (step === 2) {
          expect(res.terminateIncomplete).toBeNull();
          expect(res.loopSteerItems).toHaveLength(1);
          expect(JSON.stringify(res.loopSteerItems[0])).toContain("read_web");
        } else {
          expect(res.terminateIncomplete).toBe("identical_tool_call_loop");
        }
      }
    }

    const deferred = await Effect.runPromise(
      Effect.provide(
        Effect.scoped(
          runToolBatchStep({
            threadId: "sub-loop",
            turnId: "turn-ask",
            stepEpoch: 10,
            interactionIndex: 0,
            adapter,
            toolHost: host,
            allowedCapabilities: new Set(["suspend_gate"]),
            authorizedRefs: new Set(),
            calls: [
              {
                callId: "call-ask-1",
                itemId: "fc-ask-1",
                name: "ask_parent",
                rawArguments: { question: "Which edition?" },
                nativeCallItem: { id: "fc-ask-1" },
              },
            ],
            existingToolResults: [],
            loopState: emptyIdenticalCallLoopState(),
            maxToolRounds: 24,
            priorPrefixHasBudgetExceeded: false,
            priorToolResultCount: 0,
            seenDocRefs: [],
          }),
        ),
        TestClock.layer(),
      ),
    );
    expect(deferred).toMatchObject({
      _tag: "Deferred",
      callId: "call-ask-1",
      reason: { _tag: "AskingParent", question: "Which edition?" },
      deadlineAt: "1970-01-01T00:01:00.000Z",
    });

    // Multi-call batch with earlier mutating call before Deferred -> resume with non-empty existingToolResults MUST NOT re-execute mutating call!
    let mutatingExecCount = 0;
    const multiBatchPack = {
      name: "multi",
      definitions: [
        defineTool({
          name: "commit_note",
          capability: "working_board",
          mutability: "state_mutating",
          description: "Write note.",
          parameters: Schema.Struct({ note: Schema.String }),
        }),
        defineTool({
          name: "ask_parent",
          capability: "suspend_gate",
          mutability: "state_mutating",
          description: "Ask parent.",
          parameters: Schema.Struct({ question: Schema.String }),
        }),
        defineTool({
          name: "read_web",
          capability: "public_web",
          mutability: "read_only",
          description: "Read web.",
          parameters: Schema.Struct({ url: Schema.String }),
        }),
      ],
      async execute(name: string, args: JsonObject) {
        if (name === "commit_note") {
          mutatingExecCount += 1;
          return ToolOutcome.Immediate({
            output: { ok: true, note: String(args.note) },
            mintedRefs: ["doc:note_minted" as EntityRef],
          });
        }
        if (name === "ask_parent") {
          return ToolOutcome.Deferred({
            reason: SuspendReason.AskingParent({ question: String(args.question) }),
          });
        }
        return ToolOutcome.Immediate({
          output: { ok: true, url: String(args.url) },
          mintedRefs: ["doc:tail_read" as EntityRef],
        });
      },
    };
    const multiHost = composeLocalToolHost([multiBatchPack], {
      threadId: "sub-multi",
      allowedCapabilities: ["working_board", "suspend_gate", "public_web"],
      allowedRefs: [],
    });
    const batchCalls: ProviderFunctionCall[] = [
      { callId: "c-mut-1", itemId: "fc-1", name: "commit_note", rawArguments: { note: "N1" }, nativeCallItem: { id: "fc-1" } },
      { callId: "c-ask-2", itemId: "fc-2", name: "ask_parent", rawArguments: { question: "Q?" }, nativeCallItem: { id: "fc-2" } },
      { callId: "c-read-3", itemId: "fc-3", name: "read_web", rawArguments: { url: "https://example.com/tail" }, nativeCallItem: { id: "fc-3" } },
    ];
    const pass1 = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          threadId: "sub-multi",
          turnId: "t-multi",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: multiHost,
          allowedCapabilities: new Set(["working_board", "suspend_gate", "public_web"]),
          authorizedRefs: new Set(),
          calls: batchCalls,
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(mutatingExecCount).toBe(1);
    expect(pass1._tag).toBe("Deferred");
    if (pass1._tag !== "Deferred") throw new Error("expected Deferred");
    // Causal mutability partitioning runs c-mut-1, then halts at c-ask-2 BEFORE trailing c-read-3!
    expect(pass1.completedToolResults.map((r) => r.callId)).toEqual(["c-mut-1"]);
    expect(pass1.mintedRefs).toEqual(["doc:note_minted"]);
    expect(pass1.retiredDelta.stateCommits).toBe(1);

    // Add a second trailing state_mutating call c-mut-4 after c-ask-2 to verify resume skips c-mut-1 & c-ask-2 and executes ONLY c-mut-4!
    const fourCalls: ProviderFunctionCall[] = [
      ...batchCalls,
      { callId: "c-mut-4", itemId: "fc-4", name: "commit_note", rawArguments: { note: "N2" }, nativeCallItem: { id: "fc-4" } },
    ];
    const pass2 = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          threadId: "sub-multi",
          turnId: "t-multi",
          stepEpoch: 2,
          interactionIndex: 0,
          adapter,
          toolHost: multiHost,
          allowedCapabilities: new Set(["working_board", "suspend_gate", "public_web"]),
          authorizedRefs: new Set(pass1.mintedRefs),
          calls: fourCalls,
          existingToolResults: [
            ...pass1.completedToolResults,
            { callId: "c-ask-2", item: fmtToolOut(batchCalls[1]!, { ok: true, answer: "Yes" }) },
          ],
          loopState: pass1.nextLoopState,
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: pass1.newlySeenDocRefs,
        }),
      ),
    );
    expect(mutatingExecCount).toBe(2); // c-mut-1 was NOT re-run; only c-mut-4 ran!
    expect(pass2._tag).toBe("Completed");
    if (pass2._tag === "Completed") {
      expect(pass2.toolResults.map((r) => r.callId).sort()).toEqual(["c-ask-2", "c-mut-1", "c-mut-4", "c-read-3"]);
    }

    // maxToolRounds budget-exceeded warning pass + priorPrefixHasBudgetExceeded hard incomplete pass
    const overBudgetPass1 = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          threadId: "sub-multi",
          turnId: "t-budget",
          stepEpoch: 1,
          interactionIndex: 6,
          adapter,
          toolHost: multiHost,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [batchCalls[2]!],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 6,
          seenDocRefs: [],
        }),
      ),
    );
    expect(overBudgetPass1).toMatchObject({ _tag: "Completed", terminateIncomplete: null });

    const overBudgetPass2 = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          threadId: "sub-multi",
          turnId: "t-budget",
          stepEpoch: 2,
          interactionIndex: 7,
          adapter,
          toolHost: multiHost,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [batchCalls[2]!],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: true,
          priorToolResultCount: 7,
          seenDocRefs: [],
        }),
      ),
    );
    expect(overBudgetPass2).toMatchObject({ _tag: "Completed", terminateIncomplete: "tool_round_limit" });
  });

  it("drives pre-responseId continuation retry in runModelStep, exponential retry backoff, and scoped heartbeats deterministically via TestClock in 0ms real time", async () => {
    let openAttempts = 0;
    const retryAdapter = makeSyntheticAdapter({
      isTransientContinuationCreateError: (err) => err instanceof Error && err.message === "503_retry",
      openStep: () => {
        openAttempts += 1;
        if (openAttempts < 3) return Stream.fail(new Error("503_retry"));
        return Stream.make(
          ProviderFrame.Created({ responseId: "resp-ok", status: "in_progress" }),
          ProviderFrame.StepCompleted({
            responseId: "resp-ok",
            status: "completed",
            items: [{ type: "message", role: "assistant", content: "Recovered" }],
          }),
        );
      },
    });
    const modelRetryOutcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.scoped(
              runModelStep({
                threadId: "root-astra",
                turnId: "t-retry",
                stepEpoch: 2,
                interactionIndex: 1,
                mode: "open",
                adapter: retryAdapter,
                background: true,
                supportsForegroundFallback: false,
                configuration: cfgOpenAI,
                baseInput: [{ role: "user", content: "Go" }],
                prefix: [],
                resumeCursors: null,
              }),
            ),
          );
          yield* TestClock.adjust("5000 millis");
          return yield* Fiber.join(fiber);
        }),
        TestClock.layer(),
      ),
    );
    expect(openAttempts).toBe(3);
    expect(modelRetryOutcome._tag).toBe("Completed");

    let attempts = 0;
    const retrySchedule = makeTransientRetrySchedule<Error>({
      baseDelayMs: 500,
      factor: 2,
      maxDelayMs: 2_000,
      maxRetries: 3,
      shouldRetry: (err) => err.message === "transient",
    });

    const cleanRetryProgram = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.try({
          try: () => {
            attempts += 1;
            if (attempts < 4) throw new Error("transient");
            return "recovered" as const;
          },
          catch: (e) => (e instanceof Error ? e : new Error(String(e))),
        }).pipe(Effect.retry(retrySchedule)),
      );
      yield* TestClock.adjust("4000 millis");
      return yield* Fiber.join(fiber);
    });

    const result = await Effect.runPromise(
      Effect.provide(cleanRetryProgram, TestClock.layer()),
    );
    expect(result).toBe("recovered");
    expect(attempts).toBe(4);

    const beats: number[] = [];
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          yield* Scope.provide(scope)(
            forkScopedHeartbeat(
              1_000,
              Effect.sync(() => {
                beats.push(beats.length + 1);
              }),
            ),
          );
          yield* TestClock.adjust("3500 millis");
          expect(beats).toEqual([1, 2, 3]);
          yield* Scope.close(scope, Exit.void);
          yield* TestClock.adjust("5000 millis");
          expect(beats).toEqual([1, 2, 3]);
        }),
        TestClock.layer(),
      ),
    );
    expect(vi.isFakeTimers()).toBe(false);
  });
});
