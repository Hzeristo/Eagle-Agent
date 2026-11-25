import type {
  JsonObject,
  NativeItem,
  RunConfigurationSnapshot,
  RunStatus,
  SessionMetadata,
  TerminalStatus,
  TurnLineage,
} from "@mas-chat/protocol";

export interface OpenAIEventCheckpoint {
  interactionIndex?: number;
  reducedItems?: NativeItem[];
  sequenceNumber?: number;
  status: RunStatus;
}

export interface OpenAITurnOutputCommit {
  interactionIndex?: number;
  items: NativeItem[];
  response?: JsonObject;
  responseId?: string;
  status: TerminalStatus;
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
    outputOffset: number,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata>;
  beginTurn(
    sessionId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
  ): Promise<SessionMetadata>;
  failTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined>;
  getMetadata(sessionId: string): Promise<SessionMetadata>;
  recordEvent(
    sessionId: string,
    turnId: string,
    responseId: string | undefined,
    event: JsonObject,
    checkpoint: OpenAIEventCheckpoint,
  ): Promise<SessionMetadata>;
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
