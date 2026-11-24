import type {
  HistoricalJournalRecord,
  JsonObject,
  SessionBinding,
  SessionForkMetadata,
  SessionMetadata,
  StoredSessionSnapshot,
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
  listSessionSnapshots(): Promise<StoredSessionSnapshot[]>;
}
