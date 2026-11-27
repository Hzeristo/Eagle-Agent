import { mkdir, open, readdir, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import {
  deriveSessionPreview,
  extractPlainTurnText,
  JOURNAL_SCHEMA_VERSION,
  normalizeSessionTitle,
  resolveTurns,
  type HistoricalJournalRecord,
  type InflightTurnSnapshot,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type RunConfigurationSnapshot,
  type SessionBinding,
  type SessionCreatedRecord,
  type SessionForkMetadata,
  type SessionMetadata,
  type SessionQueryFilter,
  type SessionSearchHit,
  type SessionSummary,
  type SessionTitledRecord,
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
  appendAndSync,
  assertSafeId,
  ensureDataDirectoryFormat,
  isErrorCode,
  SAFE_ID,
  verifyDataDirectoryFormat,
} from "./fs-atomic.js";
import { SessionIndexDb } from "./index-db.js";
import { JournalTurnEngine } from "./journal-turn-engine.js";
import {
  extractIndexedTurns,
  initialMetadata,
  overlayInflightMetadata,
  rebuildSealedMetadata,
  toSessionSummary,
  type IndexedTurnText,
  type SessionIndexEntry,
} from "./metadata.js";
import { parseInflight, parseJournal } from "./parse-journal.js";

interface ActiveSessionContext {
  archived: boolean;
  journalMtimeMs: number;
  journalSize: number;
}

interface DiskSessionLocation {
  archived: boolean;
  directory: string;
  inflightExists: boolean;
  inflightPath: string;
  journalMtimeMs: number;
  journalPath: string;
  journalSize: number;
}

export class SessionStore implements TurnRunStore {
  static readonly #openStores = new Set<SessionStore>();

  /** Closes all open SQLite handles across instances (deterministic test teardown). */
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

    this.#engine = new JournalTurnEngine<ActiveSessionContext>({
      loadUnlocked: async (sessionId) => {
        const loaded = await this.#loadSessionUnlocked(sessionId);
        return {
          archived: loaded.archived,
          context: {
            archived: loaded.archived,
            journalMtimeMs: loaded.location.journalMtimeMs,
            journalSize: loaded.location.journalSize,
          },
          inflightPath: loaded.location.inflightPath,
          journalPath: loaded.location.journalPath,
          snapshot: loaded.snapshot,
        };
      },
      resolvePathsFromContext: (sessionId, ctx) => ({
        archived: ctx.archived,
        inflightPath: this.inflightPath(sessionId, ctx.archived),
        journalPath: this.journalPath(sessionId, ctx.archived),
      }),
      onTurnBegun: ({ id, context, inflight, metadata, records }) => {
        const existingPreview = this.#db().getSession(id)?.preview;
        const preview =
          existingPreview ??
          deriveSessionPreview(
            resolveTurns(records, inflight),
            metadata.binding.provider,
            metadata.fork,
          );
        this.#syncIndexEntry(metadata, {
          archived: context.archived,
          hasInflight: true,
          journalMtimeMs: context.journalMtimeMs,
          journalSize: context.journalSize,
          preview,
        });
      },
      onInflightFlushed: ({ context, metadata }) => {
        this.#syncIndexEntry(metadata, {
          archived: context.archived,
          hasInflight: true,
          journalMtimeMs: context.journalMtimeMs,
          journalSize: context.journalSize,
          preserveExistingPreview: true,
        });
      },
      onTurnSealed: ({
        id,
        context,
        committed,
        metadata,
        journalMtimeMs,
        journalSize,
      }) => {
        let preview = this.#db().getSession(id)?.preview;
        const turnText = extractPlainTurnText(
          committed,
          metadata.binding.provider,
        );
        if (
          preview === undefined &&
          committed.lineage.fork?.kind !== "transport_fallback"
        ) {
          const cleanUser = turnText.userText.replace(/\s+/g, " ").trim();
          if (cleanUser) preview = cleanUser.slice(0, 96);
        }
        this.#syncIndexEntry(metadata, {
          archived: context.archived,
          hasInflight: false,
          journalMtimeMs,
          journalSize,
          preview,
          ...(turnText.userText || turnText.assistantText
            ? {
                newTurn: {
                  sessionId: id,
                  turnId: committed.turnId,
                  userText: turnText.userText,
                  assistantText: turnText.assistantText,
                },
              }
            : {}),
        });
      },
      onDigestAppended: ({
        id,
        active,
        loaded,
        journalMtimeMs,
        journalSize,
        turns,
      }) => {
        if (active) {
          active.context.journalMtimeMs = journalMtimeMs;
          active.context.journalSize = journalSize;
        }
        const fallbackPreview = deriveSessionPreview(
          turns,
          loaded.snapshot.metadata.binding.provider,
          loaded.snapshot.metadata.fork,
        );
        this.#syncIndexEntry(loaded.snapshot.metadata, {
          archived: loaded.archived,
          hasInflight: loaded.snapshot.metadata.activeTurnId !== undefined,
          journalMtimeMs,
          journalSize,
          preview: this.#db().getSession(id)?.preview ?? fallbackPreview,
        });
      },
    });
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

  /** Single unified write-side SQLite metadata/FTS synchronization point. */
  #syncIndexEntry(
    metadata: SessionMetadata,
    options: {
      archived: boolean;
      hasInflight: boolean;
      journalMtimeMs: number;
      journalSize: number;
      newTurn?: IndexedTurnText;
      preserveExistingPreview?: boolean;
      preview?: string | undefined;
    },
  ): void {
    const preview = options.preserveExistingPreview
      ? (options.preview ?? this.#db().getSession(metadata.sessionId)?.preview)
      : options.preview;
    this.#db().upsertSession(
      {
        metadata,
        archived: options.archived,
        hasInflight: options.hasInflight,
        journalMtimeMs: options.journalMtimeMs,
        journalSize: options.journalSize,
        ...(preview === undefined ? {} : { preview }),
      },
      options.newTurn,
    );
  }

  async createSession(
    sessionId: string,
    binding: SessionBinding,
    now = new Date(),
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);
    await this.ensureFormat();
    const at = now.toISOString();
    const directory = path.join(this.sessionsDirectory, sessionId);
    await mkdir(this.sessionsDirectory, { recursive: true });
    await mkdir(directory);

    const record: SessionCreatedRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "session.created",
      binding,
      sessionId,
      at,
    };
    const metadata = initialMetadata(sessionId, record);
    const journalPath = path.join(directory, "turns.jsonl");
    const { mtimeMs, size } = await appendAndSync(journalPath, record);
    this.#syncIndexEntry(metadata, {
      archived: false,
      hasInflight: false,
      journalMtimeMs: mtimeMs,
      journalSize: size,
    });
    return metadata;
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
    const at = now.toISOString();
    const records: JournalRecord[] = [
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        binding,
        sessionId,
        at,
        fork,
      },
      ...history.map((record) => ({ ...record, sessionId })),
    ];
    const metadata = rebuildSealedMetadata(sessionId, records);
    const directory = path.join(this.sessionsDirectory, sessionId);
    await mkdir(this.sessionsDirectory, { recursive: true });
    await mkdir(directory);
    const journalPath = path.join(directory, "turns.jsonl");
    const handle = await open(journalPath, "wx");
    let mtimeMs = 0;
    let size = 0;
    try {
      await handle.writeFile(
        records.map((record) => JSON.stringify(record)).join("\n") + "\n",
        "utf8",
      );
      await handle.sync();
      const info = await handle.stat();
      mtimeMs = Math.trunc(info.mtimeMs);
      size = info.size;
    } finally {
      await handle.close();
    }

    const turns = resolveTurns(records);
    const preview = deriveSessionPreview(turns, binding.provider, fork);
    this.#db().replaceSession(
      {
        metadata,
        archived: false,
        hasInflight: false,
        journalMtimeMs: mtimeMs,
        journalSize: size,
        ...(preview === undefined ? {} : { preview }),
      },
      extractIndexedTurns(sessionId, records, binding.provider),
    );
    return metadata;
  }

  async archiveSession(sessionId: string): Promise<SessionMetadata> {
    return this.#engine.withLock(sessionId, async () => {
      const inspected = await this.#loadSessionUnlocked(sessionId);
      if (inspected.archived) return inspected.snapshot.metadata;
      if (inspected.snapshot.metadata.activeTurnId !== undefined) {
        throw new SessionStateError(
          `Session ${sessionId} is still running and cannot be archived`,
        );
      }
      const source = path.join(this.sessionsDirectory, sessionId);
      const target = path.join(this.archivedDirectory, sessionId);
      await mkdir(this.archivedDirectory, { recursive: true });
      await rename(source, target);
      const turns = resolveTurns(inspected.snapshot.records);
      const preview = deriveSessionPreview(
        turns,
        inspected.snapshot.metadata.binding.provider,
        inspected.snapshot.metadata.fork,
      );
      this.#syncIndexEntry(inspected.snapshot.metadata, {
        archived: true,
        hasInflight: false,
        journalMtimeMs: inspected.location.journalMtimeMs,
        journalSize: inspected.location.journalSize,
        preview,
      });
      return inspected.snapshot.metadata;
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
      throw new SessionStateError("Session title must be 1 to 120 characters");
    }
    return this.#engine.withLock(sessionId, async () => {
      const current = await this.#getMetadataUnlocked(sessionId);
      if (options.onlyIfNotUserTitled && current.titleSource === "user") {
        return current;
      }
      if (current.title === clean && current.titleSource === source) {
        return current;
      }
      const location = await this.#locateSession(sessionId);
      const record: SessionTitledRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.titled",
        sessionId,
        at: (options.now ?? new Date()).toISOString(),
        title: clean,
        source,
        ...(options.usage === undefined ? {} : { usage: options.usage }),
      };
      const { mtimeMs, size } = await appendAndSync(location.journalPath, record);
      const active = this.#engine.getActiveEntry(sessionId);
      if (active) {
        active.baseMetadata = {
          ...active.baseMetadata,
          title: clean,
          titleSource: source,
        };
        active.context.journalMtimeMs = mtimeMs;
        active.context.journalSize = size;
      }
      const nextMeta: SessionMetadata = {
        ...current,
        title: clean,
        titleSource: source,
      };
      this.#syncIndexEntry(nextMeta, {
        archived: location.archived,
        hasInflight: nextMeta.activeTurnId !== undefined,
        journalMtimeMs: mtimeMs,
        journalSize: size,
        preserveExistingPreview: true,
      });
      return nextMeta;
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
    return this.#engine.beginTurn(
      sessionId,
      turnId,
      items,
      configuration,
      lineage,
      now,
    );
  }

  async checkpointTurn(
    sessionId: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.#engine.checkpointTurn(sessionId, turnId, checkpoint, now);
  }

  async flushTurn(
    sessionId: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined> {
    return this.#engine.flushTurn(sessionId, turnId);
  }

  async beginInteraction(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    return this.#engine.beginInteraction(
      sessionId,
      turnId,
      interactionIndex,
      prefix,
      configuration,
    );
  }

  async recordToolResult(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata> {
    return this.#engine.recordToolResult(
      sessionId,
      turnId,
      interactionIndex,
      callId,
      item,
    );
  }

  async recordTurnOutput(
    sessionId: string,
    turnId: string,
    output: TurnOutputCommit,
  ): Promise<SessionMetadata> {
    return this.#engine.recordTurnOutput(sessionId, turnId, output);
  }

  async stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata> {
    return this.#engine.stopTurn(sessionId, turnId, () =>
      this.#getMetadataUnlocked(sessionId),
    );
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
    return this.#engine.withLock(sessionId, () =>
      this.#getMetadataUnlocked(sessionId),
    );
  }

  async readJournal(sessionId: string): Promise<JournalRecord[]> {
    return this.#engine.withLock(sessionId, async () => {
      const loaded = await this.#loadSessionUnlocked(sessionId);
      return loaded.snapshot.records;
    });
  }

  async inspectSession(sessionId: string): Promise<StoredSessionSnapshot> {
    return this.#engine.withLock(sessionId, async () => {
      const loaded = await this.#loadSessionUnlocked(sessionId);
      return loaded.snapshot;
    });
  }

  /**
   * Pure CQS SQL-backed O(1) session query: never creates directories or format markers on read.
   */
  async querySessions(
    filter: SessionQueryFilter = {},
  ): Promise<SessionSummary[]> {
    const formatState = await this.#verifyReadableFormat();
    if (formatState === "empty") return [];
    const ready = await this.#ensureIndexSynced();
    if (!ready) return [];

    const normalizedFilter: SessionQueryFilter = {
      ...filter,
      includeArchived: filter.includeArchived ?? false,
    };
    const entries = this.#db().queryEntries(normalizedFilter);
    return entries
      .map((entry) => {
        const active = this.#engine.getActiveEntry(entry.metadata.sessionId);
        if (!active) return toSessionSummary(entry);
        return toSessionSummary({
          ...entry,
          metadata: overlayInflightMetadata(
            active.baseMetadata,
            active.snapshot,
          ),
        });
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async listSessionSummaries(): Promise<SessionSummary[]> {
    return this.querySessions({ includeArchived: true });
  }

  async searchTurns(
    query: string,
    filter: TurnSearchFilter = {},
  ): Promise<SessionSearchHit[]> {
    const formatState = await this.#verifyReadableFormat();
    if (formatState === "empty") return [];
    const ready = await this.#ensureIndexSynced();
    if (!ready) return [];
    return this.#db().searchTurns(query, filter);
  }

  /** Explicitly wipes and rebuilds index.sqlite from turns.jsonl + inflight.json. */
  async rebuildIndex(): Promise<void> {
    await this.ensureFormat();
    const diskEntries = await this.#scanSessionDirectories();
    const rebuilt: Array<{
      entry: SessionIndexEntry;
      turns: readonly IndexedTurnText[];
    }> = [];

    for (const disk of diskEntries) {
      const loaded = await this.#loadSessionFromLocation(disk);
      const turns = resolveTurns(
        loaded.snapshot.records,
        loaded.snapshot.inflight,
      );
      const preview = deriveSessionPreview(
        turns,
        loaded.snapshot.metadata.binding.provider,
        loaded.snapshot.metadata.fork,
      );
      rebuilt.push({
        entry: {
          metadata: loaded.snapshot.metadata,
          archived: disk.archived,
          hasInflight: loaded.snapshot.inflight !== undefined,
          journalMtimeMs: disk.journalMtimeMs,
          journalSize: disk.journalSize,
          ...(preview === undefined ? {} : { preview }),
        },
        turns: extractIndexedTurns(
          disk.sessionId,
          loaded.snapshot.records,
          loaded.snapshot.metadata.binding.provider,
        ),
      });
    }

    this.#db().rebuildAll(rebuilt);
    this.#indexReconciled = true;
  }

  sessionDirectory(sessionId: string, archived = false): string {
    return path.join(
      archived ? this.archivedDirectory : this.sessionsDirectory,
      sessionId,
    );
  }

  journalPath(sessionId: string, archived = false): string {
    return path.join(this.sessionDirectory(sessionId, archived), "turns.jsonl");
  }

  inflightPath(sessionId: string, archived = false): string {
    return path.join(
      this.sessionDirectory(sessionId, archived),
      "inflight.json",
    );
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
    return verifyDataDirectoryFormat(
      this.rootDirectory,
      this.sessionsDirectory,
      this.archivedDirectory,
    );
  }

  async #getMetadataUnlocked(sessionId: string): Promise<SessionMetadata> {
    await this.#verifyReadableFormat();
    const active = this.#engine.getActiveEntry(sessionId);
    if (active) {
      return overlayInflightMetadata(active.baseMetadata, active.snapshot);
    }
    if (this.#indexReconciled) {
      const indexed = this.#db().getSession(sessionId);
      if (indexed && !indexed.hasInflight) {
        return indexed.metadata;
      }
    }
    const location = await this.#locateSession(sessionId);
    if (this.#indexDb.isOpen) {
      const indexed = this.#db().getSession(sessionId);
      if (
        indexed &&
        indexed.archived === location.archived &&
        indexed.journalMtimeMs === location.journalMtimeMs &&
        indexed.journalSize === location.journalSize &&
        indexed.hasInflight === location.inflightExists &&
        !location.inflightExists
      ) {
        return indexed.metadata;
      }
    }
    const loaded = await this.#loadSessionFromLocation({
      sessionId,
      ...location,
    });
    if (this.#indexDb.isOpen) {
      this.#replaceSingleSessionIndex(sessionId, loaded);
    }
    return loaded.snapshot.metadata;
  }

  async #loadSessionUnlocked(sessionId: string): Promise<{
    archived: boolean;
    location: DiskSessionLocation;
    snapshot: StoredSessionSnapshot;
  }> {
    await this.#verifyReadableFormat();
    const location = await this.#locateSession(sessionId);
    return this.#loadSessionFromLocation({ sessionId, ...location });
  }

  async #loadSessionFromLocation(
    target: DiskSessionLocation & { sessionId: string },
  ): Promise<{
    archived: boolean;
    location: DiskSessionLocation;
    snapshot: StoredSessionSnapshot;
  }> {
    const text = await readFile(target.journalPath, "utf8");
    const records = parseJournal(text, target.sessionId);
    const baseMetadata = rebuildSealedMetadata(target.sessionId, records);

    const inMemory = this.#engine.getActiveEntry(target.sessionId);
    let inflight: InflightTurnSnapshot | undefined;
    if (inMemory) {
      inMemory.baseMetadata = baseMetadata;
      inflight = inMemory.snapshot;
    } else if (target.inflightExists) {
      const committedIds = new Set<string>();
      for (const record of records) {
        if (record.kind === "turn.committed") committedIds.add(record.turnId);
      }
      try {
        const rawInflight = await readFile(target.inflightPath, "utf8");
        inflight = parseInflight(
          rawInflight,
          target.sessionId,
          baseMetadata.binding.provider,
          committedIds,
        );
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }
    }

    const metadata = inflight
      ? overlayInflightMetadata(baseMetadata, inflight)
      : baseMetadata;

    return {
      archived: target.archived,
      location: target,
      snapshot: {
        metadata,
        records,
        ...(inflight === undefined ? {} : { inflight }),
        archived: target.archived,
      },
    };
  }

  #replaceSingleSessionIndex(
    sessionId: string,
    loaded: {
      archived: boolean;
      location: DiskSessionLocation;
      snapshot: StoredSessionSnapshot;
    },
  ): void {
    const turns = resolveTurns(
      loaded.snapshot.records,
      loaded.snapshot.inflight,
    );
    const preview = deriveSessionPreview(
      turns,
      loaded.snapshot.metadata.binding.provider,
      loaded.snapshot.metadata.fork,
    );
    this.#db().replaceSession(
      {
        metadata: loaded.snapshot.metadata,
        archived: loaded.archived,
        hasInflight: loaded.snapshot.inflight !== undefined,
        journalMtimeMs: loaded.location.journalMtimeMs,
        journalSize: loaded.location.journalSize,
        ...(preview === undefined ? {} : { preview }),
      },
      extractIndexedTurns(
        sessionId,
        loaded.snapshot.records,
        loaded.snapshot.metadata.binding.provider,
      ),
    );
  }

  async #locateSession(sessionId: string): Promise<DiskSessionLocation> {
    for (const archived of [false, true]) {
      const directory = this.sessionDirectory(sessionId, archived);
      const journalPath = path.join(directory, "turns.jsonl");
      try {
        const journalInfo = await stat(journalPath);
        const inflightPath = path.join(directory, "inflight.json");
        let inflightExists = false;
        try {
          await stat(inflightPath);
          inflightExists = true;
        } catch (error) {
          if (!isErrorCode(error, "ENOENT")) throw error;
        }
        return {
          archived,
          directory,
          journalPath,
          inflightPath,
          inflightExists,
          journalMtimeMs: Math.trunc(journalInfo.mtimeMs),
          journalSize: journalInfo.size,
        };
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }
    }
    throw Object.assign(new Error(`ENOENT: no such session '${sessionId}'`), {
      code: "ENOENT",
    });
  }

  async #scanSessionDirectories(): Promise<
    Array<DiskSessionLocation & { sessionId: string }>
  > {
    const readDir = async (directory: string, archived: boolean) => {
      try {
        return (await readdir(directory, { withFileTypes: true })).map(
          (entry) => ({ entry, archived }),
        );
      } catch (error) {
        if (isErrorCode(error, "ENOENT")) return [];
        throw error;
      }
    };

    const entries = [
      ...(await readDir(this.sessionsDirectory, false)),
      ...(await readDir(this.archivedDirectory, true)),
    ];
    const results: Array<DiskSessionLocation & { sessionId: string }> = [];
    for (const { entry, archived } of entries) {
      if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
      const directory = path.join(
        archived ? this.archivedDirectory : this.sessionsDirectory,
        entry.name,
      );
      const journalPath = path.join(directory, "turns.jsonl");
      try {
        const journalInfo = await stat(journalPath);
        const inflightPath = path.join(directory, "inflight.json");
        let inflightExists = false;
        try {
          await stat(inflightPath);
          inflightExists = true;
        } catch (error) {
          if (!isErrorCode(error, "ENOENT")) throw error;
        }
        results.push({
          sessionId: entry.name,
          archived,
          directory,
          journalPath,
          inflightPath,
          inflightExists,
          journalMtimeMs: Math.trunc(journalInfo.mtimeMs),
          journalSize: journalInfo.size,
        });
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }
    }
    return results;
  }

  async #ensureIndexSynced(): Promise<boolean> {
    if (this.#indexReconciled) {
      return true;
    }
    const diskEntries = await this.#scanSessionDirectories();
    if (diskEntries.length === 0) {
      if (this.#indexDb.isOpen) {
        this.#db().rebuildAll([]);
      }
      return false;
    }

    const indexedById = new Map(
      this.#db()
        .queryEntries({ includeArchived: true })
        .map((entry) => [entry.metadata.sessionId, entry] as const),
    );
    const seenIds = new Set<string>();

    for (const disk of diskEntries) {
      seenIds.add(disk.sessionId);
      const indexed = indexedById.get(disk.sessionId);
      const upToDate =
        indexed !== undefined &&
        indexed.archived === disk.archived &&
        indexed.journalMtimeMs === disk.journalMtimeMs &&
        indexed.journalSize === disk.journalSize &&
        indexed.hasInflight === disk.inflightExists;
      if (upToDate) continue;

      const loaded = await this.#loadSessionFromLocation(disk);
      this.#replaceSingleSessionIndex(disk.sessionId, loaded);
    }

    const removed: string[] = [];
    for (const indexedId of indexedById.keys()) {
      if (!seenIds.has(indexedId)) removed.push(indexedId);
    }
    if (removed.length > 0) {
      this.#db().deleteSessions(removed);
    }
    this.#indexReconciled = true;
    return true;
  }
}
