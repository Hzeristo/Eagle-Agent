import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import {
  coerceCancelledIfNonTerminal,
  DEFAULT_PREEMPT_FALLBACK_NOTE,
  executeSandboxedToolBatches,
  isJsonObject,
  isTurnOwnershipLostError,
  normalizeSteerNativeItems,
  resolveTurns,
  TOOL_BUDGET_EXCEEDED_CODE,
  TOOL_CALLS_PER_ROUND,
  type JsonObject,
  type LocalToolHost,
  type NativeItem,
  type RunConfigurationSnapshot,
  type RunScopedToolContext,
  type RunSession,
  type TurnExecutionController,
  type TurnRunStore,
} from "@mas-chat/protocol";
import {
  createResponseProjection,
  parseToolArguments,
  restoreOpenAIState,
  type ExtractedFunctionCall,
  type ResponseProjection,
  type TerminalResponse,
} from "./reducer.js";
import {
  renderOpenAIHistoryAtWatermark,
  requestFromSnapshot,
  snapshotRunConfiguration,
} from "./request.js";

export interface ActiveOpenAIRun {
  background: boolean;
  baseInput: ResponseInputItem[];
  configuration: RunConfigurationSnapshot;
  eventIndex: number;
  interactionIndex: number;
  maxToolRounds: number;
  prefix: NativeItem[];
  projection: ResponseProjection;
  sessionId: string;
  snapshotDirty: boolean;
  terminal: TerminalResponse | undefined;
  toolContext: RunScopedToolContext | undefined;
  toolHost: LocalToolHost | undefined;
  toolResults: Map<string, NativeItem>;
  turnId: string;
}

export interface OpenAILocalToolStepDeps {
  abortBetweenInteractions: () => Promise<void>;
  finalizeAbortedTurn: () => Promise<void>;
  openContinuation: (
    request: ResponseCreateParamsStreaming,
  ) => Promise<AsyncIterable<JsonObject>>;
  store: TurnRunStore;
}

export function restoreActiveTurn(
  session: RunSession,
  toolHost: LocalToolHost | undefined,
  maxToolRounds: number,
  toolContext: RunScopedToolContext | undefined,
): ActiveOpenAIRun {
  const { metadata, records, inflight } = session;
  if (!inflight) {
    throw new Error(`Session ${metadata.sessionId} has no active turn`);
  }
  const turns = resolveTurns(records);
  const baseInput = [
    ...renderOpenAIHistoryAtWatermark(
      turns,
      inflight.lineage.parentTurnId,
      inflight.configuration.foldedThroughTurnId,
      toolHost?.specs,
    ),
    ...(inflight.inputItems as unknown as ResponseInputItem[]),
  ];

  const restored = restoreOpenAIState(inflight.providerState);
  const projection: ResponseProjection = {
    ...restored.projection,
    lastSequenceNumber: Math.max(
      restored.projection.lastSequenceNumber,
      inflight.lastSequenceNumber,
    ),
    ...(inflight.responseId === undefined
      ? {}
      : { responseId: inflight.responseId }),
    status: inflight.status,
  };
  const toolResults = new Map<string, NativeItem>(
    inflight.toolResults.map((entry) => [entry.callId, entry.item]),
  );

  return {
    sessionId: metadata.sessionId,
    turnId: inflight.turnId,
    background: inflight.configuration.background,
    baseInput,
    configuration: inflight.configuration,
    eventIndex: inflight.eventIndex,
    interactionIndex: inflight.interactionIndex,
    maxToolRounds,
    prefix: [...inflight.prefix],
    projection,
    snapshotDirty: false,
    terminal: restored.terminal,
    toolContext,
    toolHost,
    toolResults,
  };
}

function isToolBudgetExceededItem(item: NativeItem): boolean {
  if (item.type !== "function_call_output") return false;
  const parsed = parseToolArguments(item.output);
  if (!parsed || !isJsonObject(parsed.error)) return false;
  return parsed.error.code === TOOL_BUDGET_EXCEEDED_CODE;
}

export async function advanceOpenAIInteraction(
  run: ActiveOpenAIRun,
  completedStepItems: readonly NativeItem[],
  ctx: TurnExecutionController,
  deps: Pick<OpenAILocalToolStepDeps, "openContinuation" | "store">,
  options: { preempted?: boolean } = {},
): Promise<"terminated" | AsyncIterable<JsonObject>> {
  const preempted = options.preempted === true;
  const preemptedInteraction = run.interactionIndex;

  ctx.machine.enterStepBoundary();
  const rawSteer = ctx.machine.drainSteerQueue();
  const normalizedSteer =
    rawSteer.length > 0 || preempted
      ? normalizeSteerNativeItems(
          rawSteer,
          "openai",
          preempted ? DEFAULT_PREEMPT_FALLBACK_NOTE : undefined,
        )
      : [];

  run.prefix = [...run.prefix, ...completedStepItems, ...normalizedSteer];
  run.interactionIndex += 1;

  const nextInput = [
    ...run.baseInput,
    ...(run.prefix as unknown as ResponseInputItem[]),
  ];
  const nextRequest = requestFromSnapshot(
    run.configuration,
    nextInput,
    run.background,
  );
  const nextConfiguration = snapshotRunConfiguration(
    nextRequest,
    run.configuration.foldedThroughTurnId,
  );
  let metadata;
  try {
    metadata = await deps.store.beginInteraction(
      run.sessionId,
      run.turnId,
      run.interactionIndex,
      run.prefix,
      nextConfiguration,
    );
  } catch (error) {
    if (isTurnOwnershipLostError(error)) {
      const latest = await deps.store.getMetadata(run.sessionId);
      ctx.machine.markTerminal(coerceCancelledIfNonTerminal(latest.status));
      return "terminated";
    }
    throw error;
  }
  run.eventIndex = metadata.lastEventIndex;
  run.configuration = nextConfiguration;
  run.projection = createResponseProjection();
  run.snapshotDirty = false;
  run.terminal = undefined;
  run.toolResults.clear();

  ctx.rotateStepController();
  ctx.machine.beginNextStep(run.interactionIndex);
  if (preempted) {
    ctx.resolvePreemptedStep(preemptedInteraction);
  }

  return await deps.openContinuation(nextRequest);
}

export async function executeOpenAILocalToolStep(
  run: ActiveOpenAIRun,
  calls: readonly ExtractedFunctionCall[],
  ctx: TurnExecutionController,
  deps: OpenAILocalToolStepDeps,
): Promise<"terminated" | AsyncIterable<JsonObject>> {
  if (!run.toolHost) {
    throw new Error(
      "OpenAI response requested unsupported client function execution",
    );
  }

  ctx.machine.enterLocalTools();
  const priorOutputs = run.prefix.filter(
    (item) => item.type === "function_call_output",
  );
  if (priorOutputs.some(isToolBudgetExceededItem)) {
    const persisted = await deps.store.recordTurnOutput(
      run.sessionId,
      run.turnId,
      {
        ...(run.projection.responseId === undefined
          ? {}
          : { responseId: run.projection.responseId }),
        status: "incomplete",
        items: [...run.prefix, ...run.terminal!.items],
        response: {
          ...run.terminal?.response,
          localTermination: "tool_round_limit",
        },
        interactionIndex: run.interactionIndex,
      },
    );
    run.eventIndex = persisted.lastEventIndex;
    ctx.machine.markTerminal("incomplete");
    await ctx.channel.emit({
      kind: "terminal",
      sourceType: "local.tool_round_limit",
      ...(run.projection.responseId === undefined
        ? {}
        : { responseId: run.projection.responseId }),
      eventIndex: run.eventIndex,
      status: "incomplete",
    });
    return "terminated";
  }

  const budgetExceeded =
    run.interactionIndex >= run.maxToolRounds ||
    priorOutputs.length + calls.length >
      run.maxToolRounds * TOOL_CALLS_PER_ROUND;

  const outcome = await executeSandboxedToolBatches<ExtractedFunctionCall>({
    budgetExceeded,
    calls,
    ctx,
    interactionIndex: run.interactionIndex,
    sessionId: run.sessionId,
    store: deps.store,
    toolContext: run.toolContext,
    toolHost: run.toolHost,
    toolResults: run.toolResults,
    turnId: run.turnId,
    getCallId: (call) => call.callId,
    getToolName: (call) => call.name,
    parseArguments: (call) => {
      const parsed = parseToolArguments(call.rawArguments);
      if (parsed === undefined) {
        return {
          ok: false,
          result: {
            ok: false,
            error: {
              code: "arguments",
              message: "Function tool arguments must be a valid JSON object",
            },
          },
        };
      }
      return { ok: true, args: parsed };
    },
    buildOutputItem: (call, result) => ({
      type: "function_call_output",
      call_id: call.callId,
      output: JSON.stringify(result),
    }),
    buildEventIds: (call, callId) => ({ itemId: call.itemId, callId }),
    onEventIndex: (eventIndex) => {
      run.eventIndex = eventIndex;
    },
    onCancelTurn: deps.finalizeAbortedTurn,
    onCallerAborted: async () => {
      await deps.abortBetweenInteractions();
      return "terminated";
    },
  });
  if (outcome === "terminated") return "terminated";

  const completed = [
    ...run.terminal!.items,
    ...calls.map((call) => run.toolResults.get(call.callId)!),
  ];
  return await advanceOpenAIInteraction(run, completed, ctx, deps, {
    preempted: ctx.phase() === "PREEMPTING_STEP",
  });
}
