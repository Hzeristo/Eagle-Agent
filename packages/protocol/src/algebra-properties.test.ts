import { Match } from "effect";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  BUSY_SUBMIT_POLICIES,
  CellState,
  emptyRetiredWork,
  evaluateThreadGate,
  isCellStateSettled,
  RESOLVE_CALL_SOURCES,
  SuspendReason,
  THREAD_COMMAND_SOURCES,
  THREAD_EXIT_KINDS,
  THREAD_INTERRUPT_MODES,
  ThreadCommand,
  ThreadGateSpec,
  WaitChannel,
  type BusySubmitPolicy,
  type ResolveCallSource,
  type ThreadCommandSource,
  type ThreadExitKind,
  type ThreadInterruptMode,
} from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import { buildFoldedHistoryFromTurns, foldColdTurn } from "./folding.js";
import { canonicalJsonStringify } from "./schema.js";
import { parseSseStream } from "./sse.js";
import {
  applyModelStepError,
  applyModelStepResult,
  applyThreadCommand,
  applyToolStepOutcome,
  applyUserTitle,
  applyWatchStepResolved,
  createThread,
  decideThreadCommand,
  deriveFramePlan,
  ModelStepError,
  ModelStepResult,
  peekSuspendedWatchCall,
  recordFirstVisibleText,
  recordModelResponseId,
  ResolvedThreadCommand,
  RunningPhase,
  threadCommittedBase,
  ThreadTitleState,
  ToolStepOutcome,
  TrajectoryState,
  tryApplyAutoTitle,
  type RewindTarget,
  type Thread,
} from "./thread-algebra.js";
import {
  buildInflightSnapshotFromThread,
  hydrateThreadFromPersistence,
  projectPersistedThreadSnapshot,
  projectThreadCellState,
} from "./thread-projections.js";
import { emptyIdenticalCallLoopState } from "./tool-batch-driver.js";
import type {
  BackendProvider,
  JsonObject,
  NativeItem,
  ProviderFunctionCall,
  ResolvedTurn,
  RunConfigurationSnapshot,
} from "./types.js";
import type { TokenUsage } from "./usage.js";

const pbtUsage = (inputTokens: number, visibleOutputTokens: number): TokenUsage => ({
  inputTokens,
  cachedInputTokens: 0,
  reasoningTokens: 0,
  toolUseTokens: 0,
  visibleOutputTokens,
  totalTokens: inputTokens + visibleOutputTokens,
});

const fmtToolOut = (call: ProviderFunctionCall, output: JsonObject): NativeItem => ({
  type: "function_call_output",
  call_id: call.callId,
  output,
});

function threadsBijectiveEqual(a: Thread, b: Thread): boolean {
  const refsA = a.authorizedRefs ? [...a.authorizedRefs].sort() : null;
  const refsB = b.authorizedRefs ? [...b.authorizedRefs].sort() : null;
  if (canonicalJsonStringify(refsA) !== canonicalJsonStringify(refsB)) return false;
  return (
    canonicalJsonStringify({ ...a, authorizedRefs: null }) ===
    canonicalJsonStringify({ ...b, authorizedRefs: null })
  );
}

async function assertProperty<A>(
  arb: Arbitrary.Arbitrary<A>,
  predicate: (value: A) => boolean | Effect.Effect<boolean>,
  runs = 80,
): Promise<void> {
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(arb, predicate, { runs, seed: 20260507 }),
  );
  const failure = Arbitrary.formatCheckFailure(result);
  expect(failure, failure).toBeUndefined();
}

const safeIdArb = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
).pipe(Arbitrary.map((n) => `id_${n}`));

const suspendReasonArb: Arbitrary.Arbitrary<SuspendReason> = Arbitrary.all({
  tag: Arbitrary.schema(
    Schema.Literals(["AskingParent", "AskingUser", "AwaitingThreads", "AwaitingApproval"]),
  ),
  q: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
}).pipe(
  Arbitrary.map(({ q, tag }) => {
    switch (tag) {
      case "AskingParent":
        return SuspendReason.AskingParent({ question: `Question ${q}?` });
      case "AskingUser":
        return SuspendReason.AskingUser({ question: `User question ${q}?` });
      case "AwaitingThreads":
        return SuspendReason.AwaitingThreads({
          gate: ThreadGateSpec.All({ threadIds: ["sub_1", "sub_2"] }),
        });
      case "AwaitingApproval":
        return SuspendReason.AwaitingApproval({
          ticketId: `tkt_${q}`,
          actionSummary: `Approve ${q}`,
        });
    }
  }),
);

const cellStateArb: Arbitrary.Arbitrary<CellState> = Arbitrary.all({
  tag: Arbitrary.schema(Schema.Literals(["Idle", "Running", "Suspended", "Archived"])),
  n: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
  callId: safeIdArb,
  reason: suspendReasonArb,
  exitKind: Arbitrary.schema(Schema.Literals(THREAD_EXIT_KINDS)),
}).pipe(
  Arbitrary.map(({ callId, exitKind, n, reason, tag }) => {
    switch (tag) {
      case "Idle":
        return CellState.Idle({ turnCount: n });
      case "Running":
        return CellState.Running({
          turnId: `t_${n}`,
          stepIndex: n,
          wchan: WaitChannel.ProviderTtft(),
          retired: emptyRetiredWork(),
        });
      case "Suspended":
        return CellState.Suspended({
          turnId: `t_${n}`,
          pendingCallId: callId,
          reason,
        });
      case "Archived":
        return CellState.Archived({ exitKind: exitKind as ThreadExitKind });
    }
  }),
);

const testCfg: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  store: false,
  stream: true,
  tools: [],
};

const opArb = Arbitrary.all({
  kind: Arbitrary.schema(
    Schema.Literals([
      "submit",
      "interrupt",
      "record_resp",
      "first_text",
      "model_complete",
      "model_fail",
      "model_fc_multi",
      "tool_complete_one",
      "tool_complete_all",
      "tool_incomplete",
      "tool_defer",
      "resolve_call",
      "watch_resolve",
      "rewind",
      "archive",
      "user_title",
      "auto_title",
      "stale_model",
    ]),
  ),
  busyPolicy: Arbitrary.schema(Schema.Literals(BUSY_SUBMIT_POLICIES)),
  interruptMode: Arbitrary.schema(Schema.Literals(THREAD_INTERRUPT_MODES)),
  submitSource: Arbitrary.schema(Schema.Literals(THREAD_COMMAND_SOURCES)),
  resolveSource: Arbitrary.schema(Schema.Literals(RESOLVE_CALL_SOURCES)),
  withInterruptText: Arbitrary.schema(Schema.Boolean),
  rollover: Arbitrary.schema(Schema.Boolean),
  resetContextStart: Arbitrary.schema(Schema.Boolean),
  refIndex: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
  reason: suspendReasonArb,
  boardRev: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20 }))),
});

function makeSyntheticTurn(
  provider: BackendProvider,
  index: number,
  userText: string,
  answerText: string,
  toolPayloadChars: number,
  steerText?: string,
): ResolvedTurn {
  const turnId = `t_${index}`;
  const parentTurnId = index > 0 ? `t_${index - 1}` : null;
  const padding = "x".repeat(toolPayloadChars);
  const frame = {
    startTurnId: "t_0",
    frozenInstructions: "system prompt",
    foldedThroughTurnId: null,
    seenBoardRev: 0,
  };
  if (provider === "openai") {
    return {
      turnId,
      parentTurnId,
      lineage: { parentTurnId },
      frame,
      startedAt: "2026-12-01T00:00:00.000Z",
      at: "2026-12-01T00:00:01.000Z",
      status: "completed",
      configuration: {
        model: "gpt-5.4",
        background: true,
        store: false,
        stream: true,
        tools: [],
      },
      inputItems: [{ type: "message", role: "user", content: userText }],
      outputItems: [
        {
          id: `fc_${index}`,
          type: "function_call",
          call_id: `call_${index}`,
          name: "read_web",
          arguments: JSON.stringify({ url: `https://example.com/${index}` }),
        },
        {
          type: "function_call_output",
          call_id: `call_${index}`,
          output: JSON.stringify({ ok: true, content: padding }),
        },
        ...(steerText
          ? [
              {
                type: "message",
                role: "user",
                content: `<steer_update>${steerText}</steer_update>`,
              },
            ]
          : []),
        {
          id: `msg_${index}`,
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: answerText }],
        },
      ],
    };
  }
  return {
    turnId,
    parentTurnId,
    lineage: { parentTurnId },
    frame,
    startedAt: "2026-12-01T00:00:00.000Z",
    at: "2026-12-01T00:00:01.000Z",
    status: "completed",
    configuration: {
      model: "gemini-3.1-pro-preview",
      background: true,
      store: true,
      stream: true,
      tools: [],
    },
    inputItems: [{ type: "user_input", content: userText }],
    outputItems: [
      {
        type: "thought",
        summary: `Thinking ${padding.slice(0, 60)}`,
        signature: `sig_${padding.slice(0, 80)}`,
      },
      {
        type: "function_call",
        id: `call_${index}`,
        name: "read_web",
        arguments: { url: `https://example.com/${index}` },
      },
      {
        type: "function_result",
        call_id: `call_${index}`,
        result: { ok: true, content: padding },
      },
      ...(steerText
        ? [{ type: "user_input", content: `<steer_update>${steerText}</steer_update>` }]
        : []),
      {
        type: "model_output",
        content: [{ type: "text", text: answerText }],
      },
    ],
  };
}

describe("Core Pure Algebras — effect/Arbitrary Property-Based Verification", () => {
  it("Law 1 & Law 5: decideThreadCommand 4x5 matrix preserves monotonic epochs, monotonic authorizedRefs, Archived absorption, UserTitled lock, SuspendReason x Identity safety, non-completed CommittedBase purity, and 1:1 Thread <-> Persistence bijection across random sequences", async () => {
    const seqArb = Arbitrary.all({
      isSubagent: Arbitrary.schema(Schema.Boolean),
      mountSubagentControl: Arbitrary.schema(Schema.Boolean),
      mountApprovalGate: Arbitrary.schema(Schema.Boolean),
      ops: Arbitrary.array(opArb, { minLength: 10, maxLength: 40 }),
    });

    await assertProperty(
      seqArb,
      ({ isSubagent, mountApprovalGate, mountSubagentControl, ops }) => {
        const now = "2026-12-01T00:00:00.000Z";
        let thread: Thread = createThread({
          threadId: isSubagent ? "sub-pbt" : "root-pbt",
          parentThreadId: isSubagent ? "root-parent" : null,
          sourceTurnRef: isSubagent ? "turn:root-parent/t0" : null,
          binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
          title: null,
          objective: isSubagent ? "PBT check" : null,
          mountPersonalMemory: !isSubagent,
          mountWorkingBoardWrite: !isSubagent,
          mountSubagentControl,
          mountApprovalGate,
          allowedRefs: isSubagent ? ["doc:init"] : null,
          rubricRefs: isSubagent ? ["mem:topics/reading-craft.md"] : [],
          createdAt: now,
        });

        const completedTargets: RewindTarget[] = [];
        let turnSeq = 0;
        let cmdSeq = 0;

        const materializePlan = (cmd: ThreadCommand, boardRev: number, rollover: boolean): Thread => {
          const decision = decideThreadCommand(thread, cmd);
          return Match.value(decision).pipe(
            Match.tagsExhaustive({
              Rejected: () => thread,
              EnqueueFollowUp: (d) =>
                applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.EnqueueFollowUp({
                    commandId: d.commandId,
                    command: d.command,
                  }),
                  now,
                ).thread,
              AbortTurn: (d) =>
                applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.AbortTurn({
                    commandId: d.commandId,
                    auditReason: d.auditReason,
                  }),
                  now,
                ).thread,
              Archive: (d) =>
                applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.Archive({
                    commandId: d.commandId,
                    exitKind: d.exitKind,
                    diagnostic: null,
                  }),
                  now,
                ).thread,
              StartTurn: (d) => {
                turnSeq += 1;
                const turnId = `t_${turnSeq}`;
                return applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.StartTurn({
                    commandId: d.commandId,
                    command: d.command,
                    draftStart: {
                      turnId,
                      inputItems: [{ role: "user", content: `Q${turnSeq}` }],
                      configuration: testCfg,
                      framePlan: deriveFramePlan(threadCommittedBase(thread), {
                        turnId,
                        freshInstructions: `sys_${turnSeq}`,
                        currentBoardRev: boardRev,
                        nextFoldedThroughTurnId: completedTargets.at(-1)?.turnId ?? null,
                        rollover: d.rollover,
                      }),
                    },
                  }),
                  now,
                ).thread;
              },
              Coalesce: (d) => {
                turnSeq += 1;
                const turnId = `t_${turnSeq}`;
                return applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.Coalesce({
                    commandId: d.commandId,
                    source: d.source,
                    refs: d.refs,
                    draftStart: {
                      turnId,
                      inputItems: [{ role: "user", content: d.prompt ?? `M${turnSeq}` }],
                      configuration: testCfg,
                      framePlan: deriveFramePlan(threadCommittedBase(thread), {
                        turnId,
                        freshInstructions: `sys_${turnSeq}`,
                        currentBoardRev: boardRev,
                        nextFoldedThroughTurnId: completedTargets.at(-1)?.turnId ?? null,
                        rollover,
                      }),
                    },
                  }),
                  now,
                ).thread;
              },
              Steer: (d) =>
                applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.Steer({
                    commandId: d.commandId,
                    source: d.source,
                    refs: d.refs,
                    steerItems: [{ role: "user", content: `<steer_update>${d.prompt}</steer_update>` }],
                  }),
                  now,
                ).thread,
              Preempt: (d) =>
                applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.Preempt({
                    commandId: d.commandId,
                    source: d.source,
                    refs: d.refs,
                    steerItems: d.prompt
                      ? [{ role: "user", content: `<steer_update>${d.prompt}</steer_update>` }]
                      : [],
                    synthesizedToolResults: d.missingCalls.map((c) => ({
                      callId: c.callId,
                      item: fmtToolOut(c, { ok: false, preempted: true }),
                    })),
                  }),
                  now,
                ).thread,
              Resume: (d) =>
                applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.Resume({
                    commandId: d.commandId,
                    callId: d.call.callId,
                    source: d.source,
                    refs: d.refs,
                    resolvedItem: fmtToolOut(d.call, d.output),
                  }),
                  now,
                ).thread,
              Rewind: (d) => {
                const target = completedTargets.find((t) => t.turnId === d.toTurnId)!;
                return applyThreadCommand(
                  thread,
                  ResolvedThreadCommand.Rewind({
                    commandId: d.commandId,
                    toTurnId: d.toTurnId,
                    resetContextStart: d.resetContextStart,
                    target,
                  }),
                  now,
                ).thread;
              },
            }),
          );
        };

        for (const op of ops) {
          cmdSeq += 1;
          const prev = thread;
          const prevRefs = prev.authorizedRefs ? new Set(prev.authorizedRefs) : null;
          const prevWasArchived = TrajectoryState.$is("Archived")(prev.trajectory);
          const prevWasUserTitled = ThreadTitleState.$is("UserTitled")(prev.titleState);
          const prevBaseJson = JSON.stringify(threadCommittedBase(prev));
          const ref: EntityRef = `doc:r_${op.refIndex}`;

          let mustKeepBaseUnchanged = false;

          switch (op.kind) {
            case "submit": {
              const source = op.submitSource as ThreadCommandSource;
              const expectedAllowedSource = isSubagent ? source === "parent" : source !== "parent";
              const submitCmd = ThreadCommand.Submit({
                commandId: `cmd_${cmdSeq}`,
                prompt: `P_${cmdSeq}`,
                source,
                busyPolicy: op.busyPolicy as BusySubmitPolicy,
                ...(op.rollover ? { rollover: true } : {}),
                refs: [ref],
              });
              const preDecision = decideThreadCommand(prev, submitCmd);
              thread = materializePlan(submitCmd, op.boardRev, op.rollover);
              if (
                isSubagent &&
                (preDecision._tag === "StartTurn" ||
                  preDecision._tag === "Coalesce" ||
                  preDecision._tag === "Steer" ||
                  preDecision._tag === "Preempt")
              ) {
                if (!thread.authorizedRefs?.has(ref)) return false;
              }
              if (expectedAllowedSource && op.rollover && TrajectoryState.$is("Running")(prev.trajectory)) {
                const checkRoll = decideThreadCommand(
                  prev,
                  ThreadCommand.Submit({
                    commandId: `cmd_chk_${cmdSeq}`,
                    prompt: `P_${cmdSeq}`,
                    source,
                    busyPolicy: op.busyPolicy as BusySubmitPolicy,
                    rollover: true,
                    refs: [ref],
                  }),
                );
                if (checkRoll._tag !== "EnqueueFollowUp") return false;
              }
              if (!expectedAllowedSource && thread !== prev) return false;
              mustKeepBaseUnchanged = true;
              break;
            }
            case "interrupt": {
              thread = materializePlan(
                ThreadCommand.Interrupt({
                  actorId: "user",
                  commandId: `intr_${cmdSeq}`,
                  mode: op.interruptMode as ThreadInterruptMode,
                  ...(op.withInterruptText ? { text: `intr_${cmdSeq}` } : {}),
                }),
                op.boardRev,
                false,
              );
              mustKeepBaseUnchanged = true;
              break;
            }
            case "record_resp": {
              if (
                TrajectoryState.$is("Running")(thread.trajectory) &&
                RunningPhase.$is("AwaitingModel")(thread.trajectory.draft.phase)
              ) {
                const d = thread.trajectory.draft;
                thread = recordModelResponseId(thread, d.turnId, d.stepEpoch, `resp_${d.stepEpoch}`, now).thread;
              } else {
                const rejected = recordModelResponseId(thread, "stale_turn", 1, "resp_stale", now);
                if (rejected.applied || rejected.thread !== prev) return false;
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "first_text": {
              if (
                TrajectoryState.$is("Running")(thread.trajectory) &&
                RunningPhase.$is("AwaitingModel")(thread.trajectory.draft.phase)
              ) {
                const d = thread.trajectory.draft;
                const wasEmitted = thread.trajectory.draft.phase.visibleTextEmitted;
                const ttft = recordFirstVisibleText(thread, d.turnId, d.stepEpoch);
                if (wasEmitted) {
                  if (ttft.applied || ttft.thread !== prev) return false;
                } else {
                  if (!ttft.applied) return false;
                  if (
                    !TrajectoryState.$is("Running")(ttft.thread.trajectory) ||
                    !RunningPhase.$is("AwaitingModel")(ttft.thread.trajectory.draft.phase) ||
                    !ttft.thread.trajectory.draft.phase.visibleTextEmitted
                  ) {
                    return false;
                  }
                  const postTtftDec = decideThreadCommand(
                    ttft.thread,
                    ThreadCommand.Interrupt({
                      actorId: "user",
                      commandId: `intr_ttft_${cmdSeq}`,
                      mode: "coalesce",
                      text: "after-ttft",
                    }),
                  );
                  if (postTtftDec._tag !== "Steer") return false;
                }
                thread = ttft.thread;
              } else {
                const rejected = recordFirstVisibleText(thread, "stale_turn", 1);
                if (rejected.applied || rejected.thread !== prev) return false;
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "model_complete": {
              if (TrajectoryState.$is("Running")(thread.trajectory)) {
                const d = thread.trajectory.draft;
                const prevFollowUps = d.pendingFollowUps.length;
                const res = applyModelStepResult(
                  thread,
                  ModelStepResult.Completed({
                    turnId: d.turnId,
                    stepEpoch: d.stepEpoch,
                    status: "completed",
                    items: [{ type: "message", role: "assistant", phase: "final_answer", content: "ok" }],
                    responseId: `resp_${d.stepEpoch}`,
                    response: null,
                    diagnostic: null,
                    usage: pbtUsage(10, 5),
                  }),
                  now,
                );
                if (res._tag === "FinishedTurn") {
                  if (res.drainFollowUps.length !== prevFollowUps) return false;
                  if (res.bookedUsage?.stepEpoch !== d.stepEpoch) return false;
                  if (res.advancesBase) {
                    completedTargets.push({
                      turnId: res.committedRecord.turnId,
                      turnCount: completedTargets.length + 1,
                      frame: res.committedRecord.frame,
                    });
                  }
                }
                thread = res.thread;
              }
              break;
            }
            case "model_fail": {
              if (TrajectoryState.$is("Running")(thread.trajectory)) {
                const d = thread.trajectory.draft;
                const prevFollowUps = d.pendingFollowUps.length;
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
                  now,
                );
                if (res._tag === "FinishedTurn") {
                  if (res.advancesBase || res.drainFollowUps.length !== prevFollowUps) return false;
                }
                thread = res.thread;
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "model_fc_multi": {
              if (TrajectoryState.$is("Running")(thread.trajectory)) {
                const d = thread.trajectory.draft;
                const c1 = `call_${d.stepEpoch}_a`;
                const c2 = `call_${d.stepEpoch}_b`;
                thread = applyModelStepResult(
                  thread,
                  ModelStepResult.FunctionCalls({
                    turnId: d.turnId,
                    stepEpoch: d.stepEpoch,
                    responseId: `resp_${d.stepEpoch}`,
                    calls: [
                      { callId: c1, itemId: `fc_${c1}`, name: "tool_a", rawArguments: { k: 1 }, nativeCallItem: { id: `fc_${c1}` } },
                      { callId: c2, itemId: `fc_${c2}`, name: "tool_b", rawArguments: { k: 2 }, nativeCallItem: { id: `fc_${c2}` } },
                    ],
                    stepItems: [{ id: `fc_${c1}`, type: "function_call" }, { id: `fc_${c2}`, type: "function_call" }],
                    response: null,
                    usage: pbtUsage(7, 3),
                  }),
                  now,
                ).thread;
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "tool_complete_one": {
              if (TrajectoryState.$is("Running")(thread.trajectory)) {
                const d = thread.trajectory.draft;
                if (RunningPhase.$is("AwaitingTools")(d.phase) && d.phase.pendingCalls.length > 0) {
                  const toolsPhase = d.phase;
                  const firstMissing = toolsPhase.pendingCalls.find(
                    (c) => !toolsPhase.toolResults.some((r) => r.callId === c.callId),
                  );
                  if (firstMissing) {
                    thread = applyToolStepOutcome(
                      thread,
                      ToolStepOutcome.Completed({
                        turnId: d.turnId,
                        stepEpoch: d.stepEpoch,
                        toolResults: [{ callId: firstMissing.callId, item: fmtToolOut(firstMissing, { ok: true }) }],
                        mintedRefs: [ref],
                        newlySeenDocRefs: [ref],
                        retiredDelta: { artifactsWritten: 1, stateCommits: 1 },
                        nextLoopState: emptyIdenticalCallLoopState(),
                        loopSteerItems: [],
                        terminateIncomplete: null,
                      }),
                      now,
                    ).thread;
                  }
                }
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "tool_complete_all": {
              if (TrajectoryState.$is("Running")(thread.trajectory)) {
                const d = thread.trajectory.draft;
                if (RunningPhase.$is("AwaitingTools")(d.phase)) {
                  thread = applyToolStepOutcome(
                    thread,
                    ToolStepOutcome.Completed({
                      turnId: d.turnId,
                      stepEpoch: d.stepEpoch,
                      toolResults: d.phase.pendingCalls.map((c) => ({
                        callId: c.callId,
                        item: fmtToolOut(c, { ok: true }),
                      })),
                      mintedRefs: [ref],
                      newlySeenDocRefs: [ref],
                      retiredDelta: { artifactsWritten: 2, stateCommits: 1 },
                      nextLoopState: emptyIdenticalCallLoopState(),
                      loopSteerItems: [],
                      terminateIncomplete: null,
                    }),
                    now,
                  ).thread;
                }
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "tool_incomplete": {
              if (TrajectoryState.$is("Running")(thread.trajectory)) {
                const d = thread.trajectory.draft;
                if (RunningPhase.$is("AwaitingTools")(d.phase)) {
                  const prevFollowUps = d.pendingFollowUps.length;
                  const res = applyToolStepOutcome(
                    thread,
                    ToolStepOutcome.Completed({
                      turnId: d.turnId,
                      stepEpoch: d.stepEpoch,
                      toolResults: d.phase.pendingCalls.map((c) => ({
                        callId: c.callId,
                        item: fmtToolOut(c, { ok: false }),
                      })),
                      mintedRefs: [],
                      newlySeenDocRefs: [],
                      retiredDelta: { artifactsWritten: 0, stateCommits: 0 },
                      nextLoopState: emptyIdenticalCallLoopState(),
                      loopSteerItems: [],
                      terminateIncomplete: "identical_tool_call_loop",
                    }),
                    now,
                  );
                  if (res._tag === "FinishedIncomplete" && res.drainFollowUps.length !== prevFollowUps) {
                    return false;
                  }
                  thread = res.thread;
                }
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "tool_defer": {
              if (TrajectoryState.$is("Running")(thread.trajectory)) {
                const d = thread.trajectory.draft;
                if (RunningPhase.$is("AwaitingTools")(d.phase) && d.phase.pendingCalls.length > 0) {
                  const targetCall = d.phase.pendingCalls[0]!;
                  const reasonAllowedBySpec =
                    (op.reason._tag === "AskingParent" && isSubagent) ||
                    (op.reason._tag === "AskingUser" && !isSubagent) ||
                    (op.reason._tag === "AwaitingThreads" && mountSubagentControl) ||
                    (op.reason._tag === "AwaitingApproval" && mountApprovalGate);
                  const deferredOutcome = ToolStepOutcome.Deferred({
                    turnId: d.turnId,
                    stepEpoch: d.stepEpoch,
                    callId: targetCall.callId,
                    reason: op.reason,
                    deadlineAt: "2026-12-01T00:05:00.000Z",
                    completedToolResults: [],
                    mintedRefs: [ref],
                    newlySeenDocRefs: [],
                    retiredDelta: { artifactsWritten: 1, stateCommits: 2 },
                    nextLoopState: emptyIdenticalCallLoopState(),
                  });
                  if (!reasonAllowedBySpec) {
                    let threwRange = false;
                    try {
                      applyToolStepOutcome(thread, deferredOutcome, now);
                    } catch (e) {
                      threwRange = e instanceof RangeError;
                    }
                    if (!threwRange) return false;
                  } else {
                    thread = applyToolStepOutcome(thread, deferredOutcome, now).thread;
                    if (!TrajectoryState.$is("Suspended")(thread.trajectory)) {
                      return false;
                    }
                  }
                }
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "resolve_call": {
              const wasSuspended = TrajectoryState.$is("Suspended")(thread.trajectory)
                ? thread.trajectory.gate
                : null;
              const callId = wasSuspended ? wasSuspended.pendingCallId : "stale_call";
              const rSource = op.resolveSource as ResolveCallSource;
              thread = materializePlan(
                ThreadCommand.ResolveCall({
                  commandId: `res_${cmdSeq}`,
                  callId,
                  output: { ok: true },
                  refs: [ref],
                  source: rSource,
                }),
                op.boardRev,
                false,
              );
              if (!wasSuspended) {
                if (thread !== prev) return false;
              } else {
                const validSource =
                  rSource === "timeout" ||
                  (wasSuspended.reason._tag === "AskingUser" && rSource === "user") ||
                  (wasSuspended.reason._tag === "AskingParent" && rSource === "parent") ||
                  (wasSuspended.reason._tag === "AwaitingThreads" && rSource === "watch") ||
                  (wasSuspended.reason._tag === "AwaitingApproval" && rSource === "approval");
                if (!validSource && thread !== prev) return false;
                if (rSource !== "parent") {
                  const prevSize = prev.authorizedRefs?.size ?? -1;
                  const nextSize = thread.authorizedRefs?.size ?? -1;
                  if (nextSize !== prevSize) return false;
                }
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "watch_resolve": {
              if (TrajectoryState.$is("Suspended")(thread.trajectory)) {
                const g = thread.trajectory.gate;
                if (g.watchEpoch !== null) {
                  const call = peekSuspendedWatchCall(thread, g.watchEpoch, g.pendingCallId);
                  if (!call) return false;
                  const watchRes = applyWatchStepResolved(
                    thread,
                    {
                      watchEpoch: g.watchEpoch,
                      callId: g.pendingCallId,
                      resolvedItem: fmtToolOut(call, { ok: true }),
                    },
                    now,
                  );
                  if (!watchRes.applied || !TrajectoryState.$is("Running")(watchRes.thread.trajectory)) {
                    return false;
                  }
                  thread = watchRes.thread;
                }
              }
              mustKeepBaseUnchanged = true;
              break;
            }
            case "rewind": {
              const targetId =
                completedTargets.length > 0
                  ? completedTargets[op.refIndex % completedTargets.length]!.turnId
                  : "genesis-ghost";
              thread = materializePlan(
                ThreadCommand.Rewind({
                  commandId: `rew_${cmdSeq}`,
                  toTurnId: targetId,
                  resetContextStart: op.resetContextStart,
                }),
                op.boardRev,
                false,
              );
              if ((isSubagent || completedTargets.length === 0) && thread !== prev) return false;
              break;
            }
            case "archive": {
              thread = materializePlan(
                ThreadCommand.Archive({ commandId: `arch_${cmdSeq}`, exitKind: "completed" }),
                op.boardRev,
                false,
              );
              mustKeepBaseUnchanged = true;
              break;
            }
            case "user_title": {
              thread = applyUserTitle(thread, `User Title ${op.refIndex}`, now).thread;
              mustKeepBaseUnchanged = true;
              break;
            }
            case "auto_title": {
              thread = tryApplyAutoTitle(thread, `Auto Title ${op.refIndex}`, now).thread;
              mustKeepBaseUnchanged = true;
              break;
            }
            case "stale_model": {
              const stale = applyModelStepResult(
                thread,
                ModelStepResult.Completed({
                  turnId: "stale-turn-id",
                  stepEpoch: 0,
                  status: "completed",
                  items: [],
                  responseId: null,
                  response: null,
                  diagnostic: null,
                  usage: pbtUsage(1, 1),
                }),
                now,
              );
              if (stale._tag !== "Stale" || stale.thread !== thread) return false;
              mustKeepBaseUnchanged = true;
              break;
            }
          }

          if (thread.nextStepEpoch < prev.nextStepEpoch) return false;
          if (thread.nextWatchEpoch < prev.nextWatchEpoch) return false;

          if (!isSubagent && thread.authorizedRefs !== null) return false;
          if (prevRefs !== null) {
            if (thread.authorizedRefs === null) return false;
            for (const r of prevRefs) {
              if (!thread.authorizedRefs.has(r)) return false;
            }
          }

          if (prevWasArchived && !TrajectoryState.$is("Archived")(thread.trajectory)) {
            return false;
          }
          if (
            prevWasArchived &&
            (op.kind === "submit" ||
              op.kind === "interrupt" ||
              op.kind === "resolve_call" ||
              op.kind === "rewind" ||
              op.kind === "archive") &&
            thread !== prev
          ) {
            return false;
          }
          if (
            TrajectoryState.$is("Running")(prev.trajectory) &&
            RunningPhase.$is("AwaitingTools")(prev.trajectory.draft.phase) &&
            (op.kind === "submit" || op.kind === "interrupt")
          ) {
            const coalCheck = decideThreadCommand(
              prev,
              ThreadCommand.Interrupt({ actorId: "user", commandId: "chk_coal", mode: "coalesce", text: "x" }),
            );
            if (coalCheck._tag === "Coalesce") return false;
          }

          if (op.kind === "auto_title" && (prevWasUserTitled || prevWasArchived)) {
            if (thread !== prev) {
              return false;
            }
          }

          // Independent structural SuspendReason x Identity oracle (never calling validateSuspendReasonForIdentity):
          if (TrajectoryState.$is("Suspended")(thread.trajectory)) {
            const r = thread.trajectory.gate.reason;
            if (r._tag === "AskingParent" && thread.identity.parentThreadId === null) return false;
            if (r._tag === "AskingUser" && thread.identity.parentThreadId !== null) return false;
            if (r._tag === "AwaitingThreads" && !thread.identity.capabilities.mountSubagentControl) return false;
            if (r._tag === "AwaitingApproval" && !thread.identity.capabilities.mountApprovalGate) return false;
          }

          if (mustKeepBaseUnchanged && JSON.stringify(threadCommittedBase(thread)) !== prevBaseJson) {
            return false;
          }

          // Law 5 (Lossless Persistence Roundtrip Bijection at EVERY reachable state):
          const cs = projectThreadCellState(thread);
          const rowSnap = projectPersistedThreadSnapshot(thread);
          const inflight = buildInflightSnapshotFromThread(thread);
          if (cs._tag === "Idle" || cs._tag === "Archived") {
            if (inflight !== null) return false;
          } else if (inflight === null) {
            return false;
          }
          const roundtripped = hydrateThreadFromPersistence(rowSnap, inflight);
          if (!threadsBijectiveEqual(roundtripped, thread)) return false;
        }
        return true;
      },
      120,
    );
  });

  it("Law 2: evaluateThreadGate is monotone under transitions into settled states (Idle/Archived)", async () => {
    const gateArb = Arbitrary.all({
      kind: Arbitrary.schema(Schema.Literals(["All", "Quorum", "FirstSuspended"])),
      required: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
      s1: cellStateArb,
      s2: cellStateArb,
      s3: cellStateArb,
    });

    await assertProperty(
      gateArb,
      ({ kind, required, s1, s2, s3 }) => {
        const ids = ["t1", "t2", "t3"];
        const gate: ThreadGateSpec =
          kind === "All"
            ? ThreadGateSpec.All({ threadIds: ids })
            : kind === "Quorum"
              ? ThreadGateSpec.Quorum({ threadIds: ids, required })
              : ThreadGateSpec.FirstSuspended({ threadIds: ids });
        const before = new Map<string, CellState>([
          ["t1", s1],
          ["t2", s2],
          ["t3", s3],
        ]);
        const after = new Map<string, CellState>([
          ["t1", isCellStateSettled(s1) ? s1 : CellState.Idle({ turnCount: 1 })],
          ["t2", s2],
          ["t3", s3],
        ]);
        const satBefore = evaluateThreadGate(gate, before);
        const satAfter = evaluateThreadGate(gate, after);
        return !satBefore || satAfter;
      },
      100,
    );
  });

  it("Law 3: parseSseStream is invariant to arbitrary UTF-8 byte chunk boundaries", async () => {
    const sseArb = Arbitrary.all({
      frames: Arbitrary.array(
        Arbitrary.all({
          id: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999 }))),
          event: Arbitrary.schema(
            Schema.Literals([
              "ThreadStateChanged",
              "TurnStreamDelta",
              "TurnCommitted",
              "WorkspaceResourceChanged",
            ]),
          ),
          text: Arbitrary.schema(Schema.Literals(["hello", "中文片段", "a:b:c", "line"])),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      cutPoints: Arbitrary.array(
        Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 }))),
        { minLength: 1, maxLength: 12 },
      ),
    });

    await assertProperty(
      sseArb,
      ({ cutPoints, frames }) =>
        Effect.promise(async () => {
          const wire = frames
            .map((f) => `id: ${f.id}\nevent: ${f.event}\ndata: ${JSON.stringify(f)}\n\n`)
            .join("");
          const bytes = new TextEncoder().encode(wire);

          const toAsync = async function* (items: readonly Uint8Array[]) {
            for (const c of items) yield c;
          };

          const single: unknown[] = [];
          for await (const frame of parseSseStream(toAsync([bytes]))) {
            single.push(frame);
          }

          const chunks: Uint8Array[] = [];
          let offset = 0;
          for (const step of cutPoints) {
            if (offset >= bytes.length) break;
            const end = Math.min(bytes.length, offset + step);
            chunks.push(bytes.subarray(offset, end));
            offset = end;
          }
          if (offset < bytes.length) chunks.push(bytes.subarray(offset));

          const chunked: unknown[] = [];
          for await (const frame of parseSseStream(toAsync(chunks))) {
            chunked.push(frame);
          }
          return JSON.stringify(chunked) === JSON.stringify(single);
        }),
      60,
    );
  });

  it("Law 4: 180k mechanical folding preserves user/steer/final_answer text verbatim and is deterministic/idempotent", async () => {
    const historyArb = Arbitrary.all({
      provider: Arbitrary.schema(Schema.Literals(["openai", "gemini"])),
      turnCount: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 6 }))),
      triggerChars: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 2_500 }))),
      payloadChars: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 900 }))),
      includeSteer: Arbitrary.schema(Schema.Boolean),
    });

    await assertProperty(
      historyArb,
      ({ includeSteer, payloadChars, provider, triggerChars, turnCount }) => {
        const turns: ResolvedTurn[] = [];
        for (let i = 0; i < turnCount; i += 1) {
          turns.push(
            makeSyntheticTurn(
              provider,
              i,
              `USER_TOKEN_${i}`,
              `FINAL_ANSWER_TOKEN_${i}`,
              payloadChars,
              includeSteer && i === 0 ? `STEER_TOKEN_${i}` : undefined,
            ),
          );
        }

        const plan1 = buildFoldedHistoryFromTurns(
          turns,
          provider,
          turns.at(-1)!.turnId,
          null,
          triggerChars,
        );
        const plan2 = buildFoldedHistoryFromTurns(
          turns,
          provider,
          turns.at(-1)!.turnId,
          null,
          triggerChars,
        );

        if (JSON.stringify(plan1) !== JSON.stringify(plan2)) return false;

        const serialized = JSON.stringify(plan1.history);
        for (let i = 0; i < turnCount; i += 1) {
          if (!serialized.includes(`USER_TOKEN_${i}`)) return false;
          if (!serialized.includes(`FINAL_ANSWER_TOKEN_${i}`)) return false;
        }
        if (includeSteer && !serialized.includes("STEER_TOKEN_0")) return false;

        const foldedCold = JSON.stringify(foldColdTurn(turns[0]!, provider));
        return (
          foldedCold.includes("USER_TOKEN_0") &&
          foldedCold.includes("FINAL_ANSWER_TOKEN_0") &&
          !foldedCold.includes("x".repeat(payloadChars))
        );
      },
      60,
    );
  });
});
