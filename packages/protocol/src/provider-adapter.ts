import { Data, type Effect, type Stream } from "effect";
import type { ToolActivityDescriptor } from "./anatomy.js";
import type { ParsedToolCallArguments } from "./tool-batch-driver.js";
import type { ToolSchemaDefinition } from "./tool-host.js";
import type { ProtocolToolSpec } from "./tool-specs.js";
import type {
  AssistantMessagePhase,
  BackendProvider,
  InflightTurnSnapshot,
  JsonObject,
  NativeItem,
  NormalizedEvent,
  ResolvedTurn,
  RunConfigurationSnapshot,
  RunStatus,
  SessionMetadata,
  TerminalStatus,
  ToolStatus,
  TurnCheckpoint,
  TurnLineage,
  TurnOutputCommit,
} from "./types.js";
import type { TokenUsage } from "./usage.js";

export interface ProviderFunctionCall {
  readonly callId: string;
  readonly itemId: string;
  readonly name: string;
  readonly nativeCallItem: NativeItem;
  readonly rawArguments: unknown;
}

export interface LazyProviderStepSnapshot {
  readonly providerState?: JsonObject;
  readonly reducedItems: readonly NativeItem[];
}

interface ProviderFrameCursors {
  readonly providerEventId?: string;
  readonly providerState?: JsonObject;
  readonly responseId?: string;
  readonly sequenceNumber?: number;
  readonly usage?: TokenUsage;
}

interface ProviderDeltaFrameBase extends ProviderFrameCursors {
  readonly events?: readonly NormalizedEvent[];
  readonly lazySnapshot?: () => LazyProviderStepSnapshot;
  readonly reducedItems?: readonly NativeItem[];
}

export type ProviderFrame = Data.TaggedEnum<{
  Created: ProviderDeltaFrameBase & { readonly status: Exclude<RunStatus, "idle"> };
  ReasoningDelta: ProviderDeltaFrameBase & {
    readonly delta: string;
    readonly expandable?: boolean;
    readonly itemId: string;
  };
  TextDelta: ProviderDeltaFrameBase & {
    readonly delta: string;
    readonly itemId: string;
    readonly phase: AssistantMessagePhase;
  };
  HostedToolActivity: ProviderDeltaFrameBase & {
    readonly callId?: string;
    readonly descriptor?: ToolActivityDescriptor;
    readonly itemId: string;
    readonly status: ToolStatus;
    readonly toolName?: string;
    readonly toolType: string;
  };
  FunctionCalls: ProviderFrameCursors & {
    readonly calls: readonly ProviderFunctionCall[];
    readonly events?: readonly NormalizedEvent[];
    readonly response?: JsonObject;
    readonly responseId: string;
    readonly stepItems: readonly NativeItem[];
  };
  StepCompleted: ProviderFrameCursors & {
    readonly diagnostic?: JsonObject;
    readonly events?: readonly NormalizedEvent[];
    readonly items: readonly NativeItem[];
    readonly response?: JsonObject;
    readonly status: TerminalStatus;
  };
  Disconnected: ProviderFrameCursors & {
    readonly diagnostic?: JsonObject;
    readonly reducedItems: readonly NativeItem[];
  };
  Failed: ProviderFrameCursors & {
    readonly diagnostic: JsonObject;
    readonly error: unknown;
    readonly reducedItems: readonly NativeItem[];
  };
}>;
export const ProviderFrame = Data.taggedEnum<ProviderFrame>();

export interface PrepareInitialStepInput {
  readonly background?: boolean;
  readonly contextStartTurnId?: string | null;
  readonly developerPrompt?: string | null;
  readonly foldTriggerChars?: number | null;
  readonly inputItems: readonly NativeItem[];
  readonly localToolDefinitions: readonly ToolSchemaDefinition[];
  readonly parentTurnId: string | null;
  readonly threadId: string;
  readonly toolSpecs?: Readonly<Record<string, ProtocolToolSpec>>;
  readonly turnId: string;
  readonly turns: readonly ResolvedTurn[];
}

export interface PrepareContinuationStepInput {
  readonly background: boolean;
  readonly baseInput: readonly NativeItem[];
  readonly configuration: RunConfigurationSnapshot;
  readonly interactionIndex: number;
  readonly prefix: readonly NativeItem[];
  readonly threadId: string;
  readonly turnId: string;
}

export interface PreparedProviderStep {
  readonly background: boolean;
  readonly baseInput: readonly NativeItem[];
  readonly configuration: RunConfigurationSnapshot;
  readonly supportsForegroundFallback: boolean;
}

export interface RestoreInflightStepInput {
  readonly contextStartTurnId?: string | null;
  readonly inflight: InflightTurnSnapshot;
  readonly threadId: string;
  readonly toolSpecs?: Readonly<Record<string, ProtocolToolSpec>>;
  readonly turns: readonly ResolvedTurn[];
}

export interface RestoredTerminalStep {
  readonly diagnostic?: JsonObject;
  readonly items: readonly NativeItem[];
  readonly response?: JsonObject;
  readonly status: TerminalStatus;
  readonly usage?: TokenUsage;
}

export interface RestoredProviderStep extends ProviderFrameCursors {
  readonly background: boolean;
  readonly baseInput: readonly NativeItem[];
  readonly configuration: RunConfigurationSnapshot;
  readonly pendingCalls: readonly ProviderFunctionCall[];
  readonly reducedItems: readonly NativeItem[];
  readonly stepItems: readonly NativeItem[];
  readonly terminalStep?: RestoredTerminalStep;
}

export interface OpenProviderStepInput extends PrepareContinuationStepInput {
  readonly signal?: AbortSignal;
}

export interface CancelProviderStepInput
  extends PrepareContinuationStepInput,
    Omit<ProviderFrameCursors, "responseId" | "usage"> {
  readonly responseId: string;
}

export interface ResumeProviderStepInput extends CancelProviderStepInput {
  readonly signal?: AbortSignal;
}

export interface ProviderCancelResult {
  readonly diagnostic?: JsonObject;
  readonly items?: readonly NativeItem[];
  readonly response?: JsonObject;
  readonly status: TerminalStatus;
  readonly usage?: TokenUsage;
}

/**
 * Stateless Layer 2 native SDK stream adapter (`docs/daemon-architecture-design.md` §2.2).
 * Holds ZERO persistence store and preserves provider-native items end-to-end.
 */
export interface ProviderAdapter {
  cancelStep(input: CancelProviderStepInput): Effect.Effect<ProviderCancelResult, unknown>;
  countVisibleChars(items: readonly NativeItem[]): number;
  formatErrorDiagnostic(error: unknown): JsonObject;
  formatToolResultItem(call: ProviderFunctionCall, result: JsonObject): NativeItem;
  isToolBudgetExceededItem(item: NativeItem): boolean;
  isTransientContinuationCreateError(error: unknown): boolean;
  isUnsupportedBackgroundError?(error: unknown): boolean;
  readonly maxToolRounds?: number;
  openStep(input: OpenProviderStepInput): Stream.Stream<ProviderFrame, unknown>;
  parseToolCallArguments(call: ProviderFunctionCall): ParsedToolCallArguments;
  prepareContinuationStep(input: PrepareContinuationStepInput): PreparedProviderStep;
  prepareInitialStep(input: PrepareInitialStepInput): PreparedProviderStep;
  promptInput(prompt: string): NativeItem[];
  readonly provider: BackendProvider;
  resetConnections?(): Effect.Effect<void, unknown> | Promise<void> | void;
  restoreStepFromInflight(input: RestoreInflightStepInput): RestoredProviderStep;
  resumeStep(input: ResumeProviderStepInput): Stream.Stream<ProviderFrame, unknown>;
  wrapTurnError?(
    error: unknown,
    context: {
      readonly hasResponseId: boolean;
      readonly stage: "persist" | "request" | "stream" | "tool";
    },
  ): unknown;
}

/** Narrow journal persistence port injected into Layer 0 `TurnChannel` by Layer 4 `AgentCell`. */
export interface TurnJournalPort {
  abortTurnIfActive?(threadId: string, turnId: string, error: JsonObject): Promise<SessionMetadata | undefined>;
  beginInteraction(
    threadId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata>;
  beginTurn(
    threadId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
  ): Promise<SessionMetadata>;
  checkpointTurn(threadId: string, turnId: string, checkpoint: TurnCheckpoint): Promise<SessionMetadata>;
  failTurnIfActive(threadId: string, turnId: string, error: JsonObject): Promise<SessionMetadata | undefined>;
  flushTurn(threadId: string, turnId: string): Promise<SessionMetadata | undefined>;
  getMetadata(threadId: string): Promise<SessionMetadata>;
  recordToolResult(
    threadId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata>;
  recordTurnOutput(threadId: string, turnId: string, output: TurnOutputCommit): Promise<SessionMetadata>;
  stopTurn(threadId: string, turnId: string): Promise<SessionMetadata>;
}
