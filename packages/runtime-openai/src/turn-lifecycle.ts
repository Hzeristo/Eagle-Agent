import type { ResponseInputItem } from "openai/resources/responses/responses";
import {
  ConsumerDetachedError,
  settleLocalStopTurn,
  type BackendAttachOptions,
  type JsonObject,
  type LocalToolHost,
  type NativeItem,
  type RunConfigurationSnapshot,
  type RunSession,
  type TurnExecution,
  type TurnExecutionController,
  type TurnLineage,
  type TurnRunStore,
} from "@mas-chat/protocol";

import {
  ForegroundResponseNotResumableError,
  openAIErrorRecord,
} from "./errors.js";
import { restoreActiveTurn } from "./local-tool-runner.js";
import { extractFunctionCalls } from "./reducer.js";
import {
  buildStatelessResponseRequest,
  snapshotRunConfiguration,
  type StatelessRequestOptions,
} from "./request.js";
import { consumeOpenAIRun } from "./stream-consumer.js";
import { resolveRunStepSignal } from "./stream-step-helpers.js";
import type { ResponsesTransport } from "./transport.js";

export interface PreparedOpenAITurn {
  background: boolean;
  baseInput: ResponseInputItem[];
  configuration: RunConfigurationSnapshot;
  stream: AsyncIterable<JsonObject>;
  turnId: string;
}

export function isUnsupportedBackgroundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & { status?: unknown }).status;
  return (
    status === 400 &&
    /unsupported\s+parameter\s*:\s*background/i.test(error.message)
  );
}

/**
 * Wraps a `TurnExecution` handle so consumer detach (`return` / `throw` / `asyncDispose`)
 * aborts any active foreground transport signal immediately and awaits foreground `stopTurn`
 * sealing before resolving.
 */
export function attachForegroundDetachHook(
  execution: TurnExecution,
  options: {
    readonly driverSettled: Promise<void>;
    readonly isForegroundRun: () => boolean;
    readonly onDetach: () => void;
  },
): TurnExecution {
  const origReturn = execution.return.bind(execution);
  const origThrow = execution.throw.bind(execution);
  const origDispose = execution[Symbol.asyncDispose]?.bind(execution);

  execution.return = async () => {
    options.onDetach();
    const result = await origReturn();
    if (options.isForegroundRun()) {
      await options.driverSettled;
    }
    return result;
  };
  execution.throw = async (error: unknown) => {
    options.onDetach();
    try {
      return await origThrow(error);
    } finally {
      if (options.isForegroundRun()) {
        await options.driverSettled;
      }
    }
  };
  if (origDispose) {
    execution[Symbol.asyncDispose] = async () => {
      options.onDetach();
      await origDispose();
      if (options.isForegroundRun()) {
        await options.driverSettled;
      }
    };
  }
  return execution;
}

export async function prepareOpenAITurn(options: {
  readonly background: boolean;
  readonly ctx: TurnExecutionController;
  readonly foregroundDetachSignal?: AbortSignal;
  readonly history: ResponseInputItem[];
  readonly lineage: TurnLineage;
  readonly newItems: ResponseInputItem[];
  readonly requestOptions: StatelessRequestOptions;
  readonly sessionId: string;
  readonly store: TurnRunStore;
  readonly transport: ResponsesTransport;
  readonly turnId: string;
}): Promise<PreparedOpenAITurn> {
  const request = buildStatelessResponseRequest(
    options.history,
    options.newItems,
    options.requestOptions,
    options.background,
  );
  const configuration = snapshotRunConfiguration(
    request,
    options.requestOptions.foldedThroughTurnId,
  );
  await options.store.beginTurn(
    options.sessionId,
    options.turnId,
    options.newItems as unknown as NativeItem[],
    configuration,
    options.lineage,
  );

  const signal = resolveRunStepSignal(
    options.ctx,
    options.background,
    options.foregroundDetachSignal,
  );
  try {
    return {
      stream: await options.transport.create(request, signal),
      turnId: options.turnId,
      background: options.background,
      baseInput: [...options.history, ...options.newItems],
      configuration,
    };
  } catch (error) {
    if (!options.background && options.ctx.channel.consumerDetached) {
      await settleLocalStopTurn({
        store: options.store,
        sessionId: options.sessionId,
        activeTurnId: options.turnId,
      });
      throw new ConsumerDetachedError();
    }
    if (options.store.abortTurnIfActive) {
      await options.store.abortTurnIfActive(
        options.sessionId,
        options.turnId,
        openAIErrorRecord(error),
      );
    } else {
      await options.store.failTurnIfActive(
        options.sessionId,
        options.turnId,
        openAIErrorRecord(error),
      );
    }
    throw error;
  }
}

export async function driveOpenAIAttach(
  session: RunSession,
  options: BackendAttachOptions,
  ctx: TurnExecutionController,
  deps: {
    readonly effectiveToolHost: LocalToolHost | undefined;
    readonly maxToolRounds: number;
    readonly store: TurnRunStore;
    readonly transport: ResponsesTransport;
  },
): Promise<void> {
  const { metadata } = session;
  const { sessionId } = metadata;
  if (metadata.activeTurnId === undefined || !session.inflight) {
    throw new Error(`Session ${sessionId} has no resumable response`);
  }

  const run = restoreActiveTurn(
    session,
    deps.effectiveToolHost,
    deps.maxToolRounds,
    options.toolContext,
  );
  const pendingCalls =
    run.terminal?.status === "completed"
      ? extractFunctionCalls(run.terminal.items)
      : [];

  if (run.terminal !== undefined && pendingCalls.length === 0) {
    const responseId = metadata.responseId ?? run.projection.responseId;
    await deps.store.recordTurnOutput(sessionId, metadata.activeTurnId, {
      ...(responseId === undefined ? {} : { responseId }),
      status: run.terminal.status,
      items: [...run.prefix, ...run.terminal.items],
      ...(run.terminal.response === undefined
        ? {}
        : { response: run.terminal.response }),
      interactionIndex: run.interactionIndex,
    });
    ctx.machine.markTerminal(run.terminal.status);
    return;
  }

  if (!run.background) {
    ctx.machine.markTerminal("failed");
    throw new ForegroundResponseNotResumableError(sessionId);
  }

  if (pendingCalls.length > 0) {
    await consumeOpenAIRun(run, undefined, ctx, {
      store: deps.store,
      transport: deps.transport,
    });
    return;
  }

  const responseId = metadata.responseId ?? run.projection.responseId;
  if (responseId === undefined) {
    ctx.machine.markTerminal("failed");
    throw new Error(`Session ${sessionId} has no resumable response`);
  }

  const stream = await deps.transport.resume(
    responseId,
    run.projection.lastSequenceNumber,
    ctx.stepSignal(),
  );
  await consumeOpenAIRun(run, stream, ctx, {
    store: deps.store,
    transport: deps.transport,
  });
}
