export type JsonPrimitive = boolean | number | string | null;

export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];

export interface JsonObject {
  [key: string]: JsonValue;
}

/** A native provider object, preserved intact for next-turn replay. */
export interface NativeItem extends JsonObject {
  type?: string;
}

export type OpenAINativeItem = NativeItem;

export const JOURNAL_SCHEMA_VERSION = 2 as const;

export type BackendProvider = "openai" | "gemini";
export type SessionBinding =
  | { provider: "openai"; api: "responses"; model: string }
  | { provider: "gemini"; api: "interactions"; model: string };

export const DEFAULT_DATA_DIRECTORY = ".chat-runtime-v2";
export const DEFAULT_GEMINI_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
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
  sequenceNumber: number;
  turnId: string;
  unsequenced?: boolean;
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

export interface AssistantMessageProjection {
  annotations: JsonObject[];
  id: string;
  outputIndex: number;
  phase: "commentary" | "final_answer" | "unknown";
  status: "in_progress" | "completed" | "incomplete";
  text: string;
}

export interface ReasoningProjection {
  id: string;
  outputIndex: number;
  summary: string;
}

export interface ToolProjection {
  action?: JsonObject;
  id: string;
  outputIndex: number;
  status: "in_progress" | "searching" | "completed" | "failed";
  toolType: string;
}

export interface ResponseProjection {
  assistantMessages: Record<string, AssistantMessageProjection>;
  lastSequenceNumber: number;
  reasoning: Record<string, ReasoningProjection>;
  responseId?: string;
  status: RunStatus;
  tools: Record<string, ToolProjection>;
  usage?: JsonObject;
}

interface NormalizedEventBase {
  provider?: BackendProvider;
  eventIndex?: number;
  responseId?: string;
  sequenceNumber: number;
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
  outputIndex: number;
}

export interface AssistantTextNormalizedEvent extends NormalizedEventBase {
  delta?: string;
  itemId: string;
  kind: "assistant_text";
  outputIndex: number;
  phase: "commentary" | "final_answer" | "unknown";
}

export interface ToolNormalizedEvent extends NormalizedEventBase {
  itemId: string;
  kind: "tool";
  outputIndex: number;
  status: ToolProjection["status"];
  toolType: string;
}

export interface AnnotationNormalizedEvent extends NormalizedEventBase {
  annotation: JsonObject;
  itemId: string;
  kind: "annotation";
  outputIndex: number;
}

export interface CitationsNormalizedEvent extends NormalizedEventBase {
  kind: "citations";
  itemId: string;
  outputIndex: number;
  citations: import("./citations.js").SourceCitation[];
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
    phase: AssistantMessageProjection["phase"];
    citations?: import("./citations.js").SourceCitation[];
  }>;
}

/** Only native protocol implementations depend on vendor SDKs. */
export interface RunBackend {
  readonly provider: BackendProvider;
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
  project(turn: ResolvedTurn, records: JournalRecord[]): TurnTextProjection;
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

export interface EventCheckpoint {
  diagnostic?: JsonObject;
  interactionIndex?: number;
  reducedItems?: NativeItem[];
  status: RunStatus;
  sequenceNumber?: number;
  providerEventId?: string;
  rejected?: true;
}

/** Trusts reduced provider data; only turn ownership is checked when writing. */
export interface RunStore {
  beginInteraction(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    outputOffset: number,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata>;
  recordToolResult(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata>;
  abortTurn(
    sessionId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata>;
  beginTurn(
    sessionId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
  ): Promise<SessionMetadata>;
  failTurn(
    sessionId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata>;
  stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata>;
  loadMetadata(sessionId: string): Promise<SessionMetadata>;
  recordEvent(
    sessionId: string,
    turnId: string,
    responseId: string | undefined,
    event: JsonObject,
    checkpoint: EventCheckpoint,
  ): Promise<SessionMetadata>;
  recordTurnOutput(
    sessionId: string,
    turnId: string,
    responseId: string | undefined,
    status: TerminalStatus,
    items: NativeItem[],
    response?: JsonObject,
    now?: Date,
    interactionIndex?: number,
  ): Promise<SessionMetadata>;
}
