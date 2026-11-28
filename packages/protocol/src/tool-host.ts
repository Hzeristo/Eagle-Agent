import type { ToolActivityDescriptor } from "./anatomy.js";
import type { EntityRef } from "./entities.js";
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
 * including active Resident Bot / Worker scopes, controlled workbench/PTC (`sandbox_artifact`),
 * and reserved read-only/domain extension slots.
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

/**
 * Controls where a tool or atomic operation is surfaced:
 * - `"top_level"`: exposed only in native LLM JSON `tools: [...]` (default for `append_only` / `state_mutating`);
 * - `"sdk_only"`: omitted from top-level JSON schemas to save Token-0 prefix budget, exposed only inside
 *   the typed Workbench/PTC SDK (`tools.*`) and catalog;
 * - `"both"`: exposed in both native JSON `tools` and the typed Workbench/PTC SDK (default for `read_only`).
 */
export type ToolExposureMode = "top_level" | "sdk_only" | "both";

/**
 * Orthogonal structured failure taxonomy for Programmatic Tool Calling & Controlled Workbenches
 * (inspired by DSH `PtcRunFailure.kind`), enabling models to distinguish zero-side-effect syntax errors
 * from partial-progress runtime exceptions or budget ceilings.
 */
export type PtcFailureKind =
  | "parse_failure"
  | "thrown_exception"
  | "invalid_completion"
  | "output_overflow"
  | "budget_expiry"
  | "aborted";

export interface PtcRunFailure {
  readonly artifacts?: readonly EntityRef[];
  readonly bridgeCalls?: number;
  readonly capturedStdout?: string;
  readonly kind: PtcFailureKind;
  readonly message: string;
  readonly workspaceFiles?: readonly string[];
}

export const TOOL_CALLS_PER_ROUND = 4;
export const TOOL_BUDGET_EXCEEDED_CODE = "tool_budget_exceeded";
export const TOOL_BUDGET_EXCEEDED_MESSAGE =
  "Local tool budget reached for this turn. Stop calling local tools and answer directly from the evidence already gathered.";

/**
 * Thrown by stateful workbench / composite tools when interrupted by Gear 3 `preempt_step`
 * so already-captured stdout, bridge call counts, and written workspace files are preserved
 * in the persisted `tool.result` instead of being discarded.
 */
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

export interface LocalToolDefinition {
  readonly capability: ToolCapabilityScope;
  readonly description: string;
  /** Surface mode (`"both"` default for `read_only`, `"top_level"` default for mutating tools). */
  readonly exposure?: ToolExposureMode;
  /**
   * Concurrency & CQS classification:
   * - `read_only`: contiguous calls in the same step execute concurrently via `Promise.all` and may be bridged into PTC;
   * - `append_only` / `state_mutating`: executed strictly serially at the top-level declarative boundary.
   */
  readonly mutability: ToolMutability;
  readonly name: string;
  readonly parameters: JsonObject;
  /** Optional JSON Schema describing the return payload (`ToolOutputMap` for `.pyi` / `.d.ts` stub generation). */
  readonly returns?: JsonObject;
}

/**
 * First-class atomic operation descriptor on the LLM-Transparent Tool Hub.
 * Unpacks action-multiplexed tools (e.g. `memory` -> `memory_index`, `memory_read`, `memory_search`, `memory_note`)
 * so concurrency batching, CQS read-only PTC gating, and `.pyi` / `.d.ts` stub compilation operate at exact
 * per-operation precision without bloating top-level LLM tool counts.
 */
export interface ToolOperationSpec {
  /** Discriminator value on `args.action` when multiplexed under a multi-action `toolName`. */
  readonly action?: string;
  readonly capability: ToolCapabilityScope;
  readonly exposure?: ToolExposureMode;
  /** Globally unique `snake_case` SDK function identifier (e.g. `"memory_read"`, `"board_read"`, `"recall"`). */
  readonly id: string;
  readonly mutability: ToolMutability;
  /** Clean JSON Schema for this atomic operation's arguments (without unrelated sibling action fields). */
  readonly parameters: JsonObject;
  /** JSON Schema for this atomic operation's successful output (`ToolOutputMap`). */
  readonly returns: JsonObject;
  /** Concise 1-line human & LLM summary rendered into SDK docstrings and catalog views. */
  readonly summary: string;
  /** Underlying `LocalToolDefinition.name` that executes this operation. */
  readonly toolName: string;
}

export type ToolSchemaDefinition = Pick<
  LocalToolDefinition,
  "name" | "description" | "parameters"
>;

export interface ToolSubActivityEvent {
  readonly arguments?: JsonObject;
  readonly callId?: string;
  readonly descriptor?: ToolActivityDescriptor;
  readonly operationId: string;
  readonly result?: JsonObject;
  readonly status: "in_progress" | "completed" | "failed";
  readonly toolName: string;
}

export interface ToolInvocationContext {
  readonly actor: ToolActorKind;
  readonly actorId?: string;
  readonly allowedCapabilities?: ReadonlySet<ToolCapabilityScope>;
  readonly allowedRefs?: ReadonlySet<string>;
  /** Emits live sub-call telemetry (e.g. from inside `PtcHostBridge`) to `KernelEventBus` & `KernelWatchdog`. */
  readonly emitProgress?: (event: ToolSubActivityEvent) => void;
  readonly interactionIndex?: number;
  readonly invocationId: string;
  /**
   * Dynamically authorizes a newly minted `EntityRef` (`doc:<id>`, `artifact:<owner>/<file>`) created
   * during the current run so subsequent `recall` / PTC steps in the same Worker run can inspect it
   * without weakening isolation on pre-existing private `mem:*` files.
   */
  readonly mintAuthorizedRef?: (ref: EntityRef) => void;
  readonly parentCallId?: string;
  readonly sessionId: string;
  readonly turnId: string;
}

export interface ToolPack {
  readonly definitions: readonly LocalToolDefinition[];
  readonly name: string;
  /** Optional atomic operation specs; synthesized 1:1 from `definitions` when omitted. */
  readonly operations?: readonly ToolOperationSpec[];
  readonly specs?: Readonly<Record<string, ProtocolToolSpec>>;
  execute(
    name: string,
    arguments_: JsonObject,
    context: ToolInvocationContext,
    signal?: AbortSignal,
  ): Promise<JsonObject>;
}

export interface ToolHubCatalogSnapshot {
  readonly sdkOperations: readonly ToolOperationSpec[];
  readonly topLevelTools: readonly LocalToolDefinition[];
}

export interface LocalToolHost {
  /** Top-level native JSON tool definitions (`exposure === "top_level" | "both"`). */
  readonly definitions: readonly LocalToolDefinition[];
  definitionFor(name: string): LocalToolDefinition | undefined;
  /** Pure CQS self-description of both native top-level tools and typed read-only SDK operations. */
  describeCatalog?(): ToolHubCatalogSnapshot;
  execute(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<JsonObject>;
  /**
   * Executes a CQS-verified `mutability === "read_only"` atomic operation by `operationId`
   * (used by `PtcHostBridge` / Controlled Workbench). Structurally rejects any mutating operation.
   */
  executeSdkOperation?(
    operationId: string,
    sdkArguments: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<JsonObject>;
  operationFor?(operationId: string): ToolOperationSpec | undefined;
  /** Resolves exact call-site mutability (inspecting `args.action` on multi-action tools). */
  resolveCallMutability?(
    name: string,
    arguments_?: JsonObject,
  ): ToolMutability;
  /** CQS-pure `read_only` atomic operations available to the Workbench/PTC SDK (`tools.*`). */
  readonly sdkOperations?: readonly ToolOperationSpec[];
  readonly specs?: Readonly<Record<string, ProtocolToolSpec>>;
}

/** Full LLM-Transparent Tool Hub surface returned by `composeLocalToolHost`. */
export interface ToolHubHost extends LocalToolHost {
  describeCatalog(): ToolHubCatalogSnapshot;
  executeSdkOperation(
    operationId: string,
    sdkArguments: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<JsonObject>;
  operationFor(operationId: string): ToolOperationSpec | undefined;
  resolveCallMutability(
    name: string,
    arguments_?: JsonObject,
  ): ToolMutability;
  readonly sdkOperations: readonly ToolOperationSpec[];
}

export interface ComposeToolHostOptions {
  readonly actor?: ToolActorKind;
  readonly actorId?: string;
  readonly allowedCapabilities?: Iterable<ToolCapabilityScope>;
  readonly allowedRefs?: Iterable<string>;
  /** Optional per-tool exposure overrides (e.g. `{ baka_tsuki: "sdk_only" }`). */
  readonly exposureOverrides?: Readonly<Record<string, ToolExposureMode>>;
  /** Optional hook notified whenever a run dynamically mints a `doc:` or `artifact:` EntityRef. */
  readonly onMintRef?: (ref: EntityRef) => void;
}

export interface ToolExecutionBatch<T> {
  readonly calls: readonly T[];
  readonly parallel: boolean;
}

function defaultExposureForMutability(
  mutability: ToolMutability,
): ToolExposureMode {
  return mutability === "read_only" ? "both" : "top_level";
}

function includesTopLevel(mode: ToolExposureMode): boolean {
  return mode === "top_level" || mode === "both";
}

function includesSdk(mode: ToolExposureMode): boolean {
  return mode === "sdk_only" || mode === "both";
}

function synthesizeDefaultOperation(
  def: LocalToolDefinition,
  effectiveExposure: ToolExposureMode,
): ToolOperationSpec {
  return {
    id: def.name,
    toolName: def.name,
    capability: def.capability,
    mutability: def.mutability,
    exposure: effectiveExposure,
    summary: def.description,
    parameters: def.parameters,
    returns: def.returns ?? { type: "object" },
  };
}

/**
 * Composes multiple modular `ToolPack`s into a capability-scoped, LLM-transparent `LocalToolHost`
 * without any process-global side effects.
 */
export function composeLocalToolHost(
  packs: readonly ToolPack[],
  options: ComposeToolHostOptions = {},
): ToolHubHost {
  const allowedCapabilities =
    options.allowedCapabilities === undefined
      ? undefined
      : new Set(options.allowedCapabilities);
  // Mutable run-scoped Set so `mintAuthorizedRef` dynamically expands closure for run-minted `doc:` / `artifact:` refs!
  const hostAllowedRefs =
    options.allowedRefs === undefined ? undefined : new Set(options.allowedRefs);

  const packByTool = new Map<
    string,
    {
      definition: LocalToolDefinition;
      effectiveExposure: ToolExposureMode;
      operations: ToolOperationSpec[];
      pack: ToolPack;
    }
  >();
  const topLevelTools: LocalToolDefinition[] = [];
  const sdkOperations: ToolOperationSpec[] = [];
  const operationById = new Map<
    string,
    { operation: ToolOperationSpec; pack: ToolPack }
  >();
  const collectedSpecs: Record<string, ProtocolToolSpec> = {};

  for (const pack of packs) {
    if (pack.specs) {
      for (const [key, spec] of Object.entries(pack.specs)) {
        collectedSpecs[key] = spec;
      }
    }

    const explicitOpsByTool = new Map<string, ToolOperationSpec[]>();
    for (const op of pack.operations ?? []) {
      const list = explicitOpsByTool.get(op.toolName) ?? [];
      list.push(op);
      explicitOpsByTool.set(op.toolName, list);
    }

    for (const definition of pack.definitions) {
      if (packByTool.has(definition.name)) {
        throw new Error(
          `Duplicate local tool '${definition.name}' across ToolPacks`,
        );
      }
      const effectiveToolExposure =
        options.exposureOverrides?.[definition.name] ??
        definition.exposure ??
        defaultExposureForMutability(definition.mutability);

      const rawOps = explicitOpsByTool.get(definition.name);
      const resolvedOps =
        rawOps && rawOps.length > 0
          ? rawOps.map((op) => ({
              ...op,
              exposure:
                options.exposureOverrides?.[definition.name] ??
                options.exposureOverrides?.[op.id] ??
                op.exposure ??
                defaultExposureForMutability(op.mutability),
            }))
          : [synthesizeDefaultOperation(definition, effectiveToolExposure)];

      packByTool.set(definition.name, {
        definition,
        effectiveExposure: effectiveToolExposure,
        operations: resolvedOps,
        pack,
      });

      const capAllowed =
        allowedCapabilities === undefined ||
        allowedCapabilities.has(definition.capability);
      if (!capAllowed) continue;

      if (includesTopLevel(effectiveToolExposure)) {
        topLevelTools.push(definition);
      }

      for (const op of resolvedOps) {
        if (operationById.has(op.id)) {
          throw new Error(
            `Duplicate tool operation id '${op.id}' across ToolPacks`,
          );
        }
        const opCapAllowed =
          allowedCapabilities === undefined ||
          allowedCapabilities.has(op.capability);
        if (!opCapAllowed) continue;

        operationById.set(op.id, { operation: op, pack });
        if (
          op.mutability === "read_only" &&
          includesSdk(
            op.exposure ?? defaultExposureForMutability(op.mutability),
          )
        ) {
          sdkOperations.push(op);
        }
      }
    }
  }

  const topLevelByName = new Map(
    topLevelTools.map((def) => [def.name, def] as const),
  );
  const sdkOpById = new Map(
    sdkOperations.map((op) => [op.id, op] as const),
  );

  const buildInvocationContext = (
    invocationId: string,
    callContext?: Partial<ToolInvocationContext>,
  ): {
    context: ToolInvocationContext;
    effectiveAllowedCaps: ReadonlySet<ToolCapabilityScope> | undefined;
  } => {
    const effectiveAllowedCaps =
      callContext?.allowedCapabilities ?? allowedCapabilities;

    // If caller supplied a fresh `allowedRefs` set without `mintAuthorizedRef`, synchronize additions into both!
    const callerRefs = callContext?.allowedRefs;
    const effectiveAllowedRefs = hostAllowedRefs ?? callerRefs;

    const mintAuthorizedRef = (ref: EntityRef): void => {
      hostAllowedRefs?.add(ref);
      if (options.allowedRefs instanceof Set) {
        (options.allowedRefs as Set<string>).add(ref);
      }
      if (callerRefs instanceof Set && callerRefs !== hostAllowedRefs) {
        (callerRefs as Set<string>).add(ref);
      }
      callContext?.mintAuthorizedRef?.(ref);
      options.onMintRef?.(ref);
    };

    const resolvedActorId = callContext?.actorId ?? options.actorId;
    const context: ToolInvocationContext = {
      actor: callContext?.actor ?? options.actor ?? "bot",
      ...(resolvedActorId ? { actorId: resolvedActorId } : {}),
      invocationId,
      sessionId: callContext?.sessionId ?? "",
      turnId: callContext?.turnId ?? "",
      ...(callContext?.interactionIndex === undefined
        ? {}
        : { interactionIndex: callContext.interactionIndex }),
      ...(callContext?.parentCallId
        ? { parentCallId: callContext.parentCallId }
        : {}),
      ...(callContext?.emitProgress
        ? { emitProgress: callContext.emitProgress }
        : {}),
      ...(effectiveAllowedCaps === undefined
        ? {}
        : { allowedCapabilities: effectiveAllowedCaps }),
      ...(effectiveAllowedRefs === undefined
        ? {}
        : { allowedRefs: effectiveAllowedRefs }),
      mintAuthorizedRef,
    };

    return { context, effectiveAllowedCaps };
  };

  return {
    definitions: topLevelTools,
    sdkOperations,
    specs: collectedSpecs,
    definitionFor(name: string) {
      return topLevelByName.get(name);
    },
    operationFor(operationId: string) {
      return operationById.get(operationId)?.operation;
    },
    describeCatalog(): ToolHubCatalogSnapshot {
      return {
        topLevelTools: [...topLevelTools],
        sdkOperations: [...sdkOperations],
      };
    },
    resolveCallMutability(name: string, arguments_?: JsonObject): ToolMutability {
      const entry = packByTool.get(name);
      if (!entry) return "state_mutating";
      const capAllowed =
        allowedCapabilities === undefined ||
        allowedCapabilities.has(entry.definition.capability);
      if (!capAllowed) return "state_mutating";

      const rawAction =
        typeof arguments_?.action === "string"
          ? arguments_.action.trim()
          : undefined;
      if (rawAction !== undefined) {
        const matchedOp = entry.operations.find((op) => op.action === rawAction);
        if (matchedOp) return matchedOp.mutability;
      } else if (
        entry.operations.length === 1 &&
        entry.operations[0]!.action === undefined
      ) {
        return entry.operations[0]!.mutability;
      }
      return entry.definition.mutability;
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
      const { context, effectiveAllowedCaps } = buildInvocationContext(
        invocationId,
        callContext,
      );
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
      return entry.pack.execute(name, arguments_, context, signal);
    },
    async executeSdkOperation(
      operationId,
      sdkArguments,
      invocationId,
      signal,
      callContext,
    ) {
      const anyOp = operationById.get(operationId);
      if (!anyOp) {
        const knownInPacks = packs.some((p) =>
          (p.operations ?? []).some((op) => op.id === operationId),
        );
        return {
          ok: false,
          error: {
            code: knownInPacks ? "capability_denied" : "unknown_operation",
            message: knownInPacks
              ? `SDK operation '${operationId}' is not authorized for this run`
              : `Unknown SDK operation '${operationId}'`,
          },
        };
      }

      if (anyOp.operation.mutability !== "read_only") {
        return {
          ok: false,
          error: {
            code: "mutating_tool_forbidden_in_sdk",
            message: `Operation '${operationId}' has mutability '${anyOp.operation.mutability}'; state-mutating actions must be invoked declaratively at the top level, never inside programmatic scripts`,
          },
        };
      }

      if (!sdkOpById.has(operationId)) {
        return {
          ok: false,
          error: {
            code: "capability_denied",
            message: `SDK operation '${operationId}' is not enabled in the current SDK surface`,
          },
        };
      }

      const { context, effectiveAllowedCaps } = buildInvocationContext(
        invocationId,
        callContext,
      );
      if (
        effectiveAllowedCaps !== undefined &&
        !effectiveAllowedCaps.has(anyOp.operation.capability)
      ) {
        return {
          ok: false,
          error: {
            code: "capability_denied",
            message: `Operation '${operationId}' requires capability '${anyOp.operation.capability}'`,
          },
        };
      }

      const mappedArgs: JsonObject =
        anyOp.operation.action !== undefined
          ? { ...sdkArguments, action: anyOp.operation.action }
          : sdkArguments;

      context.emitProgress?.({
        operationId,
        toolName: anyOp.operation.toolName,
        callId: invocationId,
        arguments: mappedArgs,
        status: "in_progress",
      });

      const result = await anyOp.pack.execute(
        anyOp.operation.toolName,
        mappedArgs,
        context,
        signal,
      );

      context.emitProgress?.({
        operationId,
        toolName: anyOp.operation.toolName,
        callId: invocationId,
        arguments: mappedArgs,
        result,
        status: result.ok === false ? "failed" : "completed",
      });

      return result;
    },
  };
}

/**
 * Groups contiguous `mutability === "read_only"` tool calls into concurrent `Promise.all`
 * batches (evaluating call-site `args.action` when available) while isolating `append_only`,
 * `state_mutating`, and unknown/unregistered calls into strictly serial steps.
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
 * - pre-parses call arguments so action-multiplexed `read_only` operations (`memory.read`, `board.read`)
 *   automatically batch in parallel via `Promise.all`
 * - streams live composite/PTC sub-call progress (`local.tool.subcall`) onto `TurnEventChannel`
 * - preserves partial workbench output (`ToolPreemptedError.partialResult`) on Gear 3 `preempt_step`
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

  const parsedByCall = new Map<TCall, ParsedToolCallArguments>();
  for (const call of calls) {
    parsedByCall.set(call, parseArguments(call));
  }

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
      let subSeq = 0;

      const emitProgress = (sub: ToolSubActivityEvent): void => {
        const subCallId = sub.callId ?? `${parentIds.callId}:sub:${++subSeq}`;
        ctx.channel.emitBuffered({
          kind: "tool",
          sourceType:
            sub.status === "in_progress"
              ? "local.tool.subcall"
              : "local.tool.subresult",
          itemId: `${parentIds.itemId}:sub:${subSeq}`,
          callId: subCallId,
          parentCallId: parentIds.callId,
          toolType:
            sub.status === "in_progress" ? "function_call" : "function_result",
          name: sub.toolName,
          status: sub.status,
          descriptor:
            sub.descriptor ??
            extractToolActivityDescriptor({
              toolType:
                sub.status === "in_progress"
                  ? "function_call"
                  : "function_result",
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
            error instanceof ToolPreemptedError
              ? error.partialResult
              : undefined;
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
