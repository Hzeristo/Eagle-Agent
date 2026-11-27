import type {
  JsonObject,
  NativeItem,
  RunConfigurationSnapshot,
  RunStatus,
  SessionMetadata,
  TerminalStatus,
  TokenUsage,
  TurnLineage,
} from "@mas-chat/protocol";

export interface OpenAITurnCheckpoint {
  diagnostic?: JsonObject;
  flush?: boolean;
  interactionIndex?: number;
  providerState?: JsonObject;
  reducedItems?: NativeItem[];
  responseId?: string;
  sequenceNumber?: number;
  status: RunStatus;
  usage?: TokenUsage;
}

export interface OpenAITurnOutputCommit {
  interactionIndex?: number;
  items: NativeItem[];
  response?: JsonObject;
  responseId?: string;
  status: TerminalStatus;
  usage?: TokenUsage;
}

/** Minimal persistence port owned by the OpenAI runtime (ISP/DIP). */
export interface OpenAIRunStore {
  abortTurnIfActive(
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
    checkpoint: OpenAITurnCheckpoint,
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
    output: OpenAITurnOutputCommit,
  ): Promise<SessionMetadata>;
  stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata>;
}
