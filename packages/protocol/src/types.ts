import type { SuspendReason } from "./agent-events.js";
import type { ToolActivityDescriptor } from "./anatomy.js";
import type { SourceCitation } from "./citations.js";
import type { ToolInvocationContext } from "./tool-host.js";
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
  foldedThroughTurnId?: string | null;
  instructions?: string;
  model: string;
  store: boolean;
  stream: true;
  tools: JsonObject[];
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

export type TurnForkKind =
  | "edit"
  | "retry"
  | "coalesce"
  | "transport_fallback";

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
  inputItems: NativeItem[];
  kind: "turn.committed";
  lastEventIndex?: number;
  lastSequenceNumber?: number;
  lineage: TurnLineage;
  outputItems: NativeItem[];
  response?: JsonObject;
  responseId?: string;
  startedAt: string;
  status: TerminalStatus;
  turnId: string;
  usage?: TurnUsage;
}

export type JournalRecord = SessionCreatedRecord | TurnCommittedRecord;

export interface InflightToolResult {
  callId: string;
  item: NativeItem;
}

export interface InflightDeferredCall {
  readonly callId: string;
  readonly deadlineAt?: string;
  readonly reason: SuspendReason;
}

/** Ephemeral recovery checkpoint for an active or suspended turn (unlinked once sealed to turns.jsonl). */
export interface InflightTurnSnapshot {
  configuration: RunConfigurationSnapshot;
  diagnostic?: JsonObject;
  eventIndex: number;
  inputItems: NativeItem[];
  interactionIndex: number;
  interactionUsages?: (TokenUsage | null)[];
  lastSequenceNumber: number;
  lineage: TurnLineage;
  pendingDeferredCall?: InflightDeferredCall;
  prefix: NativeItem[];
  providerEventId?: string;
  providerState?: JsonObject;
  reducedItems: NativeItem[];
  responseId?: string;
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  sessionId: string;
  startedAt: string;
  status: Exclude<RunStatus, "idle">;
  toolResults: InflightToolResult[];
  turnId: string;
  updatedAt: string;
}

export interface SessionMetadata {
  activeTurnId?: string;
  binding: SessionBinding;
  createdAt: string;
  interactionIndex?: number;
  lastEventIndex: number;
  lastSequenceNumber: number;
  providerEventId?: string;
  responseId?: string;
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  sessionId: string;
  status: RunStatus;
  updatedAt: string;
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

interface NormalizedEventBase {
  eventIndex?: number;
  responseId?: string;
  /** Provider sequence cursor when emitted by a sequenced provider (OpenAI). */
  sequenceNumber?: number;
  sourceType: string;
}

export interface LifecycleNormalizedEvent extends NormalizedEventBase {
  kind: "lifecycle";
  status: Exclude<RunStatus, "idle">;
}

export interface ReasoningNormalizedEvent extends NormalizedEventBase {
  delta?: string;
  expandable?: boolean;
  itemId: string;
  kind: "reasoning";
}

export interface AssistantTextNormalizedEvent extends NormalizedEventBase {
  delta?: string;
  itemId: string;
  kind: "assistant_text";
  phase: AssistantMessagePhase;
}

export interface ToolNormalizedEvent extends NormalizedEventBase {
  callId?: string;
  descriptor?: ToolActivityDescriptor;
  itemId: string;
  kind: "tool";
  name?: string;
  parentCallId?: string;
  status: ToolStatus;
  toolType: string;
}

export interface AnnotationNormalizedEvent extends NormalizedEventBase {
  annotation: JsonObject;
  itemId: string;
  kind: "annotation";
}

export interface CitationsNormalizedEvent extends NormalizedEventBase {
  citations: SourceCitation[];
  itemId: string;
  kind: "citations";
}

export interface TerminalNormalizedEvent extends NormalizedEventBase {
  kind: "terminal";
  status: TerminalStatus;
}

export interface ErrorNormalizedEvent extends NormalizedEventBase {
  error: JsonObject;
  kind: "error";
}

export interface UnknownNormalizedEvent extends NormalizedEventBase {
  kind: "unknown";
  raw: JsonObject;
}

export type NormalizedEvent =
  | LifecycleNormalizedEvent
  | ReasoningNormalizedEvent
  | AssistantTextNormalizedEvent
  | ToolNormalizedEvent
  | AnnotationNormalizedEvent
  | CitationsNormalizedEvent
  | TerminalNormalizedEvent
  | ErrorNormalizedEvent
  | UnknownNormalizedEvent;

/** Parsed once on demand; never retained permanently in idle memory. */
export interface RunSession {
  inflight?: InflightTurnSnapshot;
  metadata: SessionMetadata;
  records: JournalRecord[];
}

export interface StoredSessionSnapshot extends RunSession {
  archived: boolean;
}

export type RunScopedToolContext = Partial<
  Omit<ToolInvocationContext, "invocationId" | "threadId" | "turnId">
>;

export interface TurnCheckpoint {
  diagnostic?: JsonObject;
  flush?: boolean;
  interactionIndex?: number;
  pendingDeferredCall?: InflightDeferredCall | null;
  providerEventId?: string;
  providerState?: JsonObject;
  reducedItems?: NativeItem[];
  responseId?: string;
  sequenceNumber?: number;
  status: RunStatus;
  usage?: TokenUsage;
}

export interface TurnOutputCommit {
  interactionIndex?: number;
  items: NativeItem[];
  now?: Date;
  response?: JsonObject;
  responseId?: string;
  status: TerminalStatus;
  usage?: TokenUsage;
}

export interface ResolvedTurn {
  aborted?: true;
  at: string;
  configuration: RunConfigurationSnapshot;
  error?: JsonObject;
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
