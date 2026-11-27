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
  type NormalizedEvent,
  type RunScopedToolContext,
  type TerminalStatus,
  type TurnExecutionController,
} from "@mas-chat/protocol";
import { GeminiAssembler, GeminiProtocolError } from "./reducer.js";
import { buildGeminiRequest, snapshotGeminiRequest } from "./request.js";
import type { GeminiRunStore } from "./store.js";

export interface ActiveGeminiRun {
  assembler: GeminiAssembler;
  baseInput: NativeItem[];
  cursor: string | undefined;
  eventIndex: number;
  foldedThroughTurnId: string | null | undefined;
  interactionIndex: number;
  maxToolRounds: number;
  prefix: NativeItem[];
  request: ReturnType<typeof buildGeminiRequest>;
  sessionId: string;
  toolContext: RunScopedToolContext | undefined;
  toolHost: LocalToolHost | undefined;
  toolResults: Map<string, NativeItem>;
  turnId: string;
}

export interface GeminiLocalToolStepDeps {
  commitTurn: () => Promise<void>;
  finalizeAbortedTurn: () => Promise<void>;
  idleTimeoutMs: number | undefined;
  openCreate: (
    request: ReturnType<typeof buildGeminiRequest>,
  ) => () => Promise<AsyncIterable<JsonObject>>;
  store: GeminiRunStore;
  terminalEvent: (sourceType: string) => NormalizedEvent;
}

function isToolBudgetExceeded(step: NativeItem): boolean {
  if (step.type !== "function_result" || !isJsonObject(step.result)) {
    return false;
  }
  const error = step.result.error;
  return isJsonObject(error) && error.code === TOOL_BUDGET_EXCEEDED_CODE;
}

export async function executeGeminiLocalToolStep(
  run: ActiveGeminiRun,
  ctx: TurnExecutionController,
  deps: GeminiLocalToolStepDeps,
): Promise<"terminated" | (() => Promise<AsyncIterable<JsonObject>>)> {
  if (!run.toolHost) {
    throw new GeminiProtocolError(
      "Gemini requested unsupported client tool execution",
    );
  }
  const calls = run.assembler
    .output()
    .filter((step) => step.type === "function_call");
  if (!calls.length) {
    throw new GeminiProtocolError(
      "Gemini requested client action without a function call",
    );
  }

  ctx.machine.enterLocalTools();
  const toolHost = run.toolHost;

  const priorResults = run.prefix.filter(
    (step) => step.type === "function_result",
  );
  if (priorResults.some(isToolBudgetExceeded)) {
    run.assembler.markToolRoundLimit();
    await deps.commitTurn();
    ctx.machine.markTerminal("incomplete");
    await ctx.channel.emit(deps.terminalEvent("local.tool_round_limit"));
    return "terminated";
  }

  const budgetExceeded =
    run.interactionIndex >= run.maxToolRounds ||
    priorResults.length + calls.length >
      run.maxToolRounds * TOOL_CALLS_PER_ROUND;

  const batches = partitionToolCallsByMutability(
    calls,
    (call) => String(call.name ?? ""),
    (name) => toolHost.definitionFor(name),
  );

  for (const batch of batches) {
    if (ctx.phase() === "CANCELLING_TURN") {
      await deps.finalizeAbortedTurn();
      return "terminated";
    }
    ctx.callerSignal?.throwIfAborted();
    const latestMeta = await deps.store.getMetadata(run.sessionId);
    if (latestMeta.activeTurnId !== run.turnId) {
      ctx.machine.markTerminal(latestMeta.status as TerminalStatus);
      return "terminated";
    }

    const pendingInBatch = batch.calls.filter(
      (call) => !run.toolResults.has(call.id as string),
    );
    if (pendingInBatch.length === 0) continue;

    const evaluateCall = async (
      call: NativeItem,
    ): Promise<{ call: NativeItem; result: JsonObject }> => {
      const callId = call.id as string;
      if (ctx.phase() === "PREEMPTING_STEP") {
        return {
          call,
          result: createPreemptedToolResult(),
        };
      }
      if (budgetExceeded) {
        return {
          call,
          result: createBudgetExceededToolResult(),
        };
      }
      try {
        const invocationId = `${run.sessionId}:${run.turnId}:${run.interactionIndex}:${callId}`;
        const result = await toolHost.execute(
          call.name as string,
          call.arguments as JsonObject,
          invocationId,
          ctx.stepSignal(),
          {
            ...run.toolContext,
            sessionId: run.sessionId,
            turnId: run.turnId,
            interactionIndex: run.interactionIndex,
          },
        );
        return { call, result };
      } catch (error) {
        if (ctx.phase() === "PREEMPTING_STEP") {
          return {
            call,
            result: createPreemptedToolResult(),
          };
        }
        throw error;
      }
    };

    let evaluated: Array<{ call: NativeItem; result: JsonObject }>;
    try {
      if (batch.parallel) {
        evaluated = await Promise.all(pendingInBatch.map(evaluateCall));
      } else {
        evaluated = [];
        for (const call of pendingInBatch) {
          if (ctx.phase() === "CANCELLING_TURN") break;
          ctx.callerSignal?.throwIfAborted();
          evaluated.push(await evaluateCall(call));
        }
      }
    } catch (error) {
      if (ctx.phase() === "CANCELLING_TURN") {
        await deps.finalizeAbortedTurn();
        return "terminated";
      }
      throw error;
    }

    if (ctx.phase() === "CANCELLING_TURN") {
      await deps.finalizeAbortedTurn();
      return "terminated";
    }
    ctx.callerSignal?.throwIfAborted();

    for (const { call, result } of evaluated) {
      const checkMeta = await deps.store.getMetadata(run.sessionId);
      if (checkMeta.activeTurnId !== run.turnId) {
        ctx.machine.markTerminal(checkMeta.status as TerminalStatus);
        return "terminated";
      }
      const callId = call.id as string;
      const item: NativeItem = {
        type: "function_result",
        call_id: callId,
        name: call.name!,
        result,
        is_error: result.ok === false,
      };
      const metadata = await deps.store.recordToolResult(
        run.sessionId,
        run.turnId,
        run.interactionIndex,
        callId,
        item,
      );
      run.eventIndex = metadata.lastEventIndex;
      run.toolResults.set(callId, item);
      await ctx.channel.emit({
        kind: "tool",
        sourceType: "local.tool.result",
        eventIndex: run.eventIndex,
        itemId: `${run.turnId}:tool:${run.interactionIndex}:${callId}`,
        callId: `${run.assembler.streamId}:call:${run.assembler.outputOffset}:${callId}`,
        toolType: "function_result",
        ...(typeof call.name === "string" ? { name: call.name } : {}),
        status: result.ok === false ? "failed" : "completed",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          ...(typeof call.name === "string" ? { name: call.name } : {}),
          ...(isJsonObject(call.arguments)
            ? { arguments: call.arguments }
            : {}),
          result,
        }),
      });
    }
  }

  if (ctx.phase() === "CANCELLING_TURN") {
    await deps.finalizeAbortedTurn();
    return "terminated";
  }
  ctx.callerSignal?.throwIfAborted();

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
          "gemini",
          wasPreempting ? DEFAULT_PREEMPT_FALLBACK_NOTE : undefined,
        )
      : [];

  const completed = [
    ...run.assembler.output(),
    ...calls.map((call) => run.toolResults.get(call.id as string)!),
    ...normalizedSteer,
  ];
  run.prefix = [...run.prefix, ...completed];
  run.interactionIndex += 1;

  const nextSubmittedInput = [...run.baseInput, ...run.prefix];
  const request = {
    ...run.request,
    input: nextSubmittedInput as ReturnType<typeof buildGeminiRequest>["input"],
  };
  const metadata = await deps.store.beginInteraction(
    run.sessionId,
    run.turnId,
    run.interactionIndex,
    run.prefix,
    snapshotGeminiRequest(
      request,
      deps.idleTimeoutMs,
      run.foldedThroughTurnId,
    ),
  );
  run.eventIndex = metadata.lastEventIndex;
  run.request = request;
  run.cursor = undefined;
  run.toolResults.clear();
  run.assembler = new GeminiAssembler(
    run.turnId,
    nextSubmittedInput,
    run.prefix.length,
  );

  ctx.rotateStepController();
  ctx.machine.beginNextStep(run.interactionIndex);
  if (wasPreempting) {
    ctx.resolvePreemptedStep(preemptedInteraction);
  }

  return deps.openCreate(request);
}
