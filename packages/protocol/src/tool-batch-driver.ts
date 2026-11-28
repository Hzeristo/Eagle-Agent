import type {
  LocalToolDefinition,
  LocalToolHost,
  ToolExecutionBatch,
  ToolMutability,
  ToolSubActivityEvent,
} from "./tool-host.js";
import { extractToolActivityDescriptor } from "./tool-specs.js";
import { coerceCancelledIfNonTerminal } from "./turn-driver.js";
import type { TurnExecutionController } from "./turn-execution.js";
import type {
  JsonObject,
  NativeItem,
  RunScopedToolContext,
  TerminalStatus,
  TurnRunStore,
} from "./types.js";

export const TOOL_CALLS_PER_ROUND = 4;
export const TOOL_BUDGET_EXCEEDED_CODE = "tool_budget_exceeded";
export const TOOL_BUDGET_EXCEEDED_MESSAGE =
  "Local tool budget reached for this turn. Stop calling local tools and answer directly from the evidence already gathered.";

export class ToolPreemptedError extends Error {
  readonly partialResult: JsonObject;

  constructor(
    partialResult: JsonObject = {},
    message = "Tool execution was preempted by user steering.",
  ) {
    super(message);
    this.name = "ToolPreemptedError";
    this.partialResult = partialResult;
  }
}

export function createPreemptedToolResult(
  partialResult?: JsonObject,
): JsonObject {
  return {
    ...(partialResult ?? {}),
    ok: false,
    error: {
      code: "preempted",
      kind: "aborted",
      message: "Tool execution was preempted by user steering.",
    },
  };
}

export function createBudgetExceededToolResult(): JsonObject {
  return {
    ok: false,
    error: {
      code: TOOL_BUDGET_EXCEEDED_CODE,
      kind: "budget_expiry",
      message: TOOL_BUDGET_EXCEEDED_MESSAGE,
    },
  };
}

/**
 * Groups contiguous `mutability === "read_only"` tool calls into concurrent `Promise.all`
 * batches while isolating `append_only`, `state_mutating`, and unknown calls into serial steps.
 */
export function partitionToolCallsByMutability<T>(
  calls: readonly T[],
  getToolName: (call: T) => string,
  resolveDefinitionOrMutability: (
    name: string,
    args?: JsonObject,
  ) => LocalToolDefinition | ToolMutability | undefined,
  getParsedArguments?: (call: T) => JsonObject | undefined,
): ToolExecutionBatch<T>[] {
  const batches: ToolExecutionBatch<T>[] = [];
  let currentReadOnly: T[] = [];

  const flushReadOnly = () => {
    if (currentReadOnly.length > 0) {
      batches.push({
        parallel: currentReadOnly.length > 1,
        calls: currentReadOnly,
      });
      currentReadOnly = [];
    }
  };

  for (const call of calls) {
    const args = getParsedArguments?.(call);
    const resolved = resolveDefinitionOrMutability(getToolName(call), args);
    const mutability =
      typeof resolved === "string" ? resolved : resolved?.mutability;
    if (mutability === "read_only") {
      currentReadOnly.push(call);
    } else {
      flushReadOnly();
      batches.push({ parallel: false, calls: [call] });
    }
  }

  flushReadOnly();
  return batches;
}

export function isTurnOwnershipLostError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { readonly code?: unknown }).code === "turn_ownership_lost"
  );
}

export function coerceTerminalStatus(status: unknown): TerminalStatus {
  return coerceCancelledIfNonTerminal(status);
}

export type ParsedToolCallArguments =
  | { readonly args: JsonObject; readonly ok: true }
  | { readonly ok: false; readonly result: JsonObject };

export interface SandboxedToolBatchDriverOptions<TCall> {
  readonly budgetExceeded: boolean;
  readonly buildEventIds: (
    call: TCall,
    callId: string,
  ) => { readonly callId: string; readonly itemId: string };
  readonly buildOutputItem: (call: TCall, result: JsonObject) => NativeItem;
  readonly calls: readonly TCall[];
  readonly ctx: TurnExecutionController;
  readonly getCallId: (call: TCall) => string;
  readonly getToolName: (call: TCall) => string;
  readonly interactionIndex: number;
  readonly onCallerAborted: () => Promise<"terminated">;
  readonly onCancelTurn: () => Promise<void>;
  readonly onEventIndex: (eventIndex: number) => void;
  readonly parseArguments: (call: TCall) => ParsedToolCallArguments;
  readonly sessionId: string;
  readonly store: TurnRunStore;
  readonly toolContext: RunScopedToolContext | undefined;
  readonly toolHost: LocalToolHost;
  readonly toolResults: Map<string, NativeItem>;
  readonly turnId: string;
}

/**
 * Provider-independent sandboxed local tool step driver with stable `:sub:n` IDs (`P0-6`),
 * Gear 3 `ToolPreemptedError` partial-output preservation, and durable `recordToolResult` sealing.
 */
export async function executeSandboxedToolBatches<TCall>(
  options: SandboxedToolBatchDriverOptions<TCall>,
): Promise<"completed" | "terminated"> {
  const {
    budgetExceeded,
    buildEventIds,
    buildOutputItem,
    calls,
    ctx,
    getCallId,
    getToolName,
    interactionIndex,
    onCallerAborted,
    onCancelTurn,
    onEventIndex,
    parseArguments,
    sessionId,
    store,
    toolContext,
    toolHost,
    toolResults,
    turnId,
  } = options;

  const parsedByCall = new Map<TCall, ParsedToolCallArguments>();
  for (const call of calls) parsedByCall.set(call, parseArguments(call));

  const batches = partitionToolCallsByMutability(
    calls,
    getToolName,
    (name, args) =>
      args !== undefined && toolHost.resolveCallMutability
        ? toolHost.resolveCallMutability(name, args)
        : toolHost.definitionFor(name),
    (call) => {
      const p = parsedByCall.get(call);
      return p?.ok ? p.args : undefined;
    },
  );

  for (const batch of batches) {
    if (ctx.phase() === "CANCELLING_TURN") {
      await onCancelTurn();
      return "terminated";
    }
    if (ctx.callerSignal?.aborted) return await onCallerAborted();

    const latestMeta = await store.getMetadata(sessionId);
    if (latestMeta.activeTurnId !== turnId) {
      ctx.machine.markTerminal(coerceCancelledIfNonTerminal(latestMeta.status));
      return "terminated";
    }

    const pendingInBatch = batch.calls.filter(
      (call) => !toolResults.has(getCallId(call)),
    );
    if (pendingInBatch.length === 0) continue;

    const evaluateCall = async (call: TCall) => {
      const parsed = parsedByCall.get(call) ?? parseArguments(call);
      if (!parsed.ok) return { call, parsedArgs: undefined, result: parsed.result };
      if (ctx.phase() === "PREEMPTING_STEP") {
        return { call, parsedArgs: parsed.args, result: createPreemptedToolResult() };
      }
      if (budgetExceeded) {
        return { call, parsedArgs: parsed.args, result: createBudgetExceededToolResult() };
      }

      const rawCallId = getCallId(call);
      const parentIds = buildEventIds(call, rawCallId);
      const invocationId = `${sessionId}:${turnId}:${interactionIndex}:${rawCallId}`;
      let nextSubSeq = 0;
      const subCallSeqByCallId = new Map<string, number>();
      let openAnonymousSeq: number | undefined;

      const emitProgress = (sub: ToolSubActivityEvent): void => {
        let seq: number;
        let subCallId: string;
        if (sub.callId !== undefined && sub.callId !== "") {
          const existing = subCallSeqByCallId.get(sub.callId);
          seq = existing ?? ++nextSubSeq;
          if (existing === undefined) subCallSeqByCallId.set(sub.callId, seq);
          subCallId = sub.callId;
        } else if (sub.status === "in_progress") {
          seq = ++nextSubSeq;
          openAnonymousSeq = seq;
          subCallId = `${parentIds.callId}:sub:${seq}`;
        } else {
          seq = openAnonymousSeq ?? ++nextSubSeq;
          openAnonymousSeq = undefined;
          subCallId = `${parentIds.callId}:sub:${seq}`;
        }

        const subToolType =
          sub.status === "in_progress" ? "function_call" : "function_result";
        ctx.channel.emitBuffered({
          kind: "tool",
          sourceType:
            sub.status === "in_progress"
              ? "local.tool.subcall"
              : "local.tool.subresult",
          itemId: `${parentIds.itemId}:sub:${seq}`,
          callId: subCallId,
          parentCallId: parentIds.callId,
          toolType: subToolType,
          name: sub.toolName,
          status: sub.status,
          descriptor:
            sub.descriptor ??
            extractToolActivityDescriptor({
              toolType: subToolType,
              name: sub.toolName,
              ...(sub.arguments ? { arguments: sub.arguments } : {}),
              ...(sub.result ? { result: sub.result } : {}),
            }),
        });
        toolContext?.emitProgress?.(sub);
      };

      try {
        const result = await toolHost.execute(
          getToolName(call),
          parsed.args,
          invocationId,
          ctx.stepSignal(),
          {
            ...toolContext,
            sessionId,
            turnId,
            interactionIndex,
            parentCallId: parentIds.callId,
            emitProgress,
          },
        );
        return { call, parsedArgs: parsed.args, result };
      } catch (error) {
        if (ctx.phase() === "PREEMPTING_STEP") {
          const partial =
            error instanceof ToolPreemptedError ? error.partialResult : undefined;
          return {
            call,
            parsedArgs: parsed.args,
            result: createPreemptedToolResult(partial),
          };
        }
        throw error;
      }
    };

    let evaluated: Array<{
      call: TCall;
      parsedArgs: JsonObject | undefined;
      result: JsonObject;
    }>;
    try {
      if (batch.parallel) {
        evaluated = await Promise.all(pendingInBatch.map(evaluateCall));
      } else {
        evaluated = [];
        for (const call of pendingInBatch) {
          if (ctx.phase() === "CANCELLING_TURN") break;
          if (ctx.callerSignal?.aborted) return await onCallerAborted();
          evaluated.push(await evaluateCall(call));
        }
      }
    } catch (error) {
      if (ctx.phase() === "CANCELLING_TURN") {
        await onCancelTurn();
        return "terminated";
      }
      if (ctx.callerSignal?.aborted) return await onCallerAborted();
      throw error;
    }

    if (ctx.phase() === "CANCELLING_TURN") {
      await onCancelTurn();
      return "terminated";
    }
    if (ctx.callerSignal?.aborted) return await onCallerAborted();

    for (const { call, parsedArgs, result } of evaluated) {
      const callId = getCallId(call);
      const outputItem = buildOutputItem(call, result);
      let metadata: Awaited<ReturnType<TurnRunStore["recordToolResult"]>>;
      try {
        metadata = await store.recordToolResult(
          sessionId,
          turnId,
          interactionIndex,
          callId,
          outputItem,
        );
      } catch (error) {
        if (isTurnOwnershipLostError(error)) {
          const latest = await store.getMetadata(sessionId);
          ctx.machine.markTerminal(coerceCancelledIfNonTerminal(latest.status));
          return "terminated";
        }
        throw error;
      }
      onEventIndex(metadata.lastEventIndex);
      toolResults.set(callId, outputItem);

      const ids = buildEventIds(call, callId);
      const toolName = getToolName(call);
      await ctx.channel.emit({
        kind: "tool",
        sourceType: "local.tool.result",
        eventIndex: metadata.lastEventIndex,
        itemId: ids.itemId,
        callId: ids.callId,
        toolType: "function_result",
        ...(toolName ? { name: toolName } : {}),
        status: result.ok === false ? "failed" : "completed",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          ...(toolName ? { name: toolName } : {}),
          ...(parsedArgs ? { arguments: parsedArgs } : {}),
          result,
        }),
      });
    }
  }

  if (ctx.phase() === "CANCELLING_TURN") {
    await onCancelTurn();
    return "terminated";
  }
  if (ctx.callerSignal?.aborted) return await onCallerAborted();
  return "completed";
}
