import { setTimeout as delay } from "node:timers/promises";
import {
  coerceCancelledIfNonTerminal,
  ConsumerDetachedError,
  settleLocalStopTurn,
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
  continueGeminiWithSteerOnly,
  executeGeminiLocalToolStep,
  preemptGeminiStreamStep,
  type ActiveGeminiRun,
} from "./local-tool-runner.js";
import type { GeminiTransport } from "./transport.js";
import {
  buildGeminiTerminalEvent,
  commitGeminiTurn,
  finalizeAbortedGeminiTurn,
  finalizeCoalescedGeminiAttempt,
  flushDirtySnapshot,
  handleGeminiRunFailure,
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

export async function acceptGeminiEvent(
  run: ActiveGeminiRun,
  event: JsonObject,
  ctx: TurnExecutionController | undefined,
  store: TurnRunStore,
): Promise<{ continueWithSteer: boolean; events: NormalizedEvent[] }> {
  const { sessionId, turnId, assembler } = run;
  const hadResponseId = assembler.responseId !== undefined;
  const previousStatus = assembler.status;
  let result;
  try {
    result = assembler.accept(event, run.eventIndex + 1);
  } catch (error) {
    run.snapshotDirty = false;
    const metadata = await store.checkpointTurn(sessionId, turnId, {
      status: previousStatus,
      interactionIndex: run.interactionIndex,
      ...(assembler.responseId ? { responseId: assembler.responseId } : {}),
      diagnostic: geminiFailure(error, "stream"),
      reducedItems: assembler.output(),
      providerState: assembler.toCheckpoint(),
      flush: true,
    });
    run.eventIndex = metadata.lastEventIndex;
    throw error;
  }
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

  try {
    const providerEventId =
      typeof event.event_id === "string" ? event.event_id : undefined;
    const acquiredResponseId =
      !hadResponseId && assembler.responseId !== undefined;
    const shouldFlush =
      acquiredResponseId || assembler.terminal || assembler.requiresAction;

    const metadata = await store.checkpointTurn(sessionId, turnId, {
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
    });
    run.snapshotDirty = !shouldFlush;
    run.eventIndex = metadata.lastEventIndex;
    run.cursor = providerEventId ?? run.cursor;

    if (continueWithSteer) {
      const adjusted = result.events.map((ev): NormalizedEvent =>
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
      );
      return { continueWithSteer: true, events: adjusted };
    }

    if (assembler.terminal) await commitGeminiTurn(store, run);
    return { continueWithSteer: false, events: result.events };
  } catch (error) {
    throw new GeminiRunError(geminiFailure(error, "persist"));
  }
}

async function pollGeminiSnapshot(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: GeminiStreamConsumerDeps,
): Promise<"ok" | "continue_steer"> {
  const response = await deps.transport.retrieve(
    run.assembler.responseId!,
    ctx.stepSignal(),
  );
  const running =
    response.status === "queued" || response.status === "in_progress";
  if (
    !running ||
    response.status !== run.assembler.status ||
    response.id !== run.assembler.responseId
  ) {
    const accepted = await acceptGeminiEvent(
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
    for (const ev of accepted.events) {
      await ctx.channel.emit(ev);
    }
    if (accepted.continueWithSteer) return "continue_steer";
  }
  return "ok";
}

export async function consumeGeminiRun(
  run: ActiveGeminiRun,
  initial: (() => Promise<AsyncIterable<JsonObject>>) | undefined,
  ctx: TurnExecutionController,
  deps: GeminiStreamConsumerDeps,
): Promise<
  | { readonly kind: "completed" }
  | { readonly kind: "coalesce_restart"; readonly mergedInput: NativeItem[] }
> {
  const { store, transport, idleTimeoutMs } = deps;
  let stage: GeminiFailureStage = initial ? "request" : "stream";
  let open = initial;
  let failures = 0;
  const acceptBound = (
    targetRun: ActiveGeminiRun,
    ev: JsonObject,
    targetCtx: TurnExecutionController | undefined,
  ) => acceptGeminiEvent(targetRun, ev, targetCtx, store);

  try {
    // A crash may have occurred after the terminal checkpoint flush before output commit.
    if (run.assembler.terminal) {
      await commitGeminiTurn(store, run);
      ctx.machine.markTerminal(
        coerceCancelledIfNonTerminal(run.assembler.status),
      );
      if (run.assembler.diagnostic) {
        await ctx.channel.emit({
          kind: "error",
          sourceType: "journal.recovered",
          eventIndex: run.eventIndex,
          ...(run.assembler.responseId
            ? { responseId: run.assembler.responseId }
            : {}),
          error: run.assembler.diagnostic,
        });
      }
      await ctx.channel.emit(buildGeminiTerminalEvent(run, "journal.recovered"));
      return { kind: "completed" };
    }

    while (true) {
      if (ctx.machine.coalescingInput !== undefined) {
        return await finalizeCoalescedGeminiAttempt(run, ctx, store, transport);
      }
      if (ctx.phase() === "CANCELLING_TURN") {
        await finalizeAbortedGeminiTurn({
          run,
          ctx,
          store,
          transport,
          acceptEvent: acceptBound,
        });
        return { kind: "completed" };
      }
      if (ctx.phase() === "PREEMPTING_STEP") {
        const nextOpen = await preemptGeminiStreamStep(run, ctx, deps);
        if (nextOpen === "terminated") return { kind: "completed" };
        open = nextOpen;
        stage = "request";
        failures = 0;
        continue;
      }

      ctx.callerSignal?.throwIfAborted();

      if (run.assembler.requiresAction) {
        stage = "tool";
        const continuation = await executeGeminiLocalToolStep(run, ctx, {
          store,
          idleTimeoutMs,
          commitTurn: () => commitGeminiTurn(store, run),
          finalizeAbortedTurn: () =>
            finalizeAbortedGeminiTurn({
              run,
              ctx,
              store,
              transport,
              acceptEvent: acceptBound,
            }),
          terminalEvent: (sourceType) =>
            buildGeminiTerminalEvent(run, sourceType),
          openCreate: (request) => () =>
            transport.create(request, ctx.stepSignal()),
        });
        if (continuation === "terminated") return { kind: "completed" };
        open = continuation;
        stage = "request";
        failures = 0;
      }

      try {
        if (open) {
          const stream = await open();
          open = undefined;
          stage = "stream";
          for await (const event of stream) {
            if (shouldBreakForInterrupt(ctx)) break;
            ctx.callerSignal?.throwIfAborted();
            const accepted = await acceptGeminiEvent(run, event, ctx, store);
            if (accepted.events.length) failures = 0;
            for (const ev of accepted.events) {
              await ctx.channel.emit(ev);
            }
            if (accepted.continueWithSteer) {
              const nextOpen = await continueGeminiWithSteerOnly(run, ctx, deps);
              if (nextOpen === "terminated") return { kind: "completed" };
              open = nextOpen;
              stage = "request";
              failures = 0;
              break;
            }
            if (run.assembler.terminal) {
              ctx.machine.markTerminal(
                coerceCancelledIfNonTerminal(run.assembler.status),
              );
              return { kind: "completed" };
            }
            if (run.assembler.requiresAction || shouldBreakForInterrupt(ctx)) {
              break;
            }
          }
        }

        if (shouldBreakForInterrupt(ctx) || open || run.assembler.requiresAction) {
          continue;
        }
        if (!run.assembler.responseId) {
          throw new GeminiProtocolError(
            "Gemini stream ended without a task ID or terminal event",
          );
        }

        stage = "stream";
        const pollContinue = await pollGeminiSnapshot(run, ctx, deps);
        if (pollContinue === "continue_steer") {
          const nextOpen = await continueGeminiWithSteerOnly(run, ctx, deps);
          if (nextOpen === "terminated") return { kind: "completed" };
          open = nextOpen;
          stage = "request";
          failures = 0;
          continue;
        }
        if (run.assembler.terminal) {
          ctx.machine.markTerminal(
            coerceCancelledIfNonTerminal(run.assembler.status),
          );
          return { kind: "completed" };
        }
        if (run.assembler.requiresAction) continue;
        failures = 0;
        await delay(1000, undefined, { signal: ctx.stepSignal() });
        open =
          run.cursor === undefined
            ? undefined
            : () =>
                transport.resume(
                  run.assembler.responseId!,
                  run.cursor,
                  ctx.stepSignal(),
                );
      } catch (error) {
        if (error instanceof ConsumerDetachedError) throw error;
        if (ctx.machine.coalescingInput !== undefined) {
          return await finalizeCoalescedGeminiAttempt(
            run,
            ctx,
            store,
            transport,
          );
        }
        if (ctx.phase() === "CANCELLING_TURN" && ctx.hasAbortWaiters()) {
          await finalizeAbortedGeminiTurn({
            run,
            ctx,
            store,
            transport,
            acceptEvent: acceptBound,
          });
          return { kind: "completed" };
        }
        if (ctx.phase() === "PREEMPTING_STEP") {
          const nextOpen = await preemptGeminiStreamStep(run, ctx, deps);
          if (nextOpen === "terminated") return { kind: "completed" };
          open = nextOpen;
          stage = "request";
          failures = 0;
          continue;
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
          await delay(1000 * 2 ** failures++, undefined, {
            signal: ctx.stepSignal(),
          });
          open = undefined;
          stage = "stream";
          continue;
        }
        const retryableContinuationCreate =
          !run.assembler.responseId &&
          run.interactionIndex > 0 &&
          stage === "request" &&
          (diagnostic.category === "network" ||
            diagnostic.category === "timeout" ||
            (typeof diagnostic.status === "number" && diagnostic.status >= 500));
        if (
          retryableContinuationCreate &&
          !ctx.stepSignal()?.aborted &&
          failures < 2
        ) {
          await delay(1000 * 2 ** failures++, undefined, {
            signal: ctx.stepSignal(),
          });
          open = () => transport.create(run.request, ctx.stepSignal());
          stage = "request";
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof ConsumerDetachedError) {
      if (!run.background) {
        await flushDirtySnapshot(store, run);
        await settleLocalStopTurn({
          store,
          sessionId: run.sessionId,
          activeTurnId: run.turnId,
          ...(run.assembler.responseId === undefined
            ? {}
            : { responseId: run.assembler.responseId }),
          sourceType: "local.abort",
        });
      }
      throw error;
    }
    await handleGeminiRunFailure({ run, error, stage, ctx, store });
    return { kind: "completed" };
  } finally {
    if (run.snapshotDirty) {
      await flushDirtySnapshot(store, run);
    } else {
      await store.flushTurn(run.sessionId, run.turnId);
    }
  }
}
