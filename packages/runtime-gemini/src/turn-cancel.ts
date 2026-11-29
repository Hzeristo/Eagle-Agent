import { Effect } from "effect";
import {
  buildCancellationRaceTerminalEvent,
  coerceCancelledIfNonTerminal,
  ensureTerminalOrStopTurn,
  isTurnOwnershipLostError,
  RunInterruptedError,
  settleLocalStopTurn,
  tryPromiseEffect,
  trySyncEffect,
  type JsonObject,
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

export type AcceptGeminiEventEffectFn = (
  run: ActiveGeminiRun,
  event: JsonObject,
  ctx: TurnExecutionController | undefined,
) => Effect.Effect<
  { continueWithSteer: boolean; events: NormalizedEvent[] },
  unknown
>;

export function flushDirtySnapshotEffect(
  store: TurnRunStore,
  run: ActiveGeminiRun,
): Effect.Effect<void, unknown> {
  if (!run.snapshotDirty) return Effect.void;
  run.snapshotDirty = false;
  return tryPromiseEffect(() =>
    store.checkpointTurn(run.sessionId, run.turnId, {
      status: run.assembler.status,
      interactionIndex: run.interactionIndex,
      ...(run.assembler.responseId
        ? { responseId: run.assembler.responseId }
        : {}),
      ...(run.cursor ? { providerEventId: run.cursor } : {}),
      ...(run.assembler.diagnostic ? { diagnostic: run.assembler.diagnostic } : {}),
      ...(run.assembler.usage ? { usage: run.assembler.usage } : {}),
      reducedItems: run.assembler.output(),
      providerState: run.assembler.toCheckpoint(),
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

export function commitGeminiTurnEffect(
  store: TurnRunStore,
  run: ActiveGeminiRun,
): Effect.Effect<void, unknown> {
  run.snapshotDirty = false;
  return tryPromiseEffect(() =>
    store.recordTurnOutput(run.sessionId, run.turnId, {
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
    }),
  ).pipe(Effect.asVoid);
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

function fetchCancelledOrTerminalSnapshotEffect(
  transport: GeminiTransport,
  responseId: string,
): Effect.Effect<JsonObject, unknown> {
  return tryPromiseEffect(() => transport.cancel(responseId)).pipe(
    Effect.catch((error) =>
      tryPromiseEffect(() => transport.retrieve(responseId)).pipe(
        Effect.flatMap((response) =>
          response.status === "queued" || response.status === "in_progress"
            ? Effect.fail(error)
            : Effect.succeed(response),
        ),
      ),
    ),
  );
}

export function cancelOrphanedGeminiTurnEffect(options: {
  acceptEvent: AcceptGeminiEventEffectFn;
  restoreRun: (session: RunSession) => ActiveGeminiRun;
  session: RunSession;
  store: TurnRunStore;
  transport: GeminiTransport;
}): Effect.Effect<NormalizedEvent, unknown> {
  return Effect.gen(function* () {
    const { acceptEvent, restoreRun, session, store, transport } = options;
    const { sessionId, activeTurnId, responseId } = session.metadata;
    if (
      !responseId ||
      (session.inflight && !session.inflight.configuration.background)
    ) {
      const settled = yield* settleLocalStopTurn({
        store,
        sessionId,
        activeTurnId,
        fallbackMetadata: session.metadata,
        ...(responseId === undefined ? {} : { responseId }),
        sourceType: "local.abort",
      });
      return settled.event;
    }

    const run = yield* trySyncEffect(() => restoreRun(session));

    return yield* Effect.gen(function* () {
      const response = yield* fetchCancelledOrTerminalSnapshotEffect(
        transport,
        responseId,
      );
      yield* acceptEvent(
        run,
        { event_type: "interaction.completed", interaction: response },
        undefined,
      );
      const ensured = yield* ensureTerminalOrStopTurn({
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
      return ensured.event as NormalizedEvent;
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const current = yield* tryPromiseEffect(() =>
            store.getMetadata(sessionId),
          );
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
            return yield* Effect.fail(
              new RunInterruptedError({
                name: "GeminiRunError",
                category: "concurrency",
                stage: "stream",
                message:
                  "Gemini advanced to another interaction during cancellation; retry cancellation of the current task",
              }),
            );
          }
          return yield* Effect.fail(
            new RunInterruptedError(geminiFailure(error, "stream")),
          );
        }),
      ),
    );
  });
}

export function finalizeAbortedGeminiTurnEffect(options: {
  acceptEvent: AcceptGeminiEventEffectFn;
  ctx: TurnExecutionController;
  run: ActiveGeminiRun;
  store: TurnRunStore;
  transport: GeminiTransport;
}): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const { acceptEvent, ctx, run, store, transport } = options;
    const current = yield* tryPromiseEffect(() =>
      store.getMetadata(run.sessionId),
    );
    if (current.activeTurnId !== run.turnId) {
      ctx.resolveAbortedTurn(coerceCancelledIfNonTerminal(current.status));
      return;
    }

    const responseId = run.assembler.responseId ?? current.responseId;
    if (responseId && !run.assembler.requiresAction) {
      const settledRemote = yield* Effect.gen(function* () {
        const response = yield* fetchCancelledOrTerminalSnapshotEffect(
          transport,
          responseId,
        );
        yield* acceptEvent(
          run,
          { event_type: "interaction.completed", interaction: response },
          undefined,
        );
        yield* ensureTerminalOrStopTurn({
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
        return true;
      }).pipe(Effect.orElseSucceed(() => false));
      if (settledRemote) return;
    }

    yield* flushDirtySnapshotEffect(store, run);
    yield* settleLocalStopTurn({
      store,
      sessionId: run.sessionId,
      activeTurnId: run.turnId,
      ...(responseId === undefined ? {} : { responseId }),
      sourceType: "local.abort",
      ctx,
    });
  });
}

export function handleGeminiRunFailureEffect(options: {
  ctx: TurnExecutionController;
  error: unknown;
  run: ActiveGeminiRun;
  stage: GeminiFailureStage;
  store: TurnRunStore;
}): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const { ctx, error, run, stage, store } = options;
    const current = yield* tryPromiseEffect(() =>
      store.getMetadata(run.sessionId),
    );
    if (current.activeTurnId !== run.turnId) {
      run.snapshotDirty = false;
      ctx.settleRemainingWaiters(coerceCancelledIfNonTerminal(current.status));
      return;
    }
    yield* flushDirtySnapshotEffect(store, run);
    const diagnostic = geminiFailure(error, stage);
    if (run.assembler.responseId) {
      ctx.settleRemainingWaiters("failed");
      return yield* Effect.fail(
        new RunInterruptedError({
          ...diagnostic,
          message: `${diagnostic.message}; Gemini task remains available for attach or cancel`,
        }),
      );
    }
    if (ctx.callerSignal?.aborted) {
      const stopped = yield* tryPromiseEffect(() =>
        store.stopTurn(run.sessionId, run.turnId),
      );
      ctx.settleRemainingWaiters("cancelled");
      yield* ctx.channel.emit({
        kind: "terminal",
        sourceType: "local.abort",
        eventIndex: stopped.lastEventIndex,
        status: "cancelled",
      });
      return;
    }
    yield* tryPromiseEffect(() =>
      store.failTurnIfActive(run.sessionId, run.turnId, diagnostic),
    );
    ctx.settleRemainingWaiters("failed");
    return yield* Effect.fail(new GeminiRunError(diagnostic));
  });
}
