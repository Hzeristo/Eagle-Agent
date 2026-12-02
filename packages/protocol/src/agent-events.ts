import { Cause, Data, Effect, Exit, Match, Result, Schema, Scope } from "effect";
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
// §3.1 Thread State & OS Progress Surface (`CellState` & `WaitChannel`)
// ---------------------------------------------------------------------------

export type WaitChannel = Data.TaggedEnum<{
  ProviderTtft: {};
  ProviderStream: { readonly cursor?: string | number };
  ToolIo: { readonly count: number; readonly toolName: string };
  SandboxCpu: { readonly pid: number; readonly utimeMs: number };
  Gate: { readonly watchId?: string };
}>;
export const WaitChannel = Data.taggedEnum<WaitChannel>();

export const WaitChannelSchema: Schema.Codec<WaitChannel> = Schema.Union([
  Schema.TaggedStruct("ProviderTtft", {}),
  Schema.TaggedStruct("ProviderStream", {
    cursor: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  }),
  Schema.TaggedStruct("ToolIo", {
    toolName: Schema.String,
    count: NonNegIntSchema,
  }),
  Schema.TaggedStruct("SandboxCpu", {
    pid: NonNegIntSchema,
    utimeMs: NonNegIntSchema,
  }),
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
  return {
    completedSteps: 0,
    uniqueDocsRead: 0,
    artifactsWritten: 0,
    stateCommits: 0,
  };
}

export function hasRetiredProgress(
  prev: RetiredWork,
  next: RetiredWork,
): boolean {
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
  Schema.TaggedStruct("Quorum", {
    threadIds: SafeIdArraySchema,
    required: PosIntSchema,
  }),
  Schema.TaggedStruct("FirstSuspended", { threadIds: SafeIdArraySchema }),
]) as unknown as Schema.Codec<ThreadGateSpec>;

export type SuspendReason = Data.TaggedEnum<{
  AskingParent: {
    readonly options?: readonly string[];
    readonly question: string;
    readonly refs?: readonly EntityRef[];
  };
  AskingUser: {
    readonly options?: readonly string[];
    readonly question: string;
  };
  AwaitingThreads: { readonly gate: ThreadGateSpec };
  AwaitingApproval: {
    readonly actionSummary: string;
    readonly ticketId: string;
  };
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
  Schema.TaggedStruct("AwaitingApproval", {
    ticketId: SafeIdSchema,
    actionSummary: Schema.String,
  }),
]) as unknown as Schema.Codec<SuspendReason>;

export const THREAD_EXIT_KINDS = [
  "completed",
  "stalled",
  "cancelled",
  "budget_exhausted",
  "faulted",
] as const;
export type ThreadExitKind = (typeof THREAD_EXIT_KINDS)[number];
export const ThreadExitKindSchema = Schema.Literals(THREAD_EXIT_KINDS);

export type ErrorRecord = JsonObject;

export type CellState = Data.TaggedEnum<{
  Idle: { readonly turnCount: number };
  Queued: { readonly pendingCount: number };
  Running: {
    readonly retired: RetiredWork;
    readonly stepIndex: number;
    readonly turnId: string;
    readonly wchan: WaitChannel;
  };
  Suspended: {
    readonly deadlineAt?: string;
    readonly pendingCallId: string;
    readonly reason: SuspendReason;
    readonly turnId: string;
  };
  Archived: {
    readonly diagnostic?: ErrorRecord;
    readonly exitKind: ThreadExitKind;
  };
}>;
export const CellState = Data.taggedEnum<CellState>();

export const CellStateSchema: Schema.Codec<CellState> = Schema.Union([
  Schema.TaggedStruct("Idle", { turnCount: NonNegIntSchema }),
  Schema.TaggedStruct("Queued", { pendingCount: PosIntSchema }),
  Schema.TaggedStruct("Running", {
    turnId: SafeIdSchema,
    stepIndex: NonNegIntSchema,
    wchan: WaitChannelSchema,
    retired: RetiredWorkSchema,
  }),
  Schema.TaggedStruct("Suspended", {
    turnId: SafeIdSchema,
    pendingCallId: Schema.String,
    reason: SuspendReasonSchema,
    deadlineAt: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("Archived", {
    exitKind: ThreadExitKindSchema,
    diagnostic: Schema.optional(Schema.JsonObject),
  }),
]) as unknown as Schema.Codec<CellState>;

export function isCellStateSettled(state: CellState | undefined): boolean {
  return (
    state !== undefined &&
    (CellState.$is("Idle")(state) || CellState.$is("Archived")(state))
  );
}

export function isSuspendReasonInteractiveQuestion(
  reason: SuspendReason,
): boolean {
  return (
    SuspendReason.$is("AskingParent")(reason) ||
    SuspendReason.$is("AskingUser")(reason)
  );
}

export function isCellStateAskingParentOrSettled(
  state: CellState | undefined,
): boolean {
  return (
    isCellStateSettled(state) ||
    (state !== undefined &&
      CellState.$is("Suspended")(state) &&
      SuspendReason.$is("AskingParent")(state.reason))
  );
}

/** Pure level-triggered `ThreadGateSpec` evaluator (`docs/daemon-architecture-design.md` §3.1). */
export function evaluateThreadGate(
  gate: ThreadGateSpec,
  states: ReadonlyMap<string, CellState>,
): boolean {
  return Match.value(gate).pipe(
    Match.tagsExhaustive({
      All: ({ threadIds }) =>
        threadIds.every((id) => isCellStateSettled(states.get(id))),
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
        threadIds.length === 0 ||
        threadIds.some((id) =>
          isCellStateAskingParentOrSettled(states.get(id)),
        ),
    }),
  );
}

// ---------------------------------------------------------------------------
// §3.2 Closed 5-Variant Thread Mailbox Command Algebra (`ThreadCommand`)
// ---------------------------------------------------------------------------

export const BUSY_SUBMIT_POLICIES = [
  "coalesce_or_steer",
  "steer",
  "preempt",
  "queue",
] as const;
export type BusySubmitPolicy = (typeof BUSY_SUBMIT_POLICIES)[number];
export const BusySubmitPolicySchema = Schema.Literals(BUSY_SUBMIT_POLICIES);

export const THREAD_COMMAND_SOURCES = [
  "user",
  "parent",
  "schedule",
  "workflow",
] as const;
export type ThreadCommandSource = (typeof THREAD_COMMAND_SOURCES)[number];
export const ThreadCommandSourceSchema = Schema.Literals(
  THREAD_COMMAND_SOURCES,
);

export const THREAD_INTERRUPT_MODES = [
  "coalesce",
  "preempt_step",
  "abort_turn",
] as const;
export type ThreadInterruptMode = (typeof THREAD_INTERRUPT_MODES)[number];
export const ThreadInterruptModeSchema = Schema.Literals(
  THREAD_INTERRUPT_MODES,
);

export const RESOLVE_CALL_SOURCES = [
  "parent",
  "user",
  "watch",
  "approval",
  "timeout",
] as const;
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
  Interrupt: {
    readonly actorId: string;
    readonly commandId: string;
    readonly mode: ThreadInterruptMode;
    readonly text?: string;
  };
  ResolveCall: {
    readonly callId: string;
    readonly commandId: string;
    readonly output: JsonObject;
    readonly source: ResolveCallSource;
  };
  Rewind: {
    readonly commandId: string;
    readonly resetContextStart?: boolean;
    readonly toTurnId: string;
  };
  Archive: {
    readonly commandId: string;
    readonly exitKind?: ThreadExitKind;
  };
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

/**
 * Narrow external user-plane command algebra (`POST /api/threads/:id/commands`).
 * Physically omits privileged `source`, `autoHop`, and `actorId` fields so external
 * HTTP/CLI callers can never spoof `"parent"`/`"watch"` authority or `autoHop` counters.
 */
export type UserThreadCommand = Data.TaggedEnum<{
  Submit: {
    readonly busyPolicy: BusySubmitPolicy;
    readonly commandId: string;
    readonly prompt: string;
    readonly refs?: readonly EntityRef[];
    readonly rollover?: boolean;
  };
  Interrupt: {
    readonly commandId: string;
    readonly mode: ThreadInterruptMode;
    readonly text?: string;
  };
  ResolveCall: {
    readonly callId: string;
    readonly commandId: string;
    readonly output: JsonObject;
  };
  Rewind: {
    readonly commandId: string;
    readonly resetContextStart?: boolean;
    readonly toTurnId: string;
  };
  Archive: {
    readonly commandId: string;
    readonly exitKind?: ThreadExitKind;
  };
}>;
export const UserThreadCommand = Data.taggedEnum<UserThreadCommand>();

export const UserThreadCommandSchema: Schema.Codec<UserThreadCommand> =
  Schema.Union([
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

export function toInternalUserThreadCommand(
  command: UserThreadCommand,
): ThreadCommand {
  return Match.value(command).pipe(
    Match.tagsExhaustive({
      Submit: (sub) =>
        ThreadCommand.Submit(
          omitUndefined({
            commandId: sub.commandId,
            prompt: sub.prompt,
            source: "user" as const,
            busyPolicy: sub.busyPolicy,
            refs: sub.refs,
            rollover: sub.rollover,
          }),
        ),
      Interrupt: (intr) =>
        ThreadCommand.Interrupt(
          omitUndefined({
            commandId: intr.commandId,
            mode: intr.mode,
            text: intr.text,
            actorId: "user",
          }),
        ),
      ResolveCall: (res) =>
        ThreadCommand.ResolveCall({
          commandId: res.commandId,
          callId: res.callId,
          output: res.output,
          source: "user",
        }),
      Rewind: (rew) =>
        ThreadCommand.Rewind(
          omitUndefined({
            commandId: rew.commandId,
            toTurnId: rew.toTurnId,
            resetContextStart: rew.resetContextStart,
          }),
        ),
      Archive: (arch) =>
        ThreadCommand.Archive(
          omitUndefined({
            commandId: arch.commandId,
            exitKind: arch.exitKind,
          }),
        ),
    }),
  );
}

export type CellCommandDecision = Data.TaggedEnum<{
  StartTurn: {
    readonly command: Extract<ThreadCommand, { readonly _tag: "Submit" }>;
    readonly rollover: boolean;
  };
  DeliverToActiveTurn: {
    readonly busyPolicy: Exclude<BusySubmitPolicy, "queue">;
    readonly command: Extract<ThreadCommand, { readonly _tag: "Submit" }>;
  };
  EnqueueFollowUp: {
    readonly command: Extract<ThreadCommand, { readonly _tag: "Submit" }>;
  };
  InterruptActiveTurn: {
    readonly command: Extract<ThreadCommand, { readonly _tag: "Interrupt" }>;
  };
  DropQueuedSubmissions: { readonly commandId: string };
  CancelSuspendedTurn: { readonly commandId: string; readonly turnId: string };
  ResumeSuspendedTurn: {
    readonly callId: string;
    readonly commandId: string;
    readonly output: JsonObject;
    readonly source: ResolveCallSource;
    readonly synthesizedFromSubmit: boolean;
    readonly turnId: string;
  };
  RewindHead: {
    readonly abortRunningFirst: boolean;
    readonly commandId: string;
    readonly resetContextStart: boolean;
    readonly toTurnId: string;
  };
  ArchiveThread: {
    readonly abortRunningFirst: boolean;
    readonly commandId: string;
    readonly exitKind: ThreadExitKind;
  };
  IgnoreStaleCommand: {
    readonly commandId: string;
    readonly reason:
      | "already_archived"
      | "not_running"
      | "not_suspended"
      | "mismatched_call_id";
  };
}>;
export const CellCommandDecision = Data.taggedEnum<CellCommandDecision>();

type StaleCommandReason = Extract<
  CellCommandDecision,
  { readonly _tag: "IgnoreStaleCommand" }
>["reason"];

const ignoreStale = (
  commandId: string,
  reason: StaleCommandReason,
): CellCommandDecision =>
  CellCommandDecision.IgnoreStaleCommand({ commandId, reason });

const rewindDecision = (
  rew: Extract<ThreadCommand, { readonly _tag: "Rewind" }>,
  abortRunningFirst: boolean,
): CellCommandDecision =>
  CellCommandDecision.RewindHead({
    commandId: rew.commandId,
    toTurnId: rew.toTurnId,
    resetContextStart: rew.resetContextStart === true,
    abortRunningFirst,
  });

const archiveDecision = (
  arch: Extract<ThreadCommand, { readonly _tag: "Archive" }>,
  defaultExit: ThreadExitKind,
  abortRunningFirst: boolean,
): CellCommandDecision =>
  CellCommandDecision.ArchiveThread({
    commandId: arch.commandId,
    exitKind: arch.exitKind ?? defaultExit,
    abortRunningFirst,
  });

/**
 * Total, pure `(CellState, ThreadCommand)` reducer eliminating client TOCTOU `409` races
 * (`docs/daemon-architecture-design.md` §2.1). Implemented strictly via `Match.tagsExhaustive`.
 */
export function decideCellCommand(
  state: CellState,
  command: ThreadCommand,
): CellCommandDecision {
  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Archived: () => ignoreStale(command.commandId, "already_archived"),
      Idle: () =>
        Match.value(command).pipe(
          Match.tagsExhaustive({
            Submit: (sub) =>
              CellCommandDecision.StartTurn({
                command: sub,
                rollover: sub.rollover === true,
              }),
            Interrupt: (intr) => ignoreStale(intr.commandId, "not_running"),
            ResolveCall: (res) => ignoreStale(res.commandId, "not_suspended"),
            Rewind: (rew) => rewindDecision(rew, false),
            Archive: (arch) => archiveDecision(arch, "completed", false),
          }),
        ),
      Queued: () =>
        Match.value(command).pipe(
          Match.tagsExhaustive({
            Submit: (sub) =>
              CellCommandDecision.EnqueueFollowUp({ command: sub }),
            Interrupt: (intr) =>
              intr.mode === "abort_turn"
                ? CellCommandDecision.DropQueuedSubmissions({
                    commandId: intr.commandId,
                  })
                : ignoreStale(intr.commandId, "not_running"),
            ResolveCall: (res) => ignoreStale(res.commandId, "not_suspended"),
            Rewind: (rew) => rewindDecision(rew, false),
            Archive: (arch) => archiveDecision(arch, "cancelled", false),
          }),
        ),
      Running: () =>
        Match.value(command).pipe(
          Match.tagsExhaustive({
            Submit: (sub) =>
              sub.rollover === true || sub.busyPolicy === "queue"
                ? CellCommandDecision.EnqueueFollowUp({ command: sub })
                : CellCommandDecision.DeliverToActiveTurn({
                    command: sub,
                    busyPolicy: sub.busyPolicy,
                  }),
            Interrupt: (intr) =>
              CellCommandDecision.InterruptActiveTurn({ command: intr }),
            ResolveCall: (res) => ignoreStale(res.commandId, "not_suspended"),
            Rewind: (rew) => rewindDecision(rew, true),
            Archive: (arch) => archiveDecision(arch, "cancelled", true),
          }),
        ),
      Suspended: (susp) =>
        Match.value(command).pipe(
          Match.tagsExhaustive({
            Submit: (sub) =>
              sub.rollover !== true &&
              isSuspendReasonInteractiveQuestion(susp.reason)
                ? CellCommandDecision.ResumeSuspendedTurn({
                    commandId: sub.commandId,
                    turnId: susp.turnId,
                    callId: susp.pendingCallId,
                    output: omitUndefined({
                      ok: true,
                      answer: sub.prompt,
                      refs:
                        sub.refs && sub.refs.length > 0
                          ? [...sub.refs]
                          : undefined,
                    }),
                    source: sub.source === "parent" ? "parent" : "user",
                    synthesizedFromSubmit: true,
                  })
                : CellCommandDecision.EnqueueFollowUp({ command: sub }),
            Interrupt: (intr) =>
              intr.mode === "abort_turn"
                ? CellCommandDecision.CancelSuspendedTurn({
                    commandId: intr.commandId,
                    turnId: susp.turnId,
                  })
                : ignoreStale(intr.commandId, "not_running"),
            ResolveCall: (res) =>
              res.callId === susp.pendingCallId
                ? CellCommandDecision.ResumeSuspendedTurn({
                    commandId: res.commandId,
                    turnId: susp.turnId,
                    callId: res.callId,
                    output: res.output,
                    source: res.source,
                    synthesizedFromSubmit: false,
                  })
                : ignoreStale(res.commandId, "mismatched_call_id"),
            Rewind: (rew) => rewindDecision(rew, true),
            Archive: (arch) => archiveDecision(arch, "cancelled", true),
          }),
        ),
    }),
  );
}

// ---------------------------------------------------------------------------
// §3.3 ToolOutcome, YieldGateSignal & Scoped Cell Burst Runner
// ---------------------------------------------------------------------------

export type ToolOutcome = Data.TaggedEnum<{
  Immediate: { readonly output: JsonObject };
  Deferred: { readonly deadlineMs?: number; readonly reason: SuspendReason };
}>;
export const ToolOutcome = Data.taggedEnum<ToolOutcome>();

export function isToolOutcome(value: unknown): value is ToolOutcome {
  return (
    ToolOutcome.$is("Immediate")(value) || ToolOutcome.$is("Deferred")(value)
  );
}

export function normalizeToolOutcome(
  raw: JsonObject | ToolOutcome,
): ToolOutcome {
  return isToolOutcome(raw) ? raw : ToolOutcome.Immediate({ output: raw });
}

export class YieldGateSignal extends Data.TaggedError("YieldGateSignal")<{
  readonly callId: string;
  readonly deadlineAt?: string;
  readonly reason: SuspendReason;
}> {}

export type CellBurstOutcome<A, E = never> =
  | { readonly _tag: "Completed"; readonly value: A }
  | {
      readonly _tag: "Suspended";
      readonly callId: string;
      readonly deadlineAt?: string;
      readonly reason: SuspendReason;
    }
  | { readonly _tag: "Failed"; readonly error: E }
  | { readonly _tag: "Interrupted" };

/**
 * Pure Layer 0 `AgentCell` burst runner inside a fresh deterministic `Scope`,
 * guaranteeing reverse-order finalizer teardown across `Completed`, `Suspended`,
 * `Failed`, and `Interrupted` (`0` RAM / `0` Fibers upon cold suspension).
 */
export function runScopedCellBurst<A, E = never, R = never>(
  program: Effect.Effect<A, E | YieldGateSignal, R>,
): Effect.Effect<CellBurstOutcome<A, E>, never, Exclude<R, Scope.Scope>> {
  return Effect.gen(function* () {
    const scope = yield* Scope.make();
    const exit = yield* program.pipe(Scope.provide(scope), Effect.exit);
    yield* Scope.close(scope, exit);

    if (Exit.isSuccess(exit)) {
      return { _tag: "Completed", value: exit.value } as const;
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      return { _tag: "Interrupted" } as const;
    }
    const foundFail = Cause.findFail(exit.cause);
    if (Result.isSuccess(foundFail)) {
      const err = foundFail.success.error;
      if (err instanceof YieldGateSignal) {
        return omitUndefined({
          _tag: "Suspended" as const,
          callId: err.callId,
          reason: err.reason,
          deadlineAt: err.deadlineAt,
        });
      }
      return { _tag: "Failed", error: err as E } as const;
    }
    return yield* Effect.failCause(exit.cause as Cause.Cause<never>);
  });
}

// ---------------------------------------------------------------------------
// §3.4 Pure View DTOs & 4-Variant `WorkspaceEvent` Stream Algebra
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
  Schema.Struct({
    provider: Schema.Literal("openai"),
    api: Schema.Literal("responses"),
    model: NonEmptyTrimmedSchema,
  }),
  Schema.Struct({
    provider: Schema.Literal("gemini"),
    api: Schema.Literal("interactions"),
    model: NonEmptyTrimmedSchema,
  }),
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
  Reasoning: {
    readonly itemId: string;
    readonly stepIndex: number;
    readonly text: string;
  };
  AssistantText: {
    readonly itemId: string;
    readonly phase: "commentary" | "final_answer";
    readonly stepIndex: number;
    readonly text: string;
  };
  ToolActivity: {
    readonly callId: string;
    readonly phase: "started" | "subcall" | "completed";
    readonly summary?: string;
    readonly toolName: string;
  };
}>;
export const TurnStreamDeltaPayload = Data.taggedEnum<TurnStreamDeltaPayload>();

export const TurnStreamDeltaPayloadSchema: Schema.Codec<TurnStreamDeltaPayload> =
  Schema.Union([
    Schema.TaggedStruct("Reasoning", {
      stepIndex: NonNegIntSchema,
      itemId: Schema.String,
      text: Schema.String,
    }),
    Schema.TaggedStruct("AssistantText", {
      stepIndex: NonNegIntSchema,
      itemId: Schema.String,
      phase: Schema.Literals(["commentary", "final_answer"]),
      text: Schema.String,
    }),
    Schema.TaggedStruct("ToolActivity", {
      callId: Schema.String,
      toolName: Schema.String,
      phase: Schema.Literals(["started", "subcall", "completed"]),
      summary: Schema.optional(Schema.String),
    }),
  ]) as unknown as Schema.Codec<TurnStreamDeltaPayload>;

export const WORKSPACE_RESOURCE_KINDS = [
  "board",
  "memory",
  "prompts",
  "outbox",
  "approval",
] as const;
export type WorkspaceResourceKind = (typeof WORKSPACE_RESOURCE_KINDS)[number];

export type WorkspaceEvent = Data.TaggedEnum<{
  ThreadStateChanged: {
    readonly at: string;
    readonly causationCommandId?: string;
    readonly seq: number;
    readonly thread: ThreadSummarySnapshot;
  };
  TurnStreamDelta: {
    readonly at: string;
    readonly delta: TurnStreamDeltaPayload;
    readonly threadId: string;
    readonly turnId: string;
  };
  TurnCommitted: {
    readonly at: string;
    readonly causationCommandId?: string;
    readonly seq: number;
    readonly threadId: string;
    readonly turn: ProjectedTurn;
    readonly usage?: TurnUsageSummary;
  };
  WorkspaceResourceChanged: {
    readonly at: string;
    readonly author?: string;
    readonly changedKeys?: readonly string[];
    readonly resource: WorkspaceResourceKind;
    readonly revisionOrId: number | string;
    readonly seq: number;
  };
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
