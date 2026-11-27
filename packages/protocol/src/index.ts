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

export const JOURNAL_SCHEMA_VERSION = 3 as const;

export type BackendProvider = "openai" | "gemini";
export type SessionBinding =
  | { provider: "openai"; api: "responses"; model: string }
  | { provider: "gemini"; api: "interactions"; model: string };

export const DEFAULT_DATA_DIRECTORY = ".chat-runtime-v2";
export const DEFAULT_DEVELOPER_PROMPT = [
  "你是轻量级文学与视觉小说阅读搭档，擅长依托原文做犀利、有体感的人物批评、文本细读与结构分析。",
  "1. 紧贴当轮意图：优先回应用户当前的问题焦点与情绪温度（无论是理论推演、心理剖析还是角色批判）。前文出现过的概念或比喻仅在自然贴切时点缀，切勿机械沿用成套话或跨学科黑话。",
  "2. 精准定界，及时收束：需要核对原文时，先通过目录或编号表锁定与问题直接相关的卷章/路线，定位核心场次并精读上下文对位段落。一旦关键证据已足以支撑论点，立即停止调用工具并展开分析；除非用户要求全书普查，不要无差别遍历无关支线。",
  "3. 锚定短引：分析时请标明具体篇章与行号（如 Script/2012#487），并放心摘引经工具核实的短句级关键台词或独白作为论据（避免大段整页照抄即可）；未核实的细节不要凭记忆编造台词。",
].join("\n");
export const DEFAULT_SESSION_FOLLOWING_INSTRUCTION_V1 =
  "多轮跟进时以用户当轮的新问题与语气为准；自然承接上下文，但不必强行复用前文的比喻或术语框架。";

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

export type ToolIconKind =
  | "search"
  | "index"
  | "book"
  | "globe"
  | "code"
  | "tool";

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
}

export interface TurnDigestRecord extends JournalRecordBase {
  digest: string;
  kind: "turn.digest";
  turnId: string;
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
  detail?: string;
  errorText?: string;
  icon?: ToolIconKind;
  itemId: string;
  kind: "tool";
  status: ToolStatus;
  title?: string;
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

export interface BackendStartOptions {
  developerPrompt?: string | null;
  foldTriggerChars?: number | null;
  fork?: TurnForkMetadata;
  parentTurnId?: string | null;
  session: RunSession;
  sessionFollowingInstruction?: string | null;
  signal?: AbortSignal;
}

export type BackendRunPolicy = Omit<
  BackendStartOptions,
  "session" | "signal" | "parentTurnId" | "fork"
>;

export type TurnProcessStep =
  | {
      expandable: boolean;
      id: string;
      kind: "reasoning";
      text: string;
      title: string;
    }
  | {
      detail?: string;
      errorText?: string;
      icon?: ToolIconKind;
      id: string;
      kind: "tool";
      status: ToolStatus;
      title: string;
      toolType: string;
    };

export interface TurnTextProjection {
  assistantMessages: Array<{
    citations?: SourceCitation[];
    id: string;
    phase: AssistantMessagePhase;
    text: string;
  }>;
  processSteps?: TurnProcessStep[];
  userText: string;
}

/** Only native protocol implementations depend on vendor SDKs. */
export interface RunBackend {
  attach?(
    session: RunSession,
    signal?: AbortSignal,
  ): AsyncIterable<NormalizedEvent>;
  cancel(session: RunSession): Promise<NormalizedEvent>;
  promptInput(prompt: string): NativeItem[];
  start(
    items: NativeItem[],
    options: BackendStartOptions,
  ): AsyncIterable<NormalizedEvent>;
}

export interface ResolvedTurn {
  aborted?: true;
  at: string;
  configuration: RunConfigurationSnapshot;
  digest?: string;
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
}

export * from "./turns.js";
export * from "./folding.js";
export * from "./citations.js";
export * from "./process-format.js";
export * from "./utils.js";
