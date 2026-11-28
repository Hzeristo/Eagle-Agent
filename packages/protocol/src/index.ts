import type { ToolActivityDescriptor } from "./anatomy.js";
import type { SourceCitation } from "./citations.js";
import type {
  LocalToolHost,
  ToolInvocationContext,
} from "./tool-host.js";
import type { TurnExecution } from "./turn-execution.js";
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

export const JOURNAL_SCHEMA_VERSION = 3 as const;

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

export type SessionTitleSource = "auto" | "user";

export interface SessionForkMetadata extends JsonObject {
  sourceSessionId: string;
  sourceTurnId: string;
}

export interface SessionCreatedRecord extends JournalRecordBase {
  binding: SessionBinding;
  fork?: SessionForkMetadata;
  kind: "session.created";
}

export interface SessionTitledRecord extends JournalRecordBase {
  kind: "session.titled";
  source: SessionTitleSource;
  title: string;
  usage?: TokenUsage;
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

/** Canonical sealed turn record: exactly one JSONL line per finished user turn. */
export interface TurnCommittedRecord extends JournalRecordBase {
  aborted?: true;
  configuration: RunConfigurationSnapshot;
  error?: JsonObject;
  inputItems: NativeItem[];
  kind: "turn.committed";
  lineage: TurnLineage;
  outputItems: NativeItem[];
  response?: JsonObject;
  responseId?: string;
  startedAt: string;
  status: TerminalStatus;
  turnId: string;
  usage?: TurnUsage;
}

export interface TurnDigestRecord extends JournalRecordBase {
  digest: string;
  kind: "turn.digest";
  turnId: string;
  usage?: TokenUsage;
}

export type JournalRecord =
  | SessionCreatedRecord
  | SessionTitledRecord
  | TurnCommittedRecord
  | TurnDigestRecord;

export type HistoricalJournalRecord = TurnCommittedRecord | TurnDigestRecord;

export interface InflightToolResult {
  callId: string;
  item: NativeItem;
}

/** Ephemeral recovery checkpoint for an active turn (deleted once committed to turns.jsonl). */
export interface InflightTurnSnapshot {
  configuration: RunConfigurationSnapshot;
  diagnostic?: JsonObject;
  eventIndex: number;
  inputItems: NativeItem[];
  interactionIndex: number;
  interactionUsages?: (TokenUsage | null)[];
  lastSequenceNumber: number;
  lineage: TurnLineage;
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
  fork?: SessionForkMetadata;
  interactionIndex?: number;
  lastEventIndex: number;
  lastSequenceNumber: number;
  providerEventId?: string;
  responseId?: string;
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  sessionId: string;
  status: RunStatus;
  title?: string;
  titleSource?: SessionTitleSource;
  updatedAt: string;
}

export interface SessionSummary {
  activeTurnId?: string;
  archived: boolean;
  binding: SessionBinding;
  createdAt: string;
  fork?: SessionForkMetadata;
  preview?: string;
  responseId?: string;
  sessionId: string;
  status: RunStatus;
  title?: string;
  titleSource?: SessionTitleSource;
  updatedAt: string;
}

export interface SessionQueryFilter {
  includeArchived?: boolean;
  limit?: number;
  provider?: BackendProvider;
  status?: RunStatus;
  updatedAfter?: string;
}

export interface TurnSearchFilter {
  includeArchived?: boolean;
  limit?: number;
  sessionId?: string;
}

export interface SessionSearchHit {
  archived: boolean;
  assistantText: string;
  binding: SessionBinding;
  sessionId: string;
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

/** Reading stopped, but the remote task still owns this turn and may be attached. */
export class RunInterruptedError extends Error {
  constructor(readonly diagnostic: JsonObject) {
    super(String(diagnostic.message));
    this.name = "RunInterruptedError";
  }
}

export type RunScopedToolContext = Partial<
  Omit<ToolInvocationContext, "invocationId" | "sessionId" | "turnId">
>;

export interface BackendStartOptions {
  developerPrompt?: string | null;
  foldTriggerChars?: number | null;
  fork?: TurnForkMetadata;
  maxToolRounds?: number;
  parentTurnId?: string | null;
  session: RunSession;
  sessionFollowingInstruction?: string | null;
  signal?: AbortSignal;
  toolContext?: RunScopedToolContext;
  /** Run-scoped local tool host (`null` explicitly disables local tools for this run). */
  toolHost?: LocalToolHost | null;
}

export interface BackendAttachOptions {
  maxToolRounds?: number;
  signal?: AbortSignal;
  toolContext?: RunScopedToolContext;
  toolHost?: LocalToolHost | null;
}

export type BackendRunPolicy = Omit<
  BackendStartOptions,
  | "session"
  | "signal"
  | "parentTurnId"
  | "fork"
  | "toolHost"
  | "toolContext"
  | "maxToolRounds"
>;

export interface TurnCheckpoint {
  diagnostic?: JsonObject;
  flush?: boolean;
  interactionIndex?: number;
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

/** Canonical persistence port shared across native runtimes and daemon supervisors. */
export interface TurnRunStore {
  abortTurnIfActive?(
    sessionId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined>;
  beginInteraction(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata>;
  beginTurn(
    sessionId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
  ): Promise<SessionMetadata>;
  checkpointTurn(
    sessionId: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
  ): Promise<SessionMetadata>;
  failTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined>;
  flushTurn(
    sessionId: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined>;
  getMetadata(sessionId: string): Promise<SessionMetadata>;
  recordToolResult(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata>;
  recordTurnOutput(
    sessionId: string,
    turnId: string,
    output: TurnOutputCommit,
  ): Promise<SessionMetadata>;
  stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata>;
}

/** Only native protocol implementations depend on vendor SDKs. */
export interface RunBackend {
  attach?(
    session: RunSession,
    options?: AbortSignal | BackendAttachOptions,
  ): TurnExecution;
  /** Post-crash orphan recovery cancellation (live active runs use `TurnExecution.interrupt`). */
  cancelOrphaned?(session: RunSession): Promise<NormalizedEvent>;
  cancel(session: RunSession): Promise<NormalizedEvent>;
  promptInput(prompt: string): NativeItem[];
  start(items: NativeItem[], options: BackendStartOptions): TurnExecution;
}

export interface ResolvedTurn {
  aborted?: true;
  at: string;
  configuration: RunConfigurationSnapshot;
  digest?: string;
  digestUsage?: TokenUsage;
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

export * from "./usage.js";
export * from "./entities.js";
export * from "./tool-host.js";
export * from "./tool-stub-compiler.js";
export * from "./turn-state-machine.js";
export * from "./turn-execution.js";
export * from "./turns.js";
export * from "./tool-specs.js";
export * from "./anatomy.js";
export * from "./folding.js";
export * from "./citations.js";
export * from "./sidecar.js";
export * from "./sse.js";
export * from "./utils.js";
