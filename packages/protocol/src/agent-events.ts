import { Data, Match, Schema } from "effect";
import { EntityRefSchema, type EntityRef } from "./entities.js";
import { SafeIdSchema } from "./schema.js";
import type { ProjectedTurn } from "./turn-projection.js";
import type { BackendProvider, JsonObject, SessionBinding } from "./types.js";
import { TokenUsageSchema, type TokenUsage } from "./usage.js";
import { omitUndefined } from "./utils.js";

const NonNegIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PosIntSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const NonEmptyTrimmedSchema = Schema.Trim.check(Schema.isNonEmpty());
const SafeIdArraySchema = Schema.Array(SafeIdSchema);
const EntityRefArraySchema = Schema.Array(EntityRefSchema);

// ---------------------------------------------------------------------------
// 4-State Thread Projection (`CellState`) & OS Progress Surface (`WaitChannel`)
// ---------------------------------------------------------------------------

export type WaitChannel = Data.TaggedEnum<{
  WaitingPermit: {};
  ProviderTtft: {};
  ProviderStream: { readonly cursor?: string | number };
  ToolIo: { readonly count: number; readonly toolName: string };
  SandboxCpu: { readonly pid: number; readonly utimeMs: number };
  Gate: { readonly watchId?: string };
}>;
export const WaitChannel = Data.taggedEnum<WaitChannel>();

export const WaitChannelSchema: Schema.Codec<WaitChannel> = Schema.Union([
  Schema.TaggedStruct("WaitingPermit", {}),
  Schema.TaggedStruct("ProviderTtft", {}),
  Schema.TaggedStruct("ProviderStream", { cursor: Schema.optional(Schema.Union([Schema.String, Schema.Number])) }),
  Schema.TaggedStruct("ToolIo", { toolName: Schema.String, count: NonNegIntSchema }),
  Schema.TaggedStruct("SandboxCpu", { pid: NonNegIntSchema, utimeMs: NonNegIntSchema }),
  Schema.TaggedStruct("Gate", { watchId: Schema.optional(Schema.String) }),
]) as unknown as Schema.Codec<WaitChannel>;

export const RetiredWorkSchema = Schema.Struct({
  completedSteps: NonNegIntSchema,
  uniqueDocsRead: NonNegIntSchema,
  artifactsWritten: NonNegIntSchema,
  stateCommits: NonNegIntSchema,
});
export type RetiredWork = typeof RetiredWorkSchema.Type;

export function emptyRetiredWork(): RetiredWork {
  return { completedSteps: 0, uniqueDocsRead: 0, artifactsWritten: 0, stateCommits: 0 };
}

export function hasRetiredProgress(prev: RetiredWork, next: RetiredWork): boolean {
  return (
    next.completedSteps > prev.completedSteps ||
    next.uniqueDocsRead > prev.uniqueDocsRead ||
    next.artifactsWritten > prev.artifactsWritten ||
    next.stateCommits > prev.stateCommits
  );
}

export type ThreadGateSpec = Data.TaggedEnum<{
  All: { readonly threadIds: readonly string[] };
  Quorum: { readonly required: number; readonly threadIds: readonly string[] };
  FirstSuspended: { readonly threadIds: readonly string[] };
}>;
export const ThreadGateSpec = Data.taggedEnum<ThreadGateSpec>();

export const ThreadGateSpecSchema: Schema.Codec<ThreadGateSpec> = Schema.Union([
  Schema.TaggedStruct("All", { threadIds: SafeIdArraySchema }),
  Schema.TaggedStruct("Quorum", { threadIds: SafeIdArraySchema, required: PosIntSchema }),
  Schema.TaggedStruct("FirstSuspended", { threadIds: SafeIdArraySchema }),
]) as unknown as Schema.Codec<ThreadGateSpec>;

export type SuspendReason = Data.TaggedEnum<{
  AskingParent: { readonly options?: readonly string[]; readonly question: string; readonly refs?: readonly EntityRef[] };
  AskingUser: { readonly options?: readonly string[]; readonly question: string };
  AwaitingThreads: { readonly gate: ThreadGateSpec };
  AwaitingApproval: { readonly actionSummary: string; readonly ticketId: string };
}>;
export const SuspendReason = Data.taggedEnum<SuspendReason>();

export const SuspendReasonSchema: Schema.Codec<SuspendReason> = Schema.Union([
  Schema.TaggedStruct("AskingParent", {
    question: Schema.String,
    options: Schema.optional(Schema.Array(Schema.String)),
    refs: Schema.optional(EntityRefArraySchema),
  }),
  Schema.TaggedStruct("AskingUser", {
    question: Schema.String,
    options: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.TaggedStruct("AwaitingThreads", { gate: ThreadGateSpecSchema }),
  Schema.TaggedStruct("AwaitingApproval", { ticketId: SafeIdSchema, actionSummary: Schema.String }),
]) as unknown as Schema.Codec<SuspendReason>;

export const THREAD_EXIT_KINDS = ["completed", "stalled", "cancelled", "budget_exhausted", "faulted"] as const;
export type ThreadExitKind = (typeof THREAD_EXIT_KINDS)[number];
export const ThreadExitKindSchema = Schema.Literals(THREAD_EXIT_KINDS);

export type ErrorRecord = JsonObject;

/** Closed 4-state public runtime projection (`Queued` physically retired). */
export type CellState = Data.TaggedEnum<{
  Idle: { readonly turnCount: number };
  Running: { readonly retired: RetiredWork; readonly stepIndex: number; readonly turnId: string; readonly wchan: WaitChannel };
  Suspended: { readonly deadlineAt?: string; readonly pendingCallId: string; readonly reason: SuspendReason; readonly turnId: string };
  Archived: { readonly diagnostic?: ErrorRecord; readonly exitKind: ThreadExitKind };
}>;
export const CellState = Data.taggedEnum<CellState>();

export const CellStateSchema: Schema.Codec<CellState> = Schema.Union([
  Schema.TaggedStruct("Idle", { turnCount: NonNegIntSchema }),
  Schema.TaggedStruct("Running", { turnId: SafeIdSchema, stepIndex: NonNegIntSchema, wchan: WaitChannelSchema, retired: RetiredWorkSchema }),
  Schema.TaggedStruct("Suspended", { turnId: SafeIdSchema, pendingCallId: Schema.String, reason: SuspendReasonSchema, deadlineAt: Schema.optional(Schema.String) }),
  Schema.TaggedStruct("Archived", { exitKind: ThreadExitKindSchema, diagnostic: Schema.optional(Schema.JsonObject) }),
]) as unknown as Schema.Codec<CellState>;

export function isCellStateSettled(state: CellState | undefined): boolean {
  if (state === undefined) return false;
  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Idle: () => true,
      Archived: () => true,
      Running: () => false,
      Suspended: () => false,
    }),
  );
}

export function isSuspendReasonInteractiveQuestion(reason: SuspendReason): boolean {
  return Match.value(reason).pipe(
    Match.tagsExhaustive({
      AskingParent: () => true,
      AskingUser: () => true,
      AwaitingThreads: () => false,
      AwaitingApproval: () => false,
    }),
  );
}

export function isCellStateAskingParentOrSettled(state: CellState | undefined): boolean {
  if (state === undefined) return false;
  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Idle: () => true,
      Archived: () => true,
      Running: () => false,
      Suspended: ({ reason }) =>
        Match.value(reason).pipe(
          Match.tagsExhaustive({
            AskingParent: () => true,
            AskingUser: () => false,
            AwaitingThreads: () => false,
            AwaitingApproval: () => false,
          }),
        ),
    }),
  );
}

/** Pure level-triggered `ThreadGateSpec` evaluator (`docs/daemon-architecture-design.md` §3.1). */
export function evaluateThreadGate(gate: ThreadGateSpec, states: ReadonlyMap<string, CellState>): boolean {
  return Match.value(gate).pipe(
    Match.tagsExhaustive({
      All: ({ threadIds }) => threadIds.every((id) => isCellStateSettled(states.get(id))),
      Quorum: ({ required, threadIds }) => {
        if (threadIds.length === 0) return true;
        const target = Math.max(1, Math.min(required, threadIds.length));
        let settled = 0;
        for (const id of threadIds) {
          if (isCellStateSettled(states.get(id))) settled += 1;
        }
        return settled >= target;
      },
      FirstSuspended: ({ threadIds }) =>
        threadIds.length === 0 || threadIds.some((id) => isCellStateAskingParentOrSettled(states.get(id))),
    }),
  );
}

// ---------------------------------------------------------------------------
// Closed 5-Variant Thread Mailbox Command Algebra (`ThreadCommand` / `UserThreadCommand`)
// ---------------------------------------------------------------------------

export const BUSY_SUBMIT_POLICIES = ["coalesce_or_steer", "steer", "preempt", "queue"] as const;
export type BusySubmitPolicy = (typeof BUSY_SUBMIT_POLICIES)[number];
export const BusySubmitPolicySchema = Schema.Literals(BUSY_SUBMIT_POLICIES);

export const THREAD_COMMAND_SOURCES = ["user", "parent", "schedule", "workflow"] as const;
export type ThreadCommandSource = (typeof THREAD_COMMAND_SOURCES)[number];
export const ThreadCommandSourceSchema = Schema.Literals(THREAD_COMMAND_SOURCES);

export const THREAD_INTERRUPT_MODES = ["coalesce", "preempt_step", "abort_turn"] as const;
export type ThreadInterruptMode = (typeof THREAD_INTERRUPT_MODES)[number];
export const ThreadInterruptModeSchema = Schema.Literals(THREAD_INTERRUPT_MODES);

export const RESOLVE_CALL_SOURCES = ["parent", "user", "watch", "approval", "timeout"] as const;
export type ResolveCallSource = (typeof RESOLVE_CALL_SOURCES)[number];
export const ResolveCallSourceSchema = Schema.Literals(RESOLVE_CALL_SOURCES);

export type ThreadCommand = Data.TaggedEnum<{
  Submit: {
    readonly autoHop?: number;
    readonly busyPolicy: BusySubmitPolicy;
    readonly commandId: string;
    readonly prompt: string;
    readonly refs?: readonly EntityRef[];
    readonly rollover?: boolean;
    readonly source: ThreadCommandSource;
  };
  Interrupt: { readonly actorId: string; readonly commandId: string; readonly mode: ThreadInterruptMode; readonly text?: string };
  ResolveCall: { readonly callId: string; readonly commandId: string; readonly output: JsonObject; readonly refs?: readonly EntityRef[]; readonly source: ResolveCallSource };
  Rewind: { readonly commandId: string; readonly resetContextStart?: boolean; readonly toTurnId: string };
  Archive: { readonly commandId: string; readonly exitKind?: ThreadExitKind };
}>;
export const ThreadCommand = Data.taggedEnum<ThreadCommand>();

export const ThreadCommandSchema: Schema.Codec<ThreadCommand> = Schema.Union([
  Schema.TaggedStruct("Submit", {
    commandId: SafeIdSchema,
    prompt: NonEmptyTrimmedSchema,
    source: ThreadCommandSourceSchema,
    refs: Schema.optional(EntityRefArraySchema),
    busyPolicy: BusySubmitPolicySchema,
    rollover: Schema.optional(Schema.Boolean),
    autoHop: Schema.optional(NonNegIntSchema),
  }),
  Schema.TaggedStruct("Interrupt", {
    commandId: SafeIdSchema,
    mode: ThreadInterruptModeSchema,
    text: Schema.optional(Schema.String),
    actorId: SafeIdSchema,
  }),
  Schema.TaggedStruct("ResolveCall", {
    commandId: SafeIdSchema,
    callId: NonEmptyTrimmedSchema,
    output: Schema.JsonObject,
    refs: Schema.optional(EntityRefArraySchema),
    source: ResolveCallSourceSchema,
  }),
  Schema.TaggedStruct("Rewind", {
    commandId: SafeIdSchema,
    toTurnId: SafeIdSchema,
    resetContextStart: Schema.optional(Schema.Boolean),
  }),
  Schema.TaggedStruct("Archive", {
    commandId: SafeIdSchema,
    exitKind: Schema.optional(ThreadExitKindSchema),
  }),
]) as unknown as Schema.Codec<ThreadCommand>;

/** External user-plane command algebra physically omitting `source`, `autoHop`, `actorId`, and `ResolveCall.refs`. */
export type UserThreadCommand = Data.TaggedEnum<{
  Submit: { readonly busyPolicy: BusySubmitPolicy; readonly commandId: string; readonly prompt: string; readonly refs?: readonly EntityRef[]; readonly rollover?: boolean };
  Interrupt: { readonly commandId: string; readonly mode: ThreadInterruptMode; readonly text?: string };
  ResolveCall: { readonly callId: string; readonly commandId: string; readonly output: JsonObject };
  Rewind: { readonly commandId: string; readonly resetContextStart?: boolean; readonly toTurnId: string };
  Archive: { readonly commandId: string; readonly exitKind?: ThreadExitKind };
}>;
export const UserThreadCommand = Data.taggedEnum<UserThreadCommand>();

export const UserThreadCommandSchema: Schema.Codec<UserThreadCommand> = Schema.Union([
  Schema.TaggedStruct("Submit", {
    commandId: SafeIdSchema,
    prompt: NonEmptyTrimmedSchema,
    refs: Schema.optional(EntityRefArraySchema),
    busyPolicy: BusySubmitPolicySchema,
    rollover: Schema.optional(Schema.Boolean),
  }),
  Schema.TaggedStruct("Interrupt", {
    commandId: SafeIdSchema,
    mode: ThreadInterruptModeSchema,
    text: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("ResolveCall", {
    commandId: SafeIdSchema,
    callId: NonEmptyTrimmedSchema,
    output: Schema.JsonObject,
  }),
  Schema.TaggedStruct("Rewind", {
    commandId: SafeIdSchema,
    toTurnId: SafeIdSchema,
    resetContextStart: Schema.optional(Schema.Boolean),
  }),
  Schema.TaggedStruct("Archive", {
    commandId: SafeIdSchema,
    exitKind: Schema.optional(ThreadExitKindSchema),
  }),
]) as unknown as Schema.Codec<UserThreadCommand>;

export function toInternalUserThreadCommand(command: UserThreadCommand): ThreadCommand {
  return Match.value(command).pipe(
    Match.tagsExhaustive({
      Submit: (sub) =>
        ThreadCommand.Submit(omitUndefined({ commandId: sub.commandId, prompt: sub.prompt, source: "user" as const, busyPolicy: sub.busyPolicy, refs: sub.refs, rollover: sub.rollover })),
      Interrupt: (intr) =>
        ThreadCommand.Interrupt(omitUndefined({ commandId: intr.commandId, mode: intr.mode, text: intr.text, actorId: "user" })),
      ResolveCall: (res) =>
        ThreadCommand.ResolveCall({ commandId: res.commandId, callId: res.callId, output: res.output, source: "user" }),
      Rewind: (rew) =>
        ThreadCommand.Rewind(omitUndefined({ commandId: rew.commandId, toTurnId: rew.toTurnId, resetContextStart: rew.resetContextStart })),
      Archive: (arch) =>
        ThreadCommand.Archive(omitUndefined({ commandId: arch.commandId, exitKind: arch.exitKind })),
    }),
  );
}

// ---------------------------------------------------------------------------
// Pure By-Value ToolOutcome (Zero Side-Channel Callbacks)
// ---------------------------------------------------------------------------

export type ToolOutcome = Data.TaggedEnum<{
  Immediate: { readonly mintedRefs?: readonly EntityRef[]; readonly output: JsonObject };
  Deferred: { readonly deadlineMs?: number; readonly reason: SuspendReason };
}>;
export const ToolOutcome = Data.taggedEnum<ToolOutcome>();

export function isToolOutcome(value: unknown): value is ToolOutcome {
  return ToolOutcome.$is("Immediate")(value) || ToolOutcome.$is("Deferred")(value);
}

export function normalizeToolOutcome(raw: JsonObject | ToolOutcome): ToolOutcome {
  return isToolOutcome(raw) ? raw : ToolOutcome.Immediate({ output: raw });
}

// ---------------------------------------------------------------------------
// Pure View DTOs & 4-Variant `WorkspaceEvent` Stream Algebra
// ---------------------------------------------------------------------------

export const ThreadMountPolicySchema = Schema.Struct({
  mountPersonalMemory: Schema.Boolean,
  mountWorkingBoardWrite: Schema.Boolean,
  mountSubagentControl: Schema.Boolean,
  mountSandboxArtifact: Schema.optional(Schema.Boolean),
  mountApprovalGate: Schema.optional(Schema.Boolean),
  allowedRefs: Schema.optional(EntityRefArraySchema),
  rubricRefs: Schema.optional(EntityRefArraySchema),
});
export type ThreadMountPolicy = typeof ThreadMountPolicySchema.Type;

export const SessionBindingSchema: Schema.Codec<SessionBinding> = Schema.Union([
  Schema.Struct({ provider: Schema.Literal("openai"), api: Schema.Literal("responses"), model: NonEmptyTrimmedSchema }),
  Schema.Struct({ provider: Schema.Literal("gemini"), api: Schema.Literal("interactions"), model: NonEmptyTrimmedSchema }),
]) as unknown as Schema.Codec<SessionBinding>;

export const THREAD_TITLE_SOURCES = ["user", "auto"] as const;
export type ThreadTitleSource = (typeof THREAD_TITLE_SOURCES)[number];
export const ThreadTitleSourceSchema = Schema.Literals(THREAD_TITLE_SOURCES);

export const ThreadSummarySnapshotSchema = Schema.Struct({
  threadId: SafeIdSchema,
  parentThreadId: Schema.NullOr(SafeIdSchema),
  title: Schema.optional(Schema.String),
  titleSource: Schema.optional(ThreadTitleSourceSchema),
  objective: Schema.optional(Schema.String),
  binding: SessionBindingSchema,
  state: CellStateSchema,
  headTurnId: Schema.NullOr(SafeIdSchema),
  contextStartTurnId: Schema.NullOr(SafeIdSchema),
  seenBoardRev: NonNegIntSchema,
  mountPolicy: ThreadMountPolicySchema,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ThreadSummarySnapshot = typeof ThreadSummarySnapshotSchema.Type;

export const TurnUsageSummarySchema = Schema.Struct({
  totals: TokenUsageSchema,
  callCount: NonNegIntSchema,
  estimatedCostUsd: Schema.optional(Schema.Number),
});
export type TurnUsageSummary = typeof TurnUsageSummarySchema.Type;

export interface BoardSectionHeadingDto {
  readonly heading: string;
  readonly slug: string;
}

export interface BoardSnapshotDto {
  readonly byteLength: number;
  readonly content: string;
  readonly lineCount: number;
  readonly revision: number;
  readonly sections: readonly BoardSectionHeadingDto[];
  readonly updatedAt: string;
}

export interface ThreadUsageRowDto {
  readonly callCount: number;
  readonly estimatedCostUsd: number;
  readonly model: string;
  readonly parentThreadId: string | null;
  readonly provider: BackendProvider;
  readonly threadId: string;
  readonly totals: TokenUsage;
}

export interface UsageSummaryDto {
  readonly byThread: readonly ThreadUsageRowDto[];
  readonly estimatedCostUsd: number;
  readonly subagentDailyBudgetUsd: number | null;
  readonly subagentDailySpendUsd: number;
  readonly totalCalls: number;
  readonly totals: TokenUsage;
  readonly windowStart?: string;
}

export type TurnStreamDeltaPayload = Data.TaggedEnum<{
  Reasoning: { readonly itemId: string; readonly stepIndex: number; readonly text: string };
  AssistantText: { readonly itemId: string; readonly phase: "commentary" | "final_answer"; readonly stepIndex: number; readonly text: string };
  ToolActivity: { readonly callId: string; readonly phase: "started" | "subcall" | "completed"; readonly summary?: string; readonly toolName: string };
}>;
export const TurnStreamDeltaPayload = Data.taggedEnum<TurnStreamDeltaPayload>();

export const TurnStreamDeltaPayloadSchema: Schema.Codec<TurnStreamDeltaPayload> = Schema.Union([
  Schema.TaggedStruct("Reasoning", { stepIndex: NonNegIntSchema, itemId: Schema.String, text: Schema.String }),
  Schema.TaggedStruct("AssistantText", { stepIndex: NonNegIntSchema, itemId: Schema.String, phase: Schema.Literals(["commentary", "final_answer"]), text: Schema.String }),
  Schema.TaggedStruct("ToolActivity", { callId: Schema.String, toolName: Schema.String, phase: Schema.Literals(["started", "subcall", "completed"]), summary: Schema.optional(Schema.String) }),
]) as unknown as Schema.Codec<TurnStreamDeltaPayload>;

export const WORKSPACE_RESOURCE_KINDS = ["board", "memory", "prompts", "outbox", "approval"] as const;
export type WorkspaceResourceKind = (typeof WORKSPACE_RESOURCE_KINDS)[number];

export type WorkspaceEvent = Data.TaggedEnum<{
  ThreadStateChanged: { readonly at: string; readonly causationCommandId?: string; readonly seq: number; readonly thread: ThreadSummarySnapshot };
  TurnStreamDelta: { readonly at: string; readonly delta: TurnStreamDeltaPayload; readonly threadId: string; readonly turnId: string };
  TurnCommitted: { readonly at: string; readonly causationCommandId?: string; readonly seq: number; readonly threadId: string; readonly turn: ProjectedTurn; readonly usage?: TurnUsageSummary };
  WorkspaceResourceChanged: { readonly at: string; readonly author?: string; readonly changedKeys?: readonly string[]; readonly resource: WorkspaceResourceKind; readonly revisionOrId: number | string; readonly seq: number };
}>;
export const WorkspaceEvent = Data.taggedEnum<WorkspaceEvent>();

export function workspaceEventSeq(event: WorkspaceEvent): number | undefined {
  return Match.value(event).pipe(
    Match.tagsExhaustive({
      ThreadStateChanged: ({ seq }) => seq,
      TurnCommitted: ({ seq }) => seq,
      WorkspaceResourceChanged: ({ seq }) => seq,
      TurnStreamDelta: () => undefined,
    }),
  );
}
