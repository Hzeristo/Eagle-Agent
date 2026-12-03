import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import {
  normalizeToolOutcome,
  ToolOutcome,
} from "./agent-events.js";
import type { ToolActivityDescriptor } from "./anatomy.js";
import type { EntityRef } from "./entities.js";
import {
  assertValidToolReturn,
  canonicalJsonStringify,
  gateTopLevelToolCall,
  validateToolValueWithSchema,
  type SyncSchema,
} from "./schema.js";
import type { ProtocolToolSpec } from "./tool-specs.js";
import type { JsonObject } from "./types.js";
import { isJsonObject, omitUndefined } from "./utils.js";

/** Capability-governed local tool scopes (`docs/daemon-architecture-design.md` §4.2). */
export type ToolCapabilityScope =
  | "public_web"
  | "personal_memory"
  | "working_board_read"
  | "working_board"
  | "subagent_control"
  | "graph_recall"
  | "local_vault_ro"
  | "academic_api"
  | "sandbox_artifact"
  | "approval_gate"
  | "suspend_gate"
  | "state_kg"
  | "skill_bank";

export type ToolMutability =
  | "read_only"
  | "append_only"
  | "state_mutating"
  | "approval_required";
export type ToolExposureMode = "top_level" | "sdk_only" | "both";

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

export interface LocalToolDefinition {
  readonly capability: ToolCapabilityScope;
  readonly description: string;
  readonly exposure?: ToolExposureMode;
  readonly mutability: ToolMutability;
  readonly name: string;
  readonly parameterSchema?: SyncSchema;
  readonly parameters: JsonObject;
  readonly returnSchema?: SyncSchema;
  readonly returns?: JsonObject;
  readonly strictReturns?: boolean;
}

export interface ToolOperationSpec {
  readonly action?: string;
  readonly capability: ToolCapabilityScope;
  readonly exposure?: ToolExposureMode;
  readonly id: string;
  readonly mutability: ToolMutability;
  readonly parameterSchema?: SyncSchema;
  readonly parameters: JsonObject;
  readonly returnSchema?: SyncSchema;
  readonly returns: JsonObject;
  readonly strictReturns?: boolean;
  readonly summary: string;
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

export interface ToolInvocationAttempt {
  readonly callId: string;
  readonly canonicalArgs: string;
  readonly context: ToolInvocationContext;
  readonly parentCallId?: string;
  readonly toolName: string;
}

export type ToolInvocationHookResult =
  | { readonly blocked: true; readonly code?: string; readonly message: string }
  | void;

export type ToolInvocationHook = (
  attempt: ToolInvocationAttempt,
) => ToolInvocationHookResult;

export interface ToolInvocationContext {
  readonly allowedCapabilities?: ReadonlySet<ToolCapabilityScope>;
  readonly allowedRefs?: ReadonlySet<string>;
  readonly emitProgress?: (event: ToolSubActivityEvent) => void;
  readonly interactionIndex?: number;
  readonly invocationId: string;
  readonly mintAuthorizedRef?: (ref: EntityRef) => void;
  readonly onToolInvocationAttempt?: ToolInvocationHook;
  readonly parentCallId?: string;
  readonly threadId: string;
  readonly turnId: string;
}

export interface ToolPack {
  readonly definitions: readonly LocalToolDefinition[];
  readonly name: string;
  readonly operations?: readonly ToolOperationSpec[];
  readonly specs?: Readonly<Record<string, ProtocolToolSpec>>;
  execute(
    name: string,
    arguments_: JsonObject,
    context: ToolInvocationContext,
    signal?: AbortSignal,
  ): Promise<JsonObject | ToolOutcome>;
}

export interface ToolHubCatalogSnapshot {
  readonly sdkOperations: readonly ToolOperationSpec[];
  readonly topLevelTools: readonly LocalToolDefinition[];
}

export interface LocalToolHost {
  readonly definitions: readonly LocalToolDefinition[];
  definitionFor(name: string): LocalToolDefinition | undefined;
  describeCatalog?(): ToolHubCatalogSnapshot;
  execute(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<JsonObject>;
  executeOutcome?(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<ToolOutcome>;
  executeSdkOperation?(
    operationId: string,
    sdkArguments: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<JsonObject>;
  operationFor?(operationId: string): ToolOperationSpec | undefined;
  resolveCallMutability?(name: string, arguments_?: JsonObject): ToolMutability;
  readonly sdkOperations?: readonly ToolOperationSpec[];
  readonly specs?: Readonly<Record<string, ProtocolToolSpec>>;
}

export interface ToolHubHost extends LocalToolHost {
  describeCatalog(): ToolHubCatalogSnapshot;
  executeOutcome(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<ToolOutcome>;
  executeSdkOperation(
    operationId: string,
    sdkArguments: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    context?: Partial<ToolInvocationContext>,
  ): Promise<JsonObject>;
  operationFor(operationId: string): ToolOperationSpec | undefined;
  resolveCallMutability(name: string, arguments_?: JsonObject): ToolMutability;
  readonly sdkOperations: readonly ToolOperationSpec[];
}

export interface ComposeToolHostOptions {
  readonly allowedCapabilities?: Iterable<ToolCapabilityScope>;
  readonly allowedRefs?: Iterable<string>;
  readonly exposureOverrides?: Readonly<Record<string, ToolExposureMode>>;
  readonly onMintRef?: (ref: EntityRef) => void;
  readonly onToolInvocationAttempt?: ToolInvocationHook;
  readonly threadId?: string;
  readonly validateReturns?: boolean;
}

export type ComposeLocalToolHostOptions = ComposeToolHostOptions;

export interface ToolExecutionBatch<T> {
  readonly calls: readonly T[];
  readonly parallel: boolean;
}

const defaultExposure = (mutability: ToolMutability): ToolExposureMode =>
  mutability === "read_only" ? "both" : "top_level";

const synthesizeDefaultOperation = (
  def: LocalToolDefinition,
  exposure: ToolExposureMode,
): ToolOperationSpec => ({
  id: def.name,
  toolName: def.name,
  capability: def.capability,
  mutability: def.mutability,
  exposure,
  summary: def.description,
  parameterSchema: def.parameterSchema ?? Schema.JsonObject,
  parameters: def.parameters,
  returnSchema: def.returnSchema ?? Schema.JsonObject,
  returns: def.returns ?? { type: "object" },
  strictReturns: def.strictReturns ?? false,
});

const errResult = (code: string, message: string): JsonObject => ({
  ok: false,
  error: { code, message },
});

/**
 * Composes modular `ToolPack`s into a capability-scoped `ToolHubHost` enforcing
 * JSON Schema input gates, `sdk_only` top-level blocking, private `allowedRefs` cloning,
 * `ToolOutcome` (`Immediate | Deferred`) normalization, and canonical pre-execution
 * invocation fingerprinting.
 */
export function composeLocalToolHost(
  packs: readonly ToolPack[],
  options: ComposeToolHostOptions = {},
): ToolHubHost {
  const allowedCapabilities =
    options.allowedCapabilities === undefined
      ? undefined
      : new Set(options.allowedCapabilities);
  const internalAllowedRefs =
    options.allowedRefs === undefined
      ? undefined
      : new Set(options.allowedRefs);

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
    if (pack.specs) Object.assign(collectedSpecs, pack.specs);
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
        defaultExposure(definition.mutability);
      const rawOps = explicitOpsByTool.get(definition.name);
      const resolvedOps =
        rawOps && rawOps.length > 0
          ? rawOps.map((op) => ({
              ...op,
              exposure:
                options.exposureOverrides?.[definition.name] ??
                options.exposureOverrides?.[op.id] ??
                op.exposure ??
                defaultExposure(op.mutability),
            }))
          : [synthesizeDefaultOperation(definition, effectiveToolExposure)];

      packByTool.set(definition.name, {
        definition,
        effectiveExposure: effectiveToolExposure,
        operations: resolvedOps,
        pack,
      });
      if (
        allowedCapabilities &&
        !allowedCapabilities.has(definition.capability)
      ) {
        continue;
      }
      if (effectiveToolExposure !== "sdk_only") topLevelTools.push(definition);

      for (const op of resolvedOps) {
        if (operationById.has(op.id)) {
          throw new Error(
            `Duplicate tool operation id '${op.id}' across ToolPacks`,
          );
        }
        if (allowedCapabilities && !allowedCapabilities.has(op.capability)) {
          continue;
        }
        operationById.set(op.id, { operation: op, pack });
        if (
          op.mutability === "read_only" &&
          (op.exposure ?? defaultExposure(op.mutability)) !== "top_level"
        ) {
          sdkOperations.push(op);
        }
      }
    }
  }

  const topLevelByName = new Map(
    topLevelTools.map((d) => [d.name, d] as const),
  );
  const sdkOpById = new Map(sdkOperations.map((op) => [op.id, op] as const));

  const buildInvocationContext = (
    invocationId: string,
    callContext?: Partial<ToolInvocationContext>,
  ) => {
    const effectiveAllowedCaps =
      callContext?.allowedCapabilities ?? allowedCapabilities;
    const callAllowedRefs =
      callContext?.allowedRefs !== undefined
        ? new Set<string>([
            ...(internalAllowedRefs ?? []),
            ...callContext.allowedRefs,
          ])
        : internalAllowedRefs;
    const mintAuthorizedRef = (ref: EntityRef): void => {
      internalAllowedRefs?.add(ref);
      callAllowedRefs?.add(ref);
      callContext?.mintAuthorizedRef?.(ref);
      options.onMintRef?.(ref);
    };
    const invocationHook =
      callContext?.onToolInvocationAttempt ?? options.onToolInvocationAttempt;
    const context: ToolInvocationContext = omitUndefined({
      invocationId,
      threadId: callContext?.threadId ?? options.threadId ?? "",
      turnId: callContext?.turnId ?? "",
      interactionIndex: callContext?.interactionIndex,
      parentCallId: callContext?.parentCallId || undefined,
      emitProgress: callContext?.emitProgress,
      onToolInvocationAttempt: invocationHook,
      allowedCapabilities: effectiveAllowedCaps,
      allowedRefs: callAllowedRefs,
      mintAuthorizedRef,
    });
    return { context, effectiveAllowedCaps, invocationHook };
  };

  const runHook = (
    hook: ToolInvocationHook | undefined,
    toolName: string,
    rawArgs: unknown,
    callId: string,
    context: ToolInvocationContext,
  ): JsonObject | undefined => {
    if (!hook) return undefined;
    const dec = hook(
      omitUndefined({
        toolName,
        canonicalArgs: canonicalJsonStringify(rawArgs),
        callId,
        parentCallId: context.parentCallId || undefined,
        context,
      }),
    );
    return dec?.blocked
      ? errResult(dec.code ?? "tool_loop_blocked", dec.message)
      : undefined;
  };

  const executeOutcomeInternal = async (
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
    callContext?: Partial<ToolInvocationContext>,
  ): Promise<ToolOutcome> => {
    const { context, effectiveAllowedCaps, invocationHook } =
      buildInvocationContext(invocationId, callContext);
    const blocked = runHook(
      invocationHook,
      name,
      arguments_,
      invocationId,
      context,
    );
    if (blocked) return ToolOutcome.Immediate({ output: blocked });

    const entry = packByTool.get(name);
    if (!entry) {
      return ToolOutcome.Immediate({
        output: errResult("unknown_tool", `Unknown local tool '${name}'`),
      });
    }

    const gate = gateTopLevelToolCall({
      toolName: name,
      toolCapability: entry.definition.capability,
      effectiveExposure: entry.effectiveExposure,
      operations: entry.operations,
      allowedCapabilities: effectiveAllowedCaps,
      arguments_,
    });
    if (!gate.ok) return ToolOutcome.Immediate({ output: gate.error });

    const rawOutcome = await entry.pack.execute(
      name,
      arguments_,
      context,
      signal,
    );
    const outcome = normalizeToolOutcome(rawOutcome);
    Match.value(outcome).pipe(
      Match.tagsExhaustive({
        Immediate: ({ output }) => {
          if (options.validateReturns === true && output.ok !== false) {
            assertValidToolReturn(gate.matchedOp.id, output, gate.matchedOp);
          }
        },
        Deferred: () => undefined,
      }),
    );
    return outcome;
  };

  return {
    definitions: topLevelTools,
    sdkOperations,
    specs: collectedSpecs,
    definitionFor: (name) => topLevelByName.get(name),
    operationFor: (operationId) => operationById.get(operationId)?.operation,
    describeCatalog: () => ({
      topLevelTools: [...topLevelTools],
      sdkOperations: [...sdkOperations],
    }),
    resolveCallMutability(name: string, arguments_?: JsonObject): ToolMutability {
      const entry = packByTool.get(name);
      if (
        !entry ||
        (allowedCapabilities &&
          !allowedCapabilities.has(entry.definition.capability))
      ) {
        return "state_mutating";
      }
      const rawAction =
        typeof arguments_?.action === "string"
          ? arguments_.action.trim()
          : undefined;
      if (rawAction !== undefined) {
        const matchedOp = entry.operations.find(
          (op) => op.action === rawAction,
        );
        if (matchedOp) return matchedOp.mutability;
      } else if (
        entry.operations.length === 1 &&
        entry.operations[0]!.action === undefined
      ) {
        return entry.operations[0]!.mutability;
      }
      return entry.definition.mutability;
    },
    executeOutcome: executeOutcomeInternal,
    async execute(name, arguments_, invocationId, signal, callContext) {
      const outcome = await executeOutcomeInternal(
        name,
        arguments_,
        invocationId,
        signal,
        callContext,
      );
      return Match.value(outcome).pipe(
        Match.tagsExhaustive({
          Immediate: ({ output }) => output,
          Deferred: ({ reason }) =>
            errResult(
              "deferred_tool_requires_turn_channel",
              `Tool '${name}' yielded deferred suspension (${reason._tag}) outside TurnChannel`,
            ),
        }),
      );
    },
    async executeSdkOperation(
      operationId,
      sdkArguments,
      invocationId,
      signal,
      callContext,
    ) {
      const { context, effectiveAllowedCaps, invocationHook } =
        buildInvocationContext(invocationId, callContext);
      const anyOp = operationById.get(operationId);
      const mappedCandidate: unknown =
        anyOp?.operation.action !== undefined && isJsonObject(sdkArguments)
          ? { ...sdkArguments, action: anyOp.operation.action }
          : sdkArguments;
      const blocked = runHook(
        invocationHook,
        anyOp?.operation.toolName ?? operationId,
        mappedCandidate,
        invocationId,
        context,
      );
      if (blocked) return blocked;

      if (!anyOp) {
        const known = packs.some((p) =>
          (p.operations ?? []).some((op) => op.id === operationId),
        );
        return errResult(
          known ? "capability_denied" : "unknown_operation",
          known
            ? `SDK operation '${operationId}' is not authorized for this run`
            : `Unknown SDK operation '${operationId}'`,
        );
      }
      if (anyOp.operation.mutability !== "read_only") {
        return errResult(
          "mutating_tool_forbidden_in_sdk",
          `Operation '${operationId}' has mutability '${anyOp.operation.mutability}'; mutating actions are top-level only`,
        );
      }
      if (
        !sdkOpById.has(operationId) ||
        (effectiveAllowedCaps &&
          !effectiveAllowedCaps.has(anyOp.operation.capability))
      ) {
        return errResult(
          "capability_denied",
          `SDK operation '${operationId}' is not enabled in the current SDK surface`,
        );
      }
      if (!isJsonObject(sdkArguments)) {
        return errResult(
          "invalid_tool_arguments",
          `Arguments for SDK operation '${operationId}' must be a JSON object`,
        );
      }
      const schemaCheck = validateToolValueWithSchema(
        sdkArguments,
        anyOp.operation.parameterSchema,
      );
      if (!schemaCheck.ok) {
        return errResult(
          "invalid_tool_arguments",
          `Invalid arguments for SDK operation '${operationId}': ${schemaCheck.message}`,
        );
      }

      const mappedArgs: JsonObject =
        anyOp.operation.action !== undefined
          ? { ...sdkArguments, action: anyOp.operation.action }
          : sdkArguments;
      const baseSub = {
        operationId,
        toolName: anyOp.operation.toolName,
        callId: invocationId,
        arguments: mappedArgs,
      };
      context.emitProgress?.({ ...baseSub, status: "in_progress" });

      let rawOutcome: JsonObject | ToolOutcome;
      try {
        rawOutcome = await anyOp.pack.execute(
          anyOp.operation.toolName,
          mappedArgs,
          context,
          signal,
        );
      } catch (error) {
        context.emitProgress?.({
          ...baseSub,
          result: errResult(
            "thrown_exception",
            error instanceof Error ? error.message : String(error),
          ),
          status: "failed",
        });
        throw error;
      }
      const result = Match.value(normalizeToolOutcome(rawOutcome)).pipe(
        Match.tagsExhaustive({
          Immediate: ({ output }) => output,
          Deferred: ({ reason }) =>
            errResult(
              "deferred_tool_forbidden_in_sdk",
              `SDK operation '${operationId}' yielded deferred suspension (${reason._tag})`,
            ),
        }),
      );
      context.emitProgress?.({
        ...baseSub,
        result,
        status: result.ok === false ? "failed" : "completed",
      });
      if (options.validateReturns === true && result.ok !== false) {
        assertValidToolReturn(operationId, result, anyOp.operation);
      }
      return result;
    },
  };
}
