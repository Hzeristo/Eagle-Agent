import { Data, Effect } from "effect";
import type {
  LocalToolDefinition,
  LocalToolHost,
  ToolExecutionBatch,
  ToolMutability,
  ToolSubActivityEvent,
} from "./tool-host.js";
import { extractToolActivityDescriptor } from "./tool-specs.js";
import { coerceCancelledIfNonTerminal } from "./turn-driver.js";
import {
  tryPromiseEffect,
  type TurnExecutionController,
} from "./turn-execution.js";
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

export class ToolPreemptedError extends Data.TaggedError("ToolPreemptedError")<{
  readonly message: string;
  readonly partialResult: JsonObject;
}> {
  constructor(
    partialResult: JsonObject = {},
    message = "Tool execution was preempted by user steering.",
  ) {
    super({ message, partialResult });
    this.name = "ToolPreemptedError";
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

  const flushReadOnly = (): void => {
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
  readonly onCallerAborted: () => Effect.Effect<unknown, unknown>;
  readonly onCancelTurn: () => Effect.Effect<void, unknown>;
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
 * Provider-independent sandboxed local tool step `Effect` driver with `Effect.forEach`
 * concurrency, stable `:sub:n` IDs (`P0-6`), Gear 3 `ToolPreemptedError` partial-output
 * preservation, and durable `recordToolResult` sealing.
 */
export function executeSandboxedToolBatches<TCall>(
  options: SandboxedToolBatchDriverOptions<TCall>,
): Effect.Effect<"completed" | "terminated", unknown> {
  return Effect.gen(function* () {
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

    const evaluateCall = (
      call: TCall,
      serialGuard: boolean,
    ): Effect.Effect<
      | { call: TCall; parsedArgs: JsonObject | undefined; result: JsonObject }
      | undefined,
      unknown
    > =>
      Effect.gen(function* () {
        if (
          serialGuard &&
          (ctx.phase() === "CANCELLING_TURN" || ctx.callerSignal?.aborted)
        ) {
          return undefined;
        }
        const parsed = parsedByCall.get(call) ?? parseArguments(call);
        if (!parsed.ok) {
          return { call, parsedArgs: undefined, result: parsed.result };
        }
        if (ctx.phase() === "PREEMPTING_STEP") {
          return {
            call,
            parsedArgs: parsed.args,
            result: createPreemptedToolResult(),
          };
        }
        if (budgetExceeded) {
          return {
            call,
            parsedArgs: parsed.args,
            result: createBudgetExceededToolResult(),
          };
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

        return yield* tryPromiseEffect(() =>
          toolHost.execute(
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
          ),
        ).pipe(
          Effect.map((result) => ({ call, parsedArgs: parsed.args, result })),
          Effect.catchIf(
            () => ctx.phase() === "PREEMPTING_STEP",
            (error) =>
              Effect.succeed({
                call,
                parsedArgs: parsed.args,
                result: createPreemptedToolResult(
                  error instanceof ToolPreemptedError
                    ? error.partialResult
                    : undefined,
                ),
              }),
          ),
        );
      });

    const checkTermination = (): Effect.Effect<
      "terminated" | undefined,
      unknown
    > =>
      Effect.gen(function* () {
        if (ctx.phase() === "CANCELLING_TURN") {
          yield* onCancelTurn();
          return "terminated" as const;
        }
        if (ctx.callerSignal?.aborted) {
          yield* onCallerAborted();
          return "terminated" as const;
        }
        return undefined;
      });

    for (const batch of batches) {
      if ((yield* checkTermination()) === "terminated") return "terminated";

      const latestMeta = yield* tryPromiseEffect(() =>
        store.getMetadata(sessionId),
      );
      if (latestMeta.activeTurnId !== turnId) {
        ctx.machine.markTerminal(coerceCancelledIfNonTerminal(latestMeta.status));
        return "terminated";
      }

      const pendingInBatch = batch.calls.filter(
        (call) => !toolResults.has(getCallId(call)),
      );
      if (pendingInBatch.length === 0) continue;

      const evaluatedOrTerminated = yield* Effect.forEach(
        pendingInBatch,
        (call) => evaluateCall(call, !batch.parallel),
        { concurrency: batch.parallel ? "unbounded" : 1 },
      ).pipe(
        Effect.catch((error) =>
          checkTermination().pipe(
            Effect.flatMap((term) =>
              term === "terminated"
                ? Effect.succeed("terminated" as const)
                : Effect.fail(error),
            ),
          ),
        ),
      );
      if (evaluatedOrTerminated === "terminated") return "terminated";
      if ((yield* checkTermination()) === "terminated") return "terminated";

      for (const entry of evaluatedOrTerminated) {
        if (!entry) continue;
        const { call, parsedArgs, result } = entry;
        const callId = getCallId(call);
        const outputItem = buildOutputItem(call, result);
        const persistedOrLost = yield* tryPromiseEffect(() =>
          store.recordToolResult(
            sessionId,
            turnId,
            interactionIndex,
            callId,
            outputItem,
          ),
        ).pipe(
          Effect.catchIf(isTurnOwnershipLostError, () =>
            tryPromiseEffect(() => store.getMetadata(sessionId)).pipe(
              Effect.map((latest) => {
                ctx.machine.markTerminal(
                  coerceCancelledIfNonTerminal(latest.status),
                );
                return "terminated" as const;
              }),
            ),
          ),
        );
        if (persistedOrLost === "terminated") return "terminated";

        onEventIndex(persistedOrLost.lastEventIndex);
        toolResults.set(callId, outputItem);

        const ids = buildEventIds(call, callId);
        const toolName = getToolName(call);
        yield* ctx.channel.emit({
          kind: "tool",
          sourceType: "local.tool.result",
          eventIndex: persistedOrLost.lastEventIndex,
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

    return (yield* checkTermination()) ?? "completed";
  });
}
