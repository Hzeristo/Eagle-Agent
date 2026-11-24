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
  sequenceNumber?: number;
  status: RunStatus;
}

export interface OpenAITurnOutputCommit {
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
  recordEvent(
    sessionId: string,
    turnId: string,
    responseId: string | undefined,
    event: JsonObject,
    checkpoint: OpenAIEventCheckpoint,
  ): Promise<SessionMetadata>;
  recordTurnOutput(
    sessionId: string,
    turnId: string,
    output: OpenAITurnOutputCommit,
  ): Promise<SessionMetadata>;
}
