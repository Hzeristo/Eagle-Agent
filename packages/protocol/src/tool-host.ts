import type {
  JsonObject,
  NativeItem,
  RunScopedToolContext,
  TerminalStatus,
  TurnRunStore,
} from "./index.js";
import {
  extractToolActivityDescriptor,
  type ProtocolToolSpec,
} from "./tool-specs.js";
import type { TurnExecutionController } from "./turn-execution.js";

/**
 * Capability-governed local tool scopes (`daemon-architecture-design.md` §4.3),
 * including active Resident Bot / Worker scopes and reserved non-coding extension slots.
 */
export type ToolCapabilityScope =
  | "public_web"
  | "personal_memory"
  | "working_board"
  | "worker_control"
  | "graph_recall"
  | "local_vault_ro"
  | "academic_api"
  | "sandbox_artifact"
  | "state_kg"
  | "skill_bank";

export type ToolMutability = "read_only" | "append_only" | "state_mutating";

export type ToolActorKind = "bot" | "worker" | "dream";

export const TOOL_CALLS_PER_ROUND = 4;
export const TOOL_BUDGET_EXCEEDED_CODE = "tool_budget_exceeded";
export const TOOL_BUDGET_EXCEEDED_MESSAGE =
  "Local tool budget reached for this turn. Stop calling local tools and answer directly from the evidence already gathered.";

export function createPreemptedToolResult(): JsonObject {
  return {
    ok: false,
    error: {
      code: "preempted",
      message: "Tool execution was preempted by user steering.",
    },
  };
}

export function createBudgetExceededToolResult(): JsonObject {
  return {
    ok: false,
    error: {
      code: TOOL_BUDGET_EXCEEDED_CODE,
      message: TOOL_BUDGET_EXCEEDED_MESSAGE,
    },
  };
}

export interface LocalToolDefinition {
  readonly capability: ToolCapabilityScope;
  readonly description: string;
  /**
   * Concurrency & preemption classification:
   * - `read_only`: contiguous calls in the same step execute concurrently via `Promise.all`
   * - `append_only` / `state_mutating`: executed strictly serially in call order
   */
  readonly mutability: ToolMutability;
  readonly name: string;
  readonly parameters: JsonObject;
}

export type ToolSchemaDefinition = Pick<
  LocalToolDefinition,
  "name" | "description" | "parameters"
>;

export interface ToolInvocationContext {
  readonly actor: ToolActorKind;
  readonly actorId?: string;
  readonly allowedCapabilities?: ReadonlySet<ToolCapabilityScope>;
  readonly allowedRefs?: ReadonlySet<string>;
  readonly interactionIndex?: number;
  readonly invocationId: string;
  readonly sessionId: string;
  readonly turnId: string;
}

export interface ToolPack {
  readonly definitions: readonly LocalToolDefinition[];
  readonly name: string;
  readonly specs?: Readonly<Record<string, ProtocolToolSpec>>;
  execute(
    name: string,
    arguments_: JsonObject,
    context: ToolInvocationContext,
    signal?: AbortSignal,
  ): Promise<JsonObject>;
}

export interface LocalToolHost {
  readonly definitions: readonly LocalToolDefinition[];
  definitionFor(name: string): LocalToolDefinition | undefined;
  execute(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<JsonObject>;
  readonly specs?: Readonly<Record<string, ProtocolToolSpec>>;
}

export interface ComposeToolHostOptions {
  readonly actor?: ToolActorKind;
  readonly actorId?: string;
  readonly allowedCapabilities?: Iterable<ToolCapabilityScope>;
  readonly allowedRefs?: Iterable<string>;
}

export interface ToolExecutionBatch<T> {
  readonly calls: readonly T[];
  readonly parallel: boolean;
}

/**
 * Composes multiple modular `ToolPack`s into a capability-scoped `LocalToolHost`
 * without any process-global side effects.
 */
export function composeLocalToolHost(
  packs: readonly ToolPack[],
  options: ComposeToolHostOptions = {},
): LocalToolHost {
  const allowedCapabilities =
    options.allowedCapabilities === undefined
      ? undefined
      : new Set(options.allowedCapabilities);
  const allowedRefs =
    options.allowedRefs === undefined
      ? undefined
      : new Set(options.allowedRefs);

  const packByTool = new Map<
    string,
    { definition: LocalToolDefinition; pack: ToolPack }
  >();
  const visibleDefinitions: LocalToolDefinition[] = [];
  const collectedSpecs: Record<string, ProtocolToolSpec> = {};

  for (const pack of packs) {
    if (pack.specs) {
      for (const [key, spec] of Object.entries(pack.specs)) {
        collectedSpecs[key] = spec;
      }
    }
    for (const definition of pack.definitions) {
      if (packByTool.has(definition.name)) {
        throw new Error(
          `Duplicate local tool '${definition.name}' across ToolPacks`,
        );
      }
      packByTool.set(definition.name, { definition, pack });
      if (
        allowedCapabilities === undefined ||
        allowedCapabilities.has(definition.capability)
      ) {
        visibleDefinitions.push(definition);
      }
    }
  }

  const visibleByName = new Map(
    visibleDefinitions.map((def) => [def.name, def] as const),
  );

  return {
    definitions: visibleDefinitions,
    specs: collectedSpecs,
    definitionFor(name: string) {
      return visibleByName.get(name);
    },
    async execute(name, arguments_, invocationId, signal, callContext) {
      const entry = packByTool.get(name);
      if (!entry) {
        return {
          ok: false,
          error: {
            code: "unknown_tool",
            message: `Unknown local tool '${name}'`,
          },
        };
      }
      const effectiveAllowedCaps =
        callContext?.allowedCapabilities ?? allowedCapabilities;
      if (
        effectiveAllowedCaps !== undefined &&
        !effectiveAllowedCaps.has(entry.definition.capability)
      ) {
        return {
          ok: false,
          error: {
            code: "capability_denied",
            message: `Tool '${name}' requires capability '${entry.definition.capability}', which is not enabled for this run`,
          },
        };
      }
      const effectiveAllowedRefs = callContext?.allowedRefs ?? allowedRefs;
      const context: ToolInvocationContext = {
        actor: callContext?.actor ?? options.actor ?? "bot",
        ...(callContext?.actorId ?? options.actorId
          ? { actorId: callContext?.actorId ?? options.actorId }
          : {}),
        invocationId,
        sessionId: callContext?.sessionId ?? "",
        turnId: callContext?.turnId ?? "",
        ...(callContext?.interactionIndex === undefined
          ? {}
          : { interactionIndex: callContext.interactionIndex }),
        ...(effectiveAllowedCaps === undefined
          ? {}
          : { allowedCapabilities: effectiveAllowedCaps }),
        ...(effectiveAllowedRefs === undefined
          ? {}
          : { allowedRefs: effectiveAllowedRefs }),
      };
      return entry.pack.execute(name, arguments_, context, signal);
    },
  };
}

/**
 * Groups contiguous `mutability === "read_only"` tool calls into concurrent `Promise.all`
 * batches while isolating `append_only`, `state_mutating`, and unknown/unregistered calls
 * into strictly serial steps.
 */
export function partitionToolCallsByMutability<T>(
  calls: readonly T[],
  getToolName: (call: T) => string,
  resolveDefinition: (name: string) => LocalToolDefinition | undefined,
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
    const definition = resolveDefinition(getToolName(call));
    if (definition?.mutability === "read_only") {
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
  return status === "completed" ||
    status === "failed" ||
    status === "incomplete" ||
    status === "cancelled"
    ? status
    : "cancelled";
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
 * Provider-independent sandboxed local tool step driver:
 * - partitions calls by mutability (`read_only` parallel vs serial mutating)
 * - enforces turn cancellation, caller abort, and active-turn ownership invariants
 * - synthesizes structured preempted / budget-exceeded results so call/output pairs never dangle
 * - persists durable `recordToolResult` milestones and emits normalized `local.tool.result` telemetry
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

  const batches = partitionToolCallsByMutability(
    calls,
    getToolName,
    (name) => toolHost.definitionFor(name),
  );

  for (const batch of batches) {
    if (ctx.phase() === "CANCELLING_TURN") {
      await onCancelTurn();
      return "terminated";
    }
    if (ctx.callerSignal?.aborted) {
      return await onCallerAborted();
    }
    const latestMeta = await store.getMetadata(sessionId);
    if (latestMeta.activeTurnId !== turnId) {
      ctx.machine.markTerminal(latestMeta.status as TerminalStatus);
      return "terminated";
    }

    const pendingInBatch = batch.calls.filter(
      (call) => !toolResults.has(getCallId(call)),
    );
    if (pendingInBatch.length === 0) continue;

    const evaluateCall = async (
      call: TCall,
    ): Promise<{
      call: TCall;
      parsedArgs: JsonObject | undefined;
      result: JsonObject;
    }> => {
      const parsed = parseArguments(call);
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
      try {
        const invocationId = `${sessionId}:${turnId}:${interactionIndex}:${getCallId(call)}`;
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
          },
        );
        return { call, parsedArgs: parsed.args, result };
      } catch (error) {
        if (ctx.phase() === "PREEMPTING_STEP") {
          return {
            call,
            parsedArgs: parsed.args,
            result: createPreemptedToolResult(),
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
          if (ctx.callerSignal?.aborted) {
            return await onCallerAborted();
          }
          evaluated.push(await evaluateCall(call));
        }
      }
    } catch (error) {
      if (ctx.phase() === "CANCELLING_TURN") {
        await onCancelTurn();
        return "terminated";
      }
      if (ctx.callerSignal?.aborted) {
        return await onCallerAborted();
      }
      throw error;
    }

    if (ctx.phase() === "CANCELLING_TURN") {
      await onCancelTurn();
      return "terminated";
    }
    if (ctx.callerSignal?.aborted) {
      return await onCallerAborted();
    }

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
          ctx.machine.markTerminal(coerceTerminalStatus(latest.status));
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
  if (ctx.callerSignal?.aborted) {
    return await onCallerAborted();
  }

  return "completed";
}
