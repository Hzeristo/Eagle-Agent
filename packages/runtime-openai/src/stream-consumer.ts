import { Deferred, Effect } from "effect";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  ConsumerDetachedError,
  finalizeCoalescedAttemptEffect,
  forEachStream,
  normalizeTokenUsage,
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
  openAIErrorRecord,
  StreamEndedWithoutTerminalError,
} from "./errors.js";
import {
  advanceOpenAIInteractionEffect,
  executeOpenAILocalToolStepEffect,
  type ActiveOpenAIRun,
} from "./local-tool-runner.js";
import {
  countVisibleMessageChars,
  extractFunctionCalls,
  reduceResponseEvent,
  serializeOpenAIState,
  type TerminalResponse,
} from "./reducer.js";
import type { ResponsesTransport } from "./transport.js";
import {
  abortOpenAIBetweenInteractionsEffect,
  finalizeAbortedOpenAITurnEffect,
  flushDirtyOpenAISnapshotEffect,
  preemptOpenAIStreamStepEffect,
} from "./turn-cancel.js";

export type OpenAIConsumeOutcome =
  | { readonly kind: "completed" }
  | { readonly kind: "coalesce_restart"; readonly mergedInput: NativeItem[] };

export interface OpenAIStreamConsumerDeps {
  readonly store: TurnRunStore;
  readonly transport: ResponsesTransport;
}

function isTransientContinuationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & { status?: unknown }).status;
  if (typeof status === "number") {
    return status === 408 || status === 429 || status >= 500;
  }
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === "string") {
    return /^(?:ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_|ABORT_ERR)/i.test(code);
  }
  return /network|timeout|socket|fetch failed|econnreset/i.test(error.message);
}

function openContinuationWithRetryEffect(
  request: ResponseCreateParamsStreaming,
  ctx: TurnExecutionController,
  transport: ResponsesTransport,
): Effect.Effect<AsyncIterable<JsonObject>, unknown> {
  const attempt = (n: number): Effect.Effect<AsyncIterable<JsonObject>, unknown> =>
    Effect.gen(function* () {
      const signal = ctx.stepSignal();
      if (signal?.aborted) return yield* Effect.fail(signal.reason);
      return yield* tryPromiseEffect(() => transport.create(request, signal)).pipe(
        Effect.catchIf(
          (err) => !signal?.aborted && n < 2 && isTransientContinuationError(err),
          () => ctx.sleep(1000 * 2 ** n).pipe(Effect.andThen(attempt(n + 1))),
        ),
      );
    });
  return attempt(0);
}

function checkpointContinuationStepEffect(options: {
  readonly emitEvent: (event: NormalizedEvent) => Effect.Effect<void, unknown>;
  readonly normalizedEvents: readonly NormalizedEvent[];
  readonly responseId: string;
  readonly run: ActiveOpenAIRun;
  readonly store: TurnRunStore;
  readonly terminal: TerminalResponse;
  readonly unsequenced: boolean | undefined;
}): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const { emitEvent, normalizedEvents, responseId, run, store, terminal } =
      options;
    run.terminal = terminal;
    run.snapshotDirty = false;
    const stepUsage = normalizeTokenUsage(run.projection.usage, "openai");
    const persisted = yield* tryPromiseEffect(() =>
      store.checkpointTurn(run.sessionId, run.turnId, {
        responseId,
        status: "in_progress",
        interactionIndex: run.interactionIndex,
        reducedItems: terminal.items,
        providerState: serializeOpenAIState(run.projection, terminal),
        ...(stepUsage === undefined ? {} : { usage: stepUsage }),
        flush: true,
        ...(options.unsequenced
          ? {}
          : { sequenceNumber: run.projection.lastSequenceNumber }),
      }),
    );
    run.eventIndex = persisted.lastEventIndex;

    for (const normalized of normalizedEvents) {
      yield* emitEvent(
        normalized.kind === "terminal"
          ? {
              kind: "lifecycle",
              sourceType: normalized.sourceType,
              responseId,
              eventIndex: persisted.lastEventIndex,
              ...(normalized.sequenceNumber === undefined
                ? {}
                : { sequenceNumber: normalized.sequenceNumber }),
              status: "in_progress",
            }
          : { ...normalized, eventIndex: persisted.lastEventIndex },
      );
    }
  });
}

export function consumeOpenAIRunEffect(
  run: ActiveOpenAIRun,
  initialStream: AsyncIterable<JsonObject> | undefined,
  ctx: TurnExecutionController,
  deps: OpenAIStreamConsumerDeps,
): Effect.Effect<OpenAIConsumeOutcome, unknown> {
  return Effect.gen(function* () {
    let stream = initialStream;
    let sealed = false;
    let detachSealCell: Deferred.Deferred<void, unknown> | undefined;

    const sealDetachedForegroundEffect = Effect.gen(function* () {
      if (!detachSealCell) {
        const cell = Deferred.makeUnsafe<void, unknown>();
        detachSealCell = cell;
        yield* Deferred.complete(
          cell,
          Effect.gen(function* () {
            yield* flushDirtyOpenAISnapshotEffect(deps.store, run);
            yield* settleLocalStopTurn({
              store: deps.store,
              sessionId: run.sessionId,
              activeTurnId: run.turnId,
              ...(run.projection.responseId === undefined
                ? {}
                : { responseId: run.projection.responseId }),
            });
            sealed = true;
          }),
        );
      }
      yield* Deferred.await(detachSealCell);
    });

    const emitEvent = (event: NormalizedEvent): Effect.Effect<void, unknown> =>
      ctx.channel.emit(event).pipe(
        Effect.tapError((err) =>
          !run.background && err instanceof ConsumerDetachedError
            ? sealDetachedForegroundEffect
            : Effect.void,
        ),
      );

    const openContinuation = (
      req: ResponseCreateParamsStreaming,
    ): Effect.Effect<AsyncIterable<JsonObject>, unknown> =>
      openContinuationWithRetryEffect(req, ctx, deps.transport);

    const handleInterruptBoundary = (
      requireAbortWaiters: boolean,
    ): Effect.Effect<
      | { readonly kind: "exit"; readonly outcome: OpenAIConsumeOutcome }
      | { readonly kind: "next_stream"; readonly stream: AsyncIterable<JsonObject> }
      | undefined,
      unknown
    > =>
      Effect.gen(function* () {
        if (ctx.machine.coalescingInput !== undefined) {
          const outcome = yield* finalizeCoalescedAttemptEffect({
            sessionId: run.sessionId,
            turnId: run.turnId,
            interactionIndex: run.interactionIndex,
            provider: "openai",
            responseId: run.projection.responseId,
            ctx,
            store: deps.store,
            ...(run.background
              ? { cancelRemote: (id) => deps.transport.cancel(id) }
              : {}),
          });
          sealed = true;
          return { kind: "exit", outcome } as const;
        }
        if (
          ctx.phase() === "CANCELLING_TURN" &&
          (!requireAbortWaiters || ctx.hasAbortWaiters())
        ) {
          yield* finalizeAbortedOpenAITurnEffect(run, ctx, deps);
          sealed = true;
          return { kind: "exit", outcome: { kind: "completed" } } as const;
        }
        if (ctx.phase() === "PREEMPTING_STEP") {
          const nextPreemptStream = yield* preemptOpenAIStreamStepEffect(
            run,
            ctx,
            { store: deps.store, transport: deps.transport, openContinuation },
          );
          if (nextPreemptStream === "terminated") {
            sealed = true;
            return { kind: "exit", outcome: { kind: "completed" } } as const;
          }
          return { kind: "next_stream", stream: nextPreemptStream } as const;
        }
        return undefined;
      });

    return yield* Effect.gen(function* () {
      while (true) {
        if (ctx.channel.consumerDetached) {
          return yield* Effect.fail(new ConsumerDetachedError());
        }
        const interrupted = yield* handleInterruptBoundary(false);
        if (interrupted?.kind === "exit") return interrupted.outcome;
        if (interrupted?.kind === "next_stream") {
          stream = interrupted.stream;
          continue;
        }

        if (run.terminal !== undefined) {
          const calls =
            run.terminal.status === "completed"
              ? extractFunctionCalls(run.terminal.items)
              : [];
          if (calls.length === 0) {
            if (
              run.terminal.status === "completed" &&
              ctx.machine.pendingSteerCount > 0
            ) {
              const nextSteerStream = yield* advanceOpenAIInteractionEffect(
                run,
                run.terminal.items,
                ctx,
                { store: deps.store, openContinuation },
              );
              if (nextSteerStream === "terminated") {
                sealed = true;
                return { kind: "completed" } as const;
              }
              stream = nextSteerStream;
              continue;
            }
            yield* tryPromiseEffect(() =>
              deps.store.recordTurnOutput(run.sessionId, run.turnId, {
                ...(run.projection.responseId === undefined
                  ? {}
                  : { responseId: run.projection.responseId }),
                status: run.terminal!.status,
                items: [...run.prefix, ...run.terminal!.items],
                ...(run.terminal!.response === undefined
                  ? {}
                  : { response: run.terminal!.response }),
                interactionIndex: run.interactionIndex,
              }),
            );
            sealed = true;
            ctx.machine.markTerminal(run.terminal.status);
            return { kind: "completed" } as const;
          }

          const nextStream = yield* executeOpenAILocalToolStepEffect(
            run,
            calls,
            ctx,
            {
              store: deps.store,
              finalizeAbortedTurn: () =>
                finalizeAbortedOpenAITurnEffect(run, ctx, deps).pipe(
                  Effect.tap(() => Effect.sync(() => { sealed = true; })),
                ),
              abortBetweenInteractions: () =>
                abortOpenAIBetweenInteractionsEffect(run, ctx, deps.store).pipe(
                  Effect.tap(() => Effect.sync(() => { sealed = true; })),
                ),
              openContinuation,
            },
          );
          if (nextStream === "terminated") {
            sealed = true;
            return { kind: "completed" } as const;
          }
          stream = nextStream;
        }

        if (!stream) {
          return yield* Effect.fail(
            new StreamEndedWithoutTerminalError(
              run.projection.lastSequenceNumber,
              run.projection.responseId,
            ),
          );
        }

        let sawTerminal = false;
        let requiresContinuation = false;
        let interruptedMidStream = false;

        const caughtBoundary = yield* forEachStream(
          stream,
          (event) =>
            Effect.gen(function* () {
              if (ctx.channel.consumerDetached) {
                return yield* Effect.fail(new ConsumerDetachedError());
              }
              if (
                ctx.machine.coalescingInput !== undefined ||
                ctx.phase() === "CANCELLING_TURN" ||
                ctx.phase() === "PREEMPTING_STEP"
              ) {
                interruptedMidStream = true;
                return "stop" as const;
              }

              const hadResponseId = run.projection.responseId !== undefined;
              const result = yield* trySyncEffect(() =>
                reduceResponseEvent(run.projection, event),
              );
              run.projection = result.state;
              if (result.duplicate || result.ignored) return "continue" as const;

              const responseId = run.projection.responseId!;
              const acquiredResponseId = !hadResponseId;
              ctx.machine.responseIdAssigned(responseId);

              for (const normalized of result.normalized) {
                if (
                  normalized.kind === "assistant_text" &&
                  normalized.delta &&
                  normalized.delta.length > 0
                ) {
                  ctx.machine.visibleTextDelta(normalized.delta.length);
                }
              }
              if (result.terminal && ctx.machine.inspect().visibleChars === 0) {
                const terminalVisible = countVisibleMessageChars(
                  result.terminal.items,
                );
                if (terminalVisible > 0) {
                  ctx.machine.visibleTextDelta(terminalVisible);
                }
              }

              const functionCalls =
                result.terminal?.status === "completed"
                  ? extractFunctionCalls(result.terminal.items)
                  : [];
              const hasQueuedSteer =
                result.terminal?.status === "completed" &&
                ctx.machine.pendingSteerCount > 0 &&
                ctx.phase() !== "CANCELLING_TURN";

              if (functionCalls.length > 0 || hasQueuedSteer) {
                if (functionCalls.length > 0 && !run.toolHost) {
                  return yield* Effect.fail(
                    new Error(
                      "OpenAI response requested unsupported client function execution",
                    ),
                  );
                }
                yield* checkpointContinuationStepEffect({
                  run,
                  store: deps.store,
                  terminal: result.terminal!,
                  responseId,
                  unsequenced: result.unsequenced,
                  normalizedEvents: result.normalized,
                  emitEvent,
                });
                requiresContinuation = true;
                return "stop" as const;
              }

              const shouldMaterialize =
                acquiredResponseId || result.terminal !== undefined;
              const stepUsage = normalizeTokenUsage(run.projection.usage, "openai");
              const persisted = yield* tryPromiseEffect(() =>
                deps.store.checkpointTurn(run.sessionId, run.turnId, {
                  responseId,
                  status: run.projection.status,
                  interactionIndex: run.interactionIndex,
                  ...(shouldMaterialize
                    ? {
                        reducedItems: result.terminal?.items ?? [],
                        providerState: serializeOpenAIState(
                          run.projection,
                          result.terminal,
                        ),
                        flush: true,
                      }
                    : {}),
                  ...(stepUsage === undefined ? {} : { usage: stepUsage }),
                  ...(result.unsequenced
                    ? {}
                    : { sequenceNumber: run.projection.lastSequenceNumber }),
                }),
              );
              run.snapshotDirty = !shouldMaterialize;
              run.eventIndex = persisted.lastEventIndex;

              if (result.terminal) {
                yield* tryPromiseEffect(() =>
                  deps.store.recordTurnOutput(run.sessionId, run.turnId, {
                    responseId,
                    status: result.terminal!.status,
                    items: [...run.prefix, ...result.terminal!.items],
                    ...(result.terminal!.response === undefined
                      ? {}
                      : { response: result.terminal!.response }),
                    interactionIndex: run.interactionIndex,
                  }),
                );
                run.snapshotDirty = false;
                sealed = true;
                ctx.machine.markTerminal(result.terminal.status);
                sawTerminal = true;
              }

              if (result.error) return yield* Effect.fail(result.error);

              for (const normalized of result.normalized) {
                yield* emitEvent({
                  ...normalized,
                  eventIndex: persisted.lastEventIndex,
                });
              }

              if (sawTerminal) return "stop" as const;
              if (ctx.channel.consumerDetached) {
                return yield* Effect.fail(new ConsumerDetachedError());
              }
              if (
                ctx.machine.coalescingInput !== undefined ||
                ctx.phase() === "CANCELLING_TURN" ||
                ctx.phase() === "PREEMPTING_STEP"
              ) {
                interruptedMidStream = true;
                return "stop" as const;
              }
              return "continue" as const;
            }),
          () => !sawTerminal,
        ).pipe(
          Effect.as(undefined),
          Effect.catch((streamErr) =>
            Effect.gen(function* () {
              if (
                streamErr instanceof ConsumerDetachedError ||
                ctx.channel.consumerDetached
              ) {
                if (!run.background) yield* sealDetachedForegroundEffect;
                return yield* Effect.fail(
                  streamErr instanceof ConsumerDetachedError
                    ? streamErr
                    : new ConsumerDetachedError(),
                );
              }
              const caught = yield* handleInterruptBoundary(true);
              if (caught) return caught;
              return yield* Effect.fail(streamErr);
            }),
          ),
        );

        if (caughtBoundary?.kind === "exit") return caughtBoundary.outcome;
        if (caughtBoundary?.kind === "next_stream") {
          stream = caughtBoundary.stream;
          continue;
        }
        if (sawTerminal) return { kind: "completed" } as const;

        stream = undefined;
        if (interruptedMidStream || requiresContinuation) continue;

        const postStream = yield* handleInterruptBoundary(false);
        if (postStream?.kind === "exit") return postStream.outcome;
        if (postStream?.kind === "next_stream") {
          stream = postStream.stream;
          continue;
        }

        return yield* Effect.fail(
          new StreamEndedWithoutTerminalError(
            run.projection.lastSequenceNumber,
            run.projection.responseId,
          ),
        );
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (
            error instanceof ConsumerDetachedError ||
            ctx.channel.consumerDetached
          ) {
            if (!run.background && !sealed) yield* sealDetachedForegroundEffect;
            return yield* Effect.fail(
              error instanceof ConsumerDetachedError
                ? error
                : new ConsumerDetachedError(),
            );
          }
          yield* flushDirtyOpenAISnapshotEffect(deps.store, run);
          yield* tryPromiseEffect(() =>
            deps.store.failTurnIfActive(
              run.sessionId,
              run.turnId,
              openAIErrorRecord(error),
            ),
          );
          sealed = true;
          ctx.settleRemainingWaiters("failed");
          return yield* Effect.fail(error);
        }),
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          if (detachSealCell) {
            yield* Effect.ignore(Deferred.await(detachSealCell));
          } else if (!sealed) {
            if (!run.background) {
              yield* Effect.ignore(sealDetachedForegroundEffect);
            } else if (run.snapshotDirty) {
              yield* Effect.ignore(flushDirtyOpenAISnapshotEffect(deps.store, run));
            } else {
              yield* Effect.ignore(
                tryPromiseEffect(() => deps.store.flushTurn(run.sessionId, run.turnId)),
              );
            }
          }
        }),
      ),
    );
  });
}
