import { Effect } from "effect";
import {
  coerceCancelledIfNonTerminal,
  ConsumerDetachedError,
  finalizeCoalescedAttemptEffect,
  forEachStream,
  settleLocalStopTurn,
  tryPromiseEffect,
  trySyncEffect,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type TurnExecutionController,
  type TurnRunStore,
} from "@mas-chat/protocol";
import {
  geminiFailure,
  GeminiProtocolError,
  GeminiProviderError,
  GeminiRunError,
  type GeminiFailureStage,
} from "./errors.js";
import {
  continueGeminiWithSteerOnlyEffect,
  executeGeminiLocalToolStepEffect,
  preemptGeminiStreamStepEffect,
  type ActiveGeminiRun,
  type GeminiStreamOpener,
} from "./local-tool-runner.js";
import type { GeminiTransport } from "./transport.js";
import {
  buildGeminiTerminalEvent,
  commitGeminiTurnEffect,
  finalizeAbortedGeminiTurnEffect,
  flushDirtySnapshotEffect,
  handleGeminiRunFailureEffect,
} from "./turn-cancel.js";

export interface GeminiStreamConsumerDeps {
  readonly idleTimeoutMs: number | undefined;
  readonly store: TurnRunStore;
  readonly transport: GeminiTransport;
}

function shouldBreakForInterrupt(ctx: TurnExecutionController): boolean {
  return (
    ctx.machine.coalescingInput !== undefined ||
    ctx.phase() === "CANCELLING_TURN" ||
    ctx.phase() === "PREEMPTING_STEP"
  );
}

export function acceptGeminiEventEffect(
  run: ActiveGeminiRun,
  event: JsonObject,
  ctx: TurnExecutionController | undefined,
  store: TurnRunStore,
): Effect.Effect<
  { continueWithSteer: boolean; events: NormalizedEvent[] },
  unknown
> {
  return Effect.gen(function* () {
    const { sessionId, turnId, assembler } = run;
    const hadResponseId = assembler.responseId !== undefined;
    const previousStatus = assembler.status;

    const result = yield* trySyncEffect(() =>
      assembler.accept(event, run.eventIndex + 1),
    ).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          run.snapshotDirty = false;
          const metadata = yield* tryPromiseEffect(() =>
            store.checkpointTurn(sessionId, turnId, {
              status: previousStatus,
              interactionIndex: run.interactionIndex,
              ...(assembler.responseId
                ? { responseId: assembler.responseId }
                : {}),
              diagnostic: geminiFailure(error, "stream"),
              reducedItems: assembler.output(),
              providerState: assembler.toCheckpoint(),
              flush: true,
            }),
          );
          run.eventIndex = metadata.lastEventIndex;
        }),
      ),
    );
    if (result.duplicate) return { continueWithSteer: false, events: [] };

    if (ctx && assembler.responseId) {
      ctx.machine.responseIdAssigned(assembler.responseId);
    }
    if (ctx) {
      for (const ev of result.events) {
        if (ev.kind === "assistant_text" && ev.delta && ev.delta.length > 0) {
          ctx.machine.visibleTextDelta(ev.delta.length);
        }
      }
    }

    const continueWithSteer =
      ctx !== undefined &&
      assembler.terminal &&
      assembler.status === "completed" &&
      ctx.machine.pendingSteerCount > 0 &&
      ctx.phase() !== "CANCELLING_TURN";

    return yield* Effect.gen(function* () {
      const providerEventId =
        typeof event.event_id === "string" ? event.event_id : undefined;
      const shouldFlush =
        (!hadResponseId && assembler.responseId !== undefined) ||
        assembler.terminal ||
        assembler.requiresAction;

      const metadata = yield* tryPromiseEffect(() =>
        store.checkpointTurn(sessionId, turnId, {
          status: continueWithSteer ? "in_progress" : assembler.status,
          interactionIndex: run.interactionIndex,
          ...(assembler.responseId ? { responseId: assembler.responseId } : {}),
          ...(providerEventId ? { providerEventId } : {}),
          ...(assembler.diagnostic ? { diagnostic: assembler.diagnostic } : {}),
          ...(assembler.usage ? { usage: assembler.usage } : {}),
          ...(shouldFlush
            ? {
                reducedItems: assembler.output(),
                providerState: assembler.toCheckpoint(),
                flush: true,
              }
            : {}),
        }),
      );
      run.snapshotDirty = !shouldFlush;
      run.eventIndex = metadata.lastEventIndex;
      run.cursor = providerEventId ?? run.cursor;

      if (continueWithSteer) {
        return {
          continueWithSteer: true,
          events: result.events.map(
            (ev): NormalizedEvent =>
              ev.kind === "terminal"
                ? {
                    kind: "lifecycle",
                    sourceType: ev.sourceType,
                    ...(ev.responseId ? { responseId: ev.responseId } : {}),
                    ...(ev.eventIndex === undefined
                      ? {}
                      : { eventIndex: ev.eventIndex }),
                    status: "in_progress",
                  }
                : ev,
          ),
        };
      }

      if (assembler.terminal) yield* commitGeminiTurnEffect(store, run);
      return { continueWithSteer: false, events: result.events };
    }).pipe(
      Effect.mapError((error) => new GeminiRunError(geminiFailure(error, "persist"))),
    );
  });
}

function pollGeminiSnapshotEffect(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: GeminiStreamConsumerDeps,
): Effect.Effect<"ok" | "continue_steer", unknown> {
  return Effect.gen(function* () {
    const response = yield* tryPromiseEffect(() =>
      deps.transport.retrieve(run.assembler.responseId!, ctx.stepSignal()),
    );
    const running =
      response.status === "queued" || response.status === "in_progress";
    if (
      !running ||
      response.status !== run.assembler.status ||
      response.id !== run.assembler.responseId
    ) {
      const accepted = yield* acceptGeminiEventEffect(
        run,
        {
          event_type: running
            ? "interaction.status_update"
            : "interaction.completed",
          interaction: response,
        },
        ctx,
        deps.store,
      );
      for (const ev of accepted.events) yield* ctx.channel.emit(ev);
      if (accepted.continueWithSteer) return "continue_steer";
    }
    return "ok";
  });
}

export function consumeGeminiRunEffect(
  run: ActiveGeminiRun,
  initial: GeminiStreamOpener | undefined,
  ctx: TurnExecutionController,
  deps: GeminiStreamConsumerDeps,
): Effect.Effect<
  | { readonly kind: "completed" }
  | { readonly kind: "coalesce_restart"; readonly mergedInput: NativeItem[] },
  unknown
> {
  return Effect.gen(function* () {
    const { store, transport, idleTimeoutMs } = deps;
    let stage: GeminiFailureStage = initial ? "request" : "stream";
    let open = initial;
    let failures = 0;
    const acceptBound = (
      targetRun: ActiveGeminiRun,
      ev: JsonObject,
      targetCtx: TurnExecutionController | undefined,
    ) => acceptGeminiEventEffect(targetRun, ev, targetCtx, store);

    const finalizeCoalesced = () =>
      Effect.suspend(() => {
        run.snapshotDirty = false;
        return finalizeCoalescedAttemptEffect({
          sessionId: run.sessionId,
          turnId: run.turnId,
          interactionIndex: run.interactionIndex,
          provider: "gemini",
          responseId: run.assembler.responseId,
          ctx,
          store,
          cancelRemote: (id) => transport.cancel(id),
        });
      });

    return yield* Effect.gen(function* () {
      if (run.assembler.terminal) {
        yield* commitGeminiTurnEffect(store, run);
        ctx.machine.markTerminal(
          coerceCancelledIfNonTerminal(run.assembler.status),
        );
        if (run.assembler.diagnostic) {
          yield* ctx.channel.emit({
            kind: "error",
            sourceType: "journal.recovered",
            eventIndex: run.eventIndex,
            ...(run.assembler.responseId
              ? { responseId: run.assembler.responseId }
              : {}),
            error: run.assembler.diagnostic,
          });
        }
        yield* ctx.channel.emit(
          buildGeminiTerminalEvent(run, "journal.recovered"),
        );
        return { kind: "completed" } as const;
      }

      while (true) {
        if (ctx.channel.consumerDetached) {
          return yield* Effect.fail(new ConsumerDetachedError());
        }
        if (ctx.machine.coalescingInput !== undefined) {
          return yield* finalizeCoalesced();
        }
        if (ctx.phase() === "CANCELLING_TURN") {
          yield* finalizeAbortedGeminiTurnEffect({
            run,
            ctx,
            store,
            transport,
            acceptEvent: acceptBound,
          });
          return { kind: "completed" } as const;
        }
        if (ctx.phase() === "PREEMPTING_STEP") {
          const nextOpen = yield* preemptGeminiStreamStepEffect(run, ctx, deps);
          if (nextOpen === "terminated") return { kind: "completed" } as const;
          open = nextOpen;
          stage = "request";
          failures = 0;
          continue;
        }
        if (ctx.callerSignal?.aborted) {
          return yield* Effect.fail(ctx.callerSignal.reason);
        }

        if (run.assembler.requiresAction) {
          stage = "tool";
          const continuation = yield* executeGeminiLocalToolStepEffect(
            run,
            ctx,
            {
              store,
              idleTimeoutMs,
              commitTurn: () => commitGeminiTurnEffect(store, run),
              finalizeAbortedTurn: () =>
                finalizeAbortedGeminiTurnEffect({
                  run,
                  ctx,
                  store,
                  transport,
                  acceptEvent: acceptBound,
                }),
              terminalEvent: (sourceType) =>
                buildGeminiTerminalEvent(run, sourceType),
              openCreate: (request) => () =>
                tryPromiseEffect(() =>
                  transport.create(request, ctx.stepSignal()),
                ),
            },
          );
          if (continuation === "terminated") {
            return { kind: "completed" } as const;
          }
          open = continuation;
          stage = "request";
          failures = 0;
        }

        let completedInStream = false;
        const stepOutcome = yield* Effect.gen(function* () {
          if (open) {
            const opener = open;
            open = undefined;
            const stream = yield* opener();
            stage = "stream";
            yield* forEachStream(
              stream,
              (event) =>
                Effect.gen(function* () {
                  if (ctx.channel.consumerDetached) {
                    return yield* Effect.fail(new ConsumerDetachedError());
                  }
                  if (shouldBreakForInterrupt(ctx)) return "stop" as const;
                  if (ctx.callerSignal?.aborted) {
                    return yield* Effect.fail(ctx.callerSignal.reason);
                  }
                  const accepted = yield* acceptGeminiEventEffect(
                    run,
                    event,
                    ctx,
                    store,
                  );
                  if (accepted.events.length) failures = 0;
                  for (const ev of accepted.events) yield* ctx.channel.emit(ev);
                  if (accepted.continueWithSteer) {
                    const nextOpen = yield* continueGeminiWithSteerOnlyEffect(
                      run,
                      ctx,
                      deps,
                    );
                    if (nextOpen === "terminated") completedInStream = true;
                    else {
                      open = nextOpen;
                      stage = "request";
                      failures = 0;
                    }
                    return "stop" as const;
                  }
                  if (run.assembler.terminal) {
                    ctx.machine.markTerminal(
                      coerceCancelledIfNonTerminal(run.assembler.status),
                    );
                    completedInStream = true;
                    return "stop" as const;
                  }
                  return run.assembler.requiresAction ||
                    shouldBreakForInterrupt(ctx)
                    ? ("stop" as const)
                    : ("continue" as const);
                }),
              () => !run.assembler.terminal,
            );
          }

          if (
            completedInStream ||
            shouldBreakForInterrupt(ctx) ||
            open ||
            run.assembler.requiresAction
          ) {
            return "loop" as const;
          }
          if (!run.assembler.responseId) {
            return yield* Effect.fail(
              new GeminiProtocolError(
                "Gemini stream ended without a task ID or terminal event",
              ),
            );
          }

          stage = "stream";
          if ((yield* pollGeminiSnapshotEffect(run, ctx, deps)) === "continue_steer") {
            const nextOpen = yield* continueGeminiWithSteerOnlyEffect(
              run,
              ctx,
              deps,
            );
            if (nextOpen === "terminated") completedInStream = true;
            else {
              open = nextOpen;
              stage = "request";
              failures = 0;
            }
            return "loop" as const;
          }
          if (run.assembler.terminal) {
            ctx.machine.markTerminal(
              coerceCancelledIfNonTerminal(run.assembler.status),
            );
            completedInStream = true;
            return "loop" as const;
          }
          if (run.assembler.requiresAction) return "loop" as const;
          failures = 0;
          yield* ctx.sleep(1000);
          open =
            run.cursor === undefined
              ? undefined
              : () =>
                  tryPromiseEffect(() =>
                    transport.resume(
                      run.assembler.responseId!,
                      run.cursor,
                      ctx.stepSignal(),
                    ),
                  );
          return "loop" as const;
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (
                error instanceof ConsumerDetachedError ||
                ctx.channel.consumerDetached
              ) {
                return yield* Effect.fail(
                  error instanceof ConsumerDetachedError
                    ? error
                    : new ConsumerDetachedError(),
                );
              }
              if (ctx.machine.coalescingInput !== undefined) {
                return yield* finalizeCoalesced();
              }
              if (ctx.phase() === "CANCELLING_TURN" && ctx.hasAbortWaiters()) {
                yield* finalizeAbortedGeminiTurnEffect({
                  run,
                  ctx,
                  store,
                  transport,
                  acceptEvent: acceptBound,
                });
                return { kind: "completed" } as const;
              }
              if (ctx.phase() === "PREEMPTING_STEP") {
                const nextOpen = yield* preemptGeminiStreamStepEffect(
                  run,
                  ctx,
                  deps,
                );
                if (nextOpen === "terminated") {
                  return { kind: "completed" } as const;
                }
                open = nextOpen;
                stage = "request";
                failures = 0;
                return "loop" as const;
              }

              const diagnostic = geminiFailure(error, stage);
              const transient =
                diagnostic.category === "network" ||
                diagnostic.category === "timeout" ||
                diagnostic.status === 429 ||
                (typeof diagnostic.status === "number" && diagnostic.status >= 500);
              if (
                run.assembler.responseId &&
                (transient || error instanceof GeminiProviderError) &&
                !ctx.stepSignal()?.aborted &&
                failures < 3
              ) {
                yield* ctx.sleep(1000 * 2 ** failures++);
                open = undefined;
                stage = "stream";
                return "loop" as const;
              }
              const retryableContinuationCreate =
                !run.assembler.responseId &&
                run.interactionIndex > 0 &&
                stage === "request" &&
                (diagnostic.category === "network" ||
                  diagnostic.category === "timeout" ||
                  (typeof diagnostic.status === "number" &&
                    diagnostic.status >= 500));
              if (
                retryableContinuationCreate &&
                !ctx.stepSignal()?.aborted &&
                failures < 2
              ) {
                yield* ctx.sleep(1000 * 2 ** failures++);
                open = () =>
                  tryPromiseEffect(() =>
                    transport.create(run.request, ctx.stepSignal()),
                  );
                stage = "request";
                return "loop" as const;
              }
              return yield* Effect.fail(error);
            }),
          ),
        );

        if (stepOutcome !== "loop") return stepOutcome;
        if (completedInStream) return { kind: "completed" } as const;
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (
            error instanceof ConsumerDetachedError ||
            ctx.channel.consumerDetached
          ) {
            if (!run.background) {
              yield* flushDirtySnapshotEffect(store, run);
              yield* settleLocalStopTurn({
                store,
                sessionId: run.sessionId,
                activeTurnId: run.turnId,
                ...(run.assembler.responseId === undefined
                  ? {}
                  : { responseId: run.assembler.responseId }),
                sourceType: "local.abort",
              });
            }
            return yield* Effect.fail(
              error instanceof ConsumerDetachedError
                ? error
                : new ConsumerDetachedError(),
            );
          }
          yield* handleGeminiRunFailureEffect({
            run,
            error,
            stage,
            ctx,
            store,
          });
          return { kind: "completed" } as const;
        }),
      ),
      Effect.ensuring(
        Effect.ignore(
          run.snapshotDirty
            ? flushDirtySnapshotEffect(store, run)
            : tryPromiseEffect(() => store.flushTurn(run.sessionId, run.turnId)),
        ),
      ),
    );
  });
}
