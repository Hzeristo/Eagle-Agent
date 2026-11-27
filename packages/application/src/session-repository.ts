import type {
  HistoricalJournalRecord,
  JsonObject,
  SessionBinding,
  SessionForkMetadata,
  SessionMetadata,
  SessionQueryFilter,
  SessionSearchHit,
  SessionSummary,
  SessionTitleSource,
  StoredSessionSnapshot,
  TokenUsage,
  TurnSearchFilter,
} from "@mas-chat/protocol";

/** Minimal persistence port owned by the application layer (DIP/ISP). */
export interface SessionRepository {
  archiveSession(sessionId: string): Promise<SessionMetadata>;
  createSession(
    sessionId: string,
    binding: SessionBinding,
  ): Promise<SessionMetadata>;
  createSessionFromHistory(
    sessionId: string,
    history: HistoricalJournalRecord[],
    fork: SessionForkMetadata,
    binding: SessionBinding,
  ): Promise<SessionMetadata>;
  failTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined>;
  inspectSession(sessionId: string): Promise<StoredSessionSnapshot>;
  listSessionSummaries(): Promise<SessionSummary[]>;
  querySessions?(filter?: SessionQueryFilter): Promise<SessionSummary[]>;
  searchSessions?(
    query: string,
    options?: TurnSearchFilter,
  ): Promise<SessionSearchHit[]>;
  searchTurns?(
    query: string,
    filter?: TurnSearchFilter,
  ): Promise<SessionSearchHit[]>;
  setSessionTitle(
    sessionId: string,
    title: string,
    source?: SessionTitleSource,
    options?: {
      now?: Date;
      onlyIfNotUserTitled?: boolean;
      usage?: TokenUsage;
    },
  ): Promise<SessionMetadata>;
  setTurnDigest?(
    sessionId: string,
    turnId: string,
    digest: string,
    options?: { now?: Date; usage?: TokenUsage },
  ): Promise<boolean>;
}
