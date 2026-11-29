import { Effect } from "effect";
import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import {
  advanceTurnInteractionEffect,
  executeSandboxedToolBatches,
  isJsonObject,
  resolveTurns,
  TOOL_BUDGET_EXCEEDED_CODE,
  TOOL_CALLS_PER_ROUND,
  tryPromiseEffect,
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
  abortBetweenInteractions: () => Effect.Effect<void, unknown>;
  finalizeAbortedTurn: () => Effect.Effect<void, unknown>;
  openContinuation: (
    request: ResponseCreateParamsStreaming,
  ) => Effect.Effect<AsyncIterable<JsonObject>, unknown>;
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
  const baseInput = [
    ...renderOpenAIHistoryAtWatermark(
      resolveTurns(records),
      inflight.lineage.parentTurnId,
      inflight.configuration.foldedThroughTurnId,
      toolHost?.specs,
    ),
    ...(inflight.inputItems as unknown as ResponseInputItem[]),
  ];
  const restored = restoreOpenAIState(inflight.providerState);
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
    projection: {
      ...restored.projection,
      lastSequenceNumber: Math.max(
        restored.projection.lastSequenceNumber,
        inflight.lastSequenceNumber,
      ),
      ...(inflight.responseId === undefined
        ? {}
        : { responseId: inflight.responseId }),
      status: inflight.status,
    },
    snapshotDirty: false,
    terminal: restored.terminal,
    toolContext,
    toolHost,
    toolResults: new Map(inflight.toolResults.map((e) => [e.callId, e.item])),
  };
}

function isToolBudgetExceededItem(item: NativeItem): boolean {
  if (item.type !== "function_call_output") return false;
  const parsed = parseToolArguments(item.output);
  return (
    parsed !== undefined &&
    isJsonObject(parsed.error) &&
    parsed.error.code === TOOL_BUDGET_EXCEEDED_CODE
  );
}

export function advanceOpenAIInteractionEffect(
  run: ActiveOpenAIRun,
  completedStepItems: readonly NativeItem[],
  ctx: TurnExecutionController,
  deps: Pick<OpenAILocalToolStepDeps, "openContinuation" | "store">,
  options: { preempted?: boolean } = {},
): Effect.Effect<"terminated" | AsyncIterable<JsonObject>, unknown> {
  return Effect.gen(function* () {
    const advanced = yield* advanceTurnInteractionEffect({
      sessionId: run.sessionId,
      turnId: run.turnId,
      provider: "openai",
      prefix: run.prefix,
      interactionIndex: run.interactionIndex,
      completedStepItems,
      ctx,
      store: deps.store,
      preempted: options.preempted === true,
      buildNextStep: (nextPrefix) => {
        const nextRequest = requestFromSnapshot(
          run.configuration,
          [...run.baseInput, ...(nextPrefix as unknown as ResponseInputItem[])],
          run.background,
        );
        return {
          configuration: snapshotRunConfiguration(
            nextRequest,
            run.configuration.foldedThroughTurnId,
          ),
          prepared: nextRequest,
        };
      },
    });
    if (advanced.kind === "terminated") return "terminated";

    run.prefix = advanced.prefix;
    run.interactionIndex = advanced.interactionIndex;
    run.eventIndex = advanced.metadata.lastEventIndex;
    run.configuration = advanced.configuration;
    run.projection = createResponseProjection();
    run.snapshotDirty = false;
    run.terminal = undefined;
    run.toolResults.clear();

    return yield* deps.openContinuation(advanced.prepared);
  });
}

export function executeOpenAILocalToolStepEffect(
  run: ActiveOpenAIRun,
  calls: readonly ExtractedFunctionCall[],
  ctx: TurnExecutionController,
  deps: OpenAILocalToolStepDeps,
): Effect.Effect<"terminated" | AsyncIterable<JsonObject>, unknown> {
  return Effect.gen(function* () {
    if (!run.toolHost) {
      return yield* Effect.fail(
        new Error("OpenAI response requested unsupported client function execution"),
      );
    }

    ctx.machine.enterLocalTools();
    const priorOutputs = run.prefix.filter(
      (item) => item.type === "function_call_output",
    );
    if (priorOutputs.some(isToolBudgetExceededItem)) {
      const persisted = yield* tryPromiseEffect(() =>
        deps.store.recordTurnOutput(run.sessionId, run.turnId, {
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
        }),
      );
      run.eventIndex = persisted.lastEventIndex;
      ctx.machine.markTerminal("incomplete");
      yield* ctx.channel.emit({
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

    const outcome = yield* executeSandboxedToolBatches<ExtractedFunctionCall>({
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
        return parsed === undefined
          ? {
              ok: false,
              result: {
                ok: false,
                error: {
                  code: "arguments",
                  message: "Function tool arguments must be a valid JSON object",
                },
              },
            }
          : { ok: true, args: parsed };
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
      onCallerAborted: deps.abortBetweenInteractions,
    });
    if (outcome === "terminated") return "terminated";

    return yield* advanceOpenAIInteractionEffect(
      run,
      [
        ...run.terminal!.items,
        ...calls.map((call) => run.toolResults.get(call.callId)!),
      ],
      ctx,
      deps,
      { preempted: ctx.phase() === "PREEMPTING_STEP" },
    );
  });
}
