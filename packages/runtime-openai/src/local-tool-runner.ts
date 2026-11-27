import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
} from "openai/resources/responses/responses";
import {
  createBudgetExceededToolResult,
  createPreemptedToolResult,
  DEFAULT_PREEMPT_FALLBACK_NOTE,
  extractToolActivityDescriptor,
  isJsonObject,
  normalizeSteerNativeItems,
  partitionToolCallsByMutability,
  TOOL_BUDGET_EXCEEDED_CODE,
  TOOL_CALLS_PER_ROUND,
  type JsonObject,
  type LocalToolHost,
  type NativeItem,
  type RunConfigurationSnapshot,
  type RunScopedToolContext,
  type TerminalStatus,
  type TurnExecutionController,
} from "@mas-chat/protocol";
import {
  createResponseProjection,
  parseToolArguments,
  type ExtractedFunctionCall,
  type ResponseProjection,
  type TerminalResponse,
} from "./reducer.js";
import { snapshotRunConfiguration } from "./request.js";
import type { OpenAIRunStore } from "./store.js";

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
  requestFromSnapshot: (
    configuration: RunConfigurationSnapshot,
    input: ResponseInputItem[],
    background: boolean,
  ) => ResponseCreateParamsStreaming;
  store: OpenAIRunStore;
}

function isToolBudgetExceededItem(item: NativeItem): boolean {
  if (item.type !== "function_call_output") return false;
  const parsed = parseToolArguments(item.output);
  if (!parsed || !isJsonObject(parsed.error)) return false;
  return parsed.error.code === TOOL_BUDGET_EXCEEDED_CODE;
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
  const toolHost = run.toolHost;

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

  const batches = partitionToolCallsByMutability(
    calls,
    (call) => call.name,
    (name) => toolHost.definitionFor(name),
  );

  for (const batch of batches) {
    if (ctx.phase() === "CANCELLING_TURN") {
      await deps.finalizeAbortedTurn();
      return "terminated";
    }
    if (ctx.callerSignal?.aborted) {
      await deps.abortBetweenInteractions();
      return "terminated";
    }
    const latestMeta = await deps.store.getMetadata(run.sessionId);
    if (latestMeta.activeTurnId !== run.turnId) {
      ctx.machine.markTerminal(latestMeta.status as TerminalStatus);
      return "terminated";
    }

    const pendingInBatch = batch.calls.filter(
      (call) => !run.toolResults.has(call.callId),
    );
    if (pendingInBatch.length === 0) continue;

    const evaluateCall = async (
      call: ExtractedFunctionCall,
    ): Promise<{
      call: ExtractedFunctionCall;
      parsedArgs: JsonObject | undefined;
      result: JsonObject;
    }> => {
      const parsedArgs = parseToolArguments(call.rawArguments);
      if (parsedArgs === undefined) {
        return {
          call,
          parsedArgs: undefined,
          result: {
            ok: false,
            error: {
              code: "arguments",
              message: "Function tool arguments must be a valid JSON object",
            },
          },
        };
      }
      if (ctx.phase() === "PREEMPTING_STEP") {
        return {
          call,
          parsedArgs,
          result: createPreemptedToolResult(),
        };
      }
      if (budgetExceeded) {
        return {
          call,
          parsedArgs,
          result: createBudgetExceededToolResult(),
        };
      }
      try {
        const invocationId = `${run.sessionId}:${run.turnId}:${run.interactionIndex}:${call.callId}`;
        const result = await toolHost.execute(
          call.name,
          parsedArgs,
          invocationId,
          ctx.stepSignal(),
          {
            ...run.toolContext,
            sessionId: run.sessionId,
            turnId: run.turnId,
            interactionIndex: run.interactionIndex,
          },
        );
        return { call, parsedArgs, result };
      } catch (error) {
        if (ctx.phase() === "PREEMPTING_STEP") {
          return {
            call,
            parsedArgs,
            result: createPreemptedToolResult(),
          };
        }
        throw error;
      }
    };

    let evaluated: Array<{
      call: ExtractedFunctionCall;
      parsedArgs: JsonObject | undefined;
      result: JsonObject;
    }>;
    try {
      if (batch.parallel) {
        evaluated = await Promise.all(pendingInBatch.map(evaluateCall));
      } else {
        evaluated = [];
        for (const call of pendingInBatch) {
          if (
            ctx.phase() === "CANCELLING_TURN" ||
            ctx.callerSignal?.aborted
          ) {
            break;
          }
          evaluated.push(await evaluateCall(call));
        }
      }
    } catch (error) {
      if (ctx.phase() === "CANCELLING_TURN") {
        await deps.finalizeAbortedTurn();
        return "terminated";
      }
      if (ctx.callerSignal?.aborted) {
        await deps.abortBetweenInteractions();
        return "terminated";
      }
      throw error;
    }

    if (ctx.phase() === "CANCELLING_TURN") {
      await deps.finalizeAbortedTurn();
      return "terminated";
    }
    if (ctx.callerSignal?.aborted) {
      await deps.abortBetweenInteractions();
      return "terminated";
    }

    for (const { call, parsedArgs, result } of evaluated) {
      const checkMeta = await deps.store.getMetadata(run.sessionId);
      if (checkMeta.activeTurnId !== run.turnId) {
        ctx.machine.markTerminal(checkMeta.status as TerminalStatus);
        return "terminated";
      }
      const outputItem: NativeItem = {
        type: "function_call_output",
        call_id: call.callId,
        output: JSON.stringify(result),
      };
      const metadata = await deps.store.recordToolResult(
        run.sessionId,
        run.turnId,
        run.interactionIndex,
        call.callId,
        outputItem,
      );
      run.eventIndex = metadata.lastEventIndex;
      run.toolResults.set(call.callId, outputItem);

      await ctx.channel.emit({
        kind: "tool",
        sourceType: "local.tool.result",
        eventIndex: run.eventIndex,
        itemId: call.itemId,
        callId: call.callId,
        toolType: "function_result",
        name: call.name,
        status: result.ok === false ? "failed" : "completed",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: call.name,
          ...(parsedArgs ? { arguments: parsedArgs } : {}),
          result,
        }),
      });
    }
  }

  if (ctx.phase() === "CANCELLING_TURN") {
    await deps.finalizeAbortedTurn();
    return "terminated";
  }
  if (ctx.callerSignal?.aborted) {
    await deps.abortBetweenInteractions();
    return "terminated";
  }
  const postToolsMeta = await deps.store.getMetadata(run.sessionId);
  if (postToolsMeta.activeTurnId !== run.turnId) {
    ctx.machine.markTerminal(postToolsMeta.status as TerminalStatus);
    return "terminated";
  }

  const wasPreempting = ctx.phase() === "PREEMPTING_STEP";
  const preemptedInteraction = run.interactionIndex;

  ctx.machine.enterStepBoundary();
  const rawSteer = ctx.machine.drainSteerQueue();
  const normalizedSteer =
    rawSteer.length > 0 || wasPreempting
      ? normalizeSteerNativeItems(
          rawSteer,
          "openai",
          wasPreempting ? DEFAULT_PREEMPT_FALLBACK_NOTE : undefined,
        )
      : [];

  const completed = [
    ...run.terminal!.items,
    ...calls.map((call) => run.toolResults.get(call.callId)!),
    ...normalizedSteer,
  ];
  run.prefix = [...run.prefix, ...completed];
  run.interactionIndex += 1;

  const nextInput = [
    ...run.baseInput,
    ...(run.prefix as unknown as ResponseInputItem[]),
  ];
  const nextRequest = deps.requestFromSnapshot(
    run.configuration,
    nextInput,
    run.background,
  );
  const nextConfiguration = snapshotRunConfiguration(
    nextRequest,
    run.configuration.foldedThroughTurnId,
  );
  const metadata = await deps.store.beginInteraction(
    run.sessionId,
    run.turnId,
    run.interactionIndex,
    run.prefix,
    nextConfiguration,
  );
  run.eventIndex = metadata.lastEventIndex;
  run.configuration = nextConfiguration;
  run.projection = createResponseProjection();
  run.terminal = undefined;
  run.toolResults.clear();

  ctx.rotateStepController();
  ctx.machine.beginNextStep(run.interactionIndex);
  if (wasPreempting) {
    ctx.resolvePreemptedStep(preemptedInteraction);
  }

  return await deps.openContinuation(nextRequest);
}
