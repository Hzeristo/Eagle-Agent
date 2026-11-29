import { Effect } from "effect";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  buildCancellationRaceTerminalEvent,
  cancelRemoteStepForPreemptEffect,
  coerceCancelledIfNonTerminal,
  isTurnOwnershipLostError,
  normalizeTokenUsage,
  RunInterruptedError,
  tryPromiseEffect,
  trySyncEffect,
  type JsonObject,
  type LocalToolHost,
  type NormalizedEvent,
  type RunSession,
  type TerminalNormalizedEvent,
  type TerminalStatus,
  type TurnExecutionController,
  type TurnRunStore,
} from "@mas-chat/protocol";

import { ForegroundResponseNotCancellableError } from "./errors.js";
import {
  advanceOpenAIInteractionEffect,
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

export function flushDirtyOpenAISnapshotEffect(
  store: TurnRunStore,
  run: ActiveOpenAIRun,
): Effect.Effect<void, unknown> {
  if (!run.snapshotDirty) return Effect.void;
  run.snapshotDirty = false;
  const stepUsage = normalizeTokenUsage(run.projection.usage, "openai");
  return tryPromiseEffect(() =>
    store.checkpointTurn(run.sessionId, run.turnId, {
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
    }),
  ).pipe(
    Effect.tap((meta) =>
      Effect.sync(() => {
        run.eventIndex = meta.lastEventIndex;
      }),
    ),
    Effect.asVoid,
    Effect.catchIf(isTurnOwnershipLostError, () => Effect.void),
  );
}

export interface OpenAITurnCancelDeps {
  readonly defaultToolHost: LocalToolHost | undefined;
  readonly maxToolRounds: number;
  readonly store: TurnRunStore;
  readonly transport: ResponsesTransport;
}

export function cancelOrphanedOpenAIRunEffect(
  session: RunSession,
  deps: OpenAITurnCancelDeps,
): Effect.Effect<NormalizedEvent, unknown> {
  return Effect.gen(function* () {
    const { metadata } = session;
    const { sessionId } = metadata;
    if (metadata.activeTurnId === undefined || !session.inflight) {
      return yield* Effect.fail(
        new Error(`Session ${sessionId} has no cancellable response`),
      );
    }

    const run = yield* trySyncEffect(() =>
      restoreActiveTurn(session, deps.defaultToolHost, deps.maxToolRounds, undefined),
    );
    const pendingCalls =
      run.terminal?.status === "completed"
        ? extractFunctionCalls(run.terminal.items)
        : [];
    const betweenResponses =
      metadata.responseId === undefined || pendingCalls.length > 0;

    if (!betweenResponses && !run.background) {
      return yield* Effect.fail(
        new ForegroundResponseNotCancellableError(sessionId),
      );
    }

    if (betweenResponses) {
      if (metadata.responseId === undefined && run.interactionIndex === 0) {
        return yield* Effect.fail(
          new Error(`Session ${sessionId} has no cancellable response`),
        );
      }
      const persisted = yield* tryPromiseEffect(() =>
        deps.store.recordTurnOutput(sessionId, metadata.activeTurnId!, {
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
        }),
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
    const response = yield* tryPromiseEffect(() =>
      deps.transport.cancel(targetResponseId),
    );
    const current = yield* tryPromiseEffect(() =>
      deps.store.getMetadata(sessionId),
    );
    if (current.activeTurnId !== metadata.activeTurnId) {
      return buildCancellationRaceTerminalEvent({
        metadata: current,
        sourceType: "response.cancel.race",
      });
    }
    if ((current.interactionIndex ?? 0) !== run.interactionIndex) {
      return yield* Effect.fail(
        new RunInterruptedError({
          name: "OpenAIRunError",
          category: "concurrency",
          message:
            "OpenAI advanced to another interaction during cancellation; retry cancellation of the current response",
        }),
      );
    }

    const terminal = yield* trySyncEffect(() =>
      acceptCancellation(response, targetResponseId),
    );
    const finalStatus: TerminalStatus =
      terminal.status === "completed" &&
      extractFunctionCalls(terminal.items).length > 0
        ? "cancelled"
        : terminal.status;

    const cancelUsage = normalizeTokenUsage(response.usage, "openai");
    const persisted = yield* tryPromiseEffect(() =>
      deps.store.recordTurnOutput(sessionId, metadata.activeTurnId!, {
        responseId: targetResponseId,
        status: finalStatus,
        items: [...run.prefix, ...terminal.items],
        response,
        interactionIndex: run.interactionIndex,
        ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
      }),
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
  });
}

export function finalizeAbortedOpenAITurnEffect(
  run: ActiveOpenAIRun,
  ctx: TurnExecutionController,
  deps: Pick<OpenAITurnCancelDeps, "store" | "transport">,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const current = yield* tryPromiseEffect(() =>
      deps.store.getMetadata(run.sessionId),
    );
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
      const settledRemote = yield* Effect.gen(function* () {
        const response = yield* tryPromiseEffect(() =>
          deps.transport.cancel(responseId),
        );
        const terminal = yield* trySyncEffect(() =>
          acceptCancellation(response, responseId),
        );
        const finalStatus: TerminalStatus =
          terminal.status === "completed" &&
          extractFunctionCalls(terminal.items).length > 0
            ? "cancelled"
            : terminal.status;
        const cancelUsage = normalizeTokenUsage(response.usage, "openai");
        const persisted = yield* tryPromiseEffect(() =>
          deps.store.recordTurnOutput(run.sessionId, run.turnId, {
            responseId,
            status: finalStatus,
            items: [...run.prefix, ...terminal.items],
            response,
            interactionIndex: run.interactionIndex,
            ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
          }),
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
        return true;
      }).pipe(Effect.orElseSucceed(() => false));
      if (settledRemote) return;
    }

    const persisted = yield* tryPromiseEffect(() =>
      deps.store.recordTurnOutput(run.sessionId, run.turnId, {
        ...(responseId === undefined ? {} : { responseId }),
        status: "cancelled",
        items: [
          ...run.prefix,
          ...(run.terminal?.items ?? partialItemsFromProjection(run.projection)),
          ...run.toolResults.values(),
        ],
        response: { localStop: true },
        interactionIndex: run.interactionIndex,
      }),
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
  });
}

export function abortOpenAIBetweenInteractionsEffect(
  run: ActiveOpenAIRun,
  ctx: TurnExecutionController,
  store: TurnRunStore,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const current = yield* tryPromiseEffect(() =>
      store.getMetadata(run.sessionId),
    );
    if (current.activeTurnId !== run.turnId) return;
    const persisted = yield* tryPromiseEffect(() =>
      store.recordTurnOutput(run.sessionId, run.turnId, {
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
      }),
    );
    ctx.machine.markTerminal("cancelled");
    yield* ctx.channel.emit({
      kind: "terminal",
      sourceType: "local.abort",
      ...(run.projection.responseId === undefined
        ? {}
        : { responseId: run.projection.responseId }),
      eventIndex: persisted.lastEventIndex,
      status: "cancelled",
    });
  });
}

export function preemptOpenAIStreamStepEffect(
  run: ActiveOpenAIRun,
  ctx: TurnExecutionController,
  deps: {
    readonly openContinuation: (
      request: ResponseCreateParamsStreaming,
    ) => Effect.Effect<AsyncIterable<JsonObject>, unknown>;
    readonly store: TurnRunStore;
    readonly transport: ResponsesTransport;
  },
): Effect.Effect<"terminated" | AsyncIterable<JsonObject>, unknown> {
  return Effect.gen(function* () {
    yield* cancelRemoteStepForPreemptEffect({
      sessionId: run.sessionId,
      turnId: run.turnId,
      interactionIndex: run.interactionIndex,
      provider: "openai",
      responseId: run.projection.responseId,
      store: deps.store,
      ...(run.background
        ? { cancelRemote: (id) => deps.transport.cancel(id) }
        : {}),
      onEventIndex: (idx) => {
        run.eventIndex = idx;
      },
    });
    return yield* advanceOpenAIInteractionEffect(
      run,
      [],
      ctx,
      { store: deps.store, openContinuation: deps.openContinuation },
      { preempted: true },
    );
  });
}
