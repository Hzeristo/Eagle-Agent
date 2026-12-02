import { Clock, Data, Deferred, Effect, Exit, Match, Scope, Stream } from "effect";
import {
  emptyRetiredWork,
  normalizeToolOutcome,
  TurnStreamDeltaPayload,
  WaitChannel,
  YieldGateSignal,
  type RetiredWork,
  type ToolOutcome,
} from "./agent-events.js";
import { RunInterruptedError } from "./domain-errors.js";
import { extractInlineEntityRefs, type EntityRef } from "./entities.js";
import type {
  LazyProviderStepSnapshot,
  PreparedProviderStep,
  ProviderAdapter,
  ProviderCancelResult,
  ProviderFrame,
  ProviderFunctionCall,
  TurnJournalPort,
} from "./provider-adapter.js";
import {
  awaitAbortSignal,
  makeManagedAbortSignal,
  makeTransientRetrySchedule,
  tryPromiseEffect,
  trySyncEffect,
  type ManagedAbortSignal,
} from "./schedules.js";
import {
  createBudgetExceededToolResult,
  createPreemptedToolResult,
  isTurnOwnershipLostError,
  partitionToolCallsByMutability,
  TOOL_CALLS_PER_ROUND,
  ToolPreemptedError,
  type ParsedToolCallArguments,
} from "./tool-batch-driver.js";
import type {
  LocalToolHost,
  ToolInvocationAttempt,
  ToolInvocationContext,
  ToolInvocationHookResult,
  ToolMutability,
  ToolSubActivityEvent,
} from "./tool-host.js";
import { extractToolActivityDescriptor } from "./tool-specs.js";
import {
  coerceCancelledIfNonTerminal,
  DEFAULT_PREEMPT_FALLBACK_NOTE,
  InterruptOutcome,
  normalizeSteerNativeItems,
  TurnStateMachine,
  type InterruptRequest,
  type LiveTurnState,
  type SteerReceipt,
} from "./turn-state-machine.js";
import { latestCompletedTurnIdFromTurns, resolveTurns } from "./turns.js";
import type {
  InflightDeferredCall,
  JsonObject,
  NativeItem,
  NormalizedEvent,
  ResolvedTurn,
  RunConfigurationSnapshot,
  RunScopedToolContext,
  RunSession,
  RunStatus,
  SessionMetadata,
  TerminalNormalizedEvent,
  TerminalStatus,
  TurnForkMetadata,
  TurnLineage,
} from "./types.js";
import type { TokenUsage } from "./usage.js";
import { isJsonObject, omitUndefined } from "./utils.js";

export const DEFAULT_MAX_TURN_TOOL_ROUNDS = 24;
export const DEFAULT_IDENTICAL_CALL_STREAK_LIMIT = 3;

export interface IdenticalCallDecision {
  readonly blocked: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly steerWarning?: string;
  readonly streak: number;
  readonly terminateTurn?: boolean;
}

/** Pure per-turn identical tool invocation circuit breaker (`identicalCallStreak >= 3`). */
export class IdenticalCallTracker {
  readonly #limit: number;
  #lastKey: string | undefined;
  readonly #seenCallIds = new Set<string>();
  #streak = 0;

  constructor(limit: number = DEFAULT_IDENTICAL_CALL_STREAK_LIMIT) {
    this.#limit = Math.max(2, Math.trunc(limit));
  }

  get streak(): number {
    return this.#streak;
  }

  record(
    attempt: Pick<ToolInvocationAttempt, "callId" | "canonicalArgs" | "toolName">,
  ): IdenticalCallDecision {
    if (attempt.callId) {
      if (this.#seenCallIds.has(attempt.callId)) return { blocked: false, streak: this.#streak };
      this.#seenCallIds.add(attempt.callId);
    }
    const key = `${attempt.toolName}\0${attempt.canonicalArgs}`;
    if (this.#lastKey !== key) {
      this.#lastKey = key;
      this.#streak = 1;
      return { blocked: false, streak: 1 };
    }
    this.#streak += 1;
    if (this.#streak < this.#limit) return { blocked: false, streak: this.#streak };
    if (this.#streak === this.#limit) {
      return {
        blocked: true,
        streak: this.#streak,
        code: "identical_tool_call_loop",
        message: `Tool '${attempt.toolName}' was called ${this.#streak} consecutive times with identical arguments. Do not repeat this call; synthesize from gathered evidence or call ask_parent if blocked.`,
        steerWarning: `Loop guard: '${attempt.toolName}' was called ${this.#streak} consecutive times with identical arguments. Synthesize from existing evidence or call ask_parent if blocked.`,
      };
    }
    return {
      blocked: true,
      streak: this.#streak,
      terminateTurn: true,
      code: "identical_tool_call_loop",
      message: `Turn terminated after ${this.#streak} consecutive identical calls to '${attempt.toolName}'.`,
    };
  }
}

export type TurnProgressUpdate = Data.TaggedEnum<{
  State: { readonly retired: RetiredWork; readonly stepIndex: number; readonly turnId: string; readonly wchan: WaitChannel };
  Delta: { readonly delta: TurnStreamDeltaPayload; readonly turnId: string };
  Event: { readonly event: NormalizedEvent; readonly turnId: string };
}>;
export const TurnProgressUpdate = Data.taggedEnum<TurnProgressUpdate>();

export type TurnChannelMode = Data.TaggedEnum<{
  Start: {
    readonly contextStartTurnId?: string | null;
    readonly developerPrompt?: string | null;
    readonly foldTriggerChars?: number | null;
    readonly fork?: TurnForkMetadata;
    readonly inputItems: readonly NativeItem[];
    readonly maxToolRounds?: number;
    readonly nextTurnId?: () => string;
    readonly parentTurnId?: string | null;
    readonly toolContext?: RunScopedToolContext;
    readonly toolHost?: LocalToolHost | null;
    readonly turnId: string;
    readonly turns: readonly ResolvedTurn[];
  };
  Resume: {
    readonly contextStartTurnId?: string | null;
    readonly initialRetired?: RetiredWork;
    readonly maxToolRounds?: number;
    readonly resolvedCall?: { readonly callId: string; readonly output: JsonObject };
    readonly session: RunSession;
    readonly toolContext?: RunScopedToolContext;
    readonly toolHost?: LocalToolHost | null;
  };
}>;
export const TurnChannelMode = Data.taggedEnum<TurnChannelMode>();

export interface TurnChannelResult {
  readonly metadata?: SessionMetadata;
  readonly retired: RetiredWork;
  readonly status: TerminalStatus;
  readonly turnId: string;
}

const REJECTED_TERMINAL_OUTCOME = InterruptOutcome.Rejected({
  phase: "TERMINAL",
  reason: "already_terminal",
});

export interface TurnChannelController {
  readonly abortStep: () => Effect.Effect<void>;
  readonly abortTurnAndStep: () => Effect.Effect<void>;
  readonly attachTurnScopes: () => Effect.Effect<void>;
  readonly hasAbortWaiters: () => boolean;
  readonly hasPendingInterrupt: () => boolean;
  readonly inspect: () => LiveTurnState;
  readonly interrupt: (request: InterruptRequest) => Effect.Effect<InterruptOutcome>;
  readonly machine: TurnStateMachine;
  readonly releaseTurnScopes: () => Effect.Effect<void>;
  readonly resolveAbortedTurn: (status: TerminalStatus, event?: TerminalNormalizedEvent) => void;
  readonly resolveCoalescedRestart: (nextTurnId: string, mergedInput: readonly NativeItem[], interactionIndex?: number) => Effect.Effect<void>;
  readonly resolvePreemptedStep: (interactionIndex: number) => void;
  readonly rotateStep: () => Effect.Effect<void>;
  readonly settleRemainingWaiters: (fallbackStatus?: TerminalStatus) => void;
  readonly steer: (items: readonly NativeItem[]) => SteerReceipt;
  readonly stepSignal: () => AbortSignal | undefined;
}

export function makeTurnChannelController(
  machine: TurnStateMachine = new TurnStateMachine(),
  callerSignal?: AbortSignal,
): TurnChannelController {
  let turnManaged: ManagedAbortSignal | undefined;
  let stepManaged: ManagedAbortSignal | undefined;
  let turnAborted = false;
  let stepAbortPending = false;
  let abortPending = false;
  let preemptDowngraded = false;
  let driverClosed = false;

  let coalesceDeferred = Deferred.makeUnsafe<InterruptOutcome>();
  let preemptDeferred = Deferred.makeUnsafe<InterruptOutcome>();
  const abortDeferred = Deferred.makeUnsafe<InterruptOutcome>();

  const acquireFreshStep = Effect.gen(function* () {
    const prev = stepManaged;
    stepManaged = undefined;
    if (prev) yield* prev.release();
    const next = yield* makeManagedAbortSignal;
    stepManaged = next;
    if (stepAbortPending || turnAborted || driverClosed) yield* next.abort();
  });

  const abortStep = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      stepAbortPending = true;
      return stepManaged ? stepManaged.abort() : Effect.void;
    });

  const abortTurnAndStep = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      turnAborted = true;
      stepAbortPending = true;
      return Effect.all(
        [stepManaged ? stepManaged.abort() : Effect.void, turnManaged ? turnManaged.abort() : Effect.void],
        { discard: true },
      );
    });

  const settleAbort = (status: TerminalStatus, event?: TerminalNormalizedEvent): void => {
    abortPending = false;
    Deferred.doneUnsafe(preemptDeferred, Exit.succeed(REJECTED_TERMINAL_OUTCOME));
    Deferred.doneUnsafe(coalesceDeferred, Exit.succeed(REJECTED_TERMINAL_OUTCOME));
    Deferred.doneUnsafe(
      abortDeferred,
      Exit.succeed(InterruptOutcome.AbortedTurn(omitUndefined({ status, event }))),
    );
  };

  return {
    machine,
    inspect: () => machine.inspect(),
    steer: (items) => machine.steer(items),
    hasAbortWaiters: () => abortPending && !Deferred.isDoneUnsafe(abortDeferred),
    hasPendingInterrupt: () =>
      machine.coalescingInput !== undefined ||
      machine.phase === "CANCELLING_TURN" ||
      machine.phase === "PREEMPTING_STEP" ||
      Boolean(callerSignal?.aborted),
    attachTurnScopes: () =>
      Effect.gen(function* () {
        turnManaged = yield* makeManagedAbortSignal;
        stepManaged = yield* makeManagedAbortSignal;
        if (turnAborted) yield* abortTurnAndStep();
        else if (stepAbortPending) yield* stepManaged.abort();
      }),
    releaseTurnScopes: () =>
      Effect.gen(function* () {
        driverClosed = true;
        const [s, t] = [stepManaged, turnManaged];
        stepManaged = undefined;
        turnManaged = undefined;
        if (s) yield* s.release();
        if (t) yield* t.release();
      }),
    rotateStep: () => {
      stepAbortPending = false;
      return acquireFreshStep;
    },
    abortStep,
    abortTurnAndStep,
    stepSignal: () => {
      const signals = [turnManaged?.signal, stepManaged?.signal, callerSignal].filter(
        (s): s is AbortSignal => s !== undefined,
      );
      return signals.length <= 1 ? signals[0] : AbortSignal.any(signals);
    },
    resolveCoalescedRestart: (nextTurnId, mergedInput, interactionIndex = 0) =>
      Effect.gen(function* () {
        stepAbortPending = false;
        yield* acquireFreshStep;
        machine.coalesceRestarted(nextTurnId, interactionIndex);
        const target = coalesceDeferred;
        coalesceDeferred = Deferred.makeUnsafe<InterruptOutcome>();
        Deferred.doneUnsafe(
          target,
          Exit.succeed(InterruptOutcome.Coalesced({ turnId: nextTurnId, mergedInput: [...mergedInput] })),
        );
      }),
    resolvePreemptedStep: (interactionIndex) => {
      const downgradedFromCoalesce = preemptDowngraded ? true : undefined;
      preemptDowngraded = false;
      const target = preemptDeferred;
      preemptDeferred = Deferred.makeUnsafe<InterruptOutcome>();
      Deferred.doneUnsafe(
        target,
        Exit.succeed(InterruptOutcome.PreemptedStep(omitUndefined({ interactionIndex, downgradedFromCoalesce }))),
      );
    },
    resolveAbortedTurn: (status, event) => {
      machine.markTerminal(status);
      settleAbort(status, event);
    },
    settleRemainingWaiters: (fallbackStatus = "cancelled") => {
      if (machine.phase !== "TERMINAL") machine.markTerminal(fallbackStatus);
      settleAbort(machine.inspect().terminalStatus ?? fallbackStatus);
    },
    interrupt: (request) =>
      Effect.gen(function* () {
        if (driverClosed) {
          settleAbort(machine.inspect().terminalStatus ?? "cancelled");
          return REJECTED_TERMINAL_OUTCOME;
        }
        return yield* Match.value(machine.evaluateInterrupt(request)).pipe(
          Match.tagsExhaustive({
            Immediate: ({ outcome }) => Effect.succeed(outcome),
            Coalesce: () => {
              const waiter = coalesceDeferred;
              return abortStep().pipe(Effect.andThen(Deferred.await(waiter)));
            },
            PreemptStep: ({ downgradedFromCoalesce }) => {
              preemptDowngraded = downgradedFromCoalesce === true;
              const waiter = preemptDeferred;
              return abortStep().pipe(Effect.andThen(Deferred.await(waiter)));
            },
            AbortTurn: () => {
              abortPending = true;
              return abortTurnAndStep().pipe(Effect.andThen(Deferred.await(abortDeferred)));
            },
          }),
        );
      }),
  };
}

export interface RunTurnChannelOptions {
  readonly adapter: ProviderAdapter;
  readonly callerSignal?: AbortSignal;
  readonly controller?: TurnChannelController;
  readonly identicalCallStreakLimit?: number;
  readonly journal: TurnJournalPort;
  readonly mode: TurnChannelMode;
  readonly onProgress?: (update: TurnProgressUpdate) => Effect.Effect<void, never> | void;
  readonly threadId: string;
}

interface ActiveTurnRunState {
  background: boolean;
  baseInput: NativeItem[];
  configuration: RunConfigurationSnapshot;
  dirtyProviderState: JsonObject | undefined;
  dirtyReducedItems: NativeItem[];
  eventIndex: number;
  failureStage: "persist" | "request" | "stream" | "tool";
  interactionIndex: number;
  lastSequenceNumber: number | undefined;
  lazyDirtySnapshot: (() => LazyProviderStepSnapshot) | undefined;
  maxToolRounds: number;
  pendingCalls: ProviderFunctionCall[];
  prefix: NativeItem[];
  providerEventId: string | undefined;
  responseId: string | undefined;
  retired: RetiredWork;
  seenDocRefs: Set<string>;
  snapshotDirty: boolean;
  stepItems: NativeItem[];
  terminalStep:
    | { readonly diagnostic?: JsonObject; readonly items: readonly NativeItem[]; readonly response?: JsonObject; readonly status: TerminalStatus; readonly usage?: TokenUsage }
    | undefined;
  toolContext: RunScopedToolContext | undefined;
  toolHost: LocalToolHost | undefined;
  toolResults: Map<string, NativeItem>;
  turnId: string;
  usage: TokenUsage | undefined;
}

interface ChannelCtx {
  activeRun: ActiveTurnRunState | undefined;
  readonly adapter: ProviderAdapter;
  readonly callerSignal: AbortSignal | undefined;
  readonly ctrl: TurnChannelController;
  readonly journal: TurnJournalPort;
  latestMetadata: SessionMetadata | undefined;
  readonly loopTracker: IdenticalCallTracker;
  readonly onProgress: RunTurnChannelOptions["onProgress"];
  sealed: boolean;
  suspended: boolean;
  readonly threadId: string;
}

class StepStreamAbortedSignal extends Data.TaggedError("StepStreamAbortedSignal")<{}> {}

type ToolLoopOutcome =
  | { readonly kind: "next_stream"; readonly stream: Stream.Stream<ProviderFrame, unknown> }
  | { readonly kind: "terminated"; readonly result: TurnChannelResult };

const terminatedOutcome = (result: TurnChannelResult): ToolLoopOutcome => ({
  kind: "terminated",
  result,
});

function createRunState(
  init: Pick<
    ActiveTurnRunState,
    "background" | "baseInput" | "configuration" | "eventIndex" | "failureStage" | "maxToolRounds" | "toolContext" | "toolHost" | "turnId"
  > & Partial<ActiveTurnRunState>,
): ActiveTurnRunState {
  return {
    dirtyProviderState: undefined,
    dirtyReducedItems: [],
    interactionIndex: 0,
    lastSequenceNumber: undefined,
    lazyDirtySnapshot: undefined,
    pendingCalls: [],
    prefix: [],
    providerEventId: undefined,
    responseId: undefined,
    retired: emptyRetiredWork(),
    seenDocRefs: new Set(),
    snapshotDirty: false,
    stepItems: [],
    terminalStep: undefined,
    toolResults: new Map(),
    usage: undefined,
    ...init,
  };
}

function collectResultRefs(result: JsonObject, seenDocs: Set<string>): { artifactsAdded: number } {
  let artifactsAdded = 0;
  if (typeof result.ref === "string" && result.ref.startsWith("doc:")) {
    seenDocs.add(result.ref.split("#")[0]!);
  }
  if (isJsonObject(result.document) && typeof result.document.ref === "string" && result.document.ref.startsWith("doc:")) {
    seenDocs.add(result.document.ref.split("#")[0]!);
  }
  if (Array.isArray(result.artifacts)) {
    for (const entry of result.artifacts) {
      if (typeof entry === "string" && entry.startsWith("artifact:")) artifactsAdded += 1;
    }
  }
  for (const ref of extractInlineEntityRefs(JSON.stringify(result))) {
    if (ref.startsWith("doc:")) seenDocs.add(ref.split("#")[0]!);
  }
  return { artifactsAdded };
}

function emitProgress(ctx: ChannelCtx, update: TurnProgressUpdate): Effect.Effect<void, never> {
  if (!ctx.onProgress) return Effect.void;
  const out = ctx.onProgress(update);
  return Effect.isEffect(out) ? out : Effect.void;
}

function emitState(ctx: ChannelCtx, run: ActiveTurnRunState, wchan: WaitChannel): Effect.Effect<void, never> {
  return emitProgress(
    ctx,
    TurnProgressUpdate.State({ turnId: run.turnId, stepIndex: run.interactionIndex, wchan, retired: run.retired }),
  );
}

function emitToolDelta(
  ctx: ChannelCtx,
  turnId: string,
  callId: string,
  toolName: string,
  phase: "started" | "subcall" | "completed",
): Effect.Effect<void, never> {
  return emitProgress(
    ctx,
    TurnProgressUpdate.Delta({ turnId, delta: TurnStreamDeltaPayload.ToolActivity({ callId, toolName, phase }) }),
  );
}

function emitNormalizedEvents(
  ctx: ChannelCtx,
  turnId: string,
  events: readonly NormalizedEvent[] | undefined,
  eventIndex: number,
): Effect.Effect<void, never> {
  if (!events || events.length === 0) return Effect.void;
  return Effect.forEach(
    events,
    (ev) =>
      emitProgress(
        ctx,
        TurnProgressUpdate.Event({
          turnId,
          event: eventIndex >= 0 && ev.eventIndex === undefined ? { ...ev, eventIndex } : ev,
        }),
      ),
    { discard: true },
  );
}

function rewriteStepTerminalEvents(
  events: readonly NormalizedEvent[] | undefined,
  eventIndex: number,
  responseId?: string,
): NormalizedEvent[] {
  return (events ?? []).map((ev): NormalizedEvent =>
    ev.kind === "terminal"
      ? omitUndefined({
          kind: "lifecycle" as const,
          sourceType: ev.sourceType,
          responseId,
          eventIndex,
          sequenceNumber: ev.sequenceNumber,
          status: "in_progress" as const,
        })
      : { ...ev, eventIndex },
  );
}

function buildTurnResult(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  status: TerminalStatus,
  metadata: SessionMetadata | undefined = ctx.latestMetadata,
): TurnChannelResult {
  return omitUndefined({ turnId: run.turnId, status, retired: run.retired, metadata });
}

function isTurnCancelled(ctx: ChannelCtx): boolean {
  return ctx.ctrl.inspect().phase === "CANCELLING_TURN" || Boolean(ctx.callerSignal?.aborted);
}

function applyFrameMeta(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  frame: { readonly providerEventId?: string; readonly responseId?: string; readonly sequenceNumber?: number; readonly usage?: TokenUsage },
  notifyMachine = true,
): void {
  if (frame.responseId) {
    run.responseId = frame.responseId;
    if (notifyMachine) ctx.ctrl.machine.responseIdAssigned(frame.responseId);
  }
  if (frame.sequenceNumber !== undefined) run.lastSequenceNumber = frame.sequenceNumber;
  if (frame.providerEventId !== undefined) run.providerEventId = frame.providerEventId;
  if (frame.usage !== undefined) run.usage = frame.usage;
}

function catchOwnershipLost<A>(
  ctx: ChannelCtx,
  effect: Effect.Effect<A, unknown>,
): Effect.Effect<A | "lost", unknown> {
  return effect.pipe(
    Effect.catchIf(isTurnOwnershipLostError, () =>
      tryPromiseEffect(() => ctx.journal.getMetadata(ctx.threadId)).pipe(
        Effect.map((meta) => {
          ctx.latestMetadata = meta;
          ctx.ctrl.machine.markTerminal(coerceCancelledIfNonTerminal(meta.status));
          return "lost" as const;
        }),
      ),
    ),
  );
}

function checkpointRun(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  patch: {
    readonly diagnostic?: JsonObject | undefined;
    readonly flush?: boolean | undefined;
    readonly pendingDeferredCall?: InflightDeferredCall | null | undefined;
    readonly providerEventId?: string | undefined;
    readonly providerState?: JsonObject | undefined;
    readonly reducedItems?: readonly NativeItem[] | undefined;
    readonly responseId?: string | undefined;
    readonly sequenceNumber?: number | undefined;
    readonly status?: Exclude<RunStatus, "idle"> | undefined;
    readonly usage?: TokenUsage | undefined;
  },
): Effect.Effect<SessionMetadata, unknown> {
  return tryPromiseEffect(() =>
    ctx.journal.checkpointTurn(
      ctx.threadId,
      run.turnId,
      omitUndefined({
        status: patch.status ?? "in_progress",
        interactionIndex: run.interactionIndex,
        responseId: patch.responseId ?? run.responseId,
        sequenceNumber: patch.sequenceNumber,
        providerEventId: patch.providerEventId,
        diagnostic: patch.diagnostic,
        usage: patch.usage,
        reducedItems: patch.reducedItems ? [...patch.reducedItems] : undefined,
        providerState: patch.providerState,
        pendingDeferredCall: patch.pendingDeferredCall,
        flush: patch.flush,
      }),
    ),
  );
}

function recordOutput(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  patch: {
    readonly items: readonly NativeItem[];
    readonly response?: JsonObject | undefined;
    readonly responseId?: string | undefined;
    readonly status: TerminalStatus;
    readonly usage?: TokenUsage | undefined;
  },
): Effect.Effect<SessionMetadata, unknown> {
  return tryPromiseEffect(() =>
    ctx.journal.recordTurnOutput(
      ctx.threadId,
      run.turnId,
      omitUndefined({
        responseId: patch.responseId ?? run.responseId,
        status: patch.status,
        items: [...patch.items],
        response: patch.response,
        usage: patch.usage ?? run.usage,
        interactionIndex: run.interactionIndex,
      }),
    ),
  );
}

function cancelRemoteBackgroundStep(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  includeCursors = false,
): Effect.Effect<ProviderCancelResult | undefined, never> {
  if (!run.background || run.responseId === undefined) return Effect.succeed(undefined);
  return ctx.adapter
    .cancelStep(
      omitUndefined({
        threadId: ctx.threadId,
        turnId: run.turnId,
        background: run.background,
        interactionIndex: run.interactionIndex,
        configuration: run.configuration,
        baseInput: run.baseInput,
        prefix: run.prefix,
        responseId: run.responseId,
        sequenceNumber: includeCursors ? run.lastSequenceNumber : undefined,
        providerEventId: includeCursors ? run.providerEventId : undefined,
        providerState: includeCursors ? run.dirtyProviderState : undefined,
      }),
    )
    .pipe(Effect.orElseSucceed(() => undefined));
}

function openAdapterStep(ctx: ChannelCtx, run: ActiveTurnRunState): Stream.Stream<ProviderFrame, unknown> {
  return ctx.adapter.openStep(
    omitUndefined({
      threadId: ctx.threadId,
      turnId: run.turnId,
      background: run.background,
      interactionIndex: run.interactionIndex,
      configuration: run.configuration,
      baseInput: run.baseInput,
      prefix: run.prefix,
      signal: ctx.ctrl.stepSignal(),
    }),
  );
}

function flushDirtyInflight(ctx: ChannelCtx, run: ActiveTurnRunState): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (ctx.sealed || ctx.suspended) return;
    if (!run.snapshotDirty) {
      yield* Effect.ignore(tryPromiseEffect(() => ctx.journal.flushTurn(ctx.threadId, run.turnId)));
      return;
    }
    run.snapshotDirty = false;
    if (run.lazyDirtySnapshot) {
      const snap = run.lazyDirtySnapshot();
      run.dirtyReducedItems = [...snap.reducedItems];
      run.dirtyProviderState = snap.providerState;
      run.lazyDirtySnapshot = undefined;
    }
    yield* Effect.ignore(
      checkpointRun(ctx, run, {
        sequenceNumber: run.lastSequenceNumber,
        providerEventId: run.providerEventId,
        usage: run.usage,
        reducedItems: run.dirtyReducedItems,
        providerState: run.dirtyProviderState,
        flush: true,
      }),
    );
  });
}

function syncFrameCursors(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  frame: {
    readonly lazySnapshot?: () => LazyProviderStepSnapshot;
    readonly providerEventId?: string;
    readonly providerState?: JsonObject;
    readonly reducedItems?: readonly NativeItem[];
    readonly responseId?: string;
    readonly sequenceNumber?: number;
    readonly usage?: TokenUsage;
  },
  status?: Exclude<RunStatus, "idle">,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    run.failureStage = "stream";
    const isFirstId = run.responseId === undefined && frame.responseId !== undefined;
    applyFrameMeta(ctx, run, frame);

    let flushItems = frame.reducedItems;
    let flushState = frame.providerState;
    if (isFirstId && flushItems === undefined && frame.lazySnapshot) {
      const snap = frame.lazySnapshot();
      flushItems = snap.reducedItems;
      flushState = snap.providerState;
    }
    if (flushItems !== undefined) run.dirtyReducedItems = [...flushItems];
    if (flushState !== undefined) run.dirtyProviderState = flushState;
    if (!isFirstId && frame.lazySnapshot !== undefined) run.lazyDirtySnapshot = frame.lazySnapshot;

    run.failureStage = "persist";
    ctx.latestMetadata = yield* checkpointRun(ctx, run, {
      status,
      sequenceNumber: frame.sequenceNumber,
      providerEventId: frame.providerEventId,
      usage: frame.usage,
      reducedItems: flushItems ?? (isFirstId ? [] : undefined),
      providerState: flushState,
      flush: isFirstId ? true : undefined,
    });
    run.failureStage = "stream";
    run.eventIndex = ctx.latestMetadata.lastEventIndex;
    run.snapshotDirty = !isFirstId;
  });
}

function finalizeAbortedRun(ctx: ChannelCtx, run: ActiveTurnRunState): Effect.Effect<TurnChannelResult, unknown> {
  return Effect.gen(function* () {
    let status: TerminalStatus = "cancelled";
    if (run.background && run.responseId !== undefined) {
      const cancelResult: ProviderCancelResult = (yield* cancelRemoteBackgroundStep(ctx, run, true)) ?? {
        status: "cancelled",
        items: run.dirtyReducedItems,
        response: { localStop: true },
      };
      status = cancelResult.status;
      const currentMeta = yield* tryPromiseEffect(() => ctx.journal.getMetadata(ctx.threadId));
      if (currentMeta.activeTurnId === run.turnId) {
        ctx.latestMetadata = yield* recordOutput(ctx, run, {
          status,
          items: [...run.prefix, ...(cancelResult.items ?? run.dirtyReducedItems)],
          response: cancelResult.response,
          usage: cancelResult.usage,
        });
        run.eventIndex = ctx.latestMetadata.lastEventIndex;
      } else {
        ctx.latestMetadata = currentMeta;
        status = coerceCancelledIfNonTerminal(currentMeta.status);
      }
    } else {
      yield* flushDirtyInflight(ctx, run);
      ctx.latestMetadata = yield* tryPromiseEffect(() => ctx.journal.stopTurn(ctx.threadId, run.turnId)).pipe(
        Effect.catchIf(isTurnOwnershipLostError, () => tryPromiseEffect(() => ctx.journal.getMetadata(ctx.threadId))),
      );
      status = coerceCancelledIfNonTerminal(ctx.latestMetadata?.status);
      run.eventIndex = ctx.latestMetadata?.lastEventIndex ?? run.eventIndex;
    }

    ctx.sealed = true;
    run.snapshotDirty = false;
    const termEvent: TerminalNormalizedEvent = omitUndefined({
      kind: "terminal" as const,
      sourceType: "local.abort",
      responseId: run.responseId,
      eventIndex: run.eventIndex >= 0 ? run.eventIndex : undefined,
      status,
    });
    ctx.ctrl.resolveAbortedTurn(status, termEvent);
    yield* emitNormalizedEvents(ctx, run.turnId, [termEvent], run.eventIndex);
    return buildTurnResult(ctx, run, status);
  });
}

function finalizeCoalescedAttempt(ctx: ChannelCtx, run: ActiveTurnRunState): Effect.Effect<readonly NativeItem[], unknown> {
  return Effect.gen(function* () {
    const mergedInput = [...(ctx.ctrl.machine.coalescingInput ?? [])];
    const cancelRes = yield* cancelRemoteBackgroundStep(ctx, run);
    const currentMeta = yield* tryPromiseEffect(() => ctx.journal.getMetadata(ctx.threadId));
    if (currentMeta.activeTurnId === run.turnId) {
      ctx.latestMetadata = yield* recordOutput(ctx, run, {
        status: "cancelled",
        items: [],
        response: { localStop: true, coalesced: true },
        usage: cancelRes?.usage,
      });
    }
    run.snapshotDirty = false;
    return mergedInput;
  });
}

function advanceToNextStep(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  completedStepItems: readonly NativeItem[],
  preempted: boolean,
): Effect.Effect<"terminated" | Stream.Stream<ProviderFrame, unknown>, unknown> {
  return Effect.gen(function* () {
    if (preempted && run.background && run.responseId !== undefined) {
      const cancelled = yield* cancelRemoteBackgroundStep(ctx, run);
      if (cancelled?.usage) {
        const meta = yield* checkpointRun(ctx, run, { usage: cancelled.usage }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (meta) {
          ctx.latestMetadata = meta;
          run.eventIndex = meta.lastEventIndex;
        }
      }
    }

    const preemptedInteraction = run.interactionIndex;
    ctx.ctrl.machine.enterStepBoundary();
    const rawSteer = ctx.ctrl.machine.drainSteerQueue();
    const normalizedSteer =
      rawSteer.length > 0 || preempted
        ? normalizeSteerNativeItems(rawSteer, ctx.adapter.provider, preempted ? DEFAULT_PREEMPT_FALLBACK_NOTE : undefined)
        : [];

    const nextPrefix = [...run.prefix, ...completedStepItems, ...normalizedSteer];
    const nextInteractionIndex = run.interactionIndex + 1;
    const nextPrepared = ctx.adapter.prepareContinuationStep({
      threadId: ctx.threadId,
      turnId: run.turnId,
      background: run.background,
      configuration: run.configuration,
      baseInput: run.baseInput,
      prefix: nextPrefix,
      interactionIndex: nextInteractionIndex,
    });

    const persisted = yield* catchOwnershipLost(
      ctx,
      tryPromiseEffect(() =>
        ctx.journal.beginInteraction(ctx.threadId, run.turnId, nextInteractionIndex, nextPrefix, nextPrepared.configuration),
      ),
    );
    if (persisted === "lost") return "terminated";

    ctx.latestMetadata = persisted;
    Object.assign(run, {
      prefix: nextPrefix,
      interactionIndex: nextInteractionIndex,
      eventIndex: persisted.lastEventIndex,
      configuration: nextPrepared.configuration,
      responseId: undefined,
      lastSequenceNumber: undefined,
      providerEventId: undefined,
      usage: undefined,
      dirtyReducedItems: [],
      dirtyProviderState: undefined,
      lazyDirtySnapshot: undefined,
      failureStage: "request" as const,
      snapshotDirty: false,
      pendingCalls: [],
      stepItems: [],
      terminalStep: undefined,
    });
    run.toolResults.clear();

    yield* ctx.ctrl.rotateStep();
    ctx.ctrl.machine.beginNextStep(nextInteractionIndex);
    if (preempted) ctx.ctrl.resolvePreemptedStep(preemptedInteraction);
    yield* emitState(ctx, run, WaitChannel.ProviderTtft());
    return openAdapterStep(ctx, run);
  });
}

function makeSubProgressForwarder(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  call: ProviderFunctionCall,
): (sub: ToolSubActivityEvent) => void {
  let nextSubSeq = 0;
  const subCallSeqByCallId = new Map<string, number>();
  let openAnonymousSeq: number | undefined;

  return (sub) => {
    let seq: number;
    let subCallId: string;
    if (sub.callId) {
      seq = subCallSeqByCallId.get(sub.callId) ?? ++nextSubSeq;
      subCallSeqByCallId.set(sub.callId, seq);
      subCallId = sub.callId;
    } else if (sub.status === "in_progress") {
      seq = ++nextSubSeq;
      openAnonymousSeq = seq;
      subCallId = `${call.callId}:sub:${seq}`;
    } else {
      seq = openAnonymousSeq ?? ++nextSubSeq;
      openAnonymousSeq = undefined;
      subCallId = `${call.callId}:sub:${seq}`;
    }

    const subToolType = sub.status === "in_progress" ? "function_call" : "function_result";
    if (ctx.onProgress) {
      void ctx.onProgress(
        TurnProgressUpdate.Delta({
          turnId: run.turnId,
          delta: TurnStreamDeltaPayload.ToolActivity({ callId: subCallId, toolName: sub.toolName, phase: "subcall" }),
        }),
      );
      void ctx.onProgress(
        TurnProgressUpdate.Event({
          turnId: run.turnId,
          event: {
            kind: "tool",
            sourceType: sub.status === "in_progress" ? "local.tool.subcall" : "local.tool.subresult",
            itemId: `${call.itemId}:sub:${seq}`,
            callId: subCallId,
            parentCallId: call.callId,
            toolType: subToolType,
            name: sub.toolName,
            status: sub.status,
            descriptor:
              sub.descriptor ??
              extractToolActivityDescriptor(
                omitUndefined({ toolType: subToolType, name: sub.toolName, arguments: sub.arguments, result: sub.result }),
              ),
          },
        }),
      );
    }
    run.toolContext?.emitProgress?.(sub);
  };
}

function invokeToolHost(
  host: LocalToolHost,
  name: string,
  args: JsonObject,
  invocationId: string,
  signal: AbortSignal | undefined,
  context: Omit<ToolInvocationContext, "invocationId">,
): Promise<ToolOutcome> {
  return host.executeOutcome
    ? host.executeOutcome(name, args, invocationId, signal, context)
    : host.execute(name, args, invocationId, signal, context).then(normalizeToolOutcome);
}

function sealLocalIncomplete(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  items: readonly NativeItem[],
  localTermination: string,
  sourceType: string,
): Effect.Effect<TurnChannelResult, unknown> {
  return Effect.gen(function* () {
    ctx.latestMetadata = yield* recordOutput(ctx, run, {
      status: "incomplete",
      items,
      response: { localTermination },
    });
    run.eventIndex = ctx.latestMetadata.lastEventIndex;
    ctx.sealed = true;
    ctx.ctrl.machine.markTerminal("incomplete");
    yield* emitNormalizedEvents(
      ctx,
      run.turnId,
      [
        omitUndefined({
          kind: "terminal" as const,
          sourceType,
          responseId: run.responseId,
          eventIndex: run.eventIndex,
          status: "incomplete" as const,
        }),
      ],
      run.eventIndex,
    );
    return buildTurnResult(ctx, run, "incomplete");
  });
}

function executeLocalTools(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  calls: readonly ProviderFunctionCall[],
): Effect.Effect<ToolLoopOutcome, unknown> {
  return Effect.gen(function* () {
    const toolHost = run.toolHost;
    if (!toolHost) {
      return yield* Effect.fail(
        new Error(`${ctx.adapter.provider} response requested unsupported client function execution`),
      );
    }

    ctx.ctrl.machine.enterLocalTools();
    if (run.prefix.some((item) => ctx.adapter.isToolBudgetExceededItem(item))) {
      return terminatedOutcome(
        yield* sealLocalIncomplete(ctx, run, [...run.prefix, ...run.stepItems], "tool_round_limit", "local.tool_round_limit"),
      );
    }

    const priorResultCount = run.prefix.filter(
      (item) => item.type === "function_call_output" || item.type === "function_result",
    ).length;
    const budgetExceeded =
      run.interactionIndex >= run.maxToolRounds ||
      priorResultCount + calls.length > run.maxToolRounds * TOOL_CALLS_PER_ROUND;

    const parsedByCall = new Map<ProviderFunctionCall, ParsedToolCallArguments>(
      calls.map((c) => [c, ctx.adapter.parseToolCallArguments(c)]),
    );
    const batches = partitionToolCallsByMutability(
      calls,
      (c) => c.name,
      (name, args) =>
        args !== undefined && toolHost.resolveCallMutability
          ? toolHost.resolveCallMutability(name, args)
          : toolHost.definitionFor(name),
      (c) => {
        const parsed = parsedByCall.get(c);
        return parsed?.ok ? parsed.args : undefined;
      },
    );

    let terminateFromLoopBreaker = false;

    const evaluateSingleCall = (call: ProviderFunctionCall, serialGuard: boolean) =>
      Effect.gen(function* () {
        if (serialGuard && isTurnCancelled(ctx)) return undefined;
        const parsed = parsedByCall.get(call) ?? ctx.adapter.parseToolCallArguments(call);
        if (!parsed.ok) {
          return { call, mutability: "state_mutating" as ToolMutability, parsedArgs: undefined, outcome: normalizeToolOutcome(parsed.result) };
        }
        if (ctx.ctrl.machine.phase === "PREEMPTING_STEP") {
          return { call, mutability: "state_mutating" as ToolMutability, parsedArgs: parsed.args, outcome: normalizeToolOutcome(createPreemptedToolResult()) };
        }
        if (budgetExceeded) {
          return { call, mutability: "state_mutating" as ToolMutability, parsedArgs: parsed.args, outcome: normalizeToolOutcome(createBudgetExceededToolResult()) };
        }

        const mutability: ToolMutability =
          toolHost.resolveCallMutability?.(call.name, parsed.args) ??
          toolHost.definitionFor(call.name)?.mutability ??
          "state_mutating";
        const invocationId = `${ctx.threadId}:${run.turnId}:${run.interactionIndex}:${call.callId}`;

        const invocationHook = (attempt: ToolInvocationAttempt): ToolInvocationHookResult => {
          const userDec = run.toolContext?.onToolInvocationAttempt?.(attempt);
          if (userDec?.blocked) return userDec;
          const loopDec = ctx.loopTracker.record(attempt);
          if (!loopDec.blocked) return undefined;
          if (loopDec.steerWarning) {
            ctx.ctrl.machine.steer(normalizeSteerNativeItems(ctx.adapter.promptInput(loopDec.steerWarning), ctx.adapter.provider));
          }
          if (loopDec.terminateTurn) terminateFromLoopBreaker = true;
          return {
            blocked: true,
            code: loopDec.code ?? "identical_tool_call_loop",
            message: loopDec.message ?? `Repeated identical tool call to '${attempt.toolName}' blocked`,
          };
        };

        const mintAuthorizedRef = (ref: EntityRef): void => {
          if (ref.startsWith("doc:")) {
            run.seenDocRefs.add(ref.split("#")[0]!);
            run.retired = { ...run.retired, uniqueDocsRead: run.seenDocRefs.size };
          }
          run.toolContext?.mintAuthorizedRef?.(ref);
        };

        yield* emitToolDelta(ctx, run.turnId, call.callId, call.name, "started");

        return yield* tryPromiseEffect(() =>
          invokeToolHost(toolHost, call.name, parsed.args, invocationId, ctx.ctrl.stepSignal(), {
            ...run.toolContext,
            threadId: ctx.threadId,
            turnId: run.turnId,
            interactionIndex: run.interactionIndex,
            parentCallId: call.callId,
            emitProgress: makeSubProgressForwarder(ctx, run, call),
            onToolInvocationAttempt: invocationHook,
            mintAuthorizedRef,
          }),
        ).pipe(
          Effect.map((outcome) => ({ call, mutability, parsedArgs: parsed.args, outcome })),
          Effect.catchIf(
            () => ctx.ctrl.machine.phase === "PREEMPTING_STEP",
            (err) =>
              Effect.succeed({
                call,
                mutability,
                parsedArgs: parsed.args,
                outcome: normalizeToolOutcome(
                  createPreemptedToolResult(err instanceof ToolPreemptedError ? err.partialResult : undefined),
                ),
              }),
          ),
        );
      });

    for (const batch of batches) {
      if (isTurnCancelled(ctx)) return terminatedOutcome(yield* finalizeAbortedRun(ctx, run));

      const meta = yield* tryPromiseEffect(() => ctx.journal.getMetadata(ctx.threadId));
      if (meta.activeTurnId !== run.turnId) {
        const status = coerceCancelledIfNonTerminal(meta.status);
        ctx.ctrl.machine.markTerminal(status);
        ctx.sealed = true;
        return terminatedOutcome(buildTurnResult(ctx, run, status, meta));
      }

      const pendingInBatch = batch.calls.filter((c) => !run.toolResults.has(c.callId));
      if (pendingInBatch.length === 0) continue;

      yield* emitState(ctx, run, WaitChannel.ToolIo({ toolName: pendingInBatch[0]!.name, count: pendingInBatch.length }));

      const evaluated = yield* Effect.forEach(
        pendingInBatch,
        (call) => evaluateSingleCall(call, !batch.parallel),
        { concurrency: batch.parallel ? "unbounded" : 1 },
      ).pipe(
        Effect.catch((err) =>
          isTurnCancelled(ctx)
            ? finalizeAbortedRun(ctx, run).pipe(Effect.map(terminatedOutcome))
            : Effect.fail(err),
        ),
      );

      if (!Array.isArray(evaluated)) return evaluated;
      if (isTurnCancelled(ctx)) return terminatedOutcome(yield* finalizeAbortedRun(ctx, run));

      for (const entry of evaluated) {
        if (!entry) continue;
        const { call, mutability, outcome, parsedArgs } = entry;
        const result = yield* Match.value(outcome).pipe(
          Match.tagsExhaustive({
            Immediate: ({ output }) => Effect.succeed(output),
            Deferred: ({ deadlineMs, reason }) =>
              Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                const deadlineAt = deadlineMs !== undefined ? new Date(nowMs + deadlineMs).toISOString() : undefined;
                const deferredSpec = omitUndefined({ callId: call.callId, reason, deadlineAt });
                // Milestone 3 (Deferred): flush pending function_call + pendingDeferredCall before YieldGateSignal
                ctx.latestMetadata = yield* checkpointRun(ctx, run, {
                  sequenceNumber: run.lastSequenceNumber,
                  providerEventId: run.providerEventId,
                  reducedItems: run.stepItems,
                  providerState: run.dirtyProviderState,
                  pendingDeferredCall: deferredSpec,
                  flush: true,
                });
                run.snapshotDirty = false;
                ctx.suspended = true;
                yield* emitState(ctx, run, WaitChannel.Gate({}));
                return yield* Effect.fail(new YieldGateSignal(deferredSpec));
              }),
          }),
        );

        const outputItem = ctx.adapter.formatToolResultItem(call, result);
        const persisted = yield* catchOwnershipLost(
          ctx,
          tryPromiseEffect(() =>
            ctx.journal.recordToolResult(ctx.threadId, run.turnId, run.interactionIndex, call.callId, outputItem),
          ),
        );
        if (persisted === "lost") {
          ctx.sealed = true;
          return terminatedOutcome(buildTurnResult(ctx, run, coerceCancelledIfNonTerminal(ctx.latestMetadata?.status)));
        }

        ctx.latestMetadata = persisted;
        run.eventIndex = persisted.lastEventIndex;
        run.toolResults.set(call.callId, outputItem);

        const { artifactsAdded } = collectResultRefs(result, run.seenDocRefs);
        const stateCommitted =
          result.ok !== false && (mutability === "append_only" || mutability === "state_mutating") ? 1 : 0;
        run.retired = {
          completedSteps: run.retired.completedSteps,
          uniqueDocsRead: run.seenDocRefs.size,
          artifactsWritten: run.retired.artifactsWritten + artifactsAdded,
          stateCommits: run.retired.stateCommits + stateCommitted,
        };

        yield* emitToolDelta(ctx, run.turnId, call.callId, call.name, "completed");
        yield* emitNormalizedEvents(
          ctx,
          run.turnId,
          [
            {
              kind: "tool",
              sourceType: "local.tool.result",
              eventIndex: run.eventIndex,
              itemId: call.itemId,
              callId: call.callId,
              toolType: "function_result",
              name: call.name,
              status: result.ok === false ? "failed" : "completed",
              descriptor: extractToolActivityDescriptor(
                omitUndefined({ toolType: "function_result", name: call.name, arguments: parsedArgs, result }),
              ),
            },
          ],
          run.eventIndex,
        );
      }

      if (terminateFromLoopBreaker) {
        const completedOutputs = calls
          .map((c) => run.toolResults.get(c.callId))
          .filter((item): item is NativeItem => item !== undefined);
        return terminatedOutcome(
          yield* sealLocalIncomplete(
            ctx,
            run,
            [...run.prefix, ...run.stepItems, ...completedOutputs],
            "identical_tool_call_loop",
            "local.identical_tool_call_loop",
          ),
        );
      }
    }

    const nextStream = yield* advanceToNextStep(
      ctx,
      run,
      [...run.stepItems, ...calls.map((c) => run.toolResults.get(c.callId)!)],
      ctx.ctrl.machine.phase === "PREEMPTING_STEP",
    );
    if (nextStream === "terminated") {
      ctx.sealed = true;
      return terminatedOutcome(buildTurnResult(ctx, run, coerceCancelledIfNonTerminal(ctx.latestMetadata?.status)));
    }
    return { kind: "next_stream" as const, stream: nextStream };
  });
}

function handleProviderFrame(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  frame: ProviderFrame,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    if (ctx.ctrl.hasPendingInterrupt()) return yield* Effect.fail(new StepStreamAbortedSignal());
    yield* Match.value(frame).pipe(
      Match.tagsExhaustive({
        Created: (f) =>
          Effect.gen(function* () {
            yield* syncFrameCursors(ctx, run, f, f.status);
            yield* emitState(ctx, run, WaitChannel.ProviderStream(omitUndefined({ cursor: f.providerEventId ?? f.sequenceNumber })));
            yield* emitNormalizedEvents(ctx, run.turnId, f.events, run.eventIndex);
          }),
        ReasoningDelta: (f) =>
          Effect.gen(function* () {
            yield* syncFrameCursors(ctx, run, f);
            if (f.delta) {
              yield* emitProgress(
                ctx,
                TurnProgressUpdate.Delta({
                  turnId: run.turnId,
                  delta: TurnStreamDeltaPayload.Reasoning({ stepIndex: run.interactionIndex, itemId: f.itemId, text: f.delta }),
                }),
              );
            }
            yield* emitNormalizedEvents(ctx, run.turnId, f.events, run.eventIndex);
          }),
        TextDelta: (f) =>
          Effect.gen(function* () {
            yield* syncFrameCursors(ctx, run, f);
            if (f.delta.length > 0) {
              ctx.ctrl.machine.visibleTextDelta(f.delta.length);
              yield* emitProgress(
                ctx,
                TurnProgressUpdate.Delta({
                  turnId: run.turnId,
                  delta: TurnStreamDeltaPayload.AssistantText({
                    stepIndex: run.interactionIndex,
                    itemId: f.itemId,
                    phase: f.phase === "commentary" ? "commentary" : "final_answer",
                    text: f.delta,
                  }),
                }),
              );
            }
            yield* emitNormalizedEvents(ctx, run.turnId, f.events, run.eventIndex);
          }),
        HostedToolActivity: (f) =>
          Effect.gen(function* () {
            yield* syncFrameCursors(ctx, run, f);
            yield* emitToolDelta(
              ctx,
              run.turnId,
              f.callId ?? f.itemId,
              f.toolName ?? f.toolType,
              f.status === "completed" || f.status === "failed" ? "completed" : "started",
            );
            yield* emitNormalizedEvents(ctx, run.turnId, f.events, run.eventIndex);
          }),
        FunctionCalls: (f) =>
          Effect.gen(function* () {
            applyFrameMeta(ctx, run, f);
            run.stepItems = [...f.stepItems];
            run.dirtyReducedItems = [...f.stepItems];
            run.dirtyProviderState = f.providerState;
            run.lazyDirtySnapshot = undefined;
            run.retired = { ...run.retired, completedSteps: run.retired.completedSteps + 1 };

            run.failureStage = "persist";
            ctx.latestMetadata = yield* checkpointRun(ctx, run, {
              reducedItems: f.stepItems,
              providerState: f.providerState,
              sequenceNumber: f.sequenceNumber,
              providerEventId: f.providerEventId,
              usage: f.usage,
              pendingDeferredCall: null,
              flush: true,
            });
            run.eventIndex = ctx.latestMetadata.lastEventIndex;
            run.snapshotDirty = false;

            if (!run.toolHost) {
              run.failureStage = "tool";
              return yield* Effect.fail(
                new Error(`${ctx.adapter.provider} response requested unsupported client function execution`),
              );
            }
            run.pendingCalls = [...f.calls];
            yield* emitNormalizedEvents(
              ctx,
              run.turnId,
              rewriteStepTerminalEvents(f.events, run.eventIndex, f.responseId),
              run.eventIndex,
            );
          }),
        StepCompleted: (f) =>
          Effect.gen(function* () {
            applyFrameMeta(ctx, run, f);
            if (ctx.ctrl.machine.inspect().visibleChars === 0) {
              const vis = ctx.adapter.countVisibleChars(f.items);
              if (vis > 0) ctx.ctrl.machine.visibleTextDelta(vis);
            }
            run.stepItems = [...f.items];
            run.dirtyReducedItems = [...f.items];
            run.dirtyProviderState = f.providerState;
            run.lazyDirtySnapshot = undefined;
            run.retired = { ...run.retired, completedSteps: run.retired.completedSteps + 1 };

            const hasSteerToContinue =
              f.status === "completed" &&
              ctx.ctrl.machine.pendingSteerCount > 0 &&
              ctx.ctrl.machine.phase !== "CANCELLING_TURN";

            run.failureStage = "persist";
            ctx.latestMetadata = yield* checkpointRun(ctx, run, {
              status: hasSteerToContinue ? "in_progress" : f.status,
              reducedItems: f.items,
              providerState: f.providerState,
              diagnostic: f.diagnostic,
              sequenceNumber: f.sequenceNumber,
              providerEventId: f.providerEventId,
              usage: f.usage,
              pendingDeferredCall: null,
              flush: true,
            });
            run.eventIndex = ctx.latestMetadata.lastEventIndex;
            run.snapshotDirty = false;
            run.terminalStep = omitUndefined({
              status: f.status,
              items: f.items,
              response: f.response,
              diagnostic: f.diagnostic,
              usage: f.usage,
            });

            if (hasSteerToContinue) {
              yield* emitNormalizedEvents(
                ctx,
                run.turnId,
                rewriteStepTerminalEvents(f.events, run.eventIndex, run.responseId),
                run.eventIndex,
              );
              return;
            }
            ctx.latestMetadata = yield* recordOutput(ctx, run, {
              status: f.status,
              items: [...run.prefix, ...f.items],
              response: f.response,
              usage: f.usage,
            });
            run.eventIndex = ctx.latestMetadata.lastEventIndex;
            ctx.sealed = true;
            run.terminalStep = undefined;
            ctx.ctrl.machine.markTerminal(f.status);
            yield* emitNormalizedEvents(ctx, run.turnId, f.events, run.eventIndex);
          }),
        Disconnected: (f) =>
          Effect.gen(function* () {
            applyFrameMeta(ctx, run, f, false);
            run.dirtyReducedItems = [...f.reducedItems];
            run.dirtyProviderState = f.providerState;
            run.lazyDirtySnapshot = undefined;
            // Milestone 5: Flush disconnect checkpoint
            ctx.latestMetadata = yield* checkpointRun(ctx, run, {
              sequenceNumber: run.lastSequenceNumber,
              providerEventId: f.providerEventId,
              diagnostic: f.diagnostic,
              usage: run.usage,
              reducedItems: f.reducedItems,
              providerState: f.providerState,
              flush: true,
            });
            run.eventIndex = ctx.latestMetadata.lastEventIndex;
            run.snapshotDirty = false;
          }),
        Failed: (f) =>
          Effect.gen(function* () {
            if (f.responseId) run.responseId = f.responseId;
            run.dirtyReducedItems = [...f.reducedItems];
            run.dirtyProviderState = f.providerState;
            yield* Effect.ignore(
              checkpointRun(ctx, run, {
                diagnostic: f.diagnostic,
                reducedItems: f.reducedItems,
                providerState: f.providerState,
                flush: true,
              }),
            );
            run.snapshotDirty = false;
            return yield* Effect.fail(f.error);
          }),
      }),
    );
  });
}

function consumeActiveRun(
  ctx: ChannelCtx,
  run: ActiveTurnRunState,
  initialStream: Stream.Stream<ProviderFrame, unknown> | undefined,
): Effect.Effect<
  | { readonly kind: "completed"; readonly result: TurnChannelResult }
  | { readonly kind: "coalesce_restart"; readonly mergedInput: readonly NativeItem[] },
  unknown
> {
  return Effect.gen(function* () {
    ctx.activeRun = run;
    let currentStream = initialStream;

    while (true) {
      if (ctx.ctrl.machine.coalescingInput !== undefined) {
        return { kind: "coalesce_restart" as const, mergedInput: yield* finalizeCoalescedAttempt(ctx, run) };
      }
      if (isTurnCancelled(ctx)) {
        return { kind: "completed" as const, result: yield* finalizeAbortedRun(ctx, run) };
      }
      if (ctx.ctrl.machine.phase === "PREEMPTING_STEP") {
        const preemptedStream = yield* advanceToNextStep(ctx, run, [], true);
        if (preemptedStream === "terminated") {
          ctx.sealed = true;
          return {
            kind: "completed" as const,
            result: buildTurnResult(ctx, run, coerceCancelledIfNonTerminal(ctx.latestMetadata?.status)),
          };
        }
        currentStream = preemptedStream;
        continue;
      }

      if (run.pendingCalls.length > 0) {
        const callsToRun = run.pendingCalls;
        run.pendingCalls = [];
        run.failureStage = "tool";
        const toolOutcome = yield* executeLocalTools(ctx, run, callsToRun);
        if (toolOutcome.kind === "terminated") {
          return { kind: "completed" as const, result: toolOutcome.result };
        }
        currentStream = toolOutcome.stream;
        continue;
      }

      if (run.terminalStep !== undefined) {
        const term = run.terminalStep;
        run.terminalStep = undefined;
        if (
          term.status === "completed" &&
          ctx.ctrl.machine.pendingSteerCount > 0 &&
          ctx.ctrl.inspect().phase !== "CANCELLING_TURN"
        ) {
          const steerStream = yield* advanceToNextStep(ctx, run, term.items, false);
          if (steerStream === "terminated") {
            ctx.sealed = true;
            return {
              kind: "completed" as const,
              result: buildTurnResult(ctx, run, coerceCancelledIfNonTerminal(ctx.latestMetadata?.status)),
            };
          }
          currentStream = steerStream;
          continue;
        }

        run.failureStage = "persist";
        ctx.latestMetadata = yield* recordOutput(ctx, run, {
          status: term.status,
          items: [...run.prefix, ...term.items],
          response: term.response,
          usage: term.usage,
        });
        run.eventIndex = ctx.latestMetadata.lastEventIndex;
        run.snapshotDirty = false;
        ctx.sealed = true;
        ctx.ctrl.machine.markTerminal(term.status);
        const recoveredEvents: NormalizedEvent[] = [
          ...(term.diagnostic
            ? [
                omitUndefined({
                  kind: "error" as const,
                  sourceType: "journal.recovered",
                  responseId: run.responseId,
                  eventIndex: run.eventIndex,
                  error: term.diagnostic,
                }),
              ]
            : []),
          omitUndefined({
            kind: "terminal" as const,
            sourceType: "journal.recovered",
            responseId: run.responseId,
            eventIndex: run.eventIndex,
            status: term.status,
          }),
        ];
        yield* emitNormalizedEvents(ctx, run.turnId, recoveredEvents, run.eventIndex);
        return { kind: "completed" as const, result: buildTurnResult(ctx, run, term.status) };
      }

      if (!currentStream) {
        return yield* Effect.fail(new Error(`Turn '${run.turnId}' ended without an active stream or terminal step`));
      }

      const streamToConsume = currentStream;
      currentStream = undefined;
      const consumeStep = Stream.runForEach(streamToConsume, (frame) => handleProviderFrame(ctx, run, frame));
      const sig = ctx.ctrl.stepSignal();
      const racedStep = sig
        ? Effect.raceFirst(
            consumeStep,
            awaitAbortSignal(sig).pipe(Effect.catch(() => Effect.fail(new StepStreamAbortedSignal()))),
          )
        : consumeStep;

      const retrySchedule = makeTransientRetrySchedule({
        maxRetries: 2,
        baseDelayMs: 1_000,
        maxDelayMs: 4_000,
        shouldRetry: (err) =>
          !(err instanceof StepStreamAbortedSignal) &&
          !(err instanceof YieldGateSignal) &&
          run.interactionIndex > 0 &&
          run.responseId === undefined &&
          !ctx.ctrl.hasPendingInterrupt() &&
          ctx.adapter.isTransientContinuationCreateError(err),
      });

      yield* racedStep.pipe(
        Effect.retry(retrySchedule),
        Effect.catchIf((err): err is StepStreamAbortedSignal => err instanceof StepStreamAbortedSignal, () => Effect.void),
        Effect.catch((err) => (ctx.ctrl.hasPendingInterrupt() ? Effect.void : Effect.fail(err))),
      );

      if (ctx.sealed) {
        return {
          kind: "completed" as const,
          result: buildTurnResult(
            ctx,
            run,
            ctx.ctrl.machine.inspect().terminalStatus ?? coerceCancelledIfNonTerminal(ctx.latestMetadata?.status),
          ),
        };
      }
      if (!ctx.ctrl.hasPendingInterrupt() && run.pendingCalls.length === 0 && run.terminalStep === undefined) {
        return yield* Effect.fail(new Error(`Provider stream ended without a terminal event for turn '${run.turnId}'`));
      }
    }
  });
}

function runStartMode(
  ctx: ChannelCtx,
  start: Extract<TurnChannelMode, { readonly _tag: "Start" }>,
): Effect.Effect<TurnChannelResult, unknown> {
  return Effect.gen(function* () {
    const effectiveToolHost = start.toolHost === null ? undefined : start.toolHost;
    const parentTurnId =
      start.parentTurnId === undefined ? latestCompletedTurnIdFromTurns(start.turns) : start.parentTurnId;
    const maxToolRounds = start.maxToolRounds ?? ctx.adapter.maxToolRounds ?? DEFAULT_MAX_TURN_TOOL_ROUNDS;

    let currentInput: NativeItem[] = [...start.inputItems];
    let currentLineage: TurnLineage = omitUndefined({ parentTurnId, fork: start.fork });
    let nextCandidateTurnId: string | undefined = start.turnId;
    const allocateTurnId = start.nextTurnId ?? (() => `${start.turnId}-r`);

    while (true) {
      if (ctx.ctrl.machine.phase === "CANCELLING_TURN" && ctx.ctrl.machine.coalescingInput === undefined) {
        ctx.ctrl.resolveAbortedTurn("cancelled");
        ctx.sealed = true;
        return { turnId: nextCandidateTurnId ?? start.turnId, status: "cancelled" as const, retired: emptyRetiredWork() };
      }

      const candidateTurnId = nextCandidateTurnId ?? allocateTurnId();
      nextCandidateTurnId = undefined;
      ctx.ctrl.machine.turnStarted(candidateTurnId, 0);

      const prepareWithBg = (bg: boolean): PreparedProviderStep =>
        ctx.adapter.prepareInitialStep(
          omitUndefined({
            threadId: ctx.threadId,
            turnId: candidateTurnId,
            turns: start.turns,
            parentTurnId,
            contextStartTurnId: start.contextStartTurnId,
            inputItems: currentInput,
            developerPrompt: start.developerPrompt,
            foldTriggerChars: start.foldTriggerChars,
            localToolDefinitions: effectiveToolHost?.definitions ?? [],
            toolSpecs: effectiveToolHost?.specs,
            background: bg,
          }),
        );

      let activeTurnId = candidateTurnId;
      let prepared = prepareWithBg(true);
      // Milestone 1: beginTurn creates inflight.json before network open
      ctx.latestMetadata = yield* tryPromiseEffect(() =>
        ctx.journal.beginTurn(ctx.threadId, activeTurnId, currentInput, prepared.configuration, currentLineage),
      );

      const run = createRunState({
        turnId: activeTurnId,
        background: prepared.background,
        baseInput: [...prepared.baseInput],
        configuration: prepared.configuration,
        eventIndex: ctx.latestMetadata.lastEventIndex,
        failureStage: "request",
        maxToolRounds,
        toolContext: start.toolContext,
        toolHost: effectiveToolHost,
      });
      ctx.activeRun = run;
      yield* emitState(ctx, run, WaitChannel.ProviderTtft());

      const attemptOutcome = yield* consumeActiveRun(ctx, run, openAdapterStep(ctx, run)).pipe(
        Effect.catch((err) =>
          Effect.gen(function* () {
            if (err instanceof YieldGateSignal) return yield* Effect.fail(err);
            if (
              run.interactionIndex === 0 &&
              run.responseId === undefined &&
              prepared.supportsForegroundFallback &&
              ctx.adapter.isUnsupportedBackgroundError?.(err) === true
            ) {
              const diag = ctx.adapter.formatErrorDiagnostic(err);
              yield* tryPromiseEffect(() =>
                ctx.journal.abortTurnIfActive
                  ? ctx.journal.abortTurnIfActive(ctx.threadId, activeTurnId, diag)
                  : ctx.journal.failTurnIfActive(ctx.threadId, activeTurnId, diag),
              );
              ctx.sealed = false;
              activeTurnId = allocateTurnId();
              ctx.ctrl.machine.turnStarted(activeTurnId, 0);
              prepared = prepareWithBg(false);
              ctx.latestMetadata = yield* tryPromiseEffect(() =>
                ctx.journal.beginTurn(ctx.threadId, activeTurnId, currentInput, prepared.configuration, {
                  parentTurnId,
                  fork: { kind: "transport_fallback", sourceTurnId: candidateTurnId },
                }),
              );
              Object.assign(run, {
                turnId: activeTurnId,
                background: false,
                baseInput: [...prepared.baseInput],
                configuration: prepared.configuration,
                eventIndex: ctx.latestMetadata.lastEventIndex,
              });
              return yield* consumeActiveRun(ctx, run, openAdapterStep(ctx, run));
            }
            return yield* Effect.fail(err);
          }),
        ),
      );

      if (attemptOutcome.kind === "coalesce_restart") {
        currentInput = [...attemptOutcome.mergedInput];
        currentLineage = { parentTurnId, fork: { kind: "coalesce", sourceTurnId: activeTurnId } };
        nextCandidateTurnId = allocateTurnId();
        yield* ctx.ctrl.resolveCoalescedRestart(nextCandidateTurnId, attemptOutcome.mergedInput, 0);
        continue;
      }
      return attemptOutcome.result;
    }
  });
}

function runResumeMode(
  ctx: ChannelCtx,
  resume: Extract<TurnChannelMode, { readonly _tag: "Resume" }>,
): Effect.Effect<TurnChannelResult, unknown> {
  return Effect.gen(function* () {
    const { inflight, metadata, records } = resume.session;
    if (!inflight || !metadata.activeTurnId) {
      return yield* Effect.fail(new Error(`Thread '${ctx.threadId}' has no active inflight turn`));
    }
    const effectiveToolHost = resume.toolHost === null ? undefined : resume.toolHost;
    const restored = yield* trySyncEffect(() =>
      ctx.adapter.restoreStepFromInflight(
        omitUndefined({
          threadId: ctx.threadId,
          turns: resolveTurns(records),
          inflight,
          contextStartTurnId: resume.contextStartTurnId,
          toolSpecs: effectiveToolHost?.specs,
        }),
      ),
    );

    ctx.ctrl.machine.turnStarted(inflight.turnId, inflight.interactionIndex);
    if (restored.responseId) ctx.ctrl.machine.responseIdAssigned(restored.responseId);
    const initialVis = ctx.adapter.countVisibleChars(restored.reducedItems);
    if (initialVis > 0) ctx.ctrl.machine.visibleTextDelta(initialVis);

    const toolResults = new Map<string, NativeItem>(inflight.toolResults.map((e) => [e.callId, e.item]));
    if (resume.resolvedCall !== undefined) {
      const targetCall: ProviderFunctionCall = restored.pendingCalls.find(
        (c) => c.callId === resume.resolvedCall!.callId,
      ) ?? {
        callId: resume.resolvedCall.callId,
        itemId: resume.resolvedCall.callId,
        name: "deferred_call",
        rawArguments: {},
        nativeCallItem: { id: resume.resolvedCall.callId },
      };
      const resolvedItem = ctx.adapter.formatToolResultItem(targetCall, resume.resolvedCall.output);
      ctx.latestMetadata = yield* tryPromiseEffect(() =>
        ctx.journal.recordToolResult(ctx.threadId, inflight.turnId, inflight.interactionIndex, resume.resolvedCall!.callId, resolvedItem),
      );
      yield* tryPromiseEffect(() =>
        ctx.journal.checkpointTurn(
          ctx.threadId,
          inflight.turnId,
          omitUndefined({
            status: "in_progress" as const,
            interactionIndex: inflight.interactionIndex,
            responseId: restored.responseId,
            pendingDeferredCall: null,
            flush: true,
          }),
        ),
      );
      toolResults.set(resume.resolvedCall.callId, resolvedItem);
    }

    const run = createRunState({
      turnId: inflight.turnId,
      background: restored.background,
      baseInput: [...restored.baseInput],
      configuration: restored.configuration,
      dirtyProviderState: restored.providerState,
      dirtyReducedItems: [...restored.reducedItems],
      eventIndex: ctx.latestMetadata?.lastEventIndex ?? inflight.eventIndex,
      failureStage: "stream",
      interactionIndex: inflight.interactionIndex,
      lastSequenceNumber: restored.sequenceNumber,
      maxToolRounds: resume.maxToolRounds ?? ctx.adapter.maxToolRounds ?? DEFAULT_MAX_TURN_TOOL_ROUNDS,
      pendingCalls: [...restored.pendingCalls],
      prefix: [...inflight.prefix],
      providerEventId: restored.providerEventId,
      responseId: restored.responseId,
      retired: resume.initialRetired ?? emptyRetiredWork(),
      stepItems: [...restored.stepItems],
      terminalStep: restored.terminalStep,
      toolContext: resume.toolContext,
      toolHost: effectiveToolHost,
      toolResults,
    });
    ctx.activeRun = run;

    let resumeStream: Stream.Stream<ProviderFrame, unknown> | undefined;
    if (run.pendingCalls.length === 0 && run.terminalStep === undefined) {
      if (!run.background || !run.responseId) {
        return yield* Effect.fail(new Error(`Thread '${ctx.threadId}' turn '${run.turnId}' is not resumable`));
      }
      resumeStream = ctx.adapter.resumeStep(
        omitUndefined({
          threadId: ctx.threadId,
          turnId: run.turnId,
          background: run.background,
          interactionIndex: run.interactionIndex,
          configuration: run.configuration,
          baseInput: run.baseInput,
          prefix: run.prefix,
          responseId: run.responseId,
          sequenceNumber: run.lastSequenceNumber,
          providerEventId: run.providerEventId,
          providerState: run.dirtyProviderState,
          signal: ctx.ctrl.stepSignal(),
        }),
      );
    }

    const out = yield* consumeActiveRun(ctx, run, resumeStream);
    if (out.kind === "coalesce_restart") {
      return yield* Effect.fail(new Error("Cannot coalesce an attached mid-flight turn"));
    }
    return out.result;
  });
}

/**
 * Pure Layer 0 single-turn reducer & local-tool / suspension pipeline (`docs/daemon-architecture-design.md` §2.2).
 * Drives OpenAI & Gemini stateless `ProviderFrame` adapters over the 5 `inflight.json` milestones,
 * `read_only` parallel batching, `identicalCallStreak >= 3` circuit breaking, Gear 1–4 `Scope`
 * preemption/cancellation, and `ToolOutcome.Deferred -> YieldGateSignal` algebraic cold suspension.
 */
export function runTurnChannel(
  options: RunTurnChannelOptions,
): Effect.Effect<TurnChannelResult, unknown, Scope.Scope> {
  return Effect.gen(function* () {
    const ctrl = options.controller ?? makeTurnChannelController(undefined, options.callerSignal);
    const ctx: ChannelCtx = {
      activeRun: undefined,
      adapter: options.adapter,
      callerSignal: options.callerSignal,
      ctrl,
      journal: options.journal,
      latestMetadata: undefined,
      loopTracker: new IdenticalCallTracker(options.identicalCallStreakLimit ?? DEFAULT_IDENTICAL_CALL_STREAK_LIMIT),
      onProgress: options.onProgress,
      sealed: false,
      suspended: false,
      threadId: options.threadId,
    };

    yield* Effect.acquireRelease(ctrl.attachTurnScopes(), (_u, exit) =>
      Exit.isSuccess(exit)
        ? ctrl.releaseTurnScopes()
        : ctrl.abortTurnAndStep().pipe(Effect.andThen(ctrl.releaseTurnScopes())),
    );

    return yield* Match.value(options.mode).pipe(
      Match.tagsExhaustive({
        Start: (start) => runStartMode(ctx, start),
        Resume: (resume) => runResumeMode(ctx, resume),
      }),
    ).pipe(
      Effect.catch((rawError) =>
        Effect.gen(function* () {
          if (rawError instanceof YieldGateSignal) return yield* Effect.fail(rawError);
          const error =
            ctx.adapter.wrapTurnError && ctx.activeRun
              ? ctx.adapter.wrapTurnError(rawError, {
                  hasResponseId: ctx.activeRun.responseId !== undefined,
                  stage: ctx.activeRun.failureStage,
                })
              : rawError;

          if (error instanceof RunInterruptedError) {
            if (ctx.activeRun && !ctx.sealed) yield* flushDirtyInflight(ctx, ctx.activeRun);
            ctrl.settleRemainingWaiters("failed");
            return yield* Effect.fail(error);
          }

          if (ctx.activeRun && !ctx.sealed) {
            const run = ctx.activeRun;
            yield* flushDirtyInflight(ctx, run);
            const diag = ctx.adapter.formatErrorDiagnostic(error);
            yield* Effect.ignore(
              tryPromiseEffect(() =>
                run.interactionIndex === 0 && run.responseId === undefined && ctx.journal.abortTurnIfActive
                  ? ctx.journal.abortTurnIfActive(ctx.threadId, run.turnId, diag)
                  : ctx.journal.failTurnIfActive(ctx.threadId, run.turnId, diag),
              ),
            );
            ctx.sealed = true;
          }
          ctrl.settleRemainingWaiters("failed");
          return yield* Effect.fail(error);
        }),
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          if (!ctx.suspended) ctrl.settleRemainingWaiters("completed");
          if (ctx.activeRun && !ctx.sealed && !ctx.suspended) yield* flushDirtyInflight(ctx, ctx.activeRun);
        }),
      ),
    );
  });
}
