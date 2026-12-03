import { Match, Schema } from "effect";
import { describe, expect, it } from "vitest";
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
  TurnStreamDeltaPayloadSchema,
  UserThreadCommandSchema,
  WaitChannel,
  WorkspaceEvent,
  workspaceEventSeq,
} from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import type { ProviderFunctionCall } from "./provider-adapter.js";
import {
  applyModelStepError,
  applyModelStepResult,
  applyThreadCommand,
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
  peekSuspendedWatchCall,
  recordFirstVisibleText,
  recordModelResponseId,
  ResolvedThreadCommand,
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
  projectThreadSummary,
} from "./thread-projections.js";
import { emptyIdenticalCallLoopState } from "./tool-batch-driver.js";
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

function assertPureDataPayload(value: object): void {
  for (const entry of Object.values(value)) {
    expect(typeof entry).not.toBe("function");
  }
}

function startDraftViaCommand(
  thread: Thread,
  draftStart: DraftStartInput,
  refs?: readonly EntityRef[],
  rollover = false,
  sourceOverride?: "user" | "parent",
  at = NOW,
): { readonly stepEpoch: number; readonly thread: Thread } {
  const decision = decideThreadCommand(
    thread,
    ThreadCommand.Submit({
      commandId: `cmd-${draftStart.turnId}`,
      prompt: "go",
      source: sourceOverride ?? (thread.identity.parentThreadId !== null ? "parent" : "user"),
      busyPolicy: "coalesce_or_steer",
      ...(rollover ? { rollover: true } : {}),
      ...(refs ? { refs } : {}),
    }),
  );
  assertPureDataPayload(decision);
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

function enqueueFollowUpViaCommand(thread: Thread, cmd: ThreadCommand, at = NOW): Thread {
  const decision = decideThreadCommand(thread, cmd);
  assertPureDataPayload(decision);
  if (decision._tag !== "EnqueueFollowUp") {
    throw new Error(`Expected EnqueueFollowUp, got ${decision._tag}`);
  }
  const outcome = applyThreadCommand(
    thread,
    ResolvedThreadCommand.EnqueueFollowUp({
      commandId: decision.commandId,
      command: decision.command,
    }),
    at,
  );
  if (outcome._tag !== "FollowUpEnqueued") {
    throw new Error(`Expected FollowUpEnqueued, got ${outcome._tag}`);
  }
  return outcome.thread;
}

function rewindViaCommand(
  thread: Thread,
  target: RewindTarget,
  resetContextStart: boolean,
  at = NOW,
) {
  const decision = decideThreadCommand(
    thread,
    ThreadCommand.Rewind({
      commandId: `rew-${target.turnId}`,
      toTurnId: target.turnId,
      resetContextStart,
    }),
  );
  assertPureDataPayload(decision);
  if (decision._tag !== "Rewind") throw new Error(`Expected Rewind, got ${decision._tag}`);
  const outcome = applyThreadCommand(
    thread,
    ResolvedThreadCommand.Rewind({
      commandId: decision.commandId,
      toTurnId: decision.toTurnId,
      resetContextStart: decision.resetContextStart,
      target,
    }),
    at,
  );
  if (outcome._tag !== "Rewound") throw new Error(`Expected Rewound, got ${outcome._tag}`);
  return outcome;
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

describe("Pure-Data Two-Stage Coupled Thread Algebra (decideThreadCommand + applyThreadCommand)", () => {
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
    expect("usage" in done1.committedRecord).toBe(false);
    expect(done1.committedRecord.stepUsages).toEqual([
      { stepEpoch: s1.stepEpoch, usage: makeUsage(100, 20) },
    ]);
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

    // Turn 3 attempts rollover to FRAME-V2, gets coalesced via pure-data two-stage command -> then ABORTED: base stays sealedAfterT2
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
    const preTtftSteerDec = decideThreadCommand(
      thread,
      ThreadCommand.Submit({
        commandId: "cmd-pre-steer",
        prompt: "Keep this steer",
        source: "user",
        busyPolicy: "steer",
      }),
    );
    assertPureDataPayload(preTtftSteerDec);
    if (preTtftSteerDec._tag !== "Steer") throw new Error("expected Steer");
    const steeredRes = applyThreadCommand(
      thread,
      ResolvedThreadCommand.Steer({
        commandId: preTtftSteerDec.commandId,
        source: preTtftSteerDec.source,
        refs: preTtftSteerDec.refs,
        steerItems: [{ role: "user", content: "<steer_update>Keep this steer</steer_update>" }],
      }),
      NOW,
    );
    if (steeredRes._tag !== "Steered") throw new Error("expected Steered");
    const steeredThread = steeredRes.thread;
    expect(
      decideThreadCommand(
        steeredThread,
        ThreadCommand.Submit({
          commandId: "cmd-no-coal-1",
          prompt: "Must not wipe steer",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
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
      )._tag,
    ).toBe("Steer");

    // Stage 2 independent re-validation: applying a stale Coalesce on steeredThread MUST return Rejected("coalesce_window_closed")!
    expect(
      applyThreadCommand(
        steeredThread,
        ResolvedThreadCommand.Coalesce({
          commandId: "cmd-stale-coal",
          source: "user",
          refs: undefined,
          draftStart: {
            turnId: "t-stale-coal",
            inputItems: [{ role: "user", content: "stale" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-stale-coal", frozenInstructions: "sys", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toEqual({
      _tag: "Rejected",
      commandId: "cmd-stale-coal",
      reason: "coalesce_window_closed",
      thread: steeredThread,
    });

    // Running + Submit(rollover: true, busyPolicy: "coalesce_or_steer") MUST enqueue follow-up (NEVER coalesce/steer into current frame)!
    const busyRolloverCmd = ThreadCommand.Submit({
      commandId: "cmd-busy-rollover",
      prompt: "Open fresh rollover turn after active turn",
      source: "user",
      busyPolicy: "coalesce_or_steer",
      rollover: true,
    });
    const busyRolloverDec = decideThreadCommand(thread, busyRolloverCmd);
    expect(busyRolloverDec._tag).toBe("EnqueueFollowUp");
    const busyRolloverThread = enqueueFollowUpViaCommand(thread, busyRolloverCmd);
    if (TrajectoryState.$is("Running")(busyRolloverThread.trajectory)) {
      expect(busyRolloverThread.trajectory.draft.pendingFollowUps).toMatchObject([
        { commandId: "cmd-busy-rollover", rollover: true },
      ]);
      const rewDisposeDec = decideThreadCommand(
        busyRolloverThread,
        ThreadCommand.Rewind({ commandId: "cmd-rew-dispose", toTurnId: "t2", resetContextStart: false }),
      );
      if (rewDisposeDec._tag !== "Rewind") throw new Error("expected Rewind");
      expect(() =>
        applyThreadCommand(
          busyRolloverThread,
          ResolvedThreadCommand.Rewind({
            commandId: rewDisposeDec.commandId,
            toTurnId: rewDisposeDec.toTurnId,
            resetContextStart: false,
            target: { turnId: "mismatched-turn", turnCount: 2, frame: done2.committedRecord.frame },
          }),
          NOW,
        ),
      ).toThrow(RangeError);
      expect(() =>
        applyThreadCommand(
          busyRolloverThread,
          ResolvedThreadCommand.Rewind({
            commandId: rewDisposeDec.commandId,
            toTurnId: "t2",
            resetContextStart: false,
            target: { turnId: "t2", turnCount: 0, frame: done2.committedRecord.frame },
          }),
          NOW,
        ),
      ).toThrow(RangeError);
      expect(() =>
        applyThreadCommand(
          busyRolloverThread,
          ResolvedThreadCommand.Rewind({
            commandId: rewDisposeDec.commandId,
            toTurnId: "t2",
            resetContextStart: false,
            target: {
              turnId: "t2",
              turnCount: 2,
              frame: { ...done2.committedRecord.frame, startTurnId: "   " },
            },
          }),
          NOW,
        ),
      ).toThrow(RangeError);
      const rewDisposed = rewindViaCommand(
        busyRolloverThread,
        { turnId: "t2", turnCount: 2, frame: done2.committedRecord.frame },
        false,
      );
      expect(rewDisposed.cancelledRecord?.status).toBe("cancelled");
      expect(rewDisposed.thread.trajectory._tag).toBe("Idle");

      const archDisposeDec = decideThreadCommand(
        busyRolloverThread,
        ThreadCommand.Archive({ commandId: "cmd-arch-dispose", exitKind: "cancelled" }),
      );
      if (archDisposeDec._tag !== "Archive") throw new Error("expected Archive");
      const archDispose = applyThreadCommand(
        busyRolloverThread,
        ResolvedThreadCommand.Archive({
          commandId: archDisposeDec.commandId,
          exitKind: archDisposeDec.exitKind,
          diagnostic: null,
        }),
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
    expect(
      decideThreadCommand(
        fcSteerFlush.thread,
        ThreadCommand.Submit({
          commandId: "cmd-tools-no-coal-sub",
          prompt: "Must steer, never coalesce during AwaitingTools",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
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
      )._tag,
    ).toBe("Rejected");
    const toolsSteerDec = decideThreadCommand(
      fcSteerFlush.thread,
      ThreadCommand.Submit({
        commandId: "cmd-tools-steer",
        prompt: "Inject after tools",
        source: "user",
        busyPolicy: "steer",
      }),
    );
    if (toolsSteerDec._tag !== "Steer") throw new Error("expected Steer");
    const toolsSteerRes = applyThreadCommand(
      fcSteerFlush.thread,
      ResolvedThreadCommand.Steer({
        commandId: toolsSteerDec.commandId,
        source: toolsSteerDec.source,
        refs: toolsSteerDec.refs,
        steerItems: [{ role: "user", content: "<steer_update>Inject after tools</steer_update>" }],
      }),
      NOW,
    );
    if (toolsSteerRes._tag !== "Steered") throw new Error("expected Steered");
    const flushedTools = applyToolStepOutcome(
      toolsSteerRes.thread,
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

    const coalDec = decideThreadCommand(
      thread,
      ThreadCommand.Submit({
        commandId: "cmd-coal",
        prompt: "Rollover merged",
        source: "user",
        busyPolicy: "coalesce_or_steer",
      }),
    );
    expect(coalDec._tag).toBe("Coalesce");
    if (coalDec._tag !== "Coalesce") throw new Error("expected Coalesce");
    expect(coalDec.sourceTurnId).toBe("t3");
    // Coalesce reusing the identical turnId MUST throw RangeError
    expect(() =>
      applyThreadCommand(
        thread,
        ResolvedThreadCommand.Coalesce({
          commandId: coalDec.commandId,
          source: coalDec.source,
          refs: coalDec.refs,
          draftStart: {
            turnId: "t3",
            inputItems: [{ role: "user", content: "same turnId bug" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t3", frozenInstructions: "FRAME-V2", seenBoardRev: 9 }),
          },
        }),
        NOW,
      ),
    ).toThrow(RangeError);
    const coalesced = applyThreadCommand(
      thread,
      ResolvedThreadCommand.Coalesce({
        commandId: coalDec.commandId,
        source: coalDec.source,
        refs: coalDec.refs,
        draftStart: {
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
        },
      }),
      NOW,
    );
    if (coalesced._tag !== "Coalesced") throw new Error("expected Coalesced");
    thread = coalesced.thread;

    thread = enqueueFollowUpViaCommand(
      thread,
      ThreadCommand.Submit({
        commandId: "cmd-fu-abort",
        prompt: "Queued before abort",
        source: "user",
        busyPolicy: "queue",
      }),
    );

    const abortDec = decideThreadCommand(
      thread,
      ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-abort", mode: "abort_turn" }),
    );
    expect(abortDec._tag).toBe("AbortTurn");
    if (abortDec._tag !== "AbortTurn") throw new Error("expected AbortTurn");
    const aborted = applyThreadCommand(
      thread,
      ResolvedThreadCommand.AbortTurn({
        commandId: abortDec.commandId,
        auditReason: abortDec.auditReason,
      }),
      NOW,
    );
    if (aborted._tag !== "TurnAborted") throw new Error("expected TurnAborted");
    expect(aborted.cancelledRecord.status).toBe("cancelled");
    thread = aborted.thread;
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
    const queuedOnT4 = enqueueFollowUpViaCommand(
      s4.thread,
      ThreadCommand.Submit({
        commandId: "cmd-fu-on-fail",
        prompt: "Run after failure",
        source: "user",
        busyPolicy: "queue",
      }),
    );

    const failed4 = applyModelStepError(
      queuedOnT4,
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
    const queuedOnT4b = enqueueFollowUpViaCommand(
      s4b.thread,
      ThreadCommand.Submit({
        commandId: "cmd-fu-on-incomplete",
        prompt: "Run after incomplete",
        source: "user",
        busyPolicy: "queue",
      }),
    );
    const fc4b = applyModelStepResult(
      queuedOnT4b,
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
      NOW,
    );
    expect(inc4b._tag).toBe("FinishedIncomplete");
    if (inc4b._tag !== "FinishedIncomplete") throw new Error("expected FinishedIncomplete");
    expect(inc4b.drainFollowUps.map((f) => f.commandId)).toEqual(["cmd-fu-on-incomplete"]);
    expect(inc4b.thread.trajectory).toEqual(TrajectoryState.Idle({ base: sealedAfterT2 }));
    thread = inc4b.thread;

    // Complete a 3rd turn (t4c) advancing foldedThroughTurnId to "t2" and seenBoardRev to 9,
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

    // Cross-branch DAG Rewind: after rewinding t1->t2->t4c (turnCount=3) back to t1 (turnCount=1) and
    // completing shorter sibling branch t5_alt (turnCount=2), rewinding to historical DAG node t4c (turnCount=3 > 2)
    // MUST succeed and restore t4c's exact SealedFrame & turnCount=3 without throwing RangeError!
    const sAlt = startDraftViaCommand(rewExact.thread, {
      turnId: "t5_alt",
      inputItems: [{ role: "user", content: "Shorter sibling branch" }],
      configuration: cfgOpenAI,
      framePlan: deriveFramePlan(threadCommittedBase(rewExact.thread), {
        turnId: "t5_alt",
        freshInstructions: "FRAME-V1",
        currentBoardRev: 11,
        nextFoldedThroughTurnId: null,
        rollover: false,
      }),
    });
    const doneAlt = applyModelStepResult(
      sAlt.thread,
      ModelStepResult.Completed({
        turnId: "t5_alt",
        stepEpoch: sAlt.stepEpoch,
        status: "completed",
        items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Alt done" }],
        responseId: "resp-alt",
        response: null,
        diagnostic: null,
        usage: null,
      }),
      NOW,
    );
    if (doneAlt._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
    const rewBackToLongerBranch = rewindViaCommand(
      doneAlt.thread,
      { turnId: "t4c", turnCount: 3, frame: done4c.committedRecord.frame },
      false,
    );
    expect(rewBackToLongerBranch.thread.trajectory).toEqual(
      TrajectoryState.Idle({
        base: CommittedBase.Branched({
          headTurnId: "t4c",
          turnCount: 3,
          frame: CommittedFrame.SealedFrame({ ...done4c.committedRecord.frame }),
        }),
      }),
    );

    const rewRollover = rewindViaCommand(
      rewBackToLongerBranch.thread,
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

  it("enforces SuspendReason x ThreadIdentity guards, Stage 2 independent authority re-validation, monotonic authorizedRefs, lossless persistence roundtrip, watchEpoch fencing, and stale-epoch rejection", () => {
    const root = makeRootThread({ mountSubagentControl: false, mountApprovalGate: false });
    const sub = makeSubagentThread();

    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AskingParent({ question: "No parent" }))).toBe(false);
    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AskingUser({ question: "Ask human" }))).toBe(true);
    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-1"] }) }))).toBe(false);
    expect(validateSuspendReasonForIdentity(root.identity, SuspendReason.AwaitingApproval({ ticketId: "tkt-1", actionSummary: "rm" }))).toBe(false);

    expect(validateSuspendReasonForIdentity(sub.identity, SuspendReason.AskingParent({ question: "Need scope?" }))).toBe(true);
    expect(validateSuspendReasonForIdentity(sub.identity, SuspendReason.AskingUser({ question: "Bypass parent?" }))).toBe(false);

    // Pure callback-free applyToolStepOutcome throws RangeError if handed an unscreened identity-illegal Deferred
    // (runToolBatchStep intercepts illegal Deferred reasons at execution time using identity: ThreadIdentity).
    const rThread = startDraftViaCommand(root, {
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
    expect(() =>
      applyToolStepOutcome(
        rFc.thread,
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
        NOW,
      ),
    ).toThrow(RangeError);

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

    // Stage 2 adversarial direct calls bypassing decideThreadCommand on Running subagent:
    // - StartTurn on Running -> Rejected("not_idle")
    // - Steer with source="user" on subagent -> Rejected("unauthorized_source")
    // - Steer with source=null (Interrupt) smuggling refs -> Rejected("unauthorized_source")
    expect(
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.StartTurn({
          commandId: "direct-start-on-running",
          command: ThreadCommand.Submit({
            commandId: "direct-start-on-running",
            prompt: "bad",
            source: "parent",
            busyPolicy: "queue",
          }) as Extract<ThreadCommand, { readonly _tag: "Submit" }>,
          draftStart: {
            turnId: "st-dup",
            inputItems: [],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "st-dup", frozenInstructions: "sub", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "not_idle", thread: sThread });
    expect(
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.Steer({
          commandId: "direct-user-steer-sub",
          source: "user",
          refs: ["doc:forged_by_user"],
          steerItems: [{ role: "user", content: "<steer_update>forged</steer_update>" }],
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "unauthorized_source", thread: sThread });
    expect(
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.Steer({
          commandId: "direct-intr-smuggle-refs",
          source: null,
          refs: ["doc:forged_by_interrupt"],
          steerItems: [{ role: "user", content: "<steer_update>forged</steer_update>" }],
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "unauthorized_source", thread: sThread });
    expect(sThread.authorizedRefs?.has("doc:forged_by_user")).toBe(false);
    expect(sThread.authorizedRefs?.has("doc:forged_by_interrupt")).toBe(false);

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
    sThread = enqueueFollowUpViaCommand(
      sFc.thread,
      ThreadCommand.Submit({
        commandId: "cmd-fu",
        prompt: "After you finish",
        source: "parent",
        busyPolicy: "queue",
      }),
    );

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
      NOW,
    );
    expect(suspended._tag).toBe("Suspended");
    if (suspended._tag !== "Suspended") throw new Error("expected Suspended");
    sThread = suspended.thread;

    // Lossless Persistence Roundtrip on Suspended multi-call draft (single-source draftPhase, zero duplicate top-level responseId/reducedItems/toolResults/status)!
    const snap = buildInflightSnapshotFromThread(sThread);
    expect(snap).not.toBeNull();
    const snapObj = snap as unknown as Record<string, unknown>;
    expect("responseId" in snapObj).toBe(false);
    expect("reducedItems" in snapObj).toBe(false);
    expect("toolResults" in snapObj).toBe(false);
    expect("status" in snapObj).toBe(false);
    expect(snap?.pendingDeferredCall?.callId).toBe("call-ask-1");
    expect(snap?.pendingDeferredCall?.parkedFollowUps).toHaveLength(1);
    expect(snap?.seenDocRefs).toEqual(["doc:minted_during_step"]);
    const hydratedSuspended = hydrateThreadFromPersistence(
      projectPersistedThreadSnapshot(sThread),
      snap,
    );
    expect(hydratedSuspended).toEqual(sThread);

    // Wrong callId is rejected cleanly in BOTH Stage 1 and Stage 2
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.ResolveCall({
          commandId: "cmd-wrong",
          callId: "wrong-call",
          output: { ok: true },
          refs: ["doc:should_not_leak"],
          source: "parent",
        }),
      ),
    ).toEqual({ _tag: "Rejected", commandId: "cmd-wrong", reason: "mismatched_call_id" });
    expect(
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.Resume({
          commandId: "cmd-wrong-apply",
          callId: "wrong-call",
          source: "parent",
          refs: ["doc:should_not_leak"],
          resolvedItem: { type: "function_call_output", call_id: "wrong-call", output: { ok: true } },
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "mismatched_call_id", thread: sThread });
    expect(sThread.authorizedRefs?.has("doc:should_not_leak")).toBe(false);

    // Cross-actor / cross-source negative matrix on Suspended & Idle/Running!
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
      ),
    ).toEqual({ _tag: "Rejected", commandId: "cmd-user-spoof-sub", reason: "unauthorized_source" });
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
      ),
    ).toEqual({ _tag: "Rejected", commandId: "cmd-user-spoof-res", reason: "unauthorized_source" });
    expect(
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.Resume({
          commandId: "cmd-user-spoof-res-direct",
          callId: "call-ask-1",
          source: "user",
          refs: ["doc:spoofed_ref"],
          resolvedItem: { type: "function_call_output", call_id: "call-ask-1", output: { ok: true } },
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "unauthorized_source", thread: sThread });
    // Stage 2: timeout source on AskingParent can resolve the gate, but MUST NEVER grant refs!
    const timeoutNoRefGrant = applyThreadCommand(
      sThread,
      ResolvedThreadCommand.Resume({
        commandId: "cmd-timeout-no-grant",
        callId: "call-ask-1",
        source: "timeout",
        refs: ["doc:timeout_forged_ref"],
        resolvedItem: { type: "function_call_output", call_id: "call-ask-1", output: { ok: false, timeout: true } },
      }),
      NOW,
    );
    expect(timeoutNoRefGrant._tag).toBe("Resumed");
    if (timeoutNoRefGrant._tag === "Resumed") {
      expect(timeoutNoRefGrant.thread.authorizedRefs?.has("doc:timeout_forged_ref")).toBe(false);
    }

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
      ),
    ).toEqual({ _tag: "Rejected", commandId: "cmd-user-idle-sub", reason: "unauthorized_source" });
    expect(
      decideThreadCommand(
        root,
        ThreadCommand.Submit({
          commandId: "cmd-parent-on-root",
          prompt: "Illegal parent source on root",
          source: "parent",
          busyPolicy: "queue",
        }),
      ),
    ).toEqual({ _tag: "Rejected", commandId: "cmd-parent-on-root", reason: "unauthorized_source" });

    // Submit with rollover=true on Suspended parks as follow-up without granting refs early
    const rolloverParkedThread = enqueueFollowUpViaCommand(
      sThread,
      ThreadCommand.Submit({
        commandId: "cmd-roll-park",
        prompt: "Fresh topic",
        source: "parent",
        busyPolicy: "coalesce_or_steer",
        rollover: true,
        refs: ["doc:should_not_leak_yet"],
      }),
    );
    expect(rolloverParkedThread.authorizedRefs?.has("doc:should_not_leak_yet")).toBe(false);
    const abSuspFu = applyThreadCommand(
      rolloverParkedThread,
      ResolvedThreadCommand.AbortTurn({ commandId: "cmd-ab-susp-fu", auditReason: { localStop: true } }),
      NOW,
    );
    if (abSuspFu._tag !== "TurnAborted") throw new Error("expected TurnAborted");
    expect(abSuspFu.thread.trajectory._tag).toBe("Idle");
    const arSuspFu = applyThreadCommand(
      rolloverParkedThread,
      ResolvedThreadCommand.Archive({ commandId: "cmd-ar-susp-fu", exitKind: "cancelled", diagnostic: null }),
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
    const subRunningFu = enqueueFollowUpViaCommand(
      subRunningStarted.thread,
      ThreadCommand.Submit({
        commandId: "cmd-sub-run-fu",
        prompt: "Queued for next turn",
        source: "parent",
        busyPolicy: "queue",
        refs: ["doc:queued_not_active_yet"],
      }),
    );
    expect(subRunningFu.authorizedRefs?.has("doc:queued_not_active_yet")).toBe(false);

    // Explicit negative 4x5 decideThreadCommand + applyThreadCommand cells:
    for (const nonSusp of [sub, subRunningStarted.thread]) {
      expect(
        decideThreadCommand(
          nonSusp,
          ThreadCommand.ResolveCall({
            commandId: "cmd-res-on-nonsusp",
            callId: "call-none",
            output: { ok: true },
            refs: ["doc:must_never_leak_on_ignored"],
            source: "parent",
          }),
        ),
      ).toEqual({ _tag: "Rejected", commandId: "cmd-res-on-nonsusp", reason: "not_suspended" });
    }
    expect(
      decideThreadCommand(
        root,
        ThreadCommand.Rewind({ commandId: "cmd-rew-genesis", toTurnId: "ghost", resetContextStart: false }),
      ),
    ).toEqual({ _tag: "Rejected", commandId: "cmd-rew-genesis", reason: "cannot_rewind_genesis" });
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.Rewind({ commandId: "cmd-rew-sub-forbidden", toTurnId: "st-1", resetContextStart: false }),
      ),
    ).toEqual({ _tag: "Rejected", commandId: "cmd-rew-sub-forbidden", reason: "unauthorized_source" });
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-susp-coal", mode: "coalesce", text: "x" }),
      )._tag,
    ).toBe("Rejected");
    expect(
      decideThreadCommand(
        sThread,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-susp-preempt", mode: "preempt_step", text: "x" }),
      )._tag,
    ).toBe("Rejected");
    for (const cmdOnArchived of [
      ThreadCommand.Submit({ commandId: "ca-1", prompt: "x", source: "parent", busyPolicy: "queue", refs: ["doc:no"] }),
      ThreadCommand.Interrupt({ actorId: "user", commandId: "ca-2", mode: "abort_turn" }),
      ThreadCommand.ResolveCall({ commandId: "ca-3", callId: "c", output: { ok: true }, refs: ["doc:no"], source: "parent" }),
      ThreadCommand.Rewind({ commandId: "ca-4", toTurnId: "t1", resetContextStart: false }),
      ThreadCommand.Archive({ commandId: "ca-5", exitKind: "completed" }),
    ]) {
      expect(decideThreadCommand(arSuspFu.thread, cmdOnArchived)).toMatchObject({
        _tag: "Rejected",
        reason: "already_archived",
      });
    }

    // Complete Stage 2 direct `applyThreadCommand` negative guard matrix (bypassing `decideThreadCommand`):
    const dummyFrame = {
      startTurnId: "t1",
      frozenInstructions: "sys",
      foldedThroughTurnId: null,
      seenBoardRev: 0,
    };
    expect(
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.Rewind({
          commandId: "direct-rew-sub",
          toTurnId: "st-1",
          resetContextStart: false,
          target: { turnId: "st-1", turnCount: 1, frame: dummyFrame },
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-rew-sub", reason: "unauthorized_source", thread: sThread });
    expect(
      applyThreadCommand(
        root,
        ResolvedThreadCommand.Rewind({
          commandId: "direct-rew-genesis",
          toTurnId: "t1",
          resetContextStart: false,
          target: { turnId: "t1", turnCount: 1, frame: dummyFrame },
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-rew-genesis", reason: "cannot_rewind_genesis", thread: root });
    expect(
      applyThreadCommand(
        arSuspFu.thread,
        ResolvedThreadCommand.Rewind({
          commandId: "direct-rew-arch",
          toTurnId: "t1",
          resetContextStart: false,
          target: { turnId: "t1", turnCount: 1, frame: dummyFrame },
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-rew-arch", reason: "already_archived", thread: arSuspFu.thread });
    expect(
      applyThreadCommand(
        root,
        ResolvedThreadCommand.EnqueueFollowUp({
          commandId: "direct-fu-idle",
          command: ThreadCommand.Submit({
            commandId: "direct-fu-idle",
            prompt: "x",
            source: "user",
            busyPolicy: "queue",
          }) as Extract<ThreadCommand, { readonly _tag: "Submit" }>,
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-fu-idle", reason: "not_running", thread: root });
    expect(
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.EnqueueFollowUp({
          commandId: "direct-fu-user-on-sub",
          command: ThreadCommand.Submit({
            commandId: "direct-fu-user-on-sub",
            prompt: "x",
            source: "user",
            busyPolicy: "queue",
            refs: ["doc:forged_fu_ref"],
          }) as Extract<ThreadCommand, { readonly _tag: "Submit" }>,
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-fu-user-on-sub", reason: "unauthorized_source", thread: sThread });
    expect(
      applyThreadCommand(
        arSuspFu.thread,
        ResolvedThreadCommand.EnqueueFollowUp({
          commandId: "direct-fu-arch",
          command: ThreadCommand.Submit({
            commandId: "direct-fu-arch",
            prompt: "x",
            source: "parent",
            busyPolicy: "queue",
          }) as Extract<ThreadCommand, { readonly _tag: "Submit" }>,
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-fu-arch", reason: "already_archived", thread: arSuspFu.thread });
    expect(
      applyThreadCommand(
        root,
        ResolvedThreadCommand.AbortTurn({ commandId: "direct-abort-idle", auditReason: { localStop: true } }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-abort-idle", reason: "not_running", thread: root });
    expect(
      applyThreadCommand(
        arSuspFu.thread,
        ResolvedThreadCommand.AbortTurn({ commandId: "direct-abort-arch", auditReason: { localStop: true } }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-abort-arch", reason: "already_archived", thread: arSuspFu.thread });
    expect(
      applyThreadCommand(
        arSuspFu.thread,
        ResolvedThreadCommand.Archive({ commandId: "direct-arch-arch", exitKind: "cancelled", diagnostic: null }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "direct-arch-arch", reason: "already_archived", thread: arSuspFu.thread });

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
    );
    expect(rootSubmitAns._tag).toBe("Resume");
    if (rootSubmitAns._tag === "Resume") {
      expect(rootSubmitAns.output).toEqual({ answer: "Confirmed by user", ok: true });
      const resOut = applyThreadCommand(
        rootAskSusp.thread,
        ResolvedThreadCommand.Resume({
          commandId: rootSubmitAns.commandId,
          callId: rootSubmitAns.call.callId,
          source: rootSubmitAns.source,
          refs: rootSubmitAns.refs,
          resolvedItem: fmtToolOut(rootSubmitAns.call, rootSubmitAns.output),
        }),
        NOW,
      );
      expect(resOut).toMatchObject({ _tag: "Resumed", nextStep: "model" });
    }
    expect(
      decideThreadCommand(
        rootAskSusp.thread,
        ThreadCommand.ResolveCall({
          commandId: "cmd-root-res-u",
          callId: "call-ask-u",
          output: { ok: true, confirmed: true },
          source: "user",
        }),
      )._tag,
    ).toBe("Resume");

    // Non-rollover Submit(source="parent") answers AskingParent, merges refs, and resumes to "tools" because call-sib-2 is still pending!
    const answerDec = decideThreadCommand(
      sThread,
      ThreadCommand.Submit({
        commandId: "cmd-ans-submit",
        prompt: "Use 1998 Extended Edition",
        source: "parent",
        busyPolicy: "coalesce_or_steer",
        refs: ["doc:submit_answer_ref"],
      }),
    );
    if (answerDec._tag !== "Resume") throw new Error("expected Resume");
    const answered = applyThreadCommand(
      sThread,
      ResolvedThreadCommand.Resume({
        commandId: answerDec.commandId,
        callId: answerDec.call.callId,
        source: answerDec.source,
        refs: answerDec.refs,
        resolvedItem: fmtToolOut(answerDec.call, answerDec.output),
      }),
      NOW,
    );
    if (answered._tag !== "Resumed") throw new Error("expected Resumed");
    expect(answered.nextStep).toBe("tools");
    expect(answered.thread.authorizedRefs?.has("doc:submit_answer_ref")).toBe(true);
    expect(answered.thread.authorizedRefs?.has("doc:minted_during_step")).toBe(true);

    // Valid ResolveCall(source="parent") merges parent refs monotonically and restores parkedFollowUps
    const resolveDec = decideThreadCommand(
      sThread,
      ThreadCommand.ResolveCall({
        commandId: "cmd-res-ok",
        callId: "call-ask-1",
        output: { ok: true, answer: "1998" },
        refs: ["doc:parent_granted"],
        source: "parent",
      }),
    );
    if (resolveDec._tag !== "Resume") throw new Error("expected Resume");
    const resumed = applyThreadCommand(
      sThread,
      ResolvedThreadCommand.Resume({
        commandId: resolveDec.commandId,
        callId: resolveDec.call.callId,
        source: resolveDec.source,
        refs: resolveDec.refs,
        resolvedItem: fmtToolOut(resolveDec.call, resolveDec.output),
      }),
      NOW,
    );
    if (resumed._tag !== "Resumed") throw new Error("expected Resumed");
    expect(resumed.nextStep).toBe("tools");
    sThread = resumed.thread;
    expect(sThread.authorizedRefs?.has("doc:minted_during_step")).toBe(true);
    expect(sThread.authorizedRefs?.has("doc:parent_granted")).toBe(true);
    if (TrajectoryState.$is("Running")(sThread.trajectory)) {
      expect(sThread.trajectory.draft.pendingFollowUps).toHaveLength(1);
    }

    // Preempt during AwaitingTools: missingCalls lists ONLY unresolved calls; omitting synthesized result throws RangeError!
    const preemptDec = decideThreadCommand(
      sThread,
      ThreadCommand.Submit({
        commandId: "cmd-preempt-tools",
        prompt: "Skip read_web and conclude now",
        source: "parent",
        busyPolicy: "preempt",
      }),
    );
    expect(preemptDec._tag).toBe("Preempt");
    if (preemptDec._tag !== "Preempt") throw new Error("expected Preempt");
    expect(preemptDec.missingCalls.map((c) => c.callId)).toEqual(["call-sib-2"]);
    expect(() =>
      applyThreadCommand(
        sThread,
        ResolvedThreadCommand.Preempt({
          commandId: preemptDec.commandId,
          source: preemptDec.source,
          refs: preemptDec.refs,
          steerItems: [],
          synthesizedToolResults: [],
        }),
        NOW,
      ),
    ).toThrow(RangeError);
    const preemptedTools = applyThreadCommand(
      sThread,
      ResolvedThreadCommand.Preempt({
        commandId: preemptDec.commandId,
        source: preemptDec.source,
        refs: preemptDec.refs,
        steerItems: [{ role: "user", content: "<steer_update>Skip read_web and conclude now</steer_update>" }],
        synthesizedToolResults: preemptDec.missingCalls.map((c) => ({
          callId: c.callId,
          item: fmtToolOut(c, { ok: false, preempted: true }),
        })),
      }),
      NOW,
    );
    if (preemptedTools._tag !== "Preempted") throw new Error("expected Preempted");
    if (TrajectoryState.$is("Running")(preemptedTools.thread.trajectory)) {
      const pd = preemptedTools.thread.trajectory.draft;
      expect(pd.phase._tag).toBe("AwaitingModel");
      expect(pd.interactionIndex).toBe(1);
      expect(pd.prefix).toHaveLength(5);
      expect(pd.prefix.filter((it) => it.call_id === "call-ask-1")).toHaveLength(1);
      expect(pd.prefix.filter((it) => it.call_id === "call-sib-2")).toHaveLength(1);
    }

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

    // Stale (turnId, stepEpoch) fencing across ALL 5 ingress reducers:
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
    expect(staleOutcome).toEqual({
      _tag: "Stale",
      thread: sThread,
      lateUsage: { stepEpoch: 1, usage: makeUsage(12, 3) },
    });

    const abortedSub = applyThreadCommand(
      sThread,
      ResolvedThreadCommand.AbortTurn({ commandId: "ab-for-late-u", auditReason: { localStop: true } }),
      NOW,
    );
    if (abortedSub._tag !== "TurnAborted") throw new Error("expected TurnAborted");
    const archivedSub = applyThreadCommand(
      abortedSub.thread,
      ResolvedThreadCommand.Archive({ commandId: "ar-for-late-u", exitKind: "cancelled", diagnostic: null }),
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
      expect(
        applyModelStepResult(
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
        ),
      ).toEqual({
        _tag: "Stale",
        thread: targetStateThread,
        lateUsage: { stepEpoch: 2, usage: makeUsage(19, 4) },
      });
      expect(
        applyModelStepError(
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
        ),
      ).toEqual({
        _tag: "Stale",
        thread: targetStateThread,
        lateUsage: { stepEpoch: 3, usage: makeUsage(8, 2) },
      });
    }

    // Root AwaitingApproval lifecycle + negative user/parent bypass rejection!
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
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "unauthorized_source" });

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
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "unauthorized_source" });
    expect(
      decideThreadCommand(
        apSusp.thread,
        ThreadCommand.Submit({
          commandId: "cmd-sub-during-approval",
          prompt: "Also check tomorrow",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
      )._tag,
    ).toBe("EnqueueFollowUp");
    const apResolvedDec = decideThreadCommand(
      apSusp.thread,
      ThreadCommand.ResolveCall({
        commandId: "cmd-approval-ok",
        callId: "call-au",
        output: { ok: true, approved: true },
        source: "approval",
      }),
    );
    if (apResolvedDec._tag !== "Resume") throw new Error("expected Resume");
    const apApplied = applyThreadCommand(
      apSusp.thread,
      ResolvedThreadCommand.Resume({
        commandId: apResolvedDec.commandId,
        callId: apResolvedDec.call.callId,
        source: apResolvedDec.source,
        refs: apResolvedDec.refs,
        resolvedItem: fmtToolOut(apResolvedDec.call, apResolvedDec.output),
      }),
      NOW,
    );
    if (apApplied._tag !== "Resumed") throw new Error("expected Resumed");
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

    // Root thread AwaitingThreads watchEpoch allocation + peekSuspendedWatchCall + callback-free applyWatchStepResolved!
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
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "unauthorized_source" });
    expect(
      decideThreadCommand(
        wSusp.thread,
        ThreadCommand.Submit({
          commandId: "cmd-sub-during-watch",
          prompt: "Queue until watch finishes",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
      )._tag,
    ).toBe("EnqueueFollowUp");

    expect(peekSuspendedWatchCall(wSusp.thread, 999, "call-await")).toBeNull();
    expect(peekSuspendedWatchCall(wSusp.thread, 1, "wrong-call")).toBeNull();
    const watchCall = peekSuspendedWatchCall(wSusp.thread, 1, "call-await");
    expect(watchCall?.callId).toBe("call-await");
    expect(
      applyWatchStepResolved(
        wSusp.thread,
        {
          watchEpoch: 999,
          callId: "call-await",
          resolvedItem: fmtToolOut(watchCall!, { ok: true }),
        },
        NOW,
      ).applied,
    ).toBe(false);
    const watchResolvedOk = applyWatchStepResolved(
      wSusp.thread,
      {
        watchEpoch: 1,
        callId: "call-await",
        resolvedItem: fmtToolOut(watchCall!, { ok: true, settled: ["sub-a"] }),
      },
      NOW,
    );
    expect(watchResolvedOk.applied).toBe(true);
    expect(watchResolvedOk.nextStep).toBe("model");
    expect(watchResolvedOk.thread.trajectory._tag).toBe("Running");
    expect(watchResolvedOk.thread.nextWatchEpoch).toBe(wSusp.thread.nextWatchEpoch + 1);
    expect(peekSuspendedWatchCall(watchResolvedOk.thread, 1, "call-await")).toBeNull();
    expect(
      applyWatchStepResolved(
        watchResolvedOk.thread,
        {
          watchEpoch: 1,
          callId: "call-await",
          resolvedItem: fmtToolOut(watchCall!, { ok: true }),
        },
        NOW,
      ),
    ).toMatchObject({ applied: false, thread: watchResolvedOk.thread });

    const archDec = decideThreadCommand(
      wSusp.thread,
      ThreadCommand.Archive({ commandId: "cmd-arch", exitKind: "cancelled" }),
    );
    if (archDec._tag !== "Archive") throw new Error("expected Archive");
    const archived = applyThreadCommand(
      wSusp.thread,
      ResolvedThreadCommand.Archive({
        commandId: archDec.commandId,
        exitKind: archDec.exitKind,
        diagnostic: null,
      }),
      NOW,
    );
    expect(archived._tag).toBe("Archived");
    if (archived._tag === "Archived") {
      expect(archived.cancelledWatchEpoch).toBe(1);
      expect(archived.cancelledRecord?.status).toBe("cancelled");
      expect(archived.thread.nextWatchEpoch).toBeGreaterThan(wSusp.thread.nextWatchEpoch);
      expect(tryApplyAutoTitle(archived.thread, "Late Auto On Archived", "2026-12-01T00:01:00.000Z")).toEqual({
        applied: false,
        thread: archived.thread,
      });
      expect(applyUserTitle(archived.thread, "Archived Manual Name", "2026-12-01T00:01:00.000Z").applied).toBe(true);
    }

    // Match.tagsExhaustive exhaustiveness sanity check on ThreadCommandDecision
    const sampleDec = decideThreadCommand(wSusp.thread, ThreadCommand.Archive({ commandId: "x" }));
    const matchedTag = Match.value(sampleDec).pipe(
      Match.tagsExhaustive({
        Rejected: () => "Rejected",
        EnqueueFollowUp: () => "EnqueueFollowUp",
        StartTurn: () => "StartTurn",
        Coalesce: () => "Coalesce",
        Steer: () => "Steer",
        Preempt: () => "Preempt",
        Resume: () => "Resume",
        AbortTurn: () => "AbortTurn",
        Rewind: () => "Rewind",
        Archive: () => "Archive",
      }),
    );
    expect(matchedTag).toBe("Archive");

    const autoTitled = tryApplyAutoTitle(makeRootThread(), "Auto Title", NOW);
    expect(autoTitled.applied).toBe(true);
    const userTitled = applyUserTitle(autoTitled.thread, "Manual Title", NOW);
    expect(userTitled.applied).toBe(true);
    expect(tryApplyAutoTitle(userTitled.thread, "Late Auto Title", NOW).applied).toBe(false);
    expect(projectThreadSummary(userTitled.thread).title).toBe("Manual Title");
    expect(projectThreadSummary(userTitled.thread).titleSource).toBe("user");
  });

  it("enforces Gear 1 -> Gear 2 TTFT closure on recordFirstVisibleText, subagent Coalesce authorizedRefs union, and Stage 2 StartTurn/Coalesce unauthorized_source guards", () => {
    // 1) Gear 1 -> Gear 2 TTFT transition via recordFirstVisibleText:
    const ttftDraft = startDraftViaCommand(makeRootThread(), {
      turnId: "ttft-1",
      inputItems: [{ role: "user", content: "Stream first visible text" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "ttft-1", frozenInstructions: "sys", seenBoardRev: 0 }),
    }).thread;
    expect(
      decideThreadCommand(
        ttftDraft,
        ThreadCommand.Submit({
          commandId: "cmd-pre-ttft-sub",
          prompt: "Before TTFT",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
      )._tag,
    ).toBe("Coalesce");
    expect(
      decideThreadCommand(
        ttftDraft,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-pre-ttft-intr", mode: "coalesce", text: "Merge" }),
      )._tag,
    ).toBe("Coalesce");

    const afterTtft = recordFirstVisibleText(ttftDraft, "ttft-1", 1);
    expect(afterTtft.applied).toBe(true);
    if (
      !TrajectoryState.$is("Running")(afterTtft.thread.trajectory) ||
      !RunningPhase.$is("AwaitingModel")(afterTtft.thread.trajectory.draft.phase)
    ) {
      throw new Error("expected Running AwaitingModel");
    }
    expect(afterTtft.thread.trajectory.draft.phase.visibleTextEmitted).toBe(true);
    // Idempotent second call returns applied: false and preserves reference identity!
    expect(recordFirstVisibleText(afterTtft.thread, "ttft-1", 1)).toEqual({
      applied: false,
      thread: afterTtft.thread,
    });

    // Lossless inflight.json bijection preserves visibleTextEmitted: true!
    const ttftSnap = buildInflightSnapshotFromThread(afterTtft.thread);
    expect(ttftSnap?.draftPhase).toEqual({
      kind: "awaiting_model",
      responseId: null,
      visibleTextEmitted: true,
    });
    const hydratedAfterTtft = hydrateThreadFromPersistence(
      projectPersistedThreadSnapshot(afterTtft.thread),
      ttftSnap,
    );
    if (
      !TrajectoryState.$is("Running")(hydratedAfterTtft.trajectory) ||
      !RunningPhase.$is("AwaitingModel")(hydratedAfterTtft.trajectory.draft.phase)
    ) {
      throw new Error("expected Running AwaitingModel");
    }
    expect(hydratedAfterTtft.trajectory.draft.phase.visibleTextEmitted).toBe(true);

    // Post-TTFT: Gear 1 Coalesce window is CLOSED -> Submit(coalesce_or_steer) & Interrupt(coalesce) route to Steer,
    // and direct Stage 2 applyThreadCommand(Coalesce) rejects with coalesce_window_closed!
    expect(
      decideThreadCommand(
        afterTtft.thread,
        ThreadCommand.Submit({
          commandId: "cmd-post-ttft-sub",
          prompt: "After TTFT",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
      )._tag,
    ).toBe("Steer");
    expect(
      decideThreadCommand(
        afterTtft.thread,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "cmd-post-ttft-intr", mode: "coalesce", text: "Steer now" }),
      )._tag,
    ).toBe("Steer");
    expect(
      applyThreadCommand(
        afterTtft.thread,
        ResolvedThreadCommand.Coalesce({
          commandId: "cmd-direct-coalesce-closed",
          source: "user",
          refs: [],
          draftStart: {
            turnId: "ttft-2",
            inputItems: [{ role: "user", content: "Illegal post-TTFT coalesce" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "ttft-2", frozenInstructions: "sys", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toEqual({
      _tag: "Rejected",
      commandId: "cmd-direct-coalesce-closed",
      reason: "coalesce_window_closed",
      thread: afterTtft.thread,
    });

    // 2) Stage 2 direct StartTurn negative unauthorized_source checks (bypassing decideThreadCommand):
    const idleRoot = makeRootThread();
    const idleSub = makeSubagentThread({ allowedRefs: ["doc:seed_init"] });
    expect(
      applyThreadCommand(
        idleSub,
        ResolvedThreadCommand.StartTurn({
          commandId: "cmd-sub-spoof-user",
          command: ThreadCommand.Submit({
            commandId: "cmd-sub-spoof-user",
            prompt: "User cannot start subagent",
            source: "user",
            busyPolicy: "coalesce_or_steer",
            refs: ["doc:spoof_ref"],
          }),
          draftStart: {
            turnId: "st-illegal-1",
            inputItems: [{ role: "user", content: "User cannot start subagent" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "st-illegal-1", frozenInstructions: "sub", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toEqual({
      _tag: "Rejected",
      commandId: "cmd-sub-spoof-user",
      reason: "unauthorized_source",
      thread: idleSub,
    });
    expect(
      applyThreadCommand(
        idleRoot,
        ResolvedThreadCommand.StartTurn({
          commandId: "cmd-root-spoof-parent",
          command: ThreadCommand.Submit({
            commandId: "cmd-root-spoof-parent",
            prompt: "Parent cannot start root",
            source: "parent",
            busyPolicy: "coalesce_or_steer",
          }),
          draftStart: {
            turnId: "rt-illegal-1",
            inputItems: [{ role: "user", content: "Parent cannot start root" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "rt-illegal-1", frozenInstructions: "sys", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toEqual({
      _tag: "Rejected",
      commandId: "cmd-root-spoof-parent",
      reason: "unauthorized_source",
      thread: idleRoot,
    });

    // 3) Subagent Coalesce with refs merges refs into authorizedRefs monotonically (and rejects unauthorized Stage 2 Coalesce sources):
    const subRunning = startDraftViaCommand(
      idleSub,
      {
        turnId: "sub-coal-1",
        inputItems: [{ role: "user", content: "Initial subagent task" }],
        configuration: cfgOpenAI,
        framePlan: FramePlan.OpenFreshFrame({ startTurnId: "sub-coal-1", frozenInstructions: "sub", seenBoardRev: 0 }),
      },
      ["doc:start_ref"],
      false,
      "parent",
    ).thread;
    expect(
      applyThreadCommand(
        subRunning,
        ResolvedThreadCommand.Coalesce({
          commandId: "cmd-sub-coal-spoof",
          source: "user",
          refs: ["doc:illegal_user_coal"],
          draftStart: {
            turnId: "sub-coal-bad",
            inputItems: [{ role: "user", content: "Spoof" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "sub-coal-bad", frozenInstructions: "sub", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toEqual({
      _tag: "Rejected",
      commandId: "cmd-sub-coal-spoof",
      reason: "unauthorized_source",
      thread: subRunning,
    });
    expect(
      applyThreadCommand(
        subRunning,
        ResolvedThreadCommand.Coalesce({
          commandId: "cmd-sub-intr-refs",
          source: null,
          refs: ["doc:intr_cannot_inject_refs"],
          draftStart: {
            turnId: "sub-intr-bad",
            inputItems: [{ role: "user", content: "Bad interrupt refs" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "sub-intr-bad", frozenInstructions: "sub", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toEqual({
      _tag: "Rejected",
      commandId: "cmd-sub-intr-refs",
      reason: "unauthorized_source",
      thread: subRunning,
    });

    const subCoalDec = decideThreadCommand(
      subRunning,
      ThreadCommand.Submit({
        commandId: "cmd-sub-coal-ok",
        prompt: "Expand with extra reference",
        source: "parent",
        busyPolicy: "coalesce_or_steer",
        refs: ["doc:coalesce_sub_ref"],
      }),
    );
    expect(subCoalDec).toEqual(
      expect.objectContaining({
        _tag: "Coalesce",
        commandId: "cmd-sub-coal-ok",
        source: "parent",
        refs: ["doc:coalesce_sub_ref"],
      }),
    );
    if (subCoalDec._tag !== "Coalesce") throw new Error("expected Coalesce");
    const subCoalApplied = applyThreadCommand(
      subRunning,
      ResolvedThreadCommand.Coalesce({
        commandId: subCoalDec.commandId,
        source: subCoalDec.source,
        refs: subCoalDec.refs,
        draftStart: {
          turnId: "sub-coal-2",
          inputItems: [{ role: "user", content: "Initial subagent task\n\nExpand with extra reference" }],
          configuration: cfgOpenAI,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: "sub-coal-2", frozenInstructions: "sub", seenBoardRev: 0 }),
        },
      }),
      NOW,
    );
    expect(subCoalApplied._tag).toBe("Coalesced");
    if (subCoalApplied._tag === "Coalesced") {
      expect(subCoalApplied.cancelledRecord.turnId).toBe("sub-coal-1");
      expect(subCoalApplied.cancelledRecord.response).toEqual({ coalesced: true, localStop: true });
      if (!TrajectoryState.$is("Running")(subCoalApplied.thread.trajectory)) throw new Error("expected Running");
      expect(subCoalApplied.thread.trajectory.draft.lineage.fork).toEqual({
        kind: "coalesce",
        sourceTurnId: "sub-coal-1",
      });
      expect([...(subCoalApplied.thread.authorizedRefs ?? [])].sort()).toEqual([
        "doc:coalesce_sub_ref",
        "doc:seed_init",
        "doc:start_ref",
        "mem:topics/reading-craft.md",
      ]);
    }

    // 4) Exhaustive Stage 1 & Stage 2 negative guard matrix + applyWatchStepResolved / peekSuspendedWatchCall negative cases:
    for (const mode of ["coalesce", "preempt_step", "abort_turn"] as const) {
      expect(
        decideThreadCommand(
          idleRoot,
          ThreadCommand.Interrupt({ actorId: "user", commandId: `intr-idle-${mode}`, mode }),
        ),
      ).toEqual({ _tag: "Rejected", commandId: `intr-idle-${mode}`, reason: "not_running" });
    }
    expect(
      decideThreadCommand(
        ttftDraft,
        ThreadCommand.Submit({
          commandId: "cmd-model-preempt",
          prompt: "Preempt model step",
          source: "user",
          busyPolicy: "preempt",
        }),
      ),
    ).toEqual({
      _tag: "Preempt",
      commandId: "cmd-model-preempt",
      prompt: "Preempt model step",
      refs: undefined,
      source: "user",
      missingCalls: [],
    });

    // Build Suspended(AskingUser), Suspended(AskingParent), Suspended(AwaitingApproval), Suspended(AwaitingThreads), and Archived states:
    const mkSuspended = (baseThread: Thread, turnId: string, source: "user" | "parent", reason: SuspendReason): Thread => {
      const started = startDraftViaCommand(
        baseThread,
        {
          turnId,
          inputItems: [{ role: "user", content: "Q" }],
          configuration: cfgOpenAI,
          framePlan: FramePlan.OpenFreshFrame({ startTurnId: turnId, frozenInstructions: "sys", seenBoardRev: 0 }),
        },
        undefined,
        false,
        source,
      ).thread;
      const fc = applyModelStepResult(
        started,
        ModelStepResult.FunctionCalls({
          turnId,
          stepEpoch: 1,
          responseId: `${turnId}-r0`,
          calls: [{ callId: `${turnId}-c1`, itemId: `${turnId}-fc1`, name: "gate_tool", rawArguments: {}, nativeCallItem: { id: `${turnId}-fc1` } }],
          stepItems: [{ id: `${turnId}-fc1`, type: "function_call" }],
          response: null,
          usage: null,
        }),
        NOW,
      );
      if (fc._tag !== "DispatchTools") throw new Error("expected DispatchTools");
      const susp = applyToolStepOutcome(
        fc.thread,
        ToolStepOutcome.Deferred({
          turnId,
          stepEpoch: fc.stepEpoch,
          callId: `${turnId}-c1`,
          reason,
          deadlineAt: null,
          completedToolResults: [],
          mintedRefs: [],
          newlySeenDocRefs: [],
          retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
          nextLoopState: emptyIdenticalCallLoopState(),
        }),
        NOW,
      );
      if (susp._tag !== "Suspended") throw new Error("expected Suspended");
      return susp.thread;
    };

    const suspAskUser = mkSuspended(
      makeRootThread({ mountSubagentControl: true, mountApprovalGate: true }),
      "neg-au",
      "user",
      SuspendReason.AskingUser({ question: "Proceed?" }),
    );
    const suspAskParent = mkSuspended(
      makeSubagentThread({ allowedRefs: ["doc:seed_init"] }),
      "neg-ap",
      "parent",
      SuspendReason.AskingParent({ question: "Parent?" }),
    );
    const suspApproval = mkSuspended(
      makeRootThread({ mountApprovalGate: true }),
      "neg-app",
      "user",
      SuspendReason.AwaitingApproval({ ticketId: "tkt-1", actionSummary: "write" }),
    );
    const suspWatch = mkSuspended(
      makeRootThread({ mountSubagentControl: true }),
      "neg-w",
      "user",
      SuspendReason.AwaitingThreads({ gate: ThreadGateSpec.All({ threadIds: ["sub-1"] }) }),
    );
    const archivedRootOut = applyThreadCommand(
      idleRoot,
      ResolvedThreadCommand.Archive({ commandId: "arch-neg", exitKind: "completed", diagnostic: null }),
      NOW,
    );
    if (archivedRootOut._tag !== "Archived") throw new Error("expected Archived");
    const archivedRoot = archivedRootOut.thread;

    // Suspended(AskingUser) + Submit(rollover: true) MUST enqueue follow-up rather than interactively resuming!
    expect(
      decideThreadCommand(
        suspAskUser,
        ThreadCommand.Submit({
          commandId: "cmd-susp-rollover",
          prompt: "Start fresh frame after answer",
          source: "user",
          busyPolicy: "coalesce_or_steer",
          rollover: true,
        }),
      )._tag,
    ).toBe("EnqueueFollowUp");

    // Negative peekSuspendedWatchCall & applyWatchStepResolved on mismatched callId, Idle, Archived, and non-AwaitingThreads Suspended states:
    const validWatchCall = peekSuspendedWatchCall(suspWatch, 1, "neg-w-c1")!;
    expect(validWatchCall.callId).toBe("neg-w-c1");
    expect(
      applyWatchStepResolved(
        suspWatch,
        { watchEpoch: 1, callId: "wrong-call-id", resolvedItem: fmtToolOut(validWatchCall, { ok: true }) },
        NOW,
      ),
    ).toEqual({
      applied: false,
      cancelledWatchEpoch: null,
      nextStep: null,
      stepEpoch: null,
      thread: suspWatch,
    });
    for (const nonWatchThread of [idleRoot, ttftDraft, archivedRoot, suspAskUser, suspAskParent, suspApproval]) {
      expect(peekSuspendedWatchCall(nonWatchThread, 1, "neg-w-c1")).toBeNull();
      expect(
        applyWatchStepResolved(
          nonWatchThread,
          { watchEpoch: 1, callId: "neg-w-c1", resolvedItem: fmtToolOut(validWatchCall, { ok: true }) },
          NOW,
        ),
      ).toEqual({
        applied: false,
        cancelledWatchEpoch: null,
        nextStep: null,
        stepEpoch: null,
        thread: nonWatchThread,
      });
    }

    // Stage 2 Preempt & Steer authority checks + positive subagent Preempt authorizedRefs union:
    expect(
      applyThreadCommand(
        subRunning,
        ResolvedThreadCommand.Preempt({
          commandId: "preempt-sub-spoof-user",
          source: "user",
          refs: ["doc:spoof"],
          steerItems: [],
          synthesizedToolResults: [],
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "preempt-sub-spoof-user", reason: "unauthorized_source", thread: subRunning });
    expect(
      applyThreadCommand(
        ttftDraft,
        ResolvedThreadCommand.Preempt({
          commandId: "preempt-root-spoof-parent",
          source: "parent",
          refs: [],
          steerItems: [],
          synthesizedToolResults: [],
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "preempt-root-spoof-parent", reason: "unauthorized_source", thread: ttftDraft });
    expect(
      applyThreadCommand(
        subRunning,
        ResolvedThreadCommand.Preempt({
          commandId: "preempt-intr-smuggle-refs",
          source: null,
          refs: ["doc:intr_smuggled"],
          steerItems: [],
          synthesizedToolResults: [],
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "preempt-intr-smuggle-refs", reason: "unauthorized_source", thread: subRunning });
    const subPreemptOk = applyThreadCommand(
      subRunning,
      ResolvedThreadCommand.Preempt({
        commandId: "preempt-sub-parent-ok",
        source: "parent",
        refs: ["doc:preempt_sub_ref"],
        steerItems: [{ role: "user", content: "<steer_update>Pivot</steer_update>" }],
        synthesizedToolResults: [],
      }),
      NOW,
    );
    expect(subPreemptOk._tag).toBe("Preempted");
    expect(subPreemptOk.thread.authorizedRefs?.has("doc:preempt_sub_ref")).toBe(true);

    expect(
      applyThreadCommand(
        subRunning,
        ResolvedThreadCommand.Steer({
          commandId: "steer-sub-spoof-user",
          source: "user",
          refs: ["doc:spoof"],
          steerItems: [{ role: "user", content: "<steer_update>Bad</steer_update>" }],
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "steer-sub-spoof-user", reason: "unauthorized_source", thread: subRunning });
    expect(
      applyThreadCommand(
        ttftDraft,
        ResolvedThreadCommand.Steer({
          commandId: "steer-root-spoof-parent",
          source: "parent",
          refs: [],
          steerItems: [{ role: "user", content: "<steer_update>Bad</steer_update>" }],
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "steer-root-spoof-parent", reason: "unauthorized_source", thread: ttftDraft });
    expect(
      applyThreadCommand(
        subRunning,
        ResolvedThreadCommand.Steer({
          commandId: "steer-intr-smuggle-refs",
          source: null,
          refs: ["doc:intr_smuggled"],
          steerItems: [{ role: "user", content: "<steer_update>Bad</steer_update>" }],
        }),
        NOW,
      ),
    ).toEqual({ _tag: "Rejected", commandId: "steer-intr-smuggle-refs", reason: "unauthorized_source", thread: subRunning });

    // Full Stage 2 trajectory-mismatch & Archived absorption matrix across all 9 ResolvedThreadCommand variants:
    const sampleDraftStart: DraftStartInput = {
      turnId: "s2-t",
      inputItems: [{ role: "user", content: "hi" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "s2-t", frozenInstructions: "sys", seenBoardRev: 0 }),
    };
    const sampleSubmit = ThreadCommand.Submit({
      commandId: "s2-cmd",
      prompt: "hi",
      source: "user",
      busyPolicy: "coalesce_or_steer",
    });
    const allStage2Commands: readonly ResolvedThreadCommand[] = [
      ResolvedThreadCommand.EnqueueFollowUp({ commandId: "s2-efu", command: sampleSubmit }),
      ResolvedThreadCommand.StartTurn({ commandId: "s2-start", command: sampleSubmit, draftStart: sampleDraftStart }),
      ResolvedThreadCommand.Coalesce({ commandId: "s2-coal", source: "user", refs: [], draftStart: sampleDraftStart }),
      ResolvedThreadCommand.Steer({ commandId: "s2-steer", source: "user", refs: [], steerItems: [{ role: "user", content: "s" }] }),
      ResolvedThreadCommand.Preempt({ commandId: "s2-preempt", source: "user", refs: [], steerItems: [], synthesizedToolResults: [] }),
      ResolvedThreadCommand.Resume({ commandId: "s2-res", callId: "neg-au-c1", source: "user", refs: undefined, resolvedItem: { type: "function_call_output", call_id: "neg-au-c1", output: { ok: true } } }),
      ResolvedThreadCommand.AbortTurn({ commandId: "s2-abort", auditReason: { localStop: true } }),
      ResolvedThreadCommand.Rewind({
        commandId: "s2-rew",
        toTurnId: "t-1",
        resetContextStart: false,
        target: { turnId: "t-1", turnCount: 1, frame: { startTurnId: "t-1", frozenInstructions: "sys", foldedThroughTurnId: null, seenBoardRev: 0 } },
      }),
      ResolvedThreadCommand.Archive({ commandId: "s2-arch", exitKind: "completed", diagnostic: null }),
    ];
    for (const s2Cmd of allStage2Commands) {
      expect(applyThreadCommand(archivedRoot, s2Cmd, NOW)).toEqual({
        _tag: "Rejected",
        commandId: s2Cmd.commandId,
        reason: "already_archived",
        thread: archivedRoot,
      });
    }
    // Non-matching trajectories on Idle, Running, and Suspended:
    expect(applyThreadCommand(ttftDraft, allStage2Commands[1]!, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_idle" });
    expect(applyThreadCommand(suspAskUser, allStage2Commands[1]!, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_idle" });
    for (const runningOnlyCmd of [allStage2Commands[2]!, allStage2Commands[3]!, allStage2Commands[4]!]) {
      expect(applyThreadCommand(idleRoot, runningOnlyCmd, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_running" });
      expect(applyThreadCommand(suspAskUser, runningOnlyCmd, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_running" });
    }
    expect(applyThreadCommand(idleRoot, allStage2Commands[0]!, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_running" });
    expect(applyThreadCommand(idleRoot, allStage2Commands[6]!, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_running" });
    expect(applyThreadCommand(idleRoot, allStage2Commands[5]!, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_suspended" });
    expect(applyThreadCommand(ttftDraft, allStage2Commands[5]!, NOW)).toMatchObject({ _tag: "Rejected", reason: "not_suspended" });
    expect(
      applyThreadCommand(
        suspAskUser,
        ResolvedThreadCommand.Resume({
          commandId: "s2-res-bad-call",
          callId: "wrong-id",
          source: "user",
          refs: undefined,
          resolvedItem: { type: "function_call_output", call_id: "wrong-id", output: { ok: true } },
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "mismatched_call_id" });
    expect(
      applyThreadCommand(
        suspAskUser,
        ResolvedThreadCommand.Resume({
          commandId: "s2-res-bad-src",
          callId: "neg-au-c1",
          source: "parent",
          refs: undefined,
          resolvedItem: { type: "function_call_output", call_id: "neg-au-c1", output: { ok: true } },
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "unauthorized_source" });

    // 5) Gear 1 Coalesce closure when interactionIndex >= 1 (with visibleTextEmitted === false) & on AwaitingTools:
    const fcOnTtft = applyModelStepResult(
      ttftDraft,
      ModelStepResult.FunctionCalls({
        turnId: "ttft-1",
        stepEpoch: 1,
        responseId: "ttft-r0",
        calls: [{ callId: "c-step0", itemId: "fc-step0", name: "read_web", rawArguments: {}, nativeCallItem: { id: "fc-step0" } }],
        stepItems: [{ id: "fc-step0", type: "function_call" }],
        response: null,
        usage: null,
      }),
      NOW,
    );
    if (fcOnTtft._tag !== "DispatchTools") throw new Error("expected DispatchTools");
    // Direct Stage 2 Coalesce on AwaitingTools MUST reject with coalesce_window_closed!
    expect(
      applyThreadCommand(
        fcOnTtft.thread,
        ResolvedThreadCommand.Coalesce({
          commandId: "coal-awaiting-tools",
          source: "user",
          refs: [],
          draftStart: {
            turnId: "ttft-illegal-tools",
            inputItems: [{ role: "user", content: "No coalesce in AwaitingTools" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "ttft-illegal-tools", frozenInstructions: "sys", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "coalesce_window_closed" });

    // Complete tool batch -> Running(AwaitingModel) with interactionIndex === 1 & visibleTextEmitted === false!
    const postToolContinue = applyToolStepOutcome(
      fcOnTtft.thread,
      ToolStepOutcome.Completed({
        turnId: "ttft-1",
        stepEpoch: fcOnTtft.stepEpoch,
        toolResults: [{ callId: "c-step0", item: { type: "function_call_output", call_id: "c-step0", output: { ok: true } } }],
        mintedRefs: [],
        newlySeenDocRefs: [],
        retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
        nextLoopState: emptyIdenticalCallLoopState(),
        loopSteerItems: [],
        terminateIncomplete: null,
      }),
      NOW,
    );
    if (postToolContinue._tag !== "Continue") throw new Error("expected Continue");
    if (
      !TrajectoryState.$is("Running")(postToolContinue.thread.trajectory) ||
      !RunningPhase.$is("AwaitingModel")(postToolContinue.thread.trajectory.draft.phase)
    ) {
      throw new Error("expected Running AwaitingModel");
    }
    expect(postToolContinue.thread.trajectory.draft.interactionIndex).toBe(1);
    expect(postToolContinue.thread.trajectory.draft.phase.visibleTextEmitted).toBe(false);
    expect(
      decideThreadCommand(
        postToolContinue.thread,
        ThreadCommand.Submit({
          commandId: "sub-post-tool-idx1",
          prompt: "Must steer, never coalesce!",
          source: "user",
          busyPolicy: "coalesce_or_steer",
        }),
      )._tag,
    ).toBe("Steer");
    expect(
      decideThreadCommand(
        postToolContinue.thread,
        ThreadCommand.Interrupt({ actorId: "user", commandId: "intr-post-tool-idx1", mode: "coalesce" }),
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "coalesce_window_closed" });
    expect(
      applyThreadCommand(
        postToolContinue.thread,
        ResolvedThreadCommand.Coalesce({
          commandId: "coal-post-tool-idx1",
          source: "user",
          refs: [],
          draftStart: {
            turnId: "ttft-illegal-idx1",
            inputItems: [{ role: "user", content: "Must not wipe tool prefix!" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "ttft-illegal-idx1", frozenInstructions: "sys", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toMatchObject({ _tag: "Rejected", reason: "coalesce_window_closed" });

    // 6) Stage 2 FramePlan x CommittedBase consistency RangeError guards on StartTurn & Coalesce:
    expect(() =>
      applyThreadCommand(
        idleRoot,
        ResolvedThreadCommand.StartTurn({
          commandId: "fp-bad-open-id",
          command: sampleSubmit,
          draftStart: {
            turnId: "t-actual",
            inputItems: [{ role: "user", content: "hi" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-mismatched", frozenInstructions: "sys", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toThrow(RangeError);
    expect(() =>
      applyThreadCommand(
        idleRoot,
        ResolvedThreadCommand.StartTurn({
          commandId: "fp-bad-adv-on-genesis",
          command: sampleSubmit,
          draftStart: {
            turnId: "t-adv-gen",
            inputItems: [{ role: "user", content: "hi" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.AdvanceSealedFrame({
              startTurnId: "t-0",
              frozenInstructions: "sys",
              foldedThroughTurnId: null,
              seenBoardRev: 0,
            }),
          },
        }),
        NOW,
      ),
    ).toThrow(RangeError);
    expect(() =>
      applyThreadCommand(
        ttftDraft,
        ResolvedThreadCommand.Coalesce({
          commandId: "fp-bad-coal-open-id",
          source: "user",
          refs: [],
          draftStart: {
            turnId: "ttft-2",
            inputItems: [{ role: "user", content: "hi" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.OpenFreshFrame({ startTurnId: "wrong-start", frozenInstructions: "sys", seenBoardRev: 0 }),
          },
        }),
        NOW,
      ),
    ).toThrow(RangeError);

    // Seal a frame on t-sealed-1, then verify AdvanceSealedFrame rejects mutated frozenInstructions / rollover=true / RolloverArmed:
    const doneSealed1 = applyModelStepResult(
      ttftDraft,
      ModelStepResult.Completed({
        turnId: "ttft-1",
        stepEpoch: 1,
        status: "completed",
        items: [{ type: "message", role: "assistant", phase: "final_answer", content: "ok" }],
        responseId: "r-s1",
        response: null,
        diagnostic: null,
        usage: null,
      }),
      NOW,
    );
    if (doneSealed1._tag !== "FinishedTurn") throw new Error("expected FinishedTurn");
    expect(() =>
      applyThreadCommand(
        doneSealed1.thread,
        ResolvedThreadCommand.StartTurn({
          commandId: "fp-bad-mutated-instr",
          command: sampleSubmit,
          draftStart: {
            turnId: "ttft-2",
            inputItems: [{ role: "user", content: "hi" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.AdvanceSealedFrame({
              startTurnId: "ttft-1",
              frozenInstructions: "TAMPERED-MID-FRAME",
              foldedThroughTurnId: null,
              seenBoardRev: 0,
            }),
          },
        }),
        NOW,
      ),
    ).toThrow(RangeError);
    expect(() =>
      applyThreadCommand(
        doneSealed1.thread,
        ResolvedThreadCommand.StartTurn({
          commandId: "fp-bad-rollover-with-advance",
          command: ThreadCommand.Submit({
            commandId: "fp-bad-rollover-with-advance",
            prompt: "hi",
            source: "user",
            busyPolicy: "coalesce_or_steer",
            rollover: true,
          }),
          draftStart: {
            turnId: "ttft-2",
            inputItems: [{ role: "user", content: "hi" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.AdvanceSealedFrame({
              startTurnId: "ttft-1",
              frozenInstructions: "sys",
              foldedThroughTurnId: null,
              seenBoardRev: 0,
            }),
          },
        }),
        NOW,
      ),
    ).toThrow(RangeError);
    const rewArmed = applyThreadCommand(
      doneSealed1.thread,
      ResolvedThreadCommand.Rewind({
        commandId: "rew-arm",
        toTurnId: "ttft-1",
        resetContextStart: true,
        target: { turnId: "ttft-1", turnCount: 1, frame: doneSealed1.committedRecord.frame },
      }),
      NOW,
    );
    if (rewArmed._tag !== "Rewound") throw new Error("expected Rewound");
    expect(() =>
      applyThreadCommand(
        rewArmed.thread,
        ResolvedThreadCommand.StartTurn({
          commandId: "fp-bad-adv-on-armed",
          command: sampleSubmit,
          draftStart: {
            turnId: "ttft-2",
            inputItems: [{ role: "user", content: "hi" }],
            configuration: cfgOpenAI,
            framePlan: FramePlan.AdvanceSealedFrame({
              startTurnId: "ttft-1",
              frozenInstructions: "sys",
              foldedThroughTurnId: null,
              seenBoardRev: 0,
            }),
          },
        }),
        NOW,
      ),
    ).toThrow(RangeError);
  });
});
