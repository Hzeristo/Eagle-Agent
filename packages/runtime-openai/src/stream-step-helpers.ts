import { setTimeout as delay } from "node:timers/promises";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  normalizeTokenUsage,
  type JsonObject,
  type NormalizedEvent,
  type TurnExecutionController,
  type TurnRunStore,
} from "@mas-chat/protocol";

import type { ActiveOpenAIRun } from "./local-tool-runner.js";
import { serializeOpenAIState, type TerminalResponse } from "./reducer.js";
import type { ResponsesTransport } from "./transport.js";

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
  background: boolean,
  foregroundDetachSignal?: AbortSignal,
): AbortSignal | undefined {
  const stepSignal = ctx.stepSignal();
  if (background || !foregroundDetachSignal) return stepSignal;
  return stepSignal
    ? AbortSignal.any([stepSignal, foregroundDetachSignal])
    : foregroundDetachSignal;
}

export async function openContinuationWithRetry(
  request: ResponseCreateParamsStreaming,
  ctx: TurnExecutionController,
  transport: ResponsesTransport,
  background: boolean,
  foregroundDetachSignal?: AbortSignal,
): Promise<AsyncIterable<JsonObject>> {
  let attempts = 0;
  while (true) {
    const signal = resolveRunStepSignal(ctx, background, foregroundDetachSignal);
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
export async function checkpointContinuationStep(options: {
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
