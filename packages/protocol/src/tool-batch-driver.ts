import { Data } from "effect";
import type {
  LocalToolDefinition,
  ToolExecutionBatch,
  ToolMutability,
} from "./tool-host.js";
import { coerceCancelledIfNonTerminal } from "./turn-state-machine.js";
import type { JsonObject, TerminalStatus } from "./types.js";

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
