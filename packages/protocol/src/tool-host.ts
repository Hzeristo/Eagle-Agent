import type { JsonObject } from "./index.js";
import type { ProtocolToolSpec } from "./tool-specs.js";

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
  readonly timeoutMs?: number;
}

/**
 * Minimal structural tool definition accepted when adapting legacy/test tool definitions.
 * Unspecified `mutability` conservatively defaults to `"state_mutating"` (serial execution).
 */
export interface MinimalToolDefinition {
  readonly capability?: ToolCapabilityScope;
  readonly description: string;
  readonly mutability?: ToolMutability;
  readonly name: string;
  readonly parameters: JsonObject;
  readonly timeoutMs?: number;
}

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

export interface LegacyToolExecutorLike {
  readonly definitions?: readonly MinimalToolDefinition[];
  execute(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
  ): Promise<JsonObject>;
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

export function isLocalToolHost(
  value: LocalToolHost | LegacyToolExecutorLike | undefined | null,
): value is LocalToolHost {
  return (
    typeof value === "object" &&
    value !== null &&
    "definitionFor" in value &&
    typeof value.definitionFor === "function"
  );
}

export function toLocalToolDefinition(
  definition: MinimalToolDefinition,
  defaults: {
    capability?: ToolCapabilityScope;
    mutability?: ToolMutability;
  } = {},
): LocalToolDefinition {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    capability: definition.capability ?? defaults.capability ?? "public_web",
    mutability:
      definition.mutability ?? defaults.mutability ?? "state_mutating",
    ...(definition.timeoutMs === undefined
      ? {}
      : { timeoutMs: definition.timeoutMs }),
  };
}

/**
 * Adapts either a full `LocalToolHost` or a lightweight `{ definitions?, execute }` stub
 * into a canonical `LocalToolHost`.
 */
export function normalizeLocalToolHost(
  candidate: LocalToolHost | LegacyToolExecutorLike | undefined | null,
  fallbackDefinitions: readonly MinimalToolDefinition[] = [],
): LocalToolHost | undefined {
  if (!candidate) return undefined;
  if (isLocalToolHost(candidate)) return candidate;

  const rawDefs = candidate.definitions ?? fallbackDefinitions;
  const definitions = rawDefs.map((def) => toLocalToolDefinition(def));
  const byName = new Map(definitions.map((def) => [def.name, def] as const));

  return {
    definitions,
    definitionFor(name: string) {
      return byName.get(name);
    },
    execute(name, arguments_, invocationId, signal) {
      return candidate.execute(name, arguments_, invocationId, signal);
    },
  };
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
