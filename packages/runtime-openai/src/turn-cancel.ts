import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  buildCancellationRaceTerminalEvent,
  coerceCancelledIfNonTerminal,
  isTurnOwnershipLostError,
  normalizeTokenUsage,
  RunInterruptedError,
  type JsonObject,
  type LocalToolHost,
  type NativeItem,
  type NormalizedEvent,
  type RunSession,
  type TerminalNormalizedEvent,
  type TerminalStatus,
  type TurnExecutionController,
  type TurnRunStore,
} from "@mas-chat/protocol";

import { ForegroundResponseNotCancellableError } from "./errors.js";
import {
  advanceOpenAIInteraction,
  restoreActiveTurn,
  type ActiveOpenAIRun,
} from "./local-tool-runner.js";
import {
  acceptCancellation,
  extractFunctionCalls,
  partialItemsFromProjection,
  serializeOpenAIState,
} from "./reducer.js";
import type { ResponsesTransport } from "./transport.js";

/**
 * Materializes `reducedItems` and `providerState` into `inflight.json` only when
 * non-flushing streaming deltas left the in-memory `ResponseProjection` ahead of storage,
 * keeping per-delta checkpoints `O(1)` while guaranteeing lossless `attach` recovery.
 */
export async function flushDirtyOpenAISnapshot(
  store: TurnRunStore,
  run: ActiveOpenAIRun,
): Promise<void> {
  if (!run.snapshotDirty) return;
  run.snapshotDirty = false;
  const stepUsage = normalizeTokenUsage(run.projection.usage, "openai");
  try {
    const metadata = await store.checkpointTurn(run.sessionId, run.turnId, {
      ...(run.projection.responseId === undefined
        ? {}
        : { responseId: run.projection.responseId }),
      status: run.projection.status,
      interactionIndex: run.interactionIndex,
      reducedItems:
        run.terminal?.items ?? partialItemsFromProjection(run.projection),
      providerState: serializeOpenAIState(run.projection, run.terminal),
      ...(stepUsage === undefined ? {} : { usage: stepUsage }),
      ...(run.projection.lastSequenceNumber >= 0
        ? { sequenceNumber: run.projection.lastSequenceNumber }
        : {}),
      flush: true,
    });
    run.eventIndex = metadata.lastEventIndex;
  } catch (error) {
    if (!isTurnOwnershipLostError(error)) throw error;
  }
}

export interface OpenAITurnCancelDeps {
  readonly defaultToolHost: LocalToolHost | undefined;
  readonly maxToolRounds: number;
  readonly store: TurnRunStore;
  readonly transport: ResponsesTransport;
}

export async function cancelOrphanedOpenAIRun(
  session: RunSession,
  deps: OpenAITurnCancelDeps,
): Promise<NormalizedEvent> {
  const { metadata } = session;
  const { sessionId } = metadata;
  if (metadata.activeTurnId === undefined || !session.inflight) {
    throw new Error(`Session ${sessionId} has no cancellable response`);
  }

  const run = restoreActiveTurn(
    session,
    deps.defaultToolHost,
    deps.maxToolRounds,
    undefined,
  );
  const pendingCalls =
    run.terminal?.status === "completed"
      ? extractFunctionCalls(run.terminal.items)
      : [];
  const betweenResponses =
    metadata.responseId === undefined || pendingCalls.length > 0;

  if (!betweenResponses && !run.background) {
    throw new ForegroundResponseNotCancellableError(sessionId);
  }

  if (betweenResponses) {
    if (metadata.responseId === undefined && run.interactionIndex === 0) {
      throw new Error(`Session ${sessionId} has no cancellable response`);
    }
    const persisted = await deps.store.recordTurnOutput(
      sessionId,
      metadata.activeTurnId,
      {
        ...(metadata.responseId === undefined
          ? {}
          : { responseId: metadata.responseId }),
        status: "cancelled",
        items: [
          ...run.prefix,
          ...(run.terminal?.items ?? []),
          ...run.toolResults.values(),
        ],
        response: { localStop: true },
        interactionIndex: run.interactionIndex,
      },
    );
    return {
      kind: "terminal",
      sourceType: "local.abort",
      ...(metadata.responseId === undefined
        ? {}
        : { responseId: metadata.responseId }),
      eventIndex: persisted.lastEventIndex,
      status: "cancelled",
    };
  }

  const targetResponseId = metadata.responseId!;
  const response = await deps.transport.cancel(targetResponseId);
  const current = await deps.store.getMetadata(sessionId);
  if (current.activeTurnId !== metadata.activeTurnId) {
    return buildCancellationRaceTerminalEvent({
      metadata: current,
      sourceType: "response.cancel.race",
    });
  }
  if ((current.interactionIndex ?? 0) !== run.interactionIndex) {
    throw new RunInterruptedError({
      name: "OpenAIRunError",
      category: "concurrency",
      message:
        "OpenAI advanced to another interaction during cancellation; retry cancellation of the current response",
    });
  }

  const terminal = acceptCancellation(response, targetResponseId);
  const cancellationCalls =
    terminal.status === "completed"
      ? extractFunctionCalls(terminal.items)
      : [];
  const finalStatus: TerminalStatus =
    cancellationCalls.length > 0 ? "cancelled" : terminal.status;

  const cancelUsage = normalizeTokenUsage(response.usage, "openai");
  const persisted = await deps.store.recordTurnOutput(
    sessionId,
    metadata.activeTurnId,
    {
      responseId: targetResponseId,
      status: finalStatus,
      items: [...run.prefix, ...terminal.items],
      response,
      interactionIndex: run.interactionIndex,
      ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
    },
  );

  return {
    kind: "terminal",
    sourceType: "response.cancel",
    responseId: targetResponseId,
    eventIndex: persisted.lastEventIndex,
    ...(metadata.lastSequenceNumber >= 0
      ? { sequenceNumber: metadata.lastSequenceNumber }
      : {}),
    status: finalStatus,
  };
}

export async function finalizeCoalescedOpenAIAttempt(
  run: ActiveOpenAIRun,
  ctx: TurnExecutionController,
  deps: Pick<OpenAITurnCancelDeps, "store" | "transport">,
): Promise<{
  readonly kind: "coalesce_restart";
  readonly mergedInput: NativeItem[];
}> {
  const mergedInput = [...(ctx.machine.coalescingInput ?? [])];
  let cancelUsage;
  const responseId = run.projection.responseId;
  if (responseId !== undefined && run.background) {
    try {
      const cancelled = await deps.transport.cancel(responseId);
      cancelUsage = normalizeTokenUsage(cancelled.usage, "openai");
    } catch {
      // Best-effort remote cancel before superseding with coalesced turn.
    }
  }
  const current = await deps.store.getMetadata(run.sessionId);
  if (current.activeTurnId === run.turnId) {
    await deps.store.recordTurnOutput(run.sessionId, run.turnId, {
      ...(responseId === undefined ? {} : { responseId }),
      status: "cancelled",
      items: [],
      response: { localStop: true, coalesced: true },
      interactionIndex: run.interactionIndex,
      ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
    });
  }
  return { kind: "coalesce_restart", mergedInput };
}

export async function finalizeAbortedOpenAITurn(
  run: ActiveOpenAIRun,
  ctx: TurnExecutionController,
  deps: Pick<OpenAITurnCancelDeps, "store" | "transport">,
): Promise<void> {
  const current = await deps.store.getMetadata(run.sessionId);
  if (current.activeTurnId !== run.turnId) {
    ctx.resolveAbortedTurn(coerceCancelledIfNonTerminal(current.status));
    return;
  }

  const responseId = run.projection.responseId ?? current.responseId;
  const pendingCalls =
    run.terminal?.status === "completed"
      ? extractFunctionCalls(run.terminal.items)
      : [];
  const canRemoteCancel =
    responseId !== undefined &&
    run.background &&
    pendingCalls.length === 0 &&
    run.terminal === undefined;

  if (canRemoteCancel) {
    try {
      const response = await deps.transport.cancel(responseId);
      const terminal = acceptCancellation(response, responseId);
      const cancellationCalls =
        terminal.status === "completed"
          ? extractFunctionCalls(terminal.items)
          : [];
      const finalStatus: TerminalStatus =
        cancellationCalls.length > 0 ? "cancelled" : terminal.status;
      const cancelUsage = normalizeTokenUsage(response.usage, "openai");
      const persisted = await deps.store.recordTurnOutput(
        run.sessionId,
        run.turnId,
        {
          responseId,
          status: finalStatus,
          items: [...run.prefix, ...terminal.items],
          response,
          interactionIndex: run.interactionIndex,
          ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
        },
      );
      const terminalEvent: TerminalNormalizedEvent = {
        kind: "terminal",
        sourceType: "response.cancel",
        responseId,
        eventIndex: persisted.lastEventIndex,
        ...(run.projection.lastSequenceNumber >= 0
          ? { sequenceNumber: run.projection.lastSequenceNumber }
          : {}),
        status: finalStatus,
      };
      ctx.channel.emitBuffered(terminalEvent);
      ctx.resolveAbortedTurn(finalStatus, terminalEvent);
      return;
    } catch {
      // Fall through to local stop seal if remote cancel fails.
    }
  }

  const partialItems = [
    ...run.prefix,
    ...(run.terminal?.items ?? partialItemsFromProjection(run.projection)),
    ...run.toolResults.values(),
  ];
  const persisted = await deps.store.recordTurnOutput(
    run.sessionId,
    run.turnId,
    {
      ...(responseId === undefined ? {} : { responseId }),
      status: "cancelled",
      items: partialItems,
      response: { localStop: true },
      interactionIndex: run.interactionIndex,
    },
  );
  const terminalEvent: TerminalNormalizedEvent = {
    kind: "terminal",
    sourceType: "local.abort",
    ...(responseId === undefined ? {} : { responseId }),
    eventIndex: persisted.lastEventIndex,
    status: "cancelled",
  };
  ctx.channel.emitBuffered(terminalEvent);
  ctx.resolveAbortedTurn("cancelled", terminalEvent);
}

export async function abortOpenAIBetweenInteractions(
  run: ActiveOpenAIRun,
  ctx: TurnExecutionController,
  store: TurnRunStore,
): Promise<void> {
  const current = await store.getMetadata(run.sessionId);
  if (current.activeTurnId === run.turnId) {
    const persisted = await store.recordTurnOutput(run.sessionId, run.turnId, {
      ...(run.projection.responseId === undefined
        ? {}
        : { responseId: run.projection.responseId }),
      status: "cancelled",
      items: [
        ...run.prefix,
        ...(run.terminal?.items ?? []),
        ...run.toolResults.values(),
      ],
      response: { localStop: true },
      interactionIndex: run.interactionIndex,
    });
    ctx.machine.markTerminal("cancelled");
    await ctx.channel.emit({
      kind: "terminal",
      sourceType: "local.abort",
      ...(run.projection.responseId === undefined
        ? {}
        : { responseId: run.projection.responseId }),
      eventIndex: persisted.lastEventIndex,
      status: "cancelled",
    });
  }
}

export async function preemptOpenAIStreamStep(
  run: ActiveOpenAIRun,
  ctx: TurnExecutionController,
  deps: {
    readonly openContinuation: (
      request: ResponseCreateParamsStreaming,
    ) => Promise<AsyncIterable<JsonObject>>;
    readonly store: TurnRunStore;
    readonly transport: ResponsesTransport;
  },
): Promise<"terminated" | AsyncIterable<JsonObject>> {
  const responseId = run.projection.responseId;
  if (responseId !== undefined && run.background) {
    try {
      const cancelled = await deps.transport.cancel(responseId);
      const cancelUsage = normalizeTokenUsage(cancelled.usage, "openai");
      if (cancelUsage !== undefined) {
        const meta = await deps.store.checkpointTurn(
          run.sessionId,
          run.turnId,
          {
            responseId,
            status: "in_progress",
            interactionIndex: run.interactionIndex,
            usage: cancelUsage,
          },
        );
        run.eventIndex = meta.lastEventIndex;
      }
    } catch {
      // Best-effort remote step cancel; prefix from 0..k-1 remains clean.
    }
  }

  return advanceOpenAIInteraction(
    run,
    [],
    ctx,
    {
      store: deps.store,
      openContinuation: deps.openContinuation,
    },
    { preempted: true },
  );
}
