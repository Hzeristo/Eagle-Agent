import { Cause, Data, Exit, Match } from "effect";
import {
  emptyRetiredWork,
  SuspendReason,
  WaitChannel,
  type ErrorRecord,
  type ResolveCallSource,
  type RetiredWork,
  type ThreadCommand,
  type ThreadCommandSource,
  type ThreadExitKind,
  type ThreadTitleSource,
} from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import {
  appendStepUsageRecord,
  buildCommittedRecordFromDraft,
  framePlanToCoordinates,
} from "./thread-projections.js";
import { emptyIdenticalCallLoopState, type IdenticalCallLoopState } from "./tool-batch-driver.js";
import type {
  InflightToolResult,
  JsonObject,
  NativeItem,
  ProviderFunctionCall,
  RunConfigurationSnapshot,
  SessionBinding,
  StepUsageRecord,
  TerminalStatus,
  TurnCommittedRecord,
  TurnFrameCoordinates,
  TurnLineage,
} from "./types.js";
import type { TokenUsage } from "./usage.js";
import { omitUndefined } from "./utils.js";

// ---------------------------------------------------------------------------
// §1 Immutable Identity, Orthogonal TitleState & Coupled Trajectory ADTs
// ---------------------------------------------------------------------------

export interface ThreadCapabilities {
  readonly mountApprovalGate: boolean;
  readonly mountPersonalMemory: boolean;
  readonly mountSandboxArtifact: boolean;
  readonly mountSubagentControl: boolean;
  readonly mountWorkingBoardWrite: boolean;
  readonly rubricRefs: readonly EntityRef[];
}

export interface ThreadIdentity {
  readonly binding: SessionBinding;
  readonly capabilities: ThreadCapabilities;
  readonly createdAt: string;
  readonly maxToolRounds: number;
  readonly objective: string | null;
  readonly parentThreadId: string | null;
  readonly sourceTurnRef: EntityRef | null;
  readonly threadId: string;
}

export type ThreadTitleState = Data.TaggedEnum<{
  Untitled: {};
  AutoTitled: { readonly title: string };
  UserTitled: { readonly title: string };
}>;
export const ThreadTitleState = Data.taggedEnum<ThreadTitleState>();

export interface SealedFrame {
  readonly foldedThroughTurnId: string | null;
  readonly frozenInstructions: string;
  readonly seenBoardRev: number;
  readonly startTurnId: string;
}

export type CommittedFrame = Data.TaggedEnum<{ SealedFrame: SealedFrame; RolloverArmed: {} }>;
export const CommittedFrame = Data.taggedEnum<CommittedFrame>();

export type CommittedBase = Data.TaggedEnum<{
  Genesis: {};
  Branched: { readonly frame: CommittedFrame; readonly headTurnId: string; readonly turnCount: number };
}>;
export const CommittedBase = Data.taggedEnum<CommittedBase>();

export type FramePlan = Data.TaggedEnum<{
  OpenFreshFrame: { readonly frozenInstructions: string; readonly seenBoardRev: number; readonly startTurnId: string };
  AdvanceSealedFrame: SealedFrame;
}>;
export const FramePlan = Data.taggedEnum<FramePlan>();

export const DEFAULT_MAX_TURN_TOOL_ROUNDS = 24;
export type SubmitCommand = Extract<ThreadCommand, { readonly _tag: "Submit" }>;

export type RunningPhase = Data.TaggedEnum<{
  AwaitingModel: { readonly responseId: string | null; readonly visibleTextEmitted: boolean };
  AwaitingTools: {
    readonly pendingCalls: readonly ProviderFunctionCall[];
    readonly responseId: string;
    readonly stepItems: readonly NativeItem[];
    readonly toolResults: readonly InflightToolResult[];
  };
}>;
export const RunningPhase = Data.taggedEnum<RunningPhase>();
export type AwaitingModelPhase = Extract<RunningPhase, { readonly _tag: "AwaitingModel" }>;
export type AwaitingToolsPhase = Extract<RunningPhase, { readonly _tag: "AwaitingTools" }>;

export interface TurnDraft<P extends RunningPhase = RunningPhase> {
  readonly configuration: RunConfigurationSnapshot;
  readonly framePlan: FramePlan;
  readonly inputItems: readonly NativeItem[];
  readonly interactionIndex: number;
  readonly lineage: TurnLineage;
  readonly loopState: IdenticalCallLoopState;
  readonly parentTurnId: string | null;
  readonly pendingFollowUps: readonly SubmitCommand[];
  readonly pendingSteers: readonly NativeItem[];
  readonly phase: P;
  readonly prefix: readonly NativeItem[];
  readonly retired: RetiredWork;
  readonly seenDocRefs: readonly string[];
  readonly startedAt: string;
  readonly stepEpoch: number;
  readonly stepUsages: readonly StepUsageRecord[];
  readonly turnId: string;
  readonly wchan: WaitChannel;
}

export type PausedTurnDraft = TurnDraft<AwaitingToolsPhase>;

export interface SuspendGate {
  readonly deadlineAt: string | null;
  readonly parkedFollowUps: readonly SubmitCommand[];
  readonly pendingCallId: string;
  readonly reason: SuspendReason;
  readonly watchEpoch: number | null;
}

export type TrajectoryState = Data.TaggedEnum<{
  Idle: { readonly base: CommittedBase };
  Running: { readonly base: CommittedBase; readonly draft: TurnDraft };
  Suspended: { readonly base: CommittedBase; readonly gate: SuspendGate; readonly paused: PausedTurnDraft };
  Archived: {
    readonly archivedAt: string;
    readonly base: CommittedBase;
    readonly diagnostic: ErrorRecord | null;
    readonly exitKind: ThreadExitKind;
  };
}>;
export const TrajectoryState = Data.taggedEnum<TrajectoryState>();

export interface Thread {
  readonly authorizedRefs: ReadonlySet<EntityRef> | null;
  readonly identity: ThreadIdentity;
  readonly nextStepEpoch: number;
  readonly nextWatchEpoch: number;
  readonly titleState: ThreadTitleState;
  readonly trajectory: TrajectoryState;
  readonly updatedAt: string;
}

export interface CreateThreadEntityInput {
  readonly allowedRefs: readonly EntityRef[] | null;
  readonly binding: SessionBinding;
  readonly createdAt: string;
  readonly maxToolRounds?: number;
  readonly mountApprovalGate?: boolean;
  readonly mountPersonalMemory: boolean;
  readonly mountSandboxArtifact?: boolean;
  readonly mountSubagentControl: boolean;
  readonly mountWorkingBoardWrite: boolean;
  readonly objective: string | null;
  readonly parentThreadId: string | null;
  readonly rubricRefs: readonly EntityRef[];
  readonly sourceTurnRef: EntityRef | null;
  readonly threadId: string;
  readonly title: string | null;
}

export interface DraftStartInput {
  readonly configuration: RunConfigurationSnapshot;
  readonly framePlan: FramePlan;
  readonly inputItems: readonly NativeItem[];
  readonly turnId: string;
}

export interface RewindTarget {
  readonly frame: TurnFrameCoordinates;
  readonly turnCount: number;
  readonly turnId: string;
}

export interface InvalidatedStepRef {
  readonly stepEpoch: number;
  readonly turnId: string;
}

export type StaleCommandReason =
  | "already_archived"
  | "cannot_rewind_genesis"
  | "not_idle"
  | "not_running"
  | "not_suspended"
  | "mismatched_call_id"
  | "unauthorized_source"
  | "coalesce_window_closed";

// ---------------------------------------------------------------------------
// §2 Pure Constructors, Title Helpers, Base Coordinates & Identity Guards
// ---------------------------------------------------------------------------

export function normalizeThreadTitle(raw: string, maxLength = 160): string | null {
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim().slice(0, maxLength).trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function threadTitleColumns(state: ThreadTitleState): {
  readonly title: string | null;
  readonly titleSource: ThreadTitleSource | null;
} {
  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Untitled: () => ({ title: null, titleSource: null }),
      AutoTitled: ({ title }) => ({ title, titleSource: "auto" as const }),
      UserTitled: ({ title }) => ({ title, titleSource: "user" as const }),
    }),
  );
}

export function threadTitleStateFromColumns(title: string | null, source: ThreadTitleSource | null): ThreadTitleState {
  if (title === null || title.trim().length === 0) return ThreadTitleState.Untitled();
  return source === "auto" ? ThreadTitleState.AutoTitled({ title }) : ThreadTitleState.UserTitled({ title });
}

export function createThread(input: CreateThreadEntityInput): Thread {
  const normalizedTitle = input.title !== null ? normalizeThreadTitle(input.title) : null;
  const capabilities: ThreadCapabilities = {
    mountPersonalMemory: input.mountPersonalMemory,
    mountWorkingBoardWrite: input.mountWorkingBoardWrite,
    mountSubagentControl: input.mountSubagentControl,
    mountSandboxArtifact: input.mountSandboxArtifact === true,
    mountApprovalGate: input.mountApprovalGate === true,
    rubricRefs: [...new Set(input.rubricRefs)],
  };
  return {
    identity: {
      threadId: input.threadId,
      parentThreadId: input.parentThreadId,
      sourceTurnRef: input.sourceTurnRef,
      binding: input.binding,
      objective: input.objective,
      maxToolRounds: input.maxToolRounds ?? (input.parentThreadId === null ? 6 : DEFAULT_MAX_TURN_TOOL_ROUNDS),
      capabilities,
      createdAt: input.createdAt,
    },
    titleState: normalizedTitle !== null ? ThreadTitleState.UserTitled({ title: normalizedTitle }) : ThreadTitleState.Untitled(),
    authorizedRefs: capabilities.mountPersonalMemory
      ? null
      : new Set<EntityRef>([...(input.allowedRefs ?? []), ...capabilities.rubricRefs]),
    trajectory: TrajectoryState.Idle({ base: CommittedBase.Genesis() }),
    nextStepEpoch: 1,
    nextWatchEpoch: 1,
    updatedAt: input.createdAt,
  };
}

export function threadCommittedBase(thread: Thread): CommittedBase {
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: ({ base }) => base,
      Running: ({ base }) => base,
      Suspended: ({ base }) => base,
      Archived: ({ base }) => base,
    }),
  );
}

export function committedBaseCoords(base: CommittedBase): {
  readonly headTurnId: string | null;
  readonly rolloverArmed: boolean;
  readonly sealed: SealedFrame | null;
  readonly turnCount: number;
} {
  return Match.value(base).pipe(
    Match.tagsExhaustive({
      Genesis: () => ({ headTurnId: null, turnCount: 0, sealed: null, rolloverArmed: false }),
      Branched: ({ frame, headTurnId, turnCount }) =>
        Match.value(frame).pipe(
          Match.tagsExhaustive({
            SealedFrame: ({ foldedThroughTurnId, frozenInstructions, seenBoardRev, startTurnId }) => ({
              headTurnId,
              turnCount,
              sealed: { startTurnId, frozenInstructions, foldedThroughTurnId, seenBoardRev },
              rolloverArmed: false,
            }),
            RolloverArmed: () => ({ headTurnId, turnCount, sealed: null, rolloverArmed: true }),
          }),
        ),
    }),
  );
}

export function deriveFramePlan(
  base: CommittedBase,
  input: {
    readonly currentBoardRev: number;
    readonly freshInstructions: string;
    readonly nextFoldedThroughTurnId: string | null;
    readonly rollover: boolean;
    readonly turnId: string;
  },
): FramePlan {
  const sealed = input.rollover ? null : committedBaseCoords(base).sealed;
  return sealed === null
    ? FramePlan.OpenFreshFrame({
        startTurnId: input.turnId,
        frozenInstructions: input.freshInstructions,
        seenBoardRev: input.currentBoardRev,
      })
    : FramePlan.AdvanceSealedFrame({
        startTurnId: sealed.startTurnId,
        frozenInstructions: sealed.frozenInstructions,
        foldedThroughTurnId: input.nextFoldedThroughTurnId ?? sealed.foldedThroughTurnId,
        seenBoardRev: input.currentBoardRev,
      });
}

export function sealCommittedBase(base: CommittedBase, completedTurnId: string, plan: FramePlan): CommittedBase {
  return CommittedBase.Branched({
    headTurnId: completedTurnId,
    turnCount: committedBaseCoords(base).turnCount + 1,
    frame: CommittedFrame.SealedFrame({ ...framePlanToCoordinates(plan) }),
  });
}

export function validateSuspendReasonForIdentity(identity: ThreadIdentity, reason: SuspendReason): boolean {
  return Match.value(reason).pipe(
    Match.tagsExhaustive({
      AskingParent: () => identity.parentThreadId !== null,
      AskingUser: () => identity.parentThreadId === null,
      AwaitingThreads: ({ gate }) =>
        identity.capabilities.mountSubagentControl &&
        Match.value(gate).pipe(
          Match.tagsExhaustive({
            All: ({ threadIds }) => threadIds.length > 0,
            Quorum: ({ required, threadIds }) => threadIds.length > 0 && required >= 1,
            FirstSuspended: ({ threadIds }) => threadIds.length > 0,
          }),
        ),
      AwaitingApproval: () => identity.capabilities.mountApprovalGate,
    }),
  );
}

export function canSubmitSourceForIdentity(
  identity: ThreadIdentity,
  source: ThreadCommandSource,
): boolean {
  return identity.parentThreadId === null ? source !== "parent" : source === "parent";
}

export function canResolveSuspendReasonWithSource(
  reason: SuspendReason,
  source: ResolveCallSource,
): boolean {
  return Match.value(reason).pipe(
    Match.tagsExhaustive({
      AskingUser: () => source === "user" || source === "timeout",
      AskingParent: () => source === "parent" || source === "timeout",
      AwaitingThreads: () => source === "watch" || source === "timeout",
      AwaitingApproval: () => source === "approval" || source === "timeout",
    }),
  );
}

export function canCoalesceDraft(draft: TurnDraft): boolean {
  return (
    draft.interactionIndex === 0 &&
    draft.pendingSteers.length === 0 &&
    Match.value(draft.phase).pipe(
      Match.tagsExhaustive({ AwaitingModel: ({ visibleTextEmitted }) => !visibleTextEmitted, AwaitingTools: () => false }),
    )
  );
}

export function mergeAuthorizedRefs(
  current: ReadonlySet<EntityRef> | null,
  incoming: readonly EntityRef[] | undefined,
): { readonly grew: boolean; readonly refs: ReadonlySet<EntityRef> | null } {
  if (current === null || !incoming || incoming.length === 0) return { refs: current, grew: false };
  let grew = false;
  const next = new Set<EntityRef>(current);
  for (const ref of incoming) {
    if (!next.has(ref)) {
      next.add(ref);
      grew = true;
    }
  }
  return grew ? { refs: next, grew: true } : { refs: current, grew: false };
}

export function applyUserTitle(thread: Thread, rawTitle: string, nowIso: string): { readonly applied: boolean; readonly thread: Thread } {
  const title = normalizeThreadTitle(rawTitle, 160);
  return title === null
    ? { applied: false, thread }
    : { applied: true, thread: { ...thread, titleState: ThreadTitleState.UserTitled({ title }), updatedAt: nowIso } };
}

export function tryApplyAutoTitle(thread: Thread, rawTitle: string, nowIso: string): { readonly applied: boolean; readonly thread: Thread } {
  const title = normalizeThreadTitle(rawTitle, 120);
  if (title === null) return { applied: false, thread };
  const isArchived = Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({ Idle: () => false, Running: () => false, Suspended: () => false, Archived: () => true }),
  );
  if (isArchived) return { applied: false, thread };
  return Match.value(thread.titleState).pipe(
    Match.tagsExhaustive({
      UserTitled: () => ({ applied: false, thread }),
      Untitled: () => ({ applied: true, thread: { ...thread, titleState: ThreadTitleState.AutoTitled({ title }), updatedAt: nowIso } }),
      AutoTitled: () => ({ applied: true, thread: { ...thread, titleState: ThreadTitleState.AutoTitled({ title }), updatedAt: nowIso } }),
    }),
  );
}

// ---------------------------------------------------------------------------
// §3 Internal Combinators & Single-Pass 4×5 Command Matrix (`decideThreadCommand`)
// ---------------------------------------------------------------------------

const freshModelPhase = (): RunningPhase => RunningPhase.AwaitingModel({ responseId: null, visibleTextEmitted: false });

function stepRunning(
  thread: Thread,
  base: CommittedBase,
  draftWithoutEpoch: Omit<TurnDraft, "stepEpoch">,
  nowIso: string,
  authorizedRefs = thread.authorizedRefs,
  nextWatchEpoch = thread.nextWatchEpoch,
): { readonly stepEpoch: number; readonly thread: Thread } {
  const stepEpoch = thread.nextStepEpoch;
  return {
    stepEpoch,
    thread: {
      ...thread,
      authorizedRefs,
      nextStepEpoch: stepEpoch + 1,
      nextWatchEpoch,
      trajectory: TrajectoryState.Running({ base, draft: { ...draftWithoutEpoch, stepEpoch } }),
      updatedAt: nowIso,
    },
  };
}

function makeTurnDraft(
  input: DraftStartInput,
  parentTurnId: string | null,
  lineage: TurnLineage,
  startedAt: string,
  pendingFollowUps: readonly SubmitCommand[] = [],
): Omit<TurnDraft, "stepEpoch"> {
  return {
    turnId: input.turnId,
    parentTurnId,
    lineage,
    startedAt,
    framePlan: input.framePlan,
    configuration: input.configuration,
    inputItems: [...input.inputItems],
    prefix: [],
    interactionIndex: 0,
    phase: freshModelPhase(),
    stepUsages: [],
    wchan: WaitChannel.ProviderTtft(),
    retired: emptyRetiredWork(),
    seenDocRefs: [],
    loopState: emptyIdenticalCallLoopState(),
    pendingSteers: [],
    pendingFollowUps: [...pendingFollowUps],
  };
}

function assertValidDraftStartForBase(
  base: CommittedBase,
  draftStart: DraftStartInput,
  requireFreshFrame: boolean,
): void {
  if (draftStart.turnId.trim().length === 0) {
    throw new RangeError("DraftStartInput.turnId must be non-empty");
  }
  const coords = committedBaseCoords(base);
  Match.value(draftStart.framePlan).pipe(
    Match.tagsExhaustive({
      OpenFreshFrame: ({ seenBoardRev, startTurnId }) => {
        if (startTurnId !== draftStart.turnId || seenBoardRev < 0) {
          throw new RangeError(
            `OpenFreshFrame startTurnId ('${startTurnId}') must equal draftStart.turnId ('${draftStart.turnId}') with seenBoardRev >= 0`,
          );
        }
      },
      AdvanceSealedFrame: ({ frozenInstructions, seenBoardRev, startTurnId }) => {
        if (requireFreshFrame) {
          throw new RangeError("StartTurn with rollover=true requires FramePlan.OpenFreshFrame");
        }
        if (coords.sealed === null) {
          throw new RangeError(
            "AdvanceSealedFrame is illegal when CommittedBase has no active SealedFrame (Genesis or RolloverArmed)",
          );
        }
        if (
          startTurnId !== coords.sealed.startTurnId ||
          frozenInstructions !== coords.sealed.frozenInstructions ||
          seenBoardRev < 0
        ) {
          throw new RangeError(
            "AdvanceSealedFrame must preserve the active SealedFrame's startTurnId and frozenInstructions",
          );
        }
      },
    }),
  );
}

function abortActiveTo(
  thread: Thread,
  nextTrajectory: TrajectoryState,
  auditReason: JsonObject,
  nowIso: string,
) {
  const active = Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => ({
        draft: null as TurnDraft | null,
        invalidatedStep: null as InvalidatedStepRef | null,
        watchEpoch: null as number | null,
      }),
      Archived: () => ({
        draft: null as TurnDraft | null,
        invalidatedStep: null as InvalidatedStepRef | null,
        watchEpoch: null as number | null,
      }),
      Running: ({ draft }) => ({
        draft,
        invalidatedStep: { turnId: draft.turnId, stepEpoch: draft.stepEpoch },
        watchEpoch: null as number | null,
      }),
      Suspended: ({ gate, paused }) => ({
        draft: paused as TurnDraft,
        invalidatedStep: null as InvalidatedStepRef | null,
        watchEpoch: gate.watchEpoch,
      }),
    }),
  );
  const partialItems = active.draft
    ? Match.value(active.draft.phase).pipe(
        Match.tagsExhaustive({
          AwaitingModel: () => [...active.draft!.prefix],
          AwaitingTools: ({ stepItems, toolResults }) => [
            ...active.draft!.prefix,
            ...stepItems,
            ...toolResults.map((r) => r.item),
          ],
        }),
      )
    : [];
  const cancelledRecord = active.draft
    ? buildCommittedRecordFromDraft(thread.identity.threadId, active.draft, {
        status: "cancelled",
        aborted: true,
        outputItems: partialItems,
        response: auditReason,
        at: nowIso,
      })
    : null;
  return {
    thread: {
      ...thread,
      nextStepEpoch: active.draft ? thread.nextStepEpoch + 1 : thread.nextStepEpoch,
      nextWatchEpoch: active.watchEpoch !== null ? thread.nextWatchEpoch + 1 : thread.nextWatchEpoch,
      trajectory: nextTrajectory,
      updatedAt: nowIso,
    },
    cancelledRecord,
    invalidatedStep: active.invalidatedStep,
    cancelledWatchEpoch: active.watchEpoch,
  };
}

function advanceAfterToolResults(
  thread: Thread,
  base: CommittedBase,
  draft: TurnDraft,
  toolsPhase: AwaitingToolsPhase,
  mergedResults: readonly InflightToolResult[],
  updates: {
    readonly authorizedRefs: ReadonlySet<EntityRef> | null;
    readonly extraSteers: readonly NativeItem[];
    readonly loopState: IdenticalCallLoopState;
    readonly nextWatchEpoch: number;
    readonly pendingFollowUps: readonly SubmitCommand[];
    readonly retired: RetiredWork;
    readonly seenDocRefs: readonly string[];
  },
  nowIso: string,
): { readonly nextStep: "model" | "tools"; readonly stepEpoch: number; readonly thread: Thread } {
  const doneById = new Map(mergedResults.map((r) => [r.callId, r.item] as const));
  const remaining = toolsPhase.pendingCalls.filter((c) => !doneById.has(c.callId));
  const nextDraft: Omit<TurnDraft, "stepEpoch"> =
    remaining.length > 0
      ? {
          ...draft,
          phase: RunningPhase.AwaitingTools({ ...toolsPhase, toolResults: [...mergedResults] }),
          wchan: WaitChannel.ToolIo({ toolName: remaining[0]!.name, count: remaining.length }),
          retired: updates.retired,
          seenDocRefs: updates.seenDocRefs,
          loopState: updates.loopState,
          pendingSteers: [...draft.pendingSteers, ...updates.extraSteers],
          pendingFollowUps: updates.pendingFollowUps,
        }
      : {
          ...draft,
          prefix: [
            ...draft.prefix,
            ...toolsPhase.stepItems,
            ...(toolsPhase.pendingCalls.length > 0
              ? toolsPhase.pendingCalls.map((c) => doneById.get(c.callId)).filter((x): x is NativeItem => x !== undefined)
              : mergedResults.map((r) => r.item)),
            ...draft.pendingSteers,
            ...updates.extraSteers,
          ],
          interactionIndex: draft.interactionIndex + 1,
          phase: freshModelPhase(),
          wchan: WaitChannel.ProviderTtft(),
          retired: updates.retired,
          seenDocRefs: updates.seenDocRefs,
          loopState: updates.loopState,
          pendingSteers: [],
          pendingFollowUps: updates.pendingFollowUps,
        };
  const stepped = stepRunning(thread, base, nextDraft, nowIso, updates.authorizedRefs, updates.nextWatchEpoch);
  return { nextStep: remaining.length > 0 ? "tools" : "model", ...stepped };
}

function completeSuspendedCall(
  thread: Thread,
  base: CommittedBase,
  paused: PausedTurnDraft,
  gate: SuspendGate,
  callId: string,
  resolvedItem: NativeItem,
  refs: readonly EntityRef[] | undefined,
  nowIso: string,
) {
  const auth = mergeAuthorizedRefs(thread.authorizedRefs, refs);
  const merged = [...paused.phase.toolResults.filter((r) => r.callId !== callId), { callId, item: resolvedItem }];
  const adv = advanceAfterToolResults(
    thread,
    base,
    paused,
    paused.phase,
    merged,
    {
      authorizedRefs: auth.refs,
      extraSteers: [],
      loopState: paused.loopState,
      nextWatchEpoch: gate.watchEpoch !== null ? thread.nextWatchEpoch + 1 : thread.nextWatchEpoch,
      pendingFollowUps: [...paused.pendingFollowUps, ...gate.parkedFollowUps],
      retired: paused.retired,
      seenDocRefs: paused.seenDocRefs,
    },
    nowIso,
  );
  return { cancelledWatchEpoch: gate.watchEpoch, ...adv };
}

const findPendingCall = (paused: PausedTurnDraft, callId: string): ProviderFunctionCall =>
  paused.phase.pendingCalls.find((c) => c.callId === callId) ?? {
    callId,
    itemId: callId,
    name: "suspended_call",
    rawArguments: {},
    nativeCallItem: { id: callId },
  };

export type ThreadCommandDecision = Data.TaggedEnum<{
  Rejected: {
    readonly commandId: string;
    readonly reason: StaleCommandReason;
  };
  EnqueueFollowUp: {
    readonly command: SubmitCommand;
    readonly commandId: string;
  };
  StartTurn: {
    readonly command: SubmitCommand;
    readonly commandId: string;
    readonly parentTurnId: string | null;
    readonly rollover: boolean;
  };
  Coalesce: {
    readonly commandId: string;
    readonly parentTurnId: string | null;
    readonly prompt: string | null;
    readonly refs: readonly EntityRef[] | undefined;
    readonly source: ThreadCommandSource | null;
    readonly sourceTurnId: string;
  };
  Steer: {
    readonly commandId: string;
    readonly prompt: string;
    readonly refs: readonly EntityRef[] | undefined;
    readonly source: ThreadCommandSource | null;
  };
  Preempt: {
    readonly commandId: string;
    readonly missingCalls: readonly ProviderFunctionCall[];
    readonly prompt: string | null;
    readonly refs: readonly EntityRef[] | undefined;
    readonly source: ThreadCommandSource | null;
  };
  Resume: {
    readonly call: ProviderFunctionCall;
    readonly commandId: string;
    readonly output: JsonObject;
    readonly refs: readonly EntityRef[] | undefined;
    readonly source: ResolveCallSource;
  };
  AbortTurn: {
    readonly auditReason: JsonObject;
    readonly commandId: string;
  };
  Rewind: {
    readonly abortActiveFirst: boolean;
    readonly commandId: string;
    readonly resetContextStart: boolean;
    readonly toTurnId: string;
  };
  Archive: {
    readonly commandId: string;
    readonly exitKind: ThreadExitKind;
  };
}>;
export const ThreadCommandDecision = Data.taggedEnum<ThreadCommandDecision>();

export type ResolvedThreadCommand = Data.TaggedEnum<{
  EnqueueFollowUp: {
    readonly command: SubmitCommand;
    readonly commandId: string;
  };
  StartTurn: {
    readonly command: SubmitCommand;
    readonly commandId: string;
    readonly draftStart: DraftStartInput;
  };
  Coalesce: {
    readonly commandId: string;
    readonly draftStart: DraftStartInput;
    readonly refs: readonly EntityRef[] | undefined;
    readonly source: ThreadCommandSource | null;
  };
  Steer: {
    readonly commandId: string;
    readonly refs: readonly EntityRef[] | undefined;
    readonly source: ThreadCommandSource | null;
    readonly steerItems: readonly NativeItem[];
  };
  Preempt: {
    readonly commandId: string;
    readonly refs: readonly EntityRef[] | undefined;
    readonly source: ThreadCommandSource | null;
    readonly steerItems: readonly NativeItem[];
    readonly synthesizedToolResults: readonly InflightToolResult[];
  };
  Resume: {
    readonly callId: string;
    readonly commandId: string;
    readonly refs: readonly EntityRef[] | undefined;
    readonly resolvedItem: NativeItem;
    readonly source: ResolveCallSource;
  };
  AbortTurn: {
    readonly auditReason: JsonObject;
    readonly commandId: string;
  };
  Rewind: {
    readonly commandId: string;
    readonly resetContextStart: boolean;
    readonly target: RewindTarget;
    readonly toTurnId: string;
  };
  Archive: {
    readonly commandId: string;
    readonly diagnostic: ErrorRecord | null;
    readonly exitKind: ThreadExitKind;
  };
}>;
export const ResolvedThreadCommand = Data.taggedEnum<ResolvedThreadCommand>();

export type ThreadCommandOutcome = Data.TaggedEnum<{
  Rejected: {
    readonly commandId: string;
    readonly reason: StaleCommandReason;
    readonly thread: Thread;
  };
  FollowUpEnqueued: {
    readonly commandId: string;
    readonly thread: Thread;
  };
  TurnStarted: {
    readonly commandId: string;
    readonly stepEpoch: number;
    readonly thread: Thread;
  };
  Coalesced: {
    readonly cancelledRecord: TurnCommittedRecord;
    readonly commandId: string;
    readonly invalidatedStep: InvalidatedStepRef;
    readonly nextStepEpoch: number;
    readonly thread: Thread;
  };
  Steered: {
    readonly commandId: string;
    readonly refsGrew: boolean;
    readonly thread: Thread;
  };
  Preempted: {
    readonly commandId: string;
    readonly invalidatedStep: InvalidatedStepRef;
    readonly nextStepEpoch: number;
    readonly thread: Thread;
  };
  Resumed: {
    readonly cancelledWatchEpoch: number | null;
    readonly commandId: string;
    readonly nextStep: "model" | "tools";
    readonly stepEpoch: number;
    readonly thread: Thread;
  };
  TurnAborted: {
    readonly cancelledRecord: TurnCommittedRecord;
    readonly cancelledWatchEpoch: number | null;
    readonly commandId: string;
    readonly invalidatedStep: InvalidatedStepRef | null;
    readonly thread: Thread;
  };
  Rewound: {
    readonly cancelledRecord: TurnCommittedRecord | null;
    readonly cancelledWatchEpoch: number | null;
    readonly commandId: string;
    readonly invalidatedStep: InvalidatedStepRef | null;
    readonly thread: Thread;
  };
  Archived: {
    readonly cancelledRecord: TurnCommittedRecord | null;
    readonly cancelledWatchEpoch: number | null;
    readonly commandId: string;
    readonly invalidatedStep: InvalidatedStepRef | null;
    readonly thread: Thread;
  };
}>;
export const ThreadCommandOutcome = Data.taggedEnum<ThreadCommandOutcome>();

/**
 * Stage 1 (Pure CQS Query): `4 TrajectoryState × 5 ThreadCommand × 4 BusySubmitPolicy × 3 ThreadInterruptMode`
 * decision classifier (`docs/daemon-architecture-design.md` §2.1). Zero clock reads, zero closures, zero mutation.
 */
export function decideThreadCommand(
  thread: Thread,
  command: ThreadCommand,
): ThreadCommandDecision {
  const reject = (reason: StaleCommandReason): ThreadCommandDecision =>
    ThreadCommandDecision.Rejected({ commandId: command.commandId, reason });

  const decideRewind = (
    base: CommittedBase,
    rew: Extract<ThreadCommand, { readonly _tag: "Rewind" }>,
    abortActiveFirst: boolean,
  ): ThreadCommandDecision => {
    if (thread.identity.parentThreadId !== null) return reject("unauthorized_source");
    if (committedBaseCoords(base).headTurnId === null) return reject("cannot_rewind_genesis");
    return ThreadCommandDecision.Rewind({
      commandId: rew.commandId,
      toTurnId: rew.toTurnId,
      resetContextStart: rew.resetContextStart === true,
      abortActiveFirst,
    });
  };

  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Archived: () => reject("already_archived"),

      Idle: ({ base }) =>
        Match.value(command).pipe(
          Match.tagsExhaustive({
            Submit: (sub) =>
              !canSubmitSourceForIdentity(thread.identity, sub.source)
                ? reject("unauthorized_source")
                : ThreadCommandDecision.StartTurn({
                    commandId: sub.commandId,
                    command: sub,
                    parentTurnId: committedBaseCoords(base).headTurnId,
                    rollover: sub.rollover === true,
                  }),
            Interrupt: () => reject("not_running"),
            ResolveCall: () => reject("not_suspended"),
            Rewind: (rew) => decideRewind(base, rew, false),
            Archive: (arch) =>
              ThreadCommandDecision.Archive({
                commandId: arch.commandId,
                exitKind: arch.exitKind ?? "completed",
              }),
          }),
        ),

      Running: ({ base, draft }) => {
        const missingToolCalls = (): readonly ProviderFunctionCall[] =>
          Match.value(draft.phase).pipe(
            Match.tagsExhaustive({
              AwaitingModel: () => [],
              AwaitingTools: ({ pendingCalls, toolResults }) => {
                const done = new Set(toolResults.map((r) => r.callId));
                return pendingCalls.filter((c) => !done.has(c.callId));
              },
            }),
          );

        return Match.value(command).pipe(
          Match.tagsExhaustive({
            Submit: (sub) => {
              if (!canSubmitSourceForIdentity(thread.identity, sub.source)) {
                return reject("unauthorized_source");
              }
              if (sub.rollover === true || sub.busyPolicy === "queue") {
                return ThreadCommandDecision.EnqueueFollowUp({
                  commandId: sub.commandId,
                  command: sub,
                });
              }
              switch (sub.busyPolicy) {
                case "steer":
                  return ThreadCommandDecision.Steer({
                    commandId: sub.commandId,
                    prompt: sub.prompt,
                    refs: sub.refs,
                    source: sub.source,
                  });
                case "preempt":
                  return ThreadCommandDecision.Preempt({
                    commandId: sub.commandId,
                    prompt: sub.prompt,
                    refs: sub.refs,
                    source: sub.source,
                    missingCalls: missingToolCalls(),
                  });
                case "coalesce_or_steer":
                  return canCoalesceDraft(draft)
                    ? ThreadCommandDecision.Coalesce({
                        commandId: sub.commandId,
                        parentTurnId: draft.parentTurnId,
                        sourceTurnId: draft.turnId,
                        prompt: sub.prompt,
                        refs: sub.refs,
                        source: sub.source,
                      })
                    : ThreadCommandDecision.Steer({
                        commandId: sub.commandId,
                        prompt: sub.prompt,
                        refs: sub.refs,
                        source: sub.source,
                      });
              }
            },
            Interrupt: (intr) => {
              switch (intr.mode) {
                case "coalesce":
                  if (canCoalesceDraft(draft)) {
                    return ThreadCommandDecision.Coalesce({
                      commandId: intr.commandId,
                      parentTurnId: draft.parentTurnId,
                      sourceTurnId: draft.turnId,
                      prompt: intr.text ?? null,
                      refs: undefined,
                      source: null,
                    });
                  }
                  return intr.text && intr.text.trim().length > 0
                    ? ThreadCommandDecision.Steer({
                        commandId: intr.commandId,
                        prompt: intr.text,
                        refs: undefined,
                        source: null,
                      })
                    : reject("coalesce_window_closed");
                case "preempt_step":
                  return ThreadCommandDecision.Preempt({
                    commandId: intr.commandId,
                    prompt: intr.text ?? null,
                    refs: undefined,
                    source: null,
                    missingCalls: missingToolCalls(),
                  });
                case "abort_turn":
                  return ThreadCommandDecision.AbortTurn({
                    commandId: intr.commandId,
                    auditReason: omitUndefined({ localStop: true, reason: intr.text }),
                  });
              }
            },
            ResolveCall: () => reject("not_suspended"),
            Rewind: (rew) => decideRewind(base, rew, true),
            Archive: (arch) =>
              ThreadCommandDecision.Archive({
                commandId: arch.commandId,
                exitKind: arch.exitKind ?? "cancelled",
              }),
          }),
        );
      },

      Suspended: ({ base, gate, paused }) =>
        Match.value(command).pipe(
          Match.tagsExhaustive({
            Submit: (sub) => {
              if (!canSubmitSourceForIdentity(thread.identity, sub.source)) {
                return reject("unauthorized_source");
              }
              const interactiveSource: ResolveCallSource | null =
                sub.rollover === true
                  ? null
                  : Match.value(gate.reason).pipe(
                      Match.tagsExhaustive({
                        AskingUser: () => (sub.source === "user" ? ("user" as const) : null),
                        AskingParent: () => (sub.source === "parent" ? ("parent" as const) : null),
                        AwaitingThreads: () => null,
                        AwaitingApproval: () => null,
                      }),
                    );
              if (interactiveSource !== null) {
                return ThreadCommandDecision.Resume({
                  commandId: sub.commandId,
                  call: findPendingCall(paused, gate.pendingCallId),
                  output: omitUndefined({
                    ok: true,
                    answer: sub.prompt,
                    refs: sub.refs && sub.refs.length > 0 ? [...sub.refs] : undefined,
                  }),
                  refs: sub.refs,
                  source: interactiveSource,
                });
              }
              return ThreadCommandDecision.EnqueueFollowUp({
                commandId: sub.commandId,
                command: sub,
              });
            },
            Interrupt: (intr) => {
              switch (intr.mode) {
                case "abort_turn":
                  return ThreadCommandDecision.AbortTurn({
                    commandId: intr.commandId,
                    auditReason: omitUndefined({ localStop: true, reason: intr.text }),
                  });
                case "coalesce":
                case "preempt_step":
                  return reject("not_running");
              }
            },
            ResolveCall: (res) => {
              if (res.callId !== gate.pendingCallId) return reject("mismatched_call_id");
              if (!canResolveSuspendReasonWithSource(gate.reason, res.source)) {
                return reject("unauthorized_source");
              }
              return ThreadCommandDecision.Resume({
                commandId: res.commandId,
                call: findPendingCall(paused, res.callId),
                output: res.output,
                refs: res.source === "parent" ? res.refs : undefined,
                source: res.source,
              });
            },
            Rewind: (rew) => decideRewind(base, rew, true),
            Archive: (arch) =>
              ThreadCommandDecision.Archive({
                commandId: arch.commandId,
                exitKind: arch.exitKind ?? "cancelled",
              }),
          }),
        ),
    }),
  );
}

/**
 * Stage 2 (Pure State Transition): Independently re-validates all trajectory state, identity,
 * authority, call-pairing, and rewind-bound invariants via `Match.tagsExhaustive`.
 */
export function applyThreadCommand(
  thread: Thread,
  command: ResolvedThreadCommand,
  nowIso: string,
): ThreadCommandOutcome {
  const reject = (reason: StaleCommandReason): ThreadCommandOutcome =>
    ThreadCommandOutcome.Rejected({ commandId: command.commandId, reason, thread });

  if (
    Match.value(thread.trajectory).pipe(
      Match.tagsExhaustive({
        Idle: () => false,
        Running: () => false,
        Suspended: () => false,
        Archived: () => true,
      }),
    )
  ) {
    return reject("already_archived");
  }

  const checkMidTurnSourceAuthority = (
    source: ThreadCommandSource | null,
    refs: readonly EntityRef[] | undefined,
  ): boolean =>
    source !== null
      ? canSubmitSourceForIdentity(thread.identity, source)
      : refs === undefined || refs.length === 0;

  return Match.value(command).pipe(
    Match.tagsExhaustive({
      EnqueueFollowUp: (cmd) => {
        if (!canSubmitSourceForIdentity(thread.identity, cmd.command.source)) {
          return reject("unauthorized_source");
        }
        return Match.value(thread.trajectory).pipe(
          Match.tagsExhaustive({
            Idle: () => reject("not_running"),
            Archived: () => reject("already_archived"),
            Running: ({ base, draft }) =>
              ThreadCommandOutcome.FollowUpEnqueued({
                commandId: cmd.commandId,
                thread: {
                  ...thread,
                  trajectory: TrajectoryState.Running({
                    base,
                    draft: { ...draft, pendingFollowUps: [...draft.pendingFollowUps, cmd.command] },
                  }),
                  updatedAt: nowIso,
                },
              }),
            Suspended: ({ base, gate, paused }) =>
              ThreadCommandOutcome.FollowUpEnqueued({
                commandId: cmd.commandId,
                thread: {
                  ...thread,
                  trajectory: TrajectoryState.Suspended({
                    base,
                    paused,
                    gate: { ...gate, parkedFollowUps: [...gate.parkedFollowUps, cmd.command] },
                  }),
                  updatedAt: nowIso,
                },
              }),
          }),
        );
      },

      StartTurn: (cmd) => {
        if (!canSubmitSourceForIdentity(thread.identity, cmd.command.source)) {
          return reject("unauthorized_source");
        }
        return Match.value(thread.trajectory).pipe(
          Match.tagsExhaustive({
            Running: () => reject("not_idle"),
            Suspended: () => reject("not_idle"),
            Archived: () => reject("already_archived"),
            Idle: ({ base }) => {
              assertValidDraftStartForBase(base, cmd.draftStart, cmd.command.rollover === true);
              const parentTurnId = committedBaseCoords(base).headTurnId;
              const stepped = stepRunning(
                thread,
                base,
                makeTurnDraft(cmd.draftStart, parentTurnId, { parentTurnId }, nowIso),
                nowIso,
                mergeAuthorizedRefs(thread.authorizedRefs, cmd.command.refs).refs,
              );
              return ThreadCommandOutcome.TurnStarted({
                commandId: cmd.commandId,
                stepEpoch: stepped.stepEpoch,
                thread: stepped.thread,
              });
            },
          }),
        );
      },

      Coalesce: (cmd) => {
        if (!checkMidTurnSourceAuthority(cmd.source, cmd.refs)) {
          return reject("unauthorized_source");
        }
        return Match.value(thread.trajectory).pipe(
          Match.tagsExhaustive({
            Idle: () => reject("not_running"),
            Suspended: () => reject("not_running"),
            Archived: () => reject("already_archived"),
            Running: ({ base, draft }) => {
              if (!canCoalesceDraft(draft)) {
                return reject("coalesce_window_closed");
              }
              if (cmd.draftStart.turnId === draft.turnId) {
                throw new RangeError(
                  `Coalesce draftStart.turnId ('${cmd.draftStart.turnId}') must differ from superseded turnId`,
                );
              }
              assertValidDraftStartForBase(base, cmd.draftStart, false);
              const cancelledRecord = buildCommittedRecordFromDraft(
                thread.identity.threadId,
                draft,
                {
                  status: "cancelled",
                  aborted: true,
                  outputItems: [],
                  response: { localStop: true, coalesced: true },
                  at: nowIso,
                },
              );
              const stepped = stepRunning(
                thread,
                base,
                makeTurnDraft(
                  cmd.draftStart,
                  draft.parentTurnId,
                  {
                    parentTurnId: draft.parentTurnId,
                    fork: { kind: "coalesce", sourceTurnId: draft.turnId },
                  },
                  nowIso,
                  draft.pendingFollowUps,
                ),
                nowIso,
                mergeAuthorizedRefs(thread.authorizedRefs, cmd.refs).refs,
              );
              return ThreadCommandOutcome.Coalesced({
                commandId: cmd.commandId,
                cancelledRecord,
                invalidatedStep: { turnId: draft.turnId, stepEpoch: draft.stepEpoch },
                nextStepEpoch: stepped.stepEpoch,
                thread: stepped.thread,
              });
            },
          }),
        );
      },

      Steer: (cmd) => {
        if (!checkMidTurnSourceAuthority(cmd.source, cmd.refs)) {
          return reject("unauthorized_source");
        }
        return Match.value(thread.trajectory).pipe(
          Match.tagsExhaustive({
            Idle: () => reject("not_running"),
            Suspended: () => reject("not_running"),
            Archived: () => reject("already_archived"),
            Running: ({ base, draft }) => {
              if (cmd.steerItems.length === 0) {
                return ThreadCommandOutcome.Steered({
                  commandId: cmd.commandId,
                  refsGrew: false,
                  thread,
                });
              }
              const auth = mergeAuthorizedRefs(thread.authorizedRefs, cmd.refs);
              return ThreadCommandOutcome.Steered({
                commandId: cmd.commandId,
                refsGrew: auth.grew,
                thread: {
                  ...thread,
                  authorizedRefs: auth.refs,
                  trajectory: TrajectoryState.Running({
                    base,
                    draft: {
                      ...draft,
                      pendingSteers: [...draft.pendingSteers, ...cmd.steerItems],
                    },
                  }),
                  updatedAt: nowIso,
                },
              });
            },
          }),
        );
      },

      Preempt: (cmd) => {
        if (!checkMidTurnSourceAuthority(cmd.source, cmd.refs)) {
          return reject("unauthorized_source");
        }
        return Match.value(thread.trajectory).pipe(
          Match.tagsExhaustive({
            Idle: () => reject("not_running"),
            Suspended: () => reject("not_running"),
            Archived: () => reject("already_archived"),
            Running: ({ base, draft }) => {
              const stepItemsOut = Match.value(draft.phase).pipe(
                Match.tagsExhaustive({
                  AwaitingModel: () => [] as readonly NativeItem[],
                  AwaitingTools: ({ pendingCalls, stepItems, toolResults }) => {
                    if (pendingCalls.length === 0) return [] as readonly NativeItem[];
                    const byId = new Map(
                      [...cmd.synthesizedToolResults, ...toolResults].map(
                        (r) => [r.callId, r.item] as const,
                      ),
                    );
                    const orderedOutputs: NativeItem[] = [];
                    for (const call of pendingCalls) {
                      const item = byId.get(call.callId);
                      if (item === undefined) {
                        throw new RangeError(
                          `Preempt missing synthesized tool result for pending call '${call.callId}'`,
                        );
                      }
                      orderedOutputs.push(item);
                    }
                    return [...stepItems, ...orderedOutputs];
                  },
                }),
              );
              const stepped = stepRunning(
                thread,
                base,
                {
                  ...draft,
                  prefix: [
                    ...draft.prefix,
                    ...stepItemsOut,
                    ...draft.pendingSteers,
                    ...cmd.steerItems,
                  ],
                  interactionIndex: draft.interactionIndex + 1,
                  phase: freshModelPhase(),
                  wchan: WaitChannel.ProviderTtft(),
                  pendingSteers: [],
                },
                nowIso,
                mergeAuthorizedRefs(thread.authorizedRefs, cmd.refs).refs,
              );
              return ThreadCommandOutcome.Preempted({
                commandId: cmd.commandId,
                invalidatedStep: { turnId: draft.turnId, stepEpoch: draft.stepEpoch },
                nextStepEpoch: stepped.stepEpoch,
                thread: stepped.thread,
              });
            },
          }),
        );
      },

      Resume: (cmd) =>
        Match.value(thread.trajectory).pipe(
          Match.tagsExhaustive({
            Idle: () => reject("not_suspended"),
            Running: () => reject("not_suspended"),
            Archived: () => reject("already_archived"),
            Suspended: ({ base, gate, paused }) => {
              if (cmd.callId !== gate.pendingCallId) {
                return reject("mismatched_call_id");
              }
              if (!canResolveSuspendReasonWithSource(gate.reason, cmd.source)) {
                return reject("unauthorized_source");
              }
              const grantedRefs =
                cmd.source === "parent" || cmd.source === "user" ? cmd.refs : undefined;
              return ThreadCommandOutcome.Resumed({
                commandId: cmd.commandId,
                ...completeSuspendedCall(
                  thread,
                  base,
                  paused,
                  gate,
                  cmd.callId,
                  cmd.resolvedItem,
                  grantedRefs,
                  nowIso,
                ),
              });
            },
          }),
        ),

      AbortTurn: (cmd) =>
        Match.value(thread.trajectory).pipe(
          Match.tagsExhaustive({
            Idle: () => reject("not_running"),
            Archived: () => reject("already_archived"),
            Running: ({ base }) => {
              const res = abortActiveTo(
                thread,
                TrajectoryState.Idle({ base }),
                cmd.auditReason,
                nowIso,
              );
              return ThreadCommandOutcome.TurnAborted({
                ...res,
                cancelledRecord: res.cancelledRecord!,
                commandId: cmd.commandId,
              });
            },
            Suspended: ({ base }) => {
              const res = abortActiveTo(
                thread,
                TrajectoryState.Idle({ base }),
                cmd.auditReason,
                nowIso,
              );
              return ThreadCommandOutcome.TurnAborted({
                ...res,
                cancelledRecord: res.cancelledRecord!,
                commandId: cmd.commandId,
              });
            },
          }),
        ),

      Rewind: (cmd) => {
        if (thread.identity.parentThreadId !== null) {
          return reject("unauthorized_source");
        }
        const base = threadCommittedBase(thread);
        const baseCoords = committedBaseCoords(base);
        if (baseCoords.headTurnId === null) {
          return reject("cannot_rewind_genesis");
        }
        if (
          cmd.target.turnId !== cmd.toTurnId ||
          cmd.target.turnCount < 1 ||
          cmd.target.frame.startTurnId.trim().length === 0 ||
          cmd.target.frame.seenBoardRev < 0
        ) {
          throw new RangeError(
            `RewindTarget mismatch: expected valid '${cmd.toTurnId}' with turnCount >= 1, got '${cmd.target.turnId}' (${cmd.target.turnCount})`,
          );
        }
        const nextBase = CommittedBase.Branched({
          headTurnId: cmd.target.turnId,
          turnCount: cmd.target.turnCount,
          frame: cmd.resetContextStart
            ? CommittedFrame.RolloverArmed()
            : CommittedFrame.SealedFrame({ ...cmd.target.frame }),
        });
        return ThreadCommandOutcome.Rewound({
          commandId: cmd.commandId,
          ...abortActiveTo(
            thread,
            TrajectoryState.Idle({ base: nextBase }),
            { localStop: true, rewound: true },
            nowIso,
          ),
        });
      },

      Archive: (cmd) =>
        ThreadCommandOutcome.Archived({
          commandId: cmd.commandId,
          ...abortActiveTo(
            thread,
            TrajectoryState.Archived({
              base: threadCommittedBase(thread),
              archivedAt: nowIso,
              exitKind: cmd.exitKind,
              diagnostic: cmd.diagnostic,
            }),
            { localStop: true, archived: true },
            nowIso,
          ),
        }),
    }),
  );
}

// ---------------------------------------------------------------------------
// §4 Epoch-Verified Single-Step Async Ingress Reducers (4-Channel Disciplined)
// ---------------------------------------------------------------------------

function matchRunningModel(
  thread: Thread,
  turnId: string,
  stepEpoch: number,
): { readonly base: CommittedBase; readonly draft: TurnDraft; readonly modelPhase: AwaitingModelPhase } | null {
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => null,
      Suspended: () => null,
      Archived: () => null,
      Running: ({ base, draft }) =>
        draft.turnId !== turnId || draft.stepEpoch !== stepEpoch
          ? null
          : Match.value(draft.phase).pipe(
              Match.tagsExhaustive({ AwaitingTools: () => null, AwaitingModel: (modelPhase) => ({ base, draft, modelPhase }) }),
            ),
    }),
  );
}

function matchRunningTools(
  thread: Thread,
  turnId: string,
  stepEpoch: number,
): { readonly base: CommittedBase; readonly draft: TurnDraft; readonly toolsPhase: AwaitingToolsPhase } | null {
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => null,
      Suspended: () => null,
      Archived: () => null,
      Running: ({ base, draft }) =>
        draft.turnId !== turnId || draft.stepEpoch !== stepEpoch
          ? null
          : Match.value(draft.phase).pipe(
              Match.tagsExhaustive({ AwaitingModel: () => null, AwaitingTools: (toolsPhase) => ({ base, draft, toolsPhase }) }),
            ),
    }),
  );
}

function finishNaturalTurnToIdle(
  thread: Thread,
  base: CommittedBase,
  draft: TurnDraft,
  record: TurnCommittedRecord,
  authorizedRefs: ReadonlySet<EntityRef> | null,
  nowIso: string,
) {
  const advancesBase = record.status === "completed";
  return {
    advancesBase,
    committedRecord: record,
    drainFollowUps: [...draft.pendingFollowUps],
    thread: {
      ...thread,
      authorizedRefs,
      nextStepEpoch: thread.nextStepEpoch + 1,
      trajectory: TrajectoryState.Idle({ base: advancesBase ? sealCommittedBase(base, draft.turnId, draft.framePlan) : base }),
      updatedAt: nowIso,
    },
  };
}

export function recordModelResponseId(
  thread: Thread,
  turnId: string,
  stepEpoch: number,
  responseId: string,
  nowIso: string,
): { readonly applied: boolean; readonly thread: Thread } {
  const m = matchRunningModel(thread, turnId, stepEpoch);
  if (m === null || m.modelPhase.responseId !== null) return { applied: false, thread };
  return {
    applied: true,
    thread: {
      ...thread,
      trajectory: TrajectoryState.Running({
        base: m.base,
        draft: { ...m.draft, phase: RunningPhase.AwaitingModel({ ...m.modelPhase, responseId }), wchan: WaitChannel.ProviderStream({}) },
      }),
      updatedAt: nowIso,
    },
  };
}

export function recordFirstVisibleText(
  thread: Thread,
  turnId: string,
  stepEpoch: number,
): { readonly applied: boolean; readonly thread: Thread } {
  const m = matchRunningModel(thread, turnId, stepEpoch);
  if (m === null || m.modelPhase.visibleTextEmitted) return { applied: false, thread };
  return {
    applied: true,
    thread: {
      ...thread,
      trajectory: TrajectoryState.Running({
        base: m.base,
        draft: { ...m.draft, phase: RunningPhase.AwaitingModel({ ...m.modelPhase, visibleTextEmitted: true }) },
      }),
    },
  };
}

interface StepResultCommon {
  readonly fellBackToForeground?: boolean;
  readonly stepEpoch: number;
  readonly turnId: string;
  readonly usage: TokenUsage | null;
}

export type ModelStepResult = Data.TaggedEnum<{
  FunctionCalls: StepResultCommon & {
    readonly calls: readonly ProviderFunctionCall[];
    readonly response: JsonObject | null;
    readonly responseId: string;
    readonly stepItems: readonly NativeItem[];
  };
  Completed: StepResultCommon & {
    readonly diagnostic: JsonObject | null;
    readonly items: readonly NativeItem[];
    readonly response: JsonObject | null;
    readonly responseId: string | null;
    readonly status: TerminalStatus;
  };
  Disconnected: StepResultCommon & {
    readonly canResume: boolean;
    readonly diagnostic: JsonObject | null;
    readonly lastSequenceNumber: number | null;
    readonly providerEventId: string | null;
    readonly providerState: JsonObject | null;
    readonly reducedItems: readonly NativeItem[];
    readonly responseId: string | null;
  };
}>;
export const ModelStepResult = Data.taggedEnum<ModelStepResult>();

export class ModelStepError extends Data.TaggedError("ModelStepError")<{
  readonly diagnostic: JsonObject;
  readonly fellBackToForeground?: boolean;
  readonly reducedItems: readonly NativeItem[];
  readonly responseId: string | null;
  readonly stepEpoch: number;
  readonly turnId: string;
  readonly usage: TokenUsage | null;
}> {}

export interface ModelResumeCursors {
  readonly providerEventId: string | null;
  readonly providerState: JsonObject | null;
  readonly responseId: string;
  readonly sequenceNumber: number | null;
}

export type ModelStepApplied = Data.TaggedEnum<{
  Stale: { readonly lateUsage: StepUsageRecord | null; readonly thread: Thread };
  DispatchTools: { readonly bookedUsage: StepUsageRecord | null; readonly stepEpoch: number; readonly thread: Thread };
  ContinueModel: {
    readonly bookedUsage: StepUsageRecord | null;
    readonly mode: "open" | "resume";
    readonly resumeCursors: ModelResumeCursors | null;
    readonly stepEpoch: number;
    readonly thread: Thread;
  };
  FinishedTurn: {
    readonly advancesBase: boolean;
    readonly bookedUsage: StepUsageRecord | null;
    readonly committedRecord: TurnCommittedRecord;
    readonly drainFollowUps: readonly SubmitCommand[];
    readonly thread: Thread;
  };
}>;
export const ModelStepApplied = Data.taggedEnum<ModelStepApplied>();

export function applyModelStepResult(thread: Thread, result: ModelStepResult, nowIso: string): ModelStepApplied {
  const stepUsage: StepUsageRecord | null = result.usage !== null ? { stepEpoch: result.stepEpoch, usage: result.usage } : null;
  const matched = matchRunningModel(thread, result.turnId, result.stepEpoch);
  if (matched === null) return ModelStepApplied.Stale({ thread, lateUsage: stepUsage });
  const { base, draft: rawDraft, modelPhase } = matched;
  const draft = result.fellBackToForeground ? { ...rawDraft, configuration: { ...rawDraft.configuration, background: false } } : rawDraft;
  const nextUsages = appendStepUsageRecord(draft.stepUsages, result.stepEpoch, result.usage);
  const finishWith = (status: TerminalStatus, items: readonly NativeItem[], responseId: string | null, response: JsonObject | null, error: JsonObject | null) =>
    ModelStepApplied.FinishedTurn({
      ...finishNaturalTurnToIdle(
        thread,
        base,
        draft,
        buildCommittedRecordFromDraft(thread.identity.threadId, draft, {
          status,
          outputItems: [...draft.prefix, ...items],
          responseId,
          response,
          error,
          extraUsage: stepUsage,
          at: nowIso,
        }),
        thread.authorizedRefs,
        nowIso,
      ),
      bookedUsage: stepUsage,
    });

  return Match.value(result).pipe(
    Match.tagsExhaustive({
      FunctionCalls: (fc) =>
        ModelStepApplied.DispatchTools({
          bookedUsage: stepUsage,
          ...stepRunning(
            thread,
            base,
            {
              ...draft,
              stepUsages: nextUsages,
              retired: { ...draft.retired, completedSteps: draft.retired.completedSteps + 1 },
              phase: RunningPhase.AwaitingTools({ responseId: fc.responseId, pendingCalls: [...fc.calls], stepItems: [...fc.stepItems], toolResults: [] }),
              wchan: WaitChannel.ToolIo({ toolName: fc.calls[0]?.name ?? "tool", count: fc.calls.length }),
            },
            nowIso,
          ),
        }),
      Completed: (done) =>
        done.status === "completed" && draft.pendingSteers.length > 0
          ? ModelStepApplied.ContinueModel({
              mode: "open",
              resumeCursors: null,
              bookedUsage: stepUsage,
              ...stepRunning(
                thread,
                base,
                {
                  ...draft,
                  prefix: [...draft.prefix, ...done.items, ...draft.pendingSteers],
                  interactionIndex: draft.interactionIndex + 1,
                  stepUsages: nextUsages,
                  retired: { ...draft.retired, completedSteps: draft.retired.completedSteps + 1 },
                  phase: freshModelPhase(),
                  wchan: WaitChannel.ProviderTtft(),
                  pendingSteers: [],
                },
                nowIso,
              ),
            })
          : finishWith(done.status, done.items, done.responseId, done.response, done.status === "failed" ? done.diagnostic : null),
      Disconnected: (disc) =>
        disc.canResume && disc.responseId !== null
          ? ModelStepApplied.ContinueModel({
              mode: "resume",
              resumeCursors: {
                responseId: disc.responseId,
                sequenceNumber: disc.lastSequenceNumber,
                providerEventId: disc.providerEventId,
                providerState: disc.providerState,
              },
              bookedUsage: stepUsage,
              ...stepRunning(
                thread,
                base,
                {
                  ...draft,
                  stepUsages: nextUsages,
                  phase: RunningPhase.AwaitingModel({ responseId: disc.responseId, visibleTextEmitted: modelPhase.visibleTextEmitted }),
                },
                nowIso,
              ),
            })
          : finishWith("failed", disc.reducedItems, disc.responseId, null, disc.diagnostic ?? { code: "disconnected", message: "Provider stream disconnected" }),
    }),
  );
}

export function applyModelStepError(thread: Thread, error: ModelStepError, nowIso: string): ModelStepApplied {
  const stepUsage: StepUsageRecord | null = error.usage !== null ? { stepEpoch: error.stepEpoch, usage: error.usage } : null;
  const matched = matchRunningModel(thread, error.turnId, error.stepEpoch);
  if (matched === null) return ModelStepApplied.Stale({ thread, lateUsage: stepUsage });
  const draft = error.fellBackToForeground ? { ...matched.draft, configuration: { ...matched.draft.configuration, background: false } } : matched.draft;
  return ModelStepApplied.FinishedTurn({
    ...finishNaturalTurnToIdle(
      thread,
      matched.base,
      draft,
      buildCommittedRecordFromDraft(thread.identity.threadId, draft, {
        status: "failed",
        outputItems: [...draft.prefix, ...error.reducedItems],
        responseId: error.responseId,
        response: null,
        error: error.diagnostic,
        extraUsage: stepUsage,
        at: nowIso,
      }),
      thread.authorizedRefs,
      nowIso,
    ),
    bookedUsage: stepUsage,
  });
}

export function applyModelStepExit(
  thread: Thread,
  exit: Exit.Exit<ModelStepResult, ModelStepError>,
  nowIso: string,
): ModelStepApplied {
  if (Exit.isSuccess(exit)) return applyModelStepResult(thread, exit.value, nowIso);
  const die = exit.cause.reasons.find(Cause.isDieReason);
  if (die) throw die.defect;
  const fail = exit.cause.reasons.find(Cause.isFailReason);
  if (fail) return applyModelStepError(thread, fail.error, nowIso);
  return ModelStepApplied.Stale({ thread, lateUsage: null });
}

export interface RetiredWorkDelta {
  readonly artifactsWritten: number;
  readonly stateCommits: number;
}

interface ToolStepCommon {
  readonly mintedRefs: readonly EntityRef[];
  readonly newlySeenDocRefs: readonly string[];
  readonly nextLoopState: IdenticalCallLoopState;
  readonly retiredDelta: RetiredWorkDelta;
  readonly stepEpoch: number;
  readonly turnId: string;
}

export type ToolStepOutcome = Data.TaggedEnum<{
  Completed: ToolStepCommon & {
    readonly loopSteerItems: readonly NativeItem[];
    readonly terminateIncomplete: "tool_round_limit" | "identical_tool_call_loop" | null;
    readonly toolResults: readonly InflightToolResult[];
  };
  Deferred: ToolStepCommon & {
    readonly callId: string;
    readonly completedToolResults: readonly InflightToolResult[];
    readonly deadlineAt: string | null;
    readonly reason: SuspendReason;
  };
}>;
export const ToolStepOutcome = Data.taggedEnum<ToolStepOutcome>();

export type ToolStepApplied = Data.TaggedEnum<{
  Stale: { readonly thread: Thread };
  Continue: { readonly nextStep: "model" | "tools"; readonly refsGrew: boolean; readonly stepEpoch: number; readonly thread: Thread };
  Suspended: { readonly gate: SuspendGate; readonly thread: Thread };
  FinishedIncomplete: {
    readonly committedRecord: TurnCommittedRecord;
    readonly drainFollowUps: readonly SubmitCommand[];
    readonly thread: Thread;
  };
}>;
export const ToolStepApplied = Data.taggedEnum<ToolStepApplied>();

export function applyToolStepOutcome(
  thread: Thread,
  outcome: ToolStepOutcome,
  nowIso: string,
): ToolStepApplied {
  const matched = matchRunningTools(thread, outcome.turnId, outcome.stepEpoch);
  if (matched === null) return ToolStepApplied.Stale({ thread });
  const { base, draft, toolsPhase } = matched;
  const auth = mergeAuthorizedRefs(thread.authorizedRefs, outcome.mintedRefs);
  const seenDocRefs = [...new Set([...draft.seenDocRefs, ...outcome.newlySeenDocRefs])];
  const retired: RetiredWork = {
    completedSteps: draft.retired.completedSteps,
    uniqueDocsRead: seenDocRefs.length,
    artifactsWritten: draft.retired.artifactsWritten + outcome.retiredDelta.artifactsWritten,
    stateCommits: draft.retired.stateCommits + outcome.retiredDelta.stateCommits,
  };

  return Match.value(outcome).pipe(
    Match.tagsExhaustive({
      Completed: (done) => {
        const byId = new Map<string, NativeItem>([...toolsPhase.toolResults, ...done.toolResults].map((r) => [r.callId, r.item]));
        if (done.terminateIncomplete !== null) {
          const ordered = toolsPhase.pendingCalls.map((c) => byId.get(c.callId)).filter((x): x is NativeItem => x !== undefined);
          const record = buildCommittedRecordFromDraft(
            thread.identity.threadId,
            { ...draft, retired, seenDocRefs, loopState: done.nextLoopState },
            {
              status: "incomplete",
              outputItems: [...draft.prefix, ...toolsPhase.stepItems, ...ordered],
              responseId: toolsPhase.responseId,
              response: { localTermination: done.terminateIncomplete },
              at: nowIso,
            },
          );
          const fin = finishNaturalTurnToIdle(thread, base, draft, record, auth.refs, nowIso);
          return ToolStepApplied.FinishedIncomplete({ thread: fin.thread, committedRecord: fin.committedRecord, drainFollowUps: fin.drainFollowUps });
        }
        const adv = advanceAfterToolResults(
          thread,
          base,
          draft,
          toolsPhase,
          [...byId.entries()].map(([callId, item]) => ({ callId, item })),
          {
            authorizedRefs: auth.refs,
            extraSteers: done.loopSteerItems,
            loopState: done.nextLoopState,
            nextWatchEpoch: thread.nextWatchEpoch,
            pendingFollowUps: draft.pendingFollowUps,
            retired,
            seenDocRefs,
          },
          nowIso,
        );
        return ToolStepApplied.Continue({ ...adv, refsGrew: auth.grew });
      },

      Deferred: (def) => {
        if (!validateSuspendReasonForIdentity(thread.identity, def.reason)) {
          throw new RangeError(
            `Suspend reason '${def.reason._tag}' is forbidden for thread '${thread.identity.threadId}' (must be screened in runToolBatchStep)`,
          );
        }
        const merged = [...toolsPhase.toolResults];
        for (const r of def.completedToolResults) {
          if (!merged.some((e) => e.callId === r.callId)) merged.push(r);
        }

        const isWatch = Match.value(def.reason).pipe(
          Match.tagsExhaustive({ AwaitingThreads: () => true, AskingParent: () => false, AskingUser: () => false, AwaitingApproval: () => false }),
        );
        const watchEpoch = isWatch ? thread.nextWatchEpoch : null;
        const stepEpoch = thread.nextStepEpoch;
        const gate: SuspendGate = {
          pendingCallId: def.callId,
          reason: def.reason,
          deadlineAt: def.deadlineAt,
          watchEpoch,
          parkedFollowUps: [...draft.pendingFollowUps],
        };
        return ToolStepApplied.Suspended({
          gate,
          thread: {
            ...thread,
            authorizedRefs: auth.refs,
            nextStepEpoch: stepEpoch + 1,
            nextWatchEpoch: isWatch ? thread.nextWatchEpoch + 1 : thread.nextWatchEpoch,
            trajectory: TrajectoryState.Suspended({
              base,
              gate,
              paused: {
                ...draft,
                stepEpoch,
                retired,
                seenDocRefs,
                loopState: def.nextLoopState,
                phase: { ...toolsPhase, toolResults: merged },
                wchan: WaitChannel.Gate(omitUndefined({ watchId: watchEpoch !== null ? `watch:${thread.identity.threadId}:${watchEpoch}` : undefined })),
                pendingFollowUps: [],
              },
            }),
            updatedAt: nowIso,
          },
        });
      },
    }),
  );
}

export function peekSuspendedWatchCall(
  thread: Thread,
  watchEpoch: number,
  callId: string,
): ProviderFunctionCall | null {
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => null,
      Running: () => null,
      Archived: () => null,
      Suspended: ({ gate, paused }) =>
        gate.watchEpoch === watchEpoch && gate.pendingCallId === callId
          ? findPendingCall(paused, callId)
          : null,
    }),
  );
}

export interface WatchStepResolution {
  readonly callId: string;
  readonly resolvedItem: NativeItem;
  readonly watchEpoch: number;
}

export function applyWatchStepResolved(
  thread: Thread,
  resolution: WatchStepResolution,
  nowIso: string,
): {
  readonly applied: boolean;
  readonly cancelledWatchEpoch: number | null;
  readonly nextStep: "model" | "tools" | null;
  readonly stepEpoch: number | null;
  readonly thread: Thread;
} {
  const noOp = {
    applied: false as const,
    cancelledWatchEpoch: null,
    nextStep: null,
    stepEpoch: null,
    thread,
  };
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => noOp,
      Running: () => noOp,
      Archived: () => noOp,
      Suspended: ({ base, gate, paused }) => {
        if (gate.watchEpoch !== resolution.watchEpoch || gate.pendingCallId !== resolution.callId) {
          return noOp;
        }
        return {
          applied: true as const,
          ...completeSuspendedCall(
            thread,
            base,
            paused,
            gate,
            resolution.callId,
            resolution.resolvedItem,
            undefined,
            nowIso,
          ),
        };
      },
    }),
  );
}
