import type { SourceCitation } from "./citations.js";

export type JsonPrimitive = boolean | number | string | null;

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export interface JsonObject {
  [key: string]: JsonValue;
}

/** A native provider object, preserved intact for next-turn replay. */
export interface NativeItem extends JsonObject {
  type?: string;
}

export const JOURNAL_SCHEMA_VERSION = 2 as const;

export type BackendProvider = "openai" | "gemini";
export type SessionBinding =
  | { provider: "openai"; api: "responses"; model: string }
  | { provider: "gemini"; api: "interactions"; model: string };

export const DEFAULT_DATA_DIRECTORY = ".chat-runtime-v2";
export const DEFAULT_DEVELOPER_PROMPT =
  "Help the user complete the requested task. Keep progress updates concise and provide a clear final answer.";
export const DEFAULT_SESSION_FOLLOWING_INSTRUCTION_V1 =
  "Continue the established conversation naturally: carry forward its tone, concepts, and unfinished threads; treat each turn as a continuation, adding substantive thought when warranted without forcing length or closure.";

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

interface JournalRecordBase {
  at: string;
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  sessionId: string;
}

export interface SessionCreatedRecord extends JournalRecordBase {
  binding: SessionBinding;
  fork?: SessionForkMetadata;
  kind: "session.created";
}

export interface SessionForkMetadata extends JsonObject {
  sourceSessionId: string;
  sourceTurnId: string;
}

export type TurnForkKind = "edit" | "retry" | "transport_fallback";

export interface TurnForkMetadata extends JsonObject {
  kind: TurnForkKind;
  sourceTurnId: string;
}

export interface TurnLineage extends JsonObject {
  fork?: TurnForkMetadata;
  parentTurnId: string | null;
}

export interface TurnInputRecord extends JournalRecordBase {
  configuration: RunConfigurationSnapshot;
  items: NativeItem[];
  kind: "turn.input";
  /** Omitted parents default to the latest completed turn when writing. */
  lineage?: TurnLineage;
  turnId: string;
}

/** A client-tool continuation within the same user turn, with its own task/cursor. */
export interface InteractionInputRecord extends JournalRecordBase {
  kind: "interaction.input";
  turnId: string;
  interactionIndex: number;
  outputOffset: number;
  items: NativeItem[];
  configuration: RunConfigurationSnapshot;
  eventIndex: number;
}

export interface ToolResultRecord extends JournalRecordBase {
  kind: "tool.result";
  turnId: string;
  interactionIndex: number;
  callId: string;
  item: NativeItem;
  eventIndex: number;
}

export interface ResponseEventRecord extends JournalRecordBase {
  diagnostic?: JsonObject;
  interactionIndex?: number;
  reducedItems?: NativeItem[];
  event: JsonObject;
  kind: "response.event";
  responseId?: string;
  /** Provider sequence cursor (OpenAI Responses). Omitted when unsequenced or opaque-cursor provider. */
  sequenceNumber?: number;
  turnId: string;
  eventIndex: number;
  status: RunStatus;
  providerEventId?: string;
  rejected?: true;
}

export interface TurnOutputRecord extends JournalRecordBase {
  items: NativeItem[];
  kind: "turn.output";
  response?: JsonObject;
  responseId?: string;
  status: TerminalStatus;
  turnId: string;
}

export interface TurnAbortedRecord extends JournalRecordBase {
  error: JsonObject;
  kind: "turn.aborted";
  turnId: string;
}

export interface TurnFailedRecord extends JournalRecordBase {
  error: JsonObject;
  kind: "turn.failed";
  responseId?: string;
  turnId: string;
}

export type JournalRecord =
  | SessionCreatedRecord
  | TurnInputRecord
  | InteractionInputRecord
  | ToolResultRecord
  | ResponseEventRecord
  | TurnOutputRecord
  | TurnAbortedRecord
  | TurnFailedRecord;

export type HistoricalJournalRecord = Exclude<
  JournalRecord,
  { kind: "session.created" }
>;

export interface SessionMetadata {
  binding: SessionBinding;
  lastEventIndex: number;
  activeTurnId?: string;
  interactionIndex?: number;
  createdAt: string;
  fork?: SessionForkMetadata;
  lastSequenceNumber: number;
  responseId?: string;
  schemaVersion: typeof JOURNAL_SCHEMA_VERSION;
  sessionId: string;
  status: RunStatus;
  updatedAt: string;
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
  itemId: string;
  kind: "tool";
  status: ToolStatus;
  toolType: string;
}

export interface AnnotationNormalizedEvent extends NormalizedEventBase {
  annotation: JsonObject;
  itemId: string;
  kind: "annotation";
}

export interface CitationsNormalizedEvent extends NormalizedEventBase {
  kind: "citations";
  itemId: string;
  citations: SourceCitation[];
}

export interface TerminalNormalizedEvent extends NormalizedEventBase {
  kind: "terminal";
  status: TerminalStatus;
  usage?: JsonObject;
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

/** Parsed once by storage; consumers reuse this snapshot without rereading it. */
export interface RunSession {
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

export interface BackendStartOptions {
  session: RunSession;
  developerPrompt?: string | null;
  sessionFollowingInstruction?: string | null;
  signal?: AbortSignal;
  parentTurnId?: string | null;
  fork?: TurnForkMetadata;
}

export type BackendRunPolicy = Omit<
  BackendStartOptions,
  "session" | "signal" | "parentTurnId" | "fork"
>;

export interface TurnTextProjection {
  userText: string;
  assistantMessages: Array<{
    id: string;
    text: string;
    phase: AssistantMessagePhase;
    citations?: SourceCitation[];
  }>;
}

/** Only native protocol implementations depend on vendor SDKs. */
export interface RunBackend {
  promptInput(prompt: string): NativeItem[];
  start(
    items: NativeItem[],
    options: BackendStartOptions,
  ): AsyncIterable<NormalizedEvent>;
  attach?(
    session: RunSession,
    signal?: AbortSignal,
  ): AsyncIterable<NormalizedEvent>;
  cancel(session: RunSession): Promise<NormalizedEvent>;
}

export interface ResolvedTurn {
  failure?: TurnAbortedRecord | TurnFailedRecord;
  input: TurnInputRecord;
  output?: TurnOutputRecord;
  parentTurnId: string | null;
  status: RunStatus;
}

export * from "./turns.js";
export * from "./citations.js";
export * from "./utils.js";
