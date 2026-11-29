import { Effect } from "effect";
import { exhaustiveTuple } from "./domain-errors.js";
import type { LocalToolHost, ToolSchemaDefinition } from "./tool-host.js";
import {
  tryPromiseEffect,
  type TurnExecutionController,
} from "./turn-execution.js";
import {
  DEFAULT_PREEMPT_FALLBACK_NOTE,
  normalizeSteerNativeItems,
  TurnStateMachine,
} from "./turn-state-machine.js";
import { latestCompletedTurnIdFromTurns, resolveTurns } from "./turns.js";
import type {
  BackendStartOptions,
  BackendProvider,
  JsonObject,
  NativeItem,
  NormalizedEvent,
  ResolvedTurn,
  RunConfigurationSnapshot,
  RunSession,
  SessionMetadata,
  TerminalNormalizedEvent,
  TerminalStatus,
  TurnLineage,
  TurnRunStore,
} from "./types.js";
import { normalizeTokenUsage, type TokenUsage } from "./usage.js";

export const TERMINAL_STATUSES = exhaustiveTuple<TerminalStatus>()([
  "completed",
  "failed",
  "incomplete",
  "cancelled",
]);

const TERMINAL_STATUS_SET: ReadonlySet<string> = new Set<string>(
  TERMINAL_STATUSES,
);

export function isTerminalStatus(value: unknown): value is TerminalStatus {
  return typeof value === "string" && TERMINAL_STATUS_SET.has(value);
}

export function coerceCancelledIfNonTerminal(status: unknown): TerminalStatus {
  return isTerminalStatus(status) ? status : "cancelled";
}

function isOwnershipLost(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { readonly code?: unknown }).code === "turn_ownership_lost"
  );
}

export interface SettleLocalStopOptions {
  readonly activeTurnId: string | undefined;
  readonly ctx?: TurnExecutionController;
  readonly fallbackMetadata?: SessionMetadata;
  readonly responseId?: string;
  readonly sequenceNumber?: number;
  readonly sessionId: string;
  readonly sourceType?: string;
  readonly store: TurnRunStore;
}

export interface SettleLocalStopResult {
  readonly event: TerminalNormalizedEvent;
  readonly metadata: SessionMetadata | undefined;
  readonly status: TerminalStatus;
}

export function settleLocalStopTurn(
  options: SettleLocalStopOptions,
): Effect.Effect<SettleLocalStopResult, unknown> {
  return Effect.gen(function* () {
    const { activeTurnId, ctx, fallbackMetadata, responseId, sessionId, store } =
      options;
    let metadata: SessionMetadata | undefined = fallbackMetadata;

    if (activeTurnId !== undefined) {
      metadata = yield* tryPromiseEffect(() =>
        store.stopTurn(sessionId, activeTurnId),
      ).pipe(
        Effect.catchIf(isOwnershipLost, () =>
          tryPromiseEffect(() => store.getMetadata(sessionId)),
        ),
      );
    } else if (metadata === undefined) {
      metadata = yield* tryPromiseEffect(() => store.getMetadata(sessionId));
    }

    const status = coerceCancelledIfNonTerminal(metadata?.status);
    const resolvedResponseId = responseId ?? metadata?.responseId;
    const event: TerminalNormalizedEvent = {
      kind: "terminal",
      sourceType: options.sourceType ?? "local.abort",
      ...(resolvedResponseId === undefined
        ? {}
        : { responseId: resolvedResponseId }),
      ...(metadata === undefined ? {} : { eventIndex: metadata.lastEventIndex }),
      ...(options.sequenceNumber !== undefined && options.sequenceNumber >= 0
        ? { sequenceNumber: options.sequenceNumber }
        : {}),
      status,
    };

    if (ctx) {
      ctx.channel.emitBuffered(event);
      ctx.resolveAbortedTurn(status, event);
    }
    return { event, metadata, status };
  });
}

export interface EnsureTerminalOrStopOptions {
  readonly candidateEvent?: NormalizedEvent;
  readonly candidateStatus: unknown;
  readonly ctx?: TurnExecutionController;
  readonly eventIndex?: number;
  readonly responseId?: string;
  readonly sequenceNumber?: number;
  readonly sessionId: string;
  readonly sourceType?: string;
  readonly store: TurnRunStore;
  readonly turnId: string;
}

export interface EnsureTerminalOrStopResult {
  readonly event: TerminalNormalizedEvent;
  readonly sealedViaStopTurn: boolean;
  readonly status: TerminalStatus;
}

export function ensureTerminalOrStopTurn(
  options: EnsureTerminalOrStopOptions,
): Effect.Effect<EnsureTerminalOrStopResult, unknown> {
  return Effect.gen(function* () {
    if (isTerminalStatus(options.candidateStatus)) {
      const status = options.candidateStatus;
      const event: TerminalNormalizedEvent =
        options.candidateEvent?.kind === "terminal"
          ? { ...options.candidateEvent, status }
          : {
              kind: "terminal",
              sourceType: options.sourceType ?? "local.abort",
              ...(options.responseId === undefined
                ? {}
                : { responseId: options.responseId }),
              ...(options.eventIndex === undefined
                ? {}
                : { eventIndex: options.eventIndex }),
              ...(options.sequenceNumber !== undefined &&
              options.sequenceNumber >= 0
                ? { sequenceNumber: options.sequenceNumber }
                : {}),
              status,
            };

      if (options.ctx) {
        options.ctx.channel.emitBuffered(event);
        options.ctx.resolveAbortedTurn(status, event);
      }
      return { event, status, sealedViaStopTurn: false };
    }

    const settled = yield* settleLocalStopTurn({
      store: options.store,
      sessionId: options.sessionId,
      activeTurnId: options.turnId,
      ...(options.responseId === undefined
        ? {}
        : { responseId: options.responseId }),
      ...(options.sequenceNumber === undefined
        ? {}
        : { sequenceNumber: options.sequenceNumber }),
      sourceType: options.sourceType ?? "local.abort",
      ...(options.ctx ? { ctx: options.ctx } : {}),
    });
    return {
      event: settled.event,
      status: settled.status,
      sealedViaStopTurn: true,
    };
  });
}

export function buildCancellationRaceTerminalEvent(options: {
  readonly metadata: SessionMetadata;
  readonly responseId?: string;
  readonly sourceType: string;
}): TerminalNormalizedEvent {
  const resolvedResponseId = options.responseId ?? options.metadata.responseId;
  return {
    kind: "terminal",
    sourceType: options.sourceType,
    ...(resolvedResponseId === undefined
      ? {}
      : { responseId: resolvedResponseId }),
    eventIndex: options.metadata.lastEventIndex,
    status: coerceCancelledIfNonTerminal(options.metadata.status),
  };
}

export interface AdvanceTurnInteractionOptions<TPrepared> {
  readonly buildNextStep: (
    nextPrefix: NativeItem[],
    nextInteractionIndex: number,
  ) => {
    readonly configuration: RunConfigurationSnapshot;
    readonly prepared: TPrepared;
  };
  readonly completedStepItems: readonly NativeItem[];
  readonly ctx: TurnExecutionController;
  readonly interactionIndex: number;
  readonly preempted?: boolean;
  readonly prefix: readonly NativeItem[];
  readonly provider: BackendProvider;
  readonly sessionId: string;
  readonly store: TurnRunStore;
  readonly turnId: string;
}

export type AdvanceTurnInteractionResult<TPrepared> =
  | { readonly kind: "terminated" }
  | {
      readonly configuration: RunConfigurationSnapshot;
      readonly interactionIndex: number;
      readonly kind: "advanced";
      readonly metadata: SessionMetadata;
      readonly prefix: NativeItem[];
      readonly prepared: TPrepared;
    };

export function advanceTurnInteractionEffect<TPrepared>(
  options: AdvanceTurnInteractionOptions<TPrepared>,
): Effect.Effect<AdvanceTurnInteractionResult<TPrepared>, unknown> {
  return Effect.gen(function* () {
    const preempted = options.preempted === true;
    const preemptedInteraction = options.interactionIndex;

    options.ctx.machine.enterStepBoundary();
    const rawSteer = options.ctx.machine.drainSteerQueue();
    const normalizedSteer =
      rawSteer.length > 0 || preempted
        ? normalizeSteerNativeItems(
            rawSteer,
            options.provider,
            preempted ? DEFAULT_PREEMPT_FALLBACK_NOTE : undefined,
          )
        : [];

    const nextPrefix = [
      ...options.prefix,
      ...options.completedStepItems,
      ...normalizedSteer,
    ];
    const nextInteractionIndex = options.interactionIndex + 1;
    const { configuration, prepared } = options.buildNextStep(
      nextPrefix,
      nextInteractionIndex,
    );

    const metadataOrLost = yield* tryPromiseEffect(() =>
      options.store.beginInteraction(
        options.sessionId,
        options.turnId,
        nextInteractionIndex,
        nextPrefix,
        configuration,
      ),
    ).pipe(
      Effect.catchIf(isOwnershipLost, () =>
        tryPromiseEffect(() => options.store.getMetadata(options.sessionId)).pipe(
          Effect.map((latest) => {
            options.ctx.machine.markTerminal(
              coerceCancelledIfNonTerminal(latest.status),
            );
            return "terminated" as const;
          }),
        ),
      ),
    );
    if (metadataOrLost === "terminated") return { kind: "terminated" } as const;

    yield* options.ctx.rotateStep();
    options.ctx.machine.beginNextStep(nextInteractionIndex);
    if (preempted) options.ctx.resolvePreemptedStep(preemptedInteraction);

    return {
      kind: "advanced",
      prefix: nextPrefix,
      interactionIndex: nextInteractionIndex,
      configuration,
      metadata: metadataOrLost,
      prepared,
    };
  });
}

export function finalizeCoalescedAttemptEffect(options: {
  readonly cancelRemote?: (responseId: string) => Promise<JsonObject>;
  readonly ctx: TurnExecutionController;
  readonly interactionIndex: number;
  readonly provider: BackendProvider;
  readonly responseId: string | undefined;
  readonly sessionId: string;
  readonly store: TurnRunStore;
  readonly turnId: string;
}): Effect.Effect<
  { readonly kind: "coalesce_restart"; readonly mergedInput: NativeItem[] },
  unknown
> {
  return Effect.gen(function* () {
    const mergedInput = [...(options.ctx.machine.coalescingInput ?? [])];
    let cancelUsage: TokenUsage | undefined;
    if (options.responseId !== undefined && options.cancelRemote) {
      cancelUsage = yield* tryPromiseEffect(() =>
        options.cancelRemote!(options.responseId!),
      ).pipe(
        Effect.map((cancelled) =>
          normalizeTokenUsage(cancelled.usage, options.provider),
        ),
        Effect.orElseSucceed(() => undefined),
      );
    }
    const current = yield* tryPromiseEffect(() =>
      options.store.getMetadata(options.sessionId),
    );
    if (current.activeTurnId === options.turnId) {
      yield* tryPromiseEffect(() =>
        options.store.recordTurnOutput(options.sessionId, options.turnId, {
          ...(options.responseId === undefined
            ? {}
            : { responseId: options.responseId }),
          status: "cancelled",
          items: [],
          response: { localStop: true, coalesced: true },
          interactionIndex: options.interactionIndex,
          ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
        }),
      );
    }
    return { kind: "coalesce_restart", mergedInput };
  });
}

export function cancelRemoteStepForPreemptEffect(options: {
  readonly cancelRemote?: (responseId: string) => Promise<JsonObject>;
  readonly interactionIndex: number;
  readonly onEventIndex: (eventIndex: number) => void;
  readonly provider: BackendProvider;
  readonly responseId: string | undefined;
  readonly sessionId: string;
  readonly store: TurnRunStore;
  readonly turnId: string;
}): Effect.Effect<void> {
  if (!options.responseId || !options.cancelRemote) return Effect.void;
  return tryPromiseEffect(() => options.cancelRemote!(options.responseId!)).pipe(
    Effect.flatMap((cancelled) => {
      const cancelUsage = normalizeTokenUsage(
        cancelled.usage,
        options.provider,
      );
      return cancelUsage === undefined
        ? Effect.void
        : tryPromiseEffect(() =>
            options.store.checkpointTurn(options.sessionId, options.turnId, {
              responseId: options.responseId!,
              status: "in_progress",
              interactionIndex: options.interactionIndex,
              usage: cancelUsage,
            }),
          ).pipe(
            Effect.tap((meta) =>
              Effect.sync(() => options.onEventIndex(meta.lastEventIndex)),
            ),
            Effect.asVoid,
          );
    }),
    Effect.ignore,
  );
}

export interface ResolvedBackendStartContext {
  readonly effectiveToolHost: LocalToolHost | undefined;
  readonly localToolDefinitions: readonly ToolSchemaDefinition[];
  readonly maxToolRounds: number;
  readonly parentTurnId: string | null;
  readonly sessionId: string;
  readonly turns: ResolvedTurn[];
}

export function resolveBackendStartContext(
  options: BackendStartOptions,
  defaultToolHost: LocalToolHost | undefined,
  settings: {
    readonly localToolDefinitions?: readonly ToolSchemaDefinition[];
    readonly maxToolRounds?: number;
  },
  defaultMaxToolRounds = 24,
): ResolvedBackendStartContext {
  const effectiveToolHost =
    options.toolHost === null
      ? undefined
      : options.toolHost !== undefined
        ? options.toolHost
        : defaultToolHost;
  const turns = resolveTurns(options.session.records);
  return {
    sessionId: options.session.metadata.sessionId,
    turns,
    parentTurnId:
      options.parentTurnId === undefined
        ? latestCompletedTurnIdFromTurns(turns)
        : options.parentTurnId,
    effectiveToolHost,
    maxToolRounds:
      options.maxToolRounds ?? settings.maxToolRounds ?? defaultMaxToolRounds,
    localToolDefinitions:
      options.toolHost === null
        ? []
        : options.toolHost !== undefined
          ? (effectiveToolHost?.definitions ?? [])
          : (settings.localToolDefinitions ?? effectiveToolHost?.definitions ?? []),
  };
}

export function createAttachedTurnMachine(
  session: RunSession,
  countVisibleChars: (items: readonly NativeItem[]) => number,
): TurnStateMachine {
  const inflight = session.inflight;
  return new TurnStateMachine({
    phase: "STEP_QUEUED_OR_THINKING",
    turnId: session.metadata.activeTurnId,
    interactionIndex: inflight?.interactionIndex ?? 0,
    ...(session.metadata.responseId === undefined
      ? {}
      : { responseId: session.metadata.responseId }),
    visibleChars: inflight ? countVisibleChars(inflight.reducedItems) : 0,
  });
}

export type CoalescibleAttemptOutcome =
  | { readonly kind: "completed" }
  | {
      readonly kind: "coalesce_restart";
      readonly mergedInput: NativeItem[];
      readonly sourceTurnId: string;
    };

export function runCoalescibleTurnStartLoop(options: {
  readonly ctx: TurnExecutionController;
  readonly initialInput: NativeItem[];
  readonly initialTurnId: string;
  readonly nextTurnId: () => string;
  readonly parentTurnId: string | null;
  readonly runAttempt: (
    candidateTurnId: string,
    input: NativeItem[],
    lineage: TurnLineage,
  ) => Effect.Effect<CoalescibleAttemptOutcome, unknown>;
  readonly startOptions: BackendStartOptions;
}): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    let currentInput = options.initialInput;
    let currentLineage: TurnLineage = {
      parentTurnId: options.parentTurnId,
      ...(options.startOptions.fork === undefined
        ? {}
        : { fork: options.startOptions.fork }),
    };
    let preallocatedTurnId: string | undefined = options.initialTurnId;

    while (true) {
      if (
        options.ctx.phase() === "CANCELLING_TURN" &&
        options.ctx.machine.coalescingInput === undefined
      ) {
        options.ctx.resolveAbortedTurn("cancelled");
        return;
      }

      const candidateTurnId = preallocatedTurnId ?? options.nextTurnId();
      preallocatedTurnId = undefined;
      options.ctx.machine.turnStarted(candidateTurnId, 0);

      const outcome = yield* options.runAttempt(
        candidateTurnId,
        currentInput,
        currentLineage,
      );
      if (outcome.kind === "coalesce_restart") {
        currentInput = outcome.mergedInput;
        currentLineage = {
          parentTurnId: options.parentTurnId,
          fork: { kind: "coalesce", sourceTurnId: outcome.sourceTurnId },
        };
        preallocatedTurnId = options.nextTurnId();
        yield* options.ctx.resolveCoalescedRestart(
          preallocatedTurnId,
          outcome.mergedInput,
          0,
        );
        continue;
      }
      return;
    }
  });
}
