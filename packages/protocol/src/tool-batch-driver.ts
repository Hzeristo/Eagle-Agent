import { Data } from "effect";
import type {
  LocalToolDefinition,
  ToolExecutionBatch,
  ToolMutability,
} from "./tool-host.js";
import type { JsonObject } from "./types.js";

export const TOOL_CALLS_PER_ROUND = 4;
export const DEFAULT_IDENTICAL_CALL_STREAK_LIMIT = 3;
export const TOOL_BUDGET_EXCEEDED_CODE = "tool_budget_exceeded";
export const TOOL_BUDGET_EXCEEDED_MESSAGE =
  "Local tool budget reached for this turn. Stop calling local tools and answer directly from the evidence already gathered.";

export interface IdenticalCallLoopState {
  readonly lastKey: string | null;
  readonly seenCallIds: readonly string[];
  readonly streak: number;
}

export interface IdenticalCallDecision {
  readonly blocked: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly steerWarning?: string;
  readonly streak: number;
  readonly terminateTurn?: boolean;
}

export function emptyIdenticalCallLoopState(): IdenticalCallLoopState {
  return { lastKey: null, streak: 0, seenCallIds: [] };
}

export function evaluateIdenticalCallLoop(
  state: IdenticalCallLoopState,
  attempt: { readonly callId: string; readonly canonicalArgs: string; readonly toolName: string },
  limit: number = DEFAULT_IDENTICAL_CALL_STREAK_LIMIT,
): { readonly decision: IdenticalCallDecision; readonly nextState: IdenticalCallLoopState } {
  const effectiveLimit = Math.max(2, Math.trunc(limit));
  if (attempt.callId && state.seenCallIds.includes(attempt.callId)) {
    return { nextState: state, decision: { blocked: false, streak: state.streak } };
  }
  const seenCallIds = attempt.callId ? [...state.seenCallIds, attempt.callId] : state.seenCallIds;
  const key = `${attempt.toolName}\0${attempt.canonicalArgs}`;
  if (state.lastKey !== key) {
    return { nextState: { lastKey: key, streak: 1, seenCallIds }, decision: { blocked: false, streak: 1 } };
  }
  const nextStreak = state.streak + 1;
  const nextState: IdenticalCallLoopState = { lastKey: key, streak: nextStreak, seenCallIds };
  if (nextStreak < effectiveLimit) return { nextState, decision: { blocked: false, streak: nextStreak } };
  if (nextStreak === effectiveLimit) {
    return {
      nextState,
      decision: {
        blocked: true,
        streak: nextStreak,
        code: "identical_tool_call_loop",
        message: `Tool '${attempt.toolName}' was called ${nextStreak} consecutive times with identical arguments. Synthesize from gathered evidence or call ask_parent if blocked.`,
        steerWarning: `Loop guard: '${attempt.toolName}' repeated ${nextStreak} consecutive times with identical arguments. Synthesize or call ask_parent.`,
      },
    };
  }
  return {
    nextState,
    decision: {
      blocked: true,
      streak: nextStreak,
      terminateTurn: true,
      code: "identical_tool_call_loop",
      message: `Turn terminated after ${nextStreak} consecutive identical calls to '${attempt.toolName}'.`,
    },
  };
}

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

export function createPreemptedToolResult(partialResult?: JsonObject): JsonObject {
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
      batches.push({ parallel: currentReadOnly.length > 1, calls: currentReadOnly });
      currentReadOnly = [];
    }
  };

  for (const call of calls) {
    const args = getParsedArguments?.(call);
    const resolved = resolveDefinitionOrMutability(getToolName(call), args);
    const mutability = typeof resolved === "string" ? resolved : resolved?.mutability;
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

export type ParsedToolCallArguments =
  | { readonly args: JsonObject; readonly ok: true }
  | { readonly ok: false; readonly result: JsonObject };
