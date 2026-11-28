import { setTimeout as delay } from "node:timers/promises";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  ConsumerDetachedError,
  normalizeTokenUsage,
  settleLocalStopTurn,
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
  advanceOpenAIInteraction,
  executeOpenAILocalToolStep,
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
  abortOpenAIBetweenInteractions,
  finalizeAbortedOpenAITurn,
  finalizeCoalescedOpenAIAttempt,
  flushDirtyOpenAISnapshot,
  preemptOpenAIStreamStep,
} from "./turn-cancel.js";

export type OpenAIConsumeOutcome =
  | { readonly kind: "completed" }
  | { readonly kind: "coalesce_restart"; readonly mergedInput: NativeItem[] };

export interface OpenAIStreamConsumerDeps {
  readonly consumerDetachSignal?: AbortSignal;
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
    return /^(?:ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_|ABORT_ERR)/i.test(
      code,
    );
  }
  return /network|timeout|socket|fetch failed|econnreset/i.test(error.message);
}

export function resolveRunStepSignal(
  ctx: TurnExecutionController,
  consumerDetachSignal?: AbortSignal,
): AbortSignal | undefined {
  const stepSignal = ctx.stepSignal();
  if (!consumerDetachSignal) return stepSignal;
  return stepSignal
    ? AbortSignal.any([stepSignal, consumerDetachSignal])
    : consumerDetachSignal;
}

async function openContinuationWithRetry(
  request: ResponseCreateParamsStreaming,
  ctx: TurnExecutionController,
  transport: ResponsesTransport,
  consumerDetachSignal?: AbortSignal,
): Promise<AsyncIterable<JsonObject>> {
  let attempts = 0;
  while (true) {
    const signal = resolveRunStepSignal(ctx, consumerDetachSignal);
    signal?.throwIfAborted();
    try {
      return await transport.create(request, signal);
    } catch (error) {
      if (
        !signal?.aborted &&
        attempts < 2 &&
        isTransientContinuationError(error)
      ) {
        await delay(1000 * 2 ** attempts, undefined, { signal });
        attempts += 1;
        continue;
      }
      throw error;
    }
  }
}

/**
 * Single shared checkpoint-and-emit step boundary for both local-tool continuations
 * and steer-only continuations, converting the intermediate response's `terminal`
 * event into `lifecycle: "in_progress"`.
 */
async function checkpointContinuationStep(options: {
  readonly emitEvent: (event: NormalizedEvent) => Promise<void>;
  readonly normalizedEvents: readonly NormalizedEvent[];
  readonly responseId: string;
  readonly run: ActiveOpenAIRun;
  readonly store: TurnRunStore;
  readonly terminal: TerminalResponse;
  readonly unsequenced: boolean | undefined;
}): Promise<void> {
  const { emitEvent, normalizedEvents, responseId, run, store, terminal } =
    options;
  run.terminal = terminal;
  run.snapshotDirty = false;
  const stepUsage = normalizeTokenUsage(run.projection.usage, "openai");
  const persisted = await store.checkpointTurn(run.sessionId, run.turnId, {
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
  });
  run.eventIndex = persisted.lastEventIndex;

  for (const normalized of normalizedEvents) {
    if (normalized.kind === "terminal") {
      await emitEvent({
        kind: "lifecycle",
        sourceType: normalized.sourceType,
        responseId,
        eventIndex: persisted.lastEventIndex,
        ...(normalized.sequenceNumber === undefined
          ? {}
          : { sequenceNumber: normalized.sequenceNumber }),
        status: "in_progress",
      });
    } else {
      await emitEvent({
        ...normalized,
        eventIndex: persisted.lastEventIndex,
      });
    }
  }
}

export async function consumeOpenAIRun(
  run: ActiveOpenAIRun,
  initialStream: AsyncIterable<JsonObject> | undefined,
  ctx: TurnExecutionController,
  deps: OpenAIStreamConsumerDeps,
): Promise<OpenAIConsumeOutcome> {
  let stream = initialStream;
  let sealed = false;
  let detachSealPromise: Promise<void> | undefined;

  const sealDetachedForegroundRun = (): Promise<void> => {
    detachSealPromise ??= (async () => {
      await flushDirtyOpenAISnapshot(deps.store, run);
      await settleLocalStopTurn({
        store: deps.store,
        sessionId: run.sessionId,
        activeTurnId: run.turnId,
        ...(run.projection.responseId === undefined
          ? {}
          : { responseId: run.projection.responseId }),
      });
      sealed = true;
    })();
    return detachSealPromise;
  };

  const emitEvent = async (event: NormalizedEvent): Promise<void> => {
    try {
      await ctx.channel.emit(event);
    } catch (err) {
      if (!run.background && err instanceof ConsumerDetachedError) {
        void sealDetachedForegroundRun();
      }
      throw err;
    }
  };

  const openContinuation = (req: ResponseCreateParamsStreaming) =>
    openContinuationWithRetry(
      req,
      ctx,
      deps.transport,
      deps.consumerDetachSignal,
    );

  const handleInterruptBoundary = async (
    requireAbortWaiters: boolean,
  ): Promise<
    | { readonly kind: "exit"; readonly outcome: OpenAIConsumeOutcome }
    | { readonly kind: "next_stream"; readonly stream: AsyncIterable<JsonObject> }
    | undefined
  > => {
    if (ctx.machine.coalescingInput !== undefined) {
      const outcome = await finalizeCoalescedOpenAIAttempt(run, ctx, deps);
      sealed = true;
      return { kind: "exit", outcome };
    }
    if (
      ctx.phase() === "CANCELLING_TURN" &&
      (!requireAbortWaiters || ctx.hasAbortWaiters())
    ) {
      await finalizeAbortedOpenAITurn(run, ctx, deps);
      sealed = true;
      return { kind: "exit", outcome: { kind: "completed" } };
    }
    if (ctx.phase() === "PREEMPTING_STEP") {
      const nextPreemptStream = await preemptOpenAIStreamStep(run, ctx, {
        store: deps.store,
        transport: deps.transport,
        openContinuation,
      });
      if (nextPreemptStream === "terminated") {
        sealed = true;
        return { kind: "exit", outcome: { kind: "completed" } };
      }
      return { kind: "next_stream", stream: nextPreemptStream };
    }
    return undefined;
  };

  try {
    while (true) {
      if (ctx.channel.consumerDetached) throw new ConsumerDetachedError();
      const interrupted = await handleInterruptBoundary(false);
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
            const nextSteerStream = await advanceOpenAIInteraction(
              run,
              run.terminal.items,
              ctx,
              { store: deps.store, openContinuation },
            );
            if (nextSteerStream === "terminated") {
              sealed = true;
              return { kind: "completed" };
            }
            stream = nextSteerStream;
            continue;
          }
          await deps.store.recordTurnOutput(run.sessionId, run.turnId, {
            ...(run.projection.responseId === undefined
              ? {}
              : { responseId: run.projection.responseId }),
            status: run.terminal.status,
            items: [...run.prefix, ...run.terminal.items],
            ...(run.terminal.response === undefined
              ? {}
              : { response: run.terminal.response }),
            interactionIndex: run.interactionIndex,
          });
          sealed = true;
          ctx.machine.markTerminal(run.terminal.status);
          return { kind: "completed" };
        }

        const nextStream = await executeOpenAILocalToolStep(run, calls, ctx, {
          store: deps.store,
          finalizeAbortedTurn: async () => {
            await finalizeAbortedOpenAITurn(run, ctx, deps);
            sealed = true;
          },
          abortBetweenInteractions: async () => {
            await abortOpenAIBetweenInteractions(run, ctx, deps.store);
            sealed = true;
          },
          openContinuation,
        });
        if (nextStream === "terminated") {
          sealed = true;
          return { kind: "completed" };
        }
        stream = nextStream;
      }

      if (!stream) {
        throw new StreamEndedWithoutTerminalError(
          run.projection.lastSequenceNumber,
          run.projection.responseId,
        );
      }

      let sawTerminal = false;
      let requiresContinuation = false;
      let interruptedMidStream = false;

      try {
        for await (const event of stream) {
          if (ctx.channel.consumerDetached) throw new ConsumerDetachedError();
          if (
            ctx.machine.coalescingInput !== undefined ||
            ctx.phase() === "CANCELLING_TURN" ||
            ctx.phase() === "PREEMPTING_STEP"
          ) {
            interruptedMidStream = true;
            break;
          }

          const hadResponseId = run.projection.responseId !== undefined;
          const result = reduceResponseEvent(run.projection, event);
          run.projection = result.state;
          if (result.duplicate || result.ignored) continue;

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
              throw new Error(
                "OpenAI response requested unsupported client function execution",
              );
            }
            await checkpointContinuationStep({
              run,
              store: deps.store,
              terminal: result.terminal!,
              responseId,
              unsequenced: result.unsequenced,
              normalizedEvents: result.normalized,
              emitEvent,
            });
            requiresContinuation = true;
            break;
          }

          const shouldMaterialize =
            acquiredResponseId || result.terminal !== undefined;
          const stepUsage = normalizeTokenUsage(
            run.projection.usage,
            "openai",
          );
          const persisted = await deps.store.checkpointTurn(
            run.sessionId,
            run.turnId,
            {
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
            },
          );
          run.snapshotDirty = !shouldMaterialize;
          run.eventIndex = persisted.lastEventIndex;

          if (result.terminal) {
            await deps.store.recordTurnOutput(run.sessionId, run.turnId, {
              responseId,
              status: result.terminal.status,
              items: [...run.prefix, ...result.terminal.items],
              ...(result.terminal.response === undefined
                ? {}
                : { response: result.terminal.response }),
              interactionIndex: run.interactionIndex,
            });
            run.snapshotDirty = false;
            sealed = true;
            ctx.machine.markTerminal(result.terminal.status);
            sawTerminal = true;
          }

          if (result.error) throw result.error;

          for (const normalized of result.normalized) {
            await emitEvent({
              ...normalized,
              eventIndex: persisted.lastEventIndex,
            });
          }

          if (sawTerminal) return { kind: "completed" };
          if (ctx.channel.consumerDetached) throw new ConsumerDetachedError();

          if (
            ctx.machine.coalescingInput !== undefined ||
            ctx.phase() === "CANCELLING_TURN" ||
            ctx.phase() === "PREEMPTING_STEP"
          ) {
            interruptedMidStream = true;
            break;
          }
        }
      } catch (streamErr) {
        if (
          streamErr instanceof ConsumerDetachedError ||
          ctx.channel.consumerDetached
        ) {
          if (!run.background) void sealDetachedForegroundRun();
          throw streamErr instanceof ConsumerDetachedError
            ? streamErr
            : new ConsumerDetachedError();
        }
        const caught = await handleInterruptBoundary(true);
        if (caught?.kind === "exit") return caught.outcome;
        if (caught?.kind === "next_stream") {
          stream = caught.stream;
          continue;
        }
        throw streamErr;
      }

      stream = undefined;
      if (interruptedMidStream || requiresContinuation) continue;

      const postStream = await handleInterruptBoundary(false);
      if (postStream?.kind === "exit") return postStream.outcome;
      if (postStream?.kind === "next_stream") {
        stream = postStream.stream;
        continue;
      }

      throw new StreamEndedWithoutTerminalError(
        run.projection.lastSequenceNumber,
        run.projection.responseId,
      );
    }
  } catch (error) {
    if (
      error instanceof ConsumerDetachedError ||
      ctx.channel.consumerDetached
    ) {
      if (!run.background && !sealed) void sealDetachedForegroundRun();
      throw error instanceof ConsumerDetachedError
        ? error
        : new ConsumerDetachedError();
    }
    await flushDirtyOpenAISnapshot(deps.store, run);
    await deps.store.failTurnIfActive(
      run.sessionId,
      run.turnId,
      openAIErrorRecord(error),
    );
    sealed = true;
    ctx.settleRemainingWaiters("failed");
    throw error;
  } finally {
    if (detachSealPromise) {
      await detachSealPromise;
    } else if (!sealed) {
      if (!run.background) {
        await sealDetachedForegroundRun();
      } else if (run.snapshotDirty) {
        await flushDirtyOpenAISnapshot(deps.store, run);
      } else {
        await deps.store.flushTurn(run.sessionId, run.turnId);
      }
    }
  }
}
