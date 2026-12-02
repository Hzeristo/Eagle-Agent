import { Match } from "effect";
import {
  CellState,
  type ThreadMountPolicy,
  type ThreadSummarySnapshot,
} from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import {
  committedBaseCoords,
  FramePlan,
  RunningPhase,
  threadCommittedBase,
  threadTitleColumns,
  TrajectoryState,
  type AwaitingToolsPhase,
  type CommittedBase,
  type PausedTurnDraft,
  type SuspendGate,
  type Thread,
  type ThreadCapabilities,
  type ThreadTitleState,
  type TurnDraft,
} from "./thread-algebra.js";
import {
  JOURNAL_SCHEMA_VERSION,
  type InflightDeferredCall,
  type InflightToolResult,
  type InflightTurnSnapshot,
  type JsonObject,
  type NativeItem,
  type PersistedDraftPhase,
  type PersistedFramePlan,
  type SessionBinding,
  type StepUsageRecord,
  type TerminalStatus,
  type TurnCommittedRecord,
  type TurnFrameCoordinates,
} from "./types.js";
import { summarizeTurnUsage, type TokenUsage } from "./usage.js";
import { omitUndefined } from "./utils.js";

/** Pure persistence-layer row shape of `state.sqlite` `threads` table (`docs/daemon-architecture-design.md` §2.1). */
export interface PersistedThreadSnapshot {
  readonly archivedAt: string | null;
  readonly authorizedRefs: ReadonlySet<EntityRef> | null;
  readonly base: CommittedBase;
  readonly binding: SessionBinding;
  readonly capabilities: ThreadCapabilities;
  readonly createdAt: string;
  readonly maxToolRounds: number;
  readonly nextStepEpoch: number;
  readonly nextWatchEpoch: number;
  readonly objective: string | null;
  readonly parentThreadId: string | null;
  readonly sourceTurnRef: EntityRef | null;
  readonly state: CellState;
  readonly threadId: string;
  readonly titleState: ThreadTitleState;
  readonly updatedAt: string;
}

export function framePlanToCoordinates(plan: FramePlan): TurnFrameCoordinates {
  return Match.value(plan).pipe(
    Match.tagsExhaustive({
      OpenFreshFrame: ({ frozenInstructions, seenBoardRev, startTurnId }) => ({
        startTurnId,
        frozenInstructions,
        foldedThroughTurnId: null,
        seenBoardRev,
      }),
      AdvanceSealedFrame: ({
        foldedThroughTurnId,
        frozenInstructions,
        seenBoardRev,
        startTurnId,
      }) => ({
        startTurnId,
        frozenInstructions,
        foldedThroughTurnId,
        seenBoardRev,
      }),
    }),
  );
}

export function framePlanToPersisted(plan: FramePlan): PersistedFramePlan {
  return Match.value(plan).pipe(
    Match.tagsExhaustive({
      OpenFreshFrame: ({ frozenInstructions, seenBoardRev, startTurnId }) => ({
        kind: "open_fresh" as const,
        startTurnId,
        frozenInstructions,
        seenBoardRev,
      }),
      AdvanceSealedFrame: ({
        foldedThroughTurnId,
        frozenInstructions,
        seenBoardRev,
        startTurnId,
      }) => ({
        kind: "advance_sealed" as const,
        startTurnId,
        frozenInstructions,
        foldedThroughTurnId,
        seenBoardRev,
      }),
    }),
  );
}

export function framePlanFromPersisted(plan: PersistedFramePlan): FramePlan {
  return plan.kind === "open_fresh"
    ? FramePlan.OpenFreshFrame({
        startTurnId: plan.startTurnId,
        frozenInstructions: plan.frozenInstructions,
        seenBoardRev: plan.seenBoardRev,
      })
    : FramePlan.AdvanceSealedFrame({
        startTurnId: plan.startTurnId,
        frozenInstructions: plan.frozenInstructions,
        foldedThroughTurnId: plan.foldedThroughTurnId,
        seenBoardRev: plan.seenBoardRev,
      });
}

/** Immutable static capability topology stored once in SQLite `threads.mount_policy_json` (excludes dynamic `authorizedRefs`). */
export function projectStaticMountPolicy(
  caps: ThreadCapabilities,
): ThreadMountPolicy {
  return omitUndefined({
    mountPersonalMemory: caps.mountPersonalMemory,
    mountWorkingBoardWrite: caps.mountWorkingBoardWrite,
    mountSubagentControl: caps.mountSubagentControl,
    mountSandboxArtifact: caps.mountSandboxArtifact ? true : undefined,
    mountApprovalGate: caps.mountApprovalGate ? true : undefined,
    rubricRefs: caps.rubricRefs.length > 0 ? [...caps.rubricRefs] : undefined,
  });
}

/** External read-projection DTO combining immutable static capabilities with dynamic `authorizedRefs`. */
export function projectThreadMountPolicy(thread: Thread): ThreadMountPolicy {
  return omitUndefined({
    ...projectStaticMountPolicy(thread.identity.capabilities),
    allowedRefs:
      thread.authorizedRefs === null
        ? undefined
        : [...thread.authorizedRefs].sort(),
  });
}

export function projectThreadCellState(thread: Thread): CellState {
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: ({ base }) =>
        CellState.Idle({ turnCount: committedBaseCoords(base).turnCount }),
      Running: ({ draft }) =>
        CellState.Running({
          turnId: draft.turnId,
          stepIndex: draft.interactionIndex,
          wchan: draft.wchan,
          retired: draft.retired,
        }),
      Suspended: ({ gate, paused }) =>
        CellState.Suspended(
          omitUndefined({
            turnId: paused.turnId,
            pendingCallId: gate.pendingCallId,
            reason: gate.reason,
            deadlineAt: gate.deadlineAt ?? undefined,
          }),
        ),
      Archived: ({ diagnostic, exitKind }) =>
        CellState.Archived(
          omitUndefined({ exitKind, diagnostic: diagnostic ?? undefined }),
        ),
    }),
  );
}

export function projectPersistedThreadSnapshot(
  thread: Thread,
): PersistedThreadSnapshot {
  const archivedAt = Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => null,
      Running: () => null,
      Suspended: () => null,
      Archived: (arch) => arch.archivedAt,
    }),
  );
  return {
    threadId: thread.identity.threadId,
    parentThreadId: thread.identity.parentThreadId,
    sourceTurnRef: thread.identity.sourceTurnRef,
    titleState: thread.titleState,
    objective: thread.identity.objective,
    binding: thread.identity.binding,
    state: projectThreadCellState(thread),
    maxToolRounds: thread.identity.maxToolRounds,
    capabilities: {
      ...thread.identity.capabilities,
      rubricRefs: [...thread.identity.capabilities.rubricRefs],
    },
    authorizedRefs:
      thread.authorizedRefs === null ? null : new Set(thread.authorizedRefs),
    base: threadCommittedBase(thread),
    nextStepEpoch: thread.nextStepEpoch,
    nextWatchEpoch: thread.nextWatchEpoch,
    createdAt: thread.identity.createdAt,
    updatedAt: thread.updatedAt,
    archivedAt,
  };
}

export function projectThreadSummary(thread: Thread): ThreadSummarySnapshot {
  const { headTurnId, sealed } = committedBaseCoords(
    threadCommittedBase(thread),
  );
  const { title, titleSource } = threadTitleColumns(thread.titleState);
  return omitUndefined({
    threadId: thread.identity.threadId,
    parentThreadId: thread.identity.parentThreadId,
    title: title ?? undefined,
    titleSource: titleSource ?? undefined,
    objective: thread.identity.objective ?? undefined,
    binding: thread.identity.binding,
    state: projectThreadCellState(thread),
    headTurnId,
    contextStartTurnId: sealed?.startTurnId ?? null,
    seenBoardRev: sealed?.seenBoardRev ?? 0,
    mountPolicy: projectThreadMountPolicy(thread),
    createdAt: thread.identity.createdAt,
    updatedAt: thread.updatedAt,
  });
}

export interface InflightStreamCursors {
  readonly lastSequenceNumber?: number;
  readonly providerEventId?: string;
  readonly providerState?: JsonObject;
  readonly reducedItems?: readonly NativeItem[];
}

export function buildInflightSnapshotFromThread(
  thread: Thread,
  streamCursors?: InflightStreamCursors,
): InflightTurnSnapshot | null {
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => null,
      Archived: () => null,
      Running: ({ draft }) =>
        draftToInflight(
          thread.identity.threadId,
          thread.authorizedRefs,
          draft,
          null,
          thread.updatedAt,
          streamCursors,
        ),
      Suspended: ({ gate, paused }) =>
        draftToInflight(
          thread.identity.threadId,
          thread.authorizedRefs,
          paused,
          gate,
          thread.updatedAt,
          streamCursors,
        ),
    }),
  );
}

function draftToInflight(
  threadId: string,
  authorizedRefs: ReadonlySet<EntityRef> | null,
  draft: TurnDraft,
  gate: SuspendGate | null,
  updatedAt: string,
  cursors?: InflightStreamCursors,
): InflightTurnSnapshot {
  const phaseInfo = Match.value(draft.phase).pipe(
    Match.tagsExhaustive({
      AwaitingModel: ({ responseId, visibleTextEmitted }) => ({
        draftPhase: {
          kind: "awaiting_model" as const,
          responseId,
          visibleTextEmitted,
        } satisfies PersistedDraftPhase,
        responseId: responseId ?? undefined,
        reducedItems: cursors?.reducedItems ? [...cursors.reducedItems] : [],
        toolResults: [] as InflightToolResult[],
      }),
      AwaitingTools: ({ pendingCalls, responseId, stepItems, toolResults }) => ({
        draftPhase: {
          kind: "awaiting_tools" as const,
          responseId,
          pendingCalls: [...pendingCalls],
          stepItems: [...stepItems],
          toolResults: [...toolResults],
        } satisfies PersistedDraftPhase,
        responseId,
        reducedItems: [...stepItems],
        toolResults: [...toolResults],
      }),
    }),
  );
  const pendingDeferredCall: InflightDeferredCall | undefined =
    gate !== null
      ? omitUndefined({
          callId: gate.pendingCallId,
          reason: gate.reason,
          deadlineAt: gate.deadlineAt ?? undefined,
          watchEpoch: gate.watchEpoch ?? undefined,
          parkedFollowUps: [...gate.parkedFollowUps],
        })
      : undefined;
  return omitUndefined({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: threadId,
    turnId: draft.turnId,
    stepEpoch: draft.stepEpoch,
    startedAt: draft.startedAt,
    updatedAt,
    authorizedRefs: authorizedRefs === null ? null : [...authorizedRefs].sort(),
    lineage: draft.lineage,
    framePlan: framePlanToPersisted(draft.framePlan),
    draftPhase: phaseInfo.draftPhase,
    configuration: draft.configuration,
    inputItems: [...draft.inputItems],
    interactionIndex: draft.interactionIndex,
    status: "in_progress" as const,
    lastSequenceNumber: cursors?.lastSequenceNumber ?? -1,
    prefix: [...draft.prefix],
    reducedItems: phaseInfo.reducedItems,
    toolResults: phaseInfo.toolResults,
    responseId: phaseInfo.responseId,
    providerEventId: cursors?.providerEventId,
    providerState: cursors?.providerState,
    stepUsages: [...draft.stepUsages],
    pendingDeferredCall,
    retired: draft.retired,
    seenDocRefs: [...draft.seenDocRefs],
    loopState: {
      lastKey: draft.loopState.lastKey,
      streak: draft.loopState.streak,
      seenCallIds: [...draft.loopState.seenCallIds],
    },
    pendingSteers: [...draft.pendingSteers],
    pendingFollowUps: [...draft.pendingFollowUps],
    wchan: draft.wchan,
  });
}

function hydrateBaseDraftFields(
  inflight: InflightTurnSnapshot,
): Omit<TurnDraft, "phase"> {
  return {
    turnId: inflight.turnId,
    parentTurnId: inflight.lineage.parentTurnId,
    lineage: inflight.lineage,
    startedAt: inflight.startedAt,
    framePlan: framePlanFromPersisted(inflight.framePlan),
    configuration: inflight.configuration,
    inputItems: [...inflight.inputItems],
    prefix: [...inflight.prefix],
    interactionIndex: inflight.interactionIndex,
    stepEpoch: inflight.stepEpoch,
    stepUsages: [...inflight.stepUsages],
    wchan: inflight.wchan,
    retired: inflight.retired,
    seenDocRefs: [...inflight.seenDocRefs],
    loopState: {
      lastKey: inflight.loopState.lastKey,
      streak: inflight.loopState.streak,
      seenCallIds: [...inflight.loopState.seenCallIds],
    },
    pendingSteers: [...inflight.pendingSteers],
    pendingFollowUps: [...inflight.pendingFollowUps],
  };
}

function hydrateRunningPhase(phase: PersistedDraftPhase): RunningPhase {
  return phase.kind === "awaiting_model"
    ? RunningPhase.AwaitingModel({
        responseId: phase.responseId,
        visibleTextEmitted: phase.visibleTextEmitted,
      })
    : RunningPhase.AwaitingTools({
        responseId: phase.responseId,
        pendingCalls: [...phase.pendingCalls],
        stepItems: [...phase.stepItems],
        toolResults: [...phase.toolResults],
      });
}

/**
 * Exact lossless inverse of `(projectPersistedThreadSnapshot, buildInflightSnapshotFromThread)`.
 * Reconstructs `Thread` across `Idle | Running | Suspended | Archived` with 0 field loss.
 */
export function hydrateThreadFromPersistence(
  row: PersistedThreadSnapshot,
  inflight: InflightTurnSnapshot | null,
): Thread {
  const trajectory: TrajectoryState = Match.value(row.state).pipe(
    Match.tagsExhaustive({
      Idle: () => TrajectoryState.Idle({ base: row.base }),
      Archived: ({ diagnostic, exitKind }) =>
        TrajectoryState.Archived({
          base: row.base,
          archivedAt: row.archivedAt ?? row.updatedAt,
          exitKind,
          diagnostic: diagnostic ?? null,
        }),
      Running: () =>
        inflight === null
          ? TrajectoryState.Idle({ base: row.base })
          : TrajectoryState.Running({
              base: row.base,
              draft: {
                ...hydrateBaseDraftFields(inflight),
                phase: hydrateRunningPhase(inflight.draftPhase),
              },
            }),
      Suspended: () => {
        if (
          inflight === null ||
          inflight.pendingDeferredCall === undefined ||
          inflight.draftPhase.kind !== "awaiting_tools"
        ) {
          return TrajectoryState.Idle({ base: row.base });
        }
        const def = inflight.pendingDeferredCall;
        const toolsPhase: AwaitingToolsPhase = {
          _tag: "AwaitingTools",
          responseId: inflight.draftPhase.responseId,
          pendingCalls: [...inflight.draftPhase.pendingCalls],
          stepItems: [...inflight.draftPhase.stepItems],
          toolResults: [...inflight.draftPhase.toolResults],
        };
        const paused: PausedTurnDraft = {
          ...hydrateBaseDraftFields(inflight),
          phase: toolsPhase,
        };
        const gate: SuspendGate = {
          pendingCallId: def.callId,
          reason: def.reason,
          deadlineAt: def.deadlineAt ?? null,
          watchEpoch: def.watchEpoch ?? null,
          parkedFollowUps: [...def.parkedFollowUps],
        };
        return TrajectoryState.Suspended({
          base: row.base,
          paused,
          gate,
        });
      },
    }),
  );

  return {
    identity: {
      threadId: row.threadId,
      parentThreadId: row.parentThreadId,
      sourceTurnRef: row.sourceTurnRef,
      binding: row.binding,
      objective: row.objective,
      maxToolRounds: row.maxToolRounds,
      capabilities: {
        ...row.capabilities,
        rubricRefs: [...row.capabilities.rubricRefs],
      },
      createdAt: row.createdAt,
    },
    titleState: row.titleState,
    authorizedRefs:
      row.authorizedRefs === null
        ? null
        : new Set([
            ...row.authorizedRefs,
            ...(inflight?.authorizedRefs ?? []),
          ]),
    trajectory,
    nextStepEpoch: row.nextStepEpoch,
    nextWatchEpoch: row.nextWatchEpoch,
    updatedAt: row.updatedAt,
  };
}

export function appendStepUsageRecord(
  existing: readonly StepUsageRecord[],
  stepEpoch: number,
  usage: TokenUsage | null,
): readonly StepUsageRecord[] {
  if (usage === null || existing.some((u) => u.stepEpoch === stepEpoch)) {
    return existing;
  }
  return [...existing, { stepEpoch, usage }];
}

export function buildCommittedRecordFromDraft(
  threadId: string,
  draft: TurnDraft,
  opts: {
    readonly aborted?: true;
    readonly at: string;
    readonly error?: JsonObject | null;
    readonly extraUsage?: StepUsageRecord | null;
    readonly outputItems: readonly NativeItem[];
    readonly response?: JsonObject | null;
    readonly responseId?: string | null;
    readonly status: TerminalStatus;
  },
): TurnCommittedRecord {
  const stepUsages = opts.extraUsage
    ? appendStepUsageRecord(
        draft.stepUsages,
        opts.extraUsage.stepEpoch,
        opts.extraUsage.usage,
      )
    : draft.stepUsages;
  const defaultRespId = Match.value(draft.phase).pipe(
    Match.tagsExhaustive({
      AwaitingModel: ({ responseId }) => responseId,
      AwaitingTools: ({ responseId }) => responseId,
    }),
  );
  return omitUndefined({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: "turn.committed" as const,
    sessionId: threadId,
    turnId: draft.turnId,
    startedAt: draft.startedAt,
    at: opts.at,
    lineage: draft.lineage,
    frame: framePlanToCoordinates(draft.framePlan),
    configuration: draft.configuration,
    inputItems: [...draft.inputItems],
    status: opts.status,
    outputItems: [...opts.outputItems],
    responseId: opts.responseId ?? defaultRespId ?? undefined,
    response: opts.response ?? undefined,
    error: opts.error ?? undefined,
    aborted: opts.aborted,
    stepUsages: stepUsages.length > 0 ? stepUsages : undefined,
    usage:
      stepUsages.length > 0
        ? summarizeTurnUsage(stepUsages.map((u) => u.usage))
        : undefined,
  });
}
