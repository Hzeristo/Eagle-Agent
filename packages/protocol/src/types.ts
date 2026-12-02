import type {
  RetiredWork,
  SuspendReason,
  ThreadCommand,
  WaitChannel,
} from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import type { TokenUsage, TurnUsage } from "./usage.js";

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

/** A native provider object, preserved intact for next-turn replay. */
export interface NativeItem extends JsonObject {
  type?: string;
}

export const JOURNAL_SCHEMA_VERSION = 5 as const;

export type BackendProvider = "openai" | "gemini";
export type SessionBinding =
  | { provider: "openai"; api: "responses"; model: string }
  | { provider: "gemini"; api: "interactions"; model: string };

export const DEFAULT_DATA_DIRECTORY = ".chat-runtime-v2";

export type RunStatus =
  | "idle"
  | "queued"
  | "in_progress"
  | "completed"
  | "failed"
  | "incomplete"
  | "cancelled";

export type TerminalStatus = Extract<
  RunStatus,
  "completed" | "failed" | "incomplete" | "cancelled"
>;

export type AssistantMessagePhase = "commentary" | "final_answer" | "unknown";
export type ToolStatus = "in_progress" | "searching" | "completed" | "failed";

export interface RunConfigurationSnapshot extends JsonObject {
  background: boolean;
  instructions?: string;
  model: string;
  store: boolean;
  stream: true;
  tools: JsonObject[];
}

/** Self-contained context-frame coordinates committed on every `turn.committed` record for 1:1 `Rewind`. */
export interface TurnFrameCoordinates extends JsonObject {
  foldedThroughTurnId: string | null;
  frozenInstructions: string;
  seenBoardRev: number;
  startTurnId: string;
}

/** Persisted wire form of `FramePlan` stored in `inflight.json` for cold crash recovery. */
export type PersistedFramePlan =
  | { readonly frozenInstructions: string; readonly kind: "open_fresh"; readonly seenBoardRev: number; readonly startTurnId: string }
  | { readonly foldedThroughTurnId: string | null; readonly frozenInstructions: string; readonly kind: "advance_sealed"; readonly seenBoardRev: number; readonly startTurnId: string };

export interface StepUsageRecord {
  readonly stepEpoch: number;
  readonly usage: TokenUsage;
}

interface JournalRecordBase {
  at: string;
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  sessionId: string;
}

export interface SessionCreatedRecord extends JournalRecordBase {
  binding: SessionBinding;
  kind: "session.created";
}

export type TurnForkKind = "edit" | "retry" | "coalesce";

export interface TurnForkMetadata extends JsonObject {
  kind: TurnForkKind;
  sourceTurnId: string;
}

export interface TurnLineage extends JsonObject {
  fork?: TurnForkMetadata;
  parentTurnId: string | null;
}

/** Canonical sealed turn record: exactly one JSONL line per finished turn. */
export interface TurnCommittedRecord extends JournalRecordBase {
  aborted?: true;
  configuration: RunConfigurationSnapshot;
  error?: JsonObject;
  frame: TurnFrameCoordinates;
  inputItems: NativeItem[];
  kind: "turn.committed";
  lastSequenceNumber?: number;
  lineage: TurnLineage;
  outputItems: NativeItem[];
  response?: JsonObject;
  responseId?: string;
  startedAt: string;
  status: TerminalStatus;
  stepUsages?: readonly StepUsageRecord[];
  turnId: string;
  usage?: TurnUsage;
}

export type JournalRecord = SessionCreatedRecord | TurnCommittedRecord;

export interface ProviderFunctionCall {
  readonly callId: string;
  readonly itemId: string;
  readonly name: string;
  readonly nativeCallItem: NativeItem;
  readonly rawArguments: unknown;
}

export interface InflightToolResult {
  callId: string;
  item: NativeItem;
}

export type PersistedDraftPhase =
  | {
      readonly kind: "awaiting_model";
      readonly responseId: string | null;
      readonly visibleTextEmitted: boolean;
    }
  | {
      readonly kind: "awaiting_tools";
      readonly pendingCalls: readonly ProviderFunctionCall[];
      readonly responseId: string;
      readonly stepItems: readonly NativeItem[];
      readonly toolResults: readonly InflightToolResult[];
    };

export interface PersistedLoopState {
  readonly lastKey: string | null;
  readonly seenCallIds: readonly string[];
  readonly streak: number;
}

export interface InflightDeferredCall {
  readonly callId: string;
  readonly deadlineAt?: string;
  readonly parkedFollowUps: readonly Extract<ThreadCommand, { readonly _tag: "Submit" }>[];
  readonly reason: SuspendReason;
  readonly watchEpoch?: number;
}

/**
 * Lossless recovery checkpoint for active `Running` or `Suspended` turns (`docs/daemon-architecture-design.md` §2.2).
 * Forms a 1:1 roundtrip bijection with `(TurnDraft | PausedTurnDraft + SuspendGate)` via `hydrateThreadFromPersistence`.
 */
export interface InflightTurnSnapshot {
  authorizedRefs: readonly EntityRef[] | null;
  configuration: RunConfigurationSnapshot;
  diagnostic?: JsonObject;
  draftPhase: PersistedDraftPhase;
  framePlan: PersistedFramePlan;
  inputItems: NativeItem[];
  interactionIndex: number;
  lastSequenceNumber: number;
  lineage: TurnLineage;
  loopState: PersistedLoopState;
  pendingDeferredCall?: InflightDeferredCall;
  pendingFollowUps: Extract<ThreadCommand, { readonly _tag: "Submit" }>[];
  pendingSteers: NativeItem[];
  prefix: NativeItem[];
  providerEventId?: string;
  providerState?: JsonObject;
  reducedItems: NativeItem[];
  responseId?: string;
  retired: RetiredWork;
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  seenDocRefs: string[];
  sessionId: string;
  startedAt: string;
  status: "in_progress";
  stepEpoch: number;
  stepUsages: readonly StepUsageRecord[];
  toolResults: InflightToolResult[];
  turnId: string;
  updatedAt: string;
  wchan: WaitChannel;
}

export interface TurnSearchFilter {
  includeArchived?: boolean;
  limit?: number;
  threadId?: string;
}

export interface ThreadSearchHit {
  archived: boolean;
  assistantText: string;
  binding: SessionBinding;
  threadId: string;
  title?: string;
  turnId: string;
  updatedAt: string;
  userText: string;
}

/** Parsed once on demand; never retained permanently in idle memory. */
export interface RunSession {
  inflight?: InflightTurnSnapshot;
  records: JournalRecord[];
}

export interface ResolvedTurn {
  aborted?: true;
  at: string;
  configuration: RunConfigurationSnapshot;
  error?: JsonObject;
  frame: TurnFrameCoordinates;
  inputItems: NativeItem[];
  lineage: TurnLineage;
  outputItems: NativeItem[];
  parentTurnId: string | null;
  response?: JsonObject;
  responseId?: string;
  startedAt: string;
  status: RunStatus;
  turnId: string;
  usage?: TurnUsage;
}
