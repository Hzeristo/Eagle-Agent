import path from "node:path";
import {
  normalizeSessionTitle,
  type HistoricalJournalRecord,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type RunConfigurationSnapshot,
  type SessionBinding,
  type SessionForkMetadata,
  type SessionMetadata,
  type SessionQueryFilter,
  type SessionSearchHit,
  type SessionSummary,
  type SessionTitleSource,
  type StoredSessionSnapshot,
  type TokenUsage,
  type TurnCheckpoint,
  type TurnLineage,
  type TurnOutputCommit,
  type TurnRunStore,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import {
  assertSafeId,
  ensureDataDirectoryFormat,
  verifyDataDirectoryFormat,
} from "./fs-atomic.js";
import { SessionIndexDb } from "./index-db.js";
import { JournalTurnEngine } from "./journal-turn-engine.js";
import { overlayInflightMetadata, toSessionSummary } from "./metadata.js";
import {
  loadSessionFromDiskLocation,
  locateDiskSession,
  scanDiskSessionDirectories,
  type ActiveSessionContext,
  type DiskSessionLocation,
} from "./session-disk-scanner.js";
import {
  createSessionStoreEngineAdapter,
  reconcileSessionIndexWithDisk,
} from "./session-store-adapter.js";
import {
  appendV3SessionTitleUnlocked,
  archiveV3SessionUnlocked,
  createV3ForkedSessionOnDisk,
  createV3SessionOnDisk,
  rebuildV3IndexFromDisk,
  resolveV3MetadataUnlocked,
} from "./session-store-commands.js";

export class SessionStore implements TurnRunStore {
  static readonly #openStores = new Set<SessionStore>();

  static closeAll(): void {
    for (const store of SessionStore.#openStores) {
      store.close();
    }
  }

  readonly rootDirectory: string;
  readonly sessionsDirectory: string;
  readonly archivedDirectory: string;
  readonly indexPath: string;
  #formatReady: Promise<void> | undefined;
  #indexReconciled = false;
  readonly #indexDb: SessionIndexDb;
  readonly #engine: JournalTurnEngine<ActiveSessionContext>;

  constructor(rootDirectory: string) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.sessionsDirectory = path.join(this.rootDirectory, "sessions");
    this.archivedDirectory = path.join(this.rootDirectory, "archive");
    this.indexPath = path.join(this.rootDirectory, "index.sqlite");
    this.#indexDb = new SessionIndexDb(this.indexPath);
    this.#engine = new JournalTurnEngine<ActiveSessionContext>(
      createSessionStoreEngineAdapter({
        getDb: () => this.#db(),
        inflightPath: (id, archived) => this.inflightPath(id, archived),
        journalPath: (id, archived) => this.journalPath(id, archived),
        loadSessionUnlocked: (id) => this.#loadSessionUnlocked(id),
      }),
    );
  }

  close(): void {
    this.#indexDb.close();
    this.#indexReconciled = false;
    SessionStore.#openStores.delete(this);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #db(): SessionIndexDb {
    SessionStore.#openStores.add(this);
    return this.#indexDb;
  }

  async createSession(
    sessionId: string,
    binding: SessionBinding,
    now = new Date(),
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);
    await this.ensureFormat();
    return createV3SessionOnDisk(
      this.sessionsDirectory,
      this.#db(),
      sessionId,
      binding,
      now,
    );
  }

  async createSessionFromHistory(
    sessionId: string,
    history: HistoricalJournalRecord[],
    fork: SessionForkMetadata,
    binding: SessionBinding,
    now = new Date(),
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);
    await this.ensureFormat();
    return createV3ForkedSessionOnDisk(
      this.sessionsDirectory,
      this.#db(),
      sessionId,
      history,
      fork,
      binding,
      now,
    );
  }

  async archiveSession(sessionId: string): Promise<SessionMetadata> {
    return this.#engine.withLock(sessionId, async () => {
      const inspected = await this.#loadSessionUnlocked(sessionId);
      return archiveV3SessionUnlocked(
        this.sessionsDirectory,
        this.archivedDirectory,
        this.#db(),
        sessionId,
        inspected,
      );
    });
  }

  async setSessionTitle(
    sessionId: string,
    title: string,
    source: SessionTitleSource = "user",
    options: {
      now?: Date;
      onlyIfNotUserTitled?: boolean;
      usage?: TokenUsage;
    } = {},
  ): Promise<SessionMetadata> {
    const clean = normalizeSessionTitle(title);
    if (!clean) {
      throw new SessionStateError(
        "Session title must be 1 to 120 characters",
        "invalid_input",
      );
    }
    return this.#engine.withLock(sessionId, async () => {
      const current = await this.#getMetadataUnlocked(sessionId);
      if (options.onlyIfNotUserTitled && current.titleSource === "user") {
        return current;
      }
      if (current.title === clean && current.titleSource === source) {
        return current;
      }
      const location = await locateDiskSession(
        this.sessionsDirectory,
        this.archivedDirectory,
        sessionId,
      );
      return appendV3SessionTitleUnlocked(
        this.#db(),
        this.#engine,
        sessionId,
        clean,
        source,
        current,
        location,
        options,
      );
    });
  }

  async setTurnDigest(
    sessionId: string,
    turnId: string,
    digest: string,
    options: { now?: Date; usage?: TokenUsage } = {},
  ): Promise<boolean> {
    return this.#engine.setTurnDigest(sessionId, turnId, digest, options);
  }

  async beginTurn(
    sessionId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.#engine.beginTurn(sessionId, turnId, items, configuration, lineage, now);
  }

  async checkpointTurn(
    sessionId: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.#engine.checkpointTurn(sessionId, turnId, checkpoint, now);
  }

  async flushTurn(sessionId: string, turnId: string): Promise<SessionMetadata | undefined> {
    return this.#engine.flushTurn(sessionId, turnId);
  }

  async beginInteraction(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    return this.#engine.beginInteraction(sessionId, turnId, interactionIndex, prefix, configuration);
  }

  async recordToolResult(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata> {
    return this.#engine.recordToolResult(sessionId, turnId, interactionIndex, callId, item);
  }

  async recordTurnOutput(
    sessionId: string,
    turnId: string,
    output: TurnOutputCommit,
  ): Promise<SessionMetadata> {
    return this.#engine.recordTurnOutput(sessionId, turnId, output);
  }

  async stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata> {
    return this.#engine.stopTurn(sessionId, turnId, () => this.#getMetadataUnlocked(sessionId));
  }

  async abortTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata | undefined> {
    return this.#engine.abortTurnIfActive(sessionId, turnId, error, now);
  }

  async failTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata | undefined> {
    return this.#engine.failTurnIfActive(sessionId, turnId, error, now);
  }

  async getMetadata(sessionId: string): Promise<SessionMetadata> {
    return this.#engine.withLock(sessionId, () => this.#getMetadataUnlocked(sessionId));
  }

  async readJournal(sessionId: string): Promise<JournalRecord[]> {
    return this.#engine.withLock(sessionId, async () => (await this.#loadSessionUnlocked(sessionId)).snapshot.records);
  }

  async inspectSession(sessionId: string): Promise<StoredSessionSnapshot> {
    return this.#engine.withLock(sessionId, async () => (await this.#loadSessionUnlocked(sessionId)).snapshot);
  }

  async querySessions(filter: SessionQueryFilter = {}): Promise<SessionSummary[]> {
    const formatState = await this.#verifyReadableFormat();
    if (formatState === "empty" || !(await this.#ensureIndexSynced())) return [];

    const entries = this.#db().queryEntries({
      ...filter,
      includeArchived: filter.includeArchived ?? false,
    });
    return entries
      .map((entry) => {
        const active = this.#engine.getActiveEntry(entry.metadata.sessionId);
        return active
          ? toSessionSummary({
              ...entry,
              metadata: overlayInflightMetadata(active.baseMetadata, active.snapshot),
            })
          : toSessionSummary(entry);
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async listSessionSummaries(): Promise<SessionSummary[]> {
    return this.querySessions({ includeArchived: true });
  }

  async searchTurns(query: string, filter: TurnSearchFilter = {}): Promise<SessionSearchHit[]> {
    const formatState = await this.#verifyReadableFormat();
    if (formatState === "empty" || !(await this.#ensureIndexSynced())) return [];
    return this.#db().searchTurns(query, filter);
  }

  async rebuildIndex(): Promise<void> {
    await this.ensureFormat();
    await rebuildV3IndexFromDisk(this.sessionsDirectory, this.archivedDirectory, this.#db(), this.#engine);
    this.#indexReconciled = true;
  }

  sessionDirectory(sessionId: string, archived = false): string {
    return path.join(archived ? this.archivedDirectory : this.sessionsDirectory, sessionId);
  }

  journalPath(sessionId: string, archived = false): string {
    return path.join(this.sessionDirectory(sessionId, archived), "turns.jsonl");
  }

  inflightPath(sessionId: string, archived = false): string {
    return path.join(this.sessionDirectory(sessionId, archived), "inflight.json");
  }

  async ensureFormat(): Promise<void> {
    this.#formatReady ??= ensureDataDirectoryFormat(
      this.rootDirectory,
      this.sessionsDirectory,
      this.archivedDirectory,
    );
    return this.#formatReady;
  }

  async #verifyReadableFormat(): Promise<"ready" | "empty"> {
    if (this.#formatReady !== undefined) {
      await this.#formatReady;
      return "ready";
    }
    return verifyDataDirectoryFormat(this.rootDirectory, this.sessionsDirectory, this.archivedDirectory);
  }

  async #getMetadataUnlocked(sessionId: string): Promise<SessionMetadata> {
    await this.#verifyReadableFormat();
    return resolveV3MetadataUnlocked({
      sessionId,
      sessionsDirectory: this.sessionsDirectory,
      archivedDirectory: this.archivedDirectory,
      engine: this.#engine,
      getDb: () => this.#db(),
      isDbOpen: this.#indexDb.isOpen,
      indexReconciled: this.#indexReconciled,
    });
  }

  async #loadSessionUnlocked(sessionId: string): Promise<{
    archived: boolean;
    location: DiskSessionLocation;
    snapshot: StoredSessionSnapshot;
  }> {
    await this.#verifyReadableFormat();
    const location = await locateDiskSession(this.sessionsDirectory, this.archivedDirectory, sessionId);
    return loadSessionFromDiskLocation({ sessionId, ...location }, this.#engine);
  }

  async #ensureIndexSynced(): Promise<boolean> {
    if (this.#indexReconciled) return true;
    const diskEntries = await scanDiskSessionDirectories(this.sessionsDirectory, this.archivedDirectory);
    const synced = await reconcileSessionIndexWithDisk({
      diskEntries,
      getDb: () => this.#db(),
      isDbOpen: this.#indexDb.isOpen,
      loadFromLocation: (disk) => loadSessionFromDiskLocation(disk, this.#engine),
    });
    if (synced) this.#indexReconciled = true;
    return synced;
  }
}
