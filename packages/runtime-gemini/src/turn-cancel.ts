import {
  buildCancellationRaceTerminalEvent,
  coerceCancelledIfNonTerminal,
  ensureTerminalOrStopTurn,
  isTurnOwnershipLostError,
  normalizeTokenUsage,
  RunInterruptedError,
  settleLocalStopTurn,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type RunSession,
  type TerminalNormalizedEvent,
  type TurnExecutionController,
  type TurnRunStore,
} from "@mas-chat/protocol";
import {
  geminiFailure,
  GeminiRunError,
  type GeminiFailureStage,
} from "./errors.js";
import type { ActiveGeminiRun } from "./local-tool-runner.js";
import type { GeminiTransport } from "./transport.js";

export type AcceptGeminiEventFn = (
  run: ActiveGeminiRun,
  event: JsonObject,
  ctx: TurnExecutionController | undefined,
) => Promise<{ continueWithSteer: boolean; events: NormalizedEvent[] }>;

/**
 * Materializes `reducedItems` and `providerState` into `inflight.json` only when
 * non-flushing streaming deltas left the in-memory `GeminiAssembler` ahead of storage.
 */
export async function flushDirtySnapshot(
  store: TurnRunStore,
  run: ActiveGeminiRun,
): Promise<void> {
  if (!run.snapshotDirty) return;
  run.snapshotDirty = false;
  try {
    const metadata = await store.checkpointTurn(run.sessionId, run.turnId, {
      status: run.assembler.status,
      interactionIndex: run.interactionIndex,
      ...(run.assembler.responseId
        ? { responseId: run.assembler.responseId }
        : {}),
      ...(run.cursor ? { providerEventId: run.cursor } : {}),
      ...(run.assembler.diagnostic
        ? { diagnostic: run.assembler.diagnostic }
        : {}),
      ...(run.assembler.usage ? { usage: run.assembler.usage } : {}),
      reducedItems: run.assembler.output(),
      providerState: run.assembler.toCheckpoint(),
      flush: true,
    });
    run.eventIndex = metadata.lastEventIndex;
  } catch (error) {
    if (!isTurnOwnershipLostError(error)) throw error;
  }
}

export async function commitGeminiTurn(
  store: TurnRunStore,
  run: ActiveGeminiRun,
): Promise<void> {
  run.snapshotDirty = false;
  await store.recordTurnOutput(run.sessionId, run.turnId, {
    ...(run.assembler.responseId
      ? { responseId: run.assembler.responseId }
      : {}),
    status: coerceCancelledIfNonTerminal(run.assembler.status),
    items: [
      ...run.prefix,
      ...run.assembler.output(),
      ...run.toolResults.values(),
    ],
    ...(run.assembler.response ? { response: run.assembler.response } : {}),
    interactionIndex: run.interactionIndex,
  });
}

export function buildGeminiTerminalEvent(
  run: ActiveGeminiRun,
  sourceType: string,
): TerminalNormalizedEvent {
  return {
    kind: "terminal",
    sourceType,
    ...(run.assembler.responseId
      ? { responseId: run.assembler.responseId }
      : {}),
    eventIndex: run.eventIndex,
    status: coerceCancelledIfNonTerminal(run.assembler.status),
  };
}

async function fetchCancelledOrTerminalSnapshot(
  transport: GeminiTransport,
  responseId: string,
): Promise<JsonObject> {
  try {
    return await transport.cancel(responseId);
  } catch (error) {
    const response = await transport.retrieve(responseId);
    if (response.status === "queued" || response.status === "in_progress") {
      throw error;
    }
    return response;
  }
}

export async function cancelOrphanedGeminiTurn(options: {
  acceptEvent: AcceptGeminiEventFn;
  restoreRun: (session: RunSession) => ActiveGeminiRun;
  session: RunSession;
  store: TurnRunStore;
  transport: GeminiTransport;
}): Promise<NormalizedEvent> {
  const { acceptEvent, restoreRun, session, store, transport } = options;
  const { sessionId, activeTurnId, responseId } = session.metadata;
  if (
    !responseId ||
    (session.inflight && !session.inflight.configuration.background)
  ) {
    const settled = await settleLocalStopTurn({
      store,
      sessionId,
      activeTurnId,
      fallbackMetadata: session.metadata,
      ...(responseId === undefined ? {} : { responseId }),
      sourceType: "local.abort",
    });
    return settled.event;
  }

  const run = restoreRun(session);
  try {
    const response = await fetchCancelledOrTerminalSnapshot(
      transport,
      responseId,
    );
    await acceptEvent(
      run,
      {
        event_type: "interaction.completed",
        interaction: response,
      },
      undefined,
    );
    const ensured = await ensureTerminalOrStopTurn({
      store,
      sessionId,
      turnId: run.turnId,
      candidateStatus: run.assembler.terminal
        ? run.assembler.status
        : undefined,
      responseId: run.assembler.responseId ?? responseId,
      eventIndex: run.eventIndex,
      sourceType: "interaction.cancel",
    });
    return ensured.event;
  } catch (error) {
    const current = await store.getMetadata(sessionId);
    if (current.activeTurnId !== activeTurnId) {
      return buildCancellationRaceTerminalEvent({
        metadata: current,
        ...(run.assembler.responseId === undefined
          ? {}
          : { responseId: run.assembler.responseId }),
        sourceType: "interaction.cancel.race",
      });
    }
    if ((current.interactionIndex ?? 0) !== run.interactionIndex) {
      throw new RunInterruptedError({
        name: "GeminiRunError",
        category: "concurrency",
        stage: "stream",
        message:
          "Gemini advanced to another interaction during cancellation; retry cancellation of the current task",
      });
    }
    throw new RunInterruptedError(geminiFailure(error, "stream"));
  }
}

export async function finalizeCoalescedGeminiAttempt(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  store: TurnRunStore,
  transport: GeminiTransport,
): Promise<{
  readonly kind: "coalesce_restart";
  readonly mergedInput: NativeItem[];
}> {
  run.snapshotDirty = false;
  const mergedInput = [...(ctx.machine.coalescingInput ?? [])];
  let cancelUsage;
  const responseId = run.assembler.responseId;
  if (responseId) {
    try {
      const cancelled = await transport.cancel(responseId);
      cancelUsage = normalizeTokenUsage(cancelled.usage, "gemini");
    } catch {
      // Best-effort remote cancellation before coalesced restart.
    }
  }
  const current = await store.getMetadata(run.sessionId);
  if (current.activeTurnId === run.turnId) {
    await store.recordTurnOutput(run.sessionId, run.turnId, {
      ...(responseId ? { responseId } : {}),
      status: "cancelled",
      items: [],
      response: { localStop: true, coalesced: true },
      interactionIndex: run.interactionIndex,
      ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
    });
  }
  return {
    kind: "coalesce_restart",
    mergedInput,
  };
}

export async function finalizeAbortedGeminiTurn(options: {
  acceptEvent: AcceptGeminiEventFn;
  ctx: TurnExecutionController;
  run: ActiveGeminiRun;
  store: TurnRunStore;
  transport: GeminiTransport;
}): Promise<void> {
  const { acceptEvent, ctx, run, store, transport } = options;
  const current = await store.getMetadata(run.sessionId);
  if (current.activeTurnId !== run.turnId) {
    ctx.resolveAbortedTurn(coerceCancelledIfNonTerminal(current.status));
    return;
  }

  const responseId = run.assembler.responseId ?? current.responseId;
  if (responseId && !run.assembler.requiresAction) {
    try {
      const response = await fetchCancelledOrTerminalSnapshot(
        transport,
        responseId,
      );
      await acceptEvent(
        run,
        {
          event_type: "interaction.completed",
          interaction: response,
        },
        undefined,
      );
      await ensureTerminalOrStopTurn({
        store,
        sessionId: run.sessionId,
        turnId: run.turnId,
        candidateStatus: run.assembler.terminal
          ? run.assembler.status
          : undefined,
        responseId: run.assembler.responseId ?? responseId,
        eventIndex: run.eventIndex,
        sourceType: "interaction.cancel",
        ctx,
      });
      return;
    } catch {
      // Fall back to local stop seal when remote cancellation is unreachable.
    }
  }

  await flushDirtySnapshot(store, run);
  await settleLocalStopTurn({
    store,
    sessionId: run.sessionId,
    activeTurnId: run.turnId,
    ...(responseId === undefined ? {} : { responseId }),
    sourceType: "local.abort",
    ctx,
  });
}

export async function handleGeminiRunFailure(options: {
  ctx: TurnExecutionController;
  error: unknown;
  run: ActiveGeminiRun;
  stage: GeminiFailureStage;
  store: TurnRunStore;
}): Promise<void> {
  const { ctx, error, run, stage, store } = options;
  const current = await store.getMetadata(run.sessionId);
  if (current.activeTurnId !== run.turnId) {
    run.snapshotDirty = false;
    ctx.settleRemainingWaiters(coerceCancelledIfNonTerminal(current.status));
    return;
  }
  await flushDirtySnapshot(store, run);
  const diagnostic = geminiFailure(error, stage);
  if (run.assembler.responseId) {
    ctx.settleRemainingWaiters("failed");
    throw new RunInterruptedError({
      ...diagnostic,
      message: `${diagnostic.message}; Gemini task remains available for attach or cancel`,
    });
  }
  if (ctx.callerSignal?.aborted) {
    const stopped = await store.stopTurn(run.sessionId, run.turnId);
    ctx.settleRemainingWaiters("cancelled");
    await ctx.channel.emit({
      kind: "terminal",
      sourceType: "local.abort",
      eventIndex: stopped.lastEventIndex,
      status: "cancelled",
    });
    return;
  }
  await store.failTurnIfActive(run.sessionId, run.turnId, diagnostic);
  ctx.settleRemainingWaiters("failed");
  throw new GeminiRunError(diagnostic);
}
