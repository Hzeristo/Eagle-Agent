import { exhaustiveTuple } from "./domain-errors.js";
import type { TurnExecutionController } from "./turn-execution.js";
import type {
  NormalizedEvent,
  SessionMetadata,
  TerminalNormalizedEvent,
  TerminalStatus,
  TurnRunStore,
} from "./types.js";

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

/**
 * Safely narrows any persisted or provider status string to a canonical `TerminalStatus`,
 * defaulting non-terminal states (`queued`, `in_progress`, `requires_action`, `idle`) to `"cancelled"`.
 */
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

/**
 * Provider-neutral local stop sealer: commits a `"cancelled"` turn record via `store.stopTurn`
 * (gracefully handling concurrent ownership transitions) and emits/settles `TurnExecutionController`
 * without bare `as TerminalStatus` casts.
 */
export async function settleLocalStopTurn(
  options: SettleLocalStopOptions,
): Promise<{
  readonly event: TerminalNormalizedEvent;
  readonly metadata: SessionMetadata | undefined;
  readonly status: TerminalStatus;
}> {
  const { activeTurnId, ctx, fallbackMetadata, responseId, sessionId, store } =
    options;
  let metadata: SessionMetadata | undefined = fallbackMetadata;

  if (activeTurnId !== undefined) {
    try {
      metadata = await store.stopTurn(sessionId, activeTurnId);
    } catch (error) {
      if (!isOwnershipLost(error)) throw error;
      metadata = await store.getMetadata(sessionId);
    }
  } else if (metadata === undefined) {
    metadata = await store.getMetadata(sessionId);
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

/**
 * Ensures a remote cancellation/retrieve outcome actually reached a `TerminalStatus`:
 * if the remote payload paused in a non-terminal state (e.g. Gemini `requires_action` or
 * `in_progress`), immediately seals the local turn as `"cancelled"` via `store.stopTurn` (`P0-2`).
 */
export async function ensureTerminalOrStopTurn(
  options: EnsureTerminalOrStopOptions,
): Promise<{
  readonly event: TerminalNormalizedEvent;
  readonly sealedViaStopTurn: boolean;
  readonly status: TerminalStatus;
}> {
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

  const settled = await settleLocalStopTurn({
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
