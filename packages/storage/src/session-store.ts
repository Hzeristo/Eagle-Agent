import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  deriveSessionPreview,
  extractPlainTurnText,
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  normalizeSessionTitle,
  resolveTurns,
  stripRedundantResponseItems,
  summarizeTurnUsage,
  turnPathFromTurns,
  type HistoricalJournalRecord,
  type InflightTurnSnapshot,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type RunConfigurationSnapshot,
  type RunStatus,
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
  type TerminalStatus,
  type TokenUsage,
  type TurnCommittedRecord,
  type TurnDigestRecord,
  type TurnLineage,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import {
  appendAndSync,
  assertSafeId,
  ensureDataDirectoryFormat,
  isErrorCode,
  SAFE_ID,
  writeJsonAtomically,
} from "./fs-atomic.js";
import { SessionIndexDb } from "./index-db.js";
import {
  extractIndexedTurns,
  initialMetadata,
  overlayInflightMetadata,
  rebuildSealedMetadata,
  toSessionSummary,
  type IndexedTurnText,
  type SessionIndexEntry,
} from "./metadata.js";
import {
  isValidRunConfig,
  parseInflight,
  parseJournal,
} from "./parse-journal.js";

export interface StorageTurnCheckpoint {
  diagnostic?: JsonObject;
  flush?: boolean;
  interactionIndex?: number;
  providerEventId?: string;
  providerState?: JsonObject;
  reducedItems?: NativeItem[];
  responseId?: string;
  sequenceNumber?: number;
  status: RunStatus;
  usage?: TokenUsage;
}

export interface TurnOutputCommit {
  interactionIndex?: number;
  items: NativeItem[];
  now?: Date;
  response?: JsonObject;
  responseId?: string;
  status: TerminalStatus;
  usage?: TokenUsage;
}

interface ActiveTurnEntry {
  archived: boolean;
  baseMetadata: SessionMetadata;
  dirty: boolean;
  journalMtimeMs: number;
  journalSize: number;
  snapshot: InflightTurnSnapshot;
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

export class SessionStore {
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
  readonly #locks = new Map<string, Promise<void>>();
  // Zero idle session RAM: only actively streaming in-process turns live here.
  readonly #activeTurns = new Map<string, ActiveTurnEntry>();
  readonly #indexDb: SessionIndexDb;

  constructor(rootDirectory: string) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.sessionsDirectory = path.join(this.rootDirectory, "sessions");
    this.archivedDirectory = path.join(this.rootDirectory, "archive");
    this.indexPath = path.join(this.rootDirectory, "index.sqlite");
    this.#indexDb = new SessionIndexDb(this.indexPath);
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
      preview?: string | undefined;
      preserveExistingPreview?: boolean;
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
    return this.withLock(sessionId, async () => {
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
    return this.withLock(sessionId, async () => {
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
      const active = this.#activeTurns.get(sessionId);
      if (active) {
        active.baseMetadata = {
          ...active.baseMetadata,
          title: clean,
          titleSource: source,
        };
        active.journalMtimeMs = mtimeMs;
        active.journalSize = size;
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
    const clean = digest.trim();
    if (!clean || clean.length > 4000) {
      throw new SessionStateError(
        "Turn digest must be 1 to 4000 non-empty characters",
      );
    }
    return this.withLock(sessionId, async () => {
      const loaded = await this.#loadSessionUnlocked(sessionId);
      if (loaded.archived) return false;

      const turns = resolveTurns(
        loaded.snapshot.records,
        loaded.snapshot.inflight,
      );
      const target = turns.find((turn) => turn.turnId === turnId);
      if (
        !target ||
        target.status !== "completed" ||
        target.digest !== undefined
      ) {
        return false;
      }

      for (const turn of turns) {
        const watermarkId = turn.configuration.foldedThroughTurnId;
        if (typeof watermarkId === "string") {
          const foldedPath = turnPathFromTurns(turns, watermarkId);
          if (foldedPath.some((entry) => entry.turnId === turnId)) {
            return false;
          }
        }
      }

      const record: TurnDigestRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.digest",
        sessionId,
        turnId,
        at: (options.now ?? new Date()).toISOString(),
        digest: clean,
        ...(options.usage === undefined ? {} : { usage: options.usage }),
      };
      const { mtimeMs, size } = await appendAndSync(
        loaded.location.journalPath,
        record,
      );
      const active = this.#activeTurns.get(sessionId);
      if (active) {
        active.journalMtimeMs = mtimeMs;
        active.journalSize = size;
      }
      const fallbackPreview = deriveSessionPreview(
        turns,
        loaded.snapshot.metadata.binding.provider,
        loaded.snapshot.metadata.fork,
      );
      this.#syncIndexEntry(loaded.snapshot.metadata, {
        archived: loaded.archived,
        hasInflight: loaded.snapshot.metadata.activeTurnId !== undefined,
        journalMtimeMs: mtimeMs,
        journalSize: size,
        preview: this.#db().getSession(sessionId)?.preview ?? fallbackPreview,
      });
      return true;
    });
  }

  async beginTurn(
    sessionId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const loaded = await this.#loadSessionUnlocked(sessionId);
      const { snapshot, location } = loaded;
      if (snapshot.metadata.activeTurnId !== undefined) {
        throw new SessionStateError(
          `Session ${sessionId} already has active turn ${snapshot.metadata.activeTurnId}`,
        );
      }
      const turns = resolveTurns(snapshot.records);
      const knownTurnIds = new Set(turns.map((turn) => turn.turnId));
      if (
        lineage !== undefined &&
        lineage.parentTurnId !== null &&
        !knownTurnIds.has(lineage.parentTurnId)
      ) {
        throw new SessionStateError(
          `Turn ${turnId} references an unknown parent`,
        );
      }
      if (
        !isValidRunConfig(
          configuration,
          snapshot.metadata.binding.provider,
          knownTurnIds,
        )
      ) {
        throw new SessionStateError("Invalid persisted request configuration");
      }

      const resolvedLineage: TurnLineage =
        lineage ?? {
          parentTurnId: latestCompletedTurnIdFromTurns(turns),
        };
      const startedAt = now.toISOString();
      const inflight: InflightTurnSnapshot = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        sessionId,
        turnId,
        startedAt,
        updatedAt: startedAt,
        lineage: resolvedLineage,
        configuration,
        inputItems: items,
        interactionIndex: 0,
        status: "queued",
        eventIndex: -1,
        lastSequenceNumber: -1,
        prefix: [],
        reducedItems: [],
        toolResults: [],
      };

      await writeJsonAtomically(location.inflightPath, inflight);
      this.#activeTurns.set(sessionId, {
        archived: location.archived,
        baseMetadata: snapshot.metadata,
        dirty: false,
        journalMtimeMs: location.journalMtimeMs,
        journalSize: location.journalSize,
        snapshot: inflight,
      });

      const allTurns = resolveTurns(snapshot.records, inflight);
      const preview = deriveSessionPreview(
        allTurns,
        snapshot.metadata.binding.provider,
        snapshot.metadata.fork,
      );
      const metadata = overlayInflightMetadata(snapshot.metadata, inflight);
      this.#syncIndexEntry(metadata, {
        archived: location.archived,
        hasInflight: true,
        journalMtimeMs: location.journalMtimeMs,
        journalSize: location.journalSize,
        preview,
      });
      return metadata;
    });
  }

  async checkpointTurn(
    sessionId: string,
    turnId: string,
    checkpoint: StorageTurnCheckpoint,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const entry = await this.#requireActiveTurn(sessionId, turnId);
      const current = entry.snapshot;
      if (
        checkpoint.interactionIndex !== undefined &&
        checkpoint.interactionIndex !== current.interactionIndex
      ) {
        throw new SessionStateError("Provider event lost interaction ownership");
      }

      const nextResponseId = checkpoint.responseId ?? current.responseId;
      const acquiredResponseId =
        current.responseId === undefined && nextResponseId !== undefined;
      const nextSequence =
        checkpoint.sequenceNumber === undefined
          ? current.lastSequenceNumber
          : Math.max(current.lastSequenceNumber, checkpoint.sequenceNumber);
      const nextProviderEventId =
        checkpoint.providerEventId ?? current.providerEventId;

      let nextInteractionUsages = current.interactionUsages;
      if (checkpoint.usage !== undefined) {
        const slots = [...(current.interactionUsages ?? [])];
        while (slots.length < current.interactionIndex) {
          slots.push(null);
        }
        slots[current.interactionIndex] = checkpoint.usage;
        nextInteractionUsages = slots;
      }

      const updated: InflightTurnSnapshot = {
        ...current,
        status:
          checkpoint.status === "idle" ? current.status : checkpoint.status,
        eventIndex: current.eventIndex + 1,
        lastSequenceNumber: nextSequence,
        ...(nextResponseId === undefined ? {} : { responseId: nextResponseId }),
        ...(nextProviderEventId === undefined
          ? {}
          : { providerEventId: nextProviderEventId }),
        ...(nextInteractionUsages === undefined
          ? {}
          : { interactionUsages: nextInteractionUsages }),
        ...(checkpoint.reducedItems === undefined
          ? {}
          : { reducedItems: checkpoint.reducedItems }),
        ...(checkpoint.providerState === undefined
          ? {}
          : { providerState: checkpoint.providerState }),
        ...(checkpoint.diagnostic === undefined
          ? {}
          : { diagnostic: checkpoint.diagnostic }),
        updatedAt: now.toISOString(),
      };

      entry.snapshot = updated;
      const metadata = overlayInflightMetadata(entry.baseMetadata, updated);

      if (acquiredResponseId || checkpoint.flush === true) {
        await writeJsonAtomically(
          this.inflightPath(sessionId, entry.archived),
          updated,
        );
        entry.dirty = false;
        this.#syncIndexEntry(metadata, {
          archived: entry.archived,
          hasInflight: true,
          journalMtimeMs: entry.journalMtimeMs,
          journalSize: entry.journalSize,
          preserveExistingPreview: true,
        });
      } else {
        entry.dirty = true;
      }

      return metadata;
    });
  }

  async flushTurn(
    sessionId: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(sessionId, async () => {
      const entry = this.#activeTurns.get(sessionId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      const metadata = overlayInflightMetadata(
        entry.baseMetadata,
        entry.snapshot,
      );
      if (entry.dirty) {
        await writeJsonAtomically(
          this.inflightPath(sessionId, entry.archived),
          entry.snapshot,
        );
        entry.dirty = false;
        this.#syncIndexEntry(metadata, {
          archived: entry.archived,
          hasInflight: true,
          journalMtimeMs: entry.journalMtimeMs,
          journalSize: entry.journalSize,
          preserveExistingPreview: true,
        });
      }
      return metadata;
    });
  }

  async beginInteraction(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const entry = await this.#requireActiveTurn(sessionId, turnId);
      const current = entry.snapshot;
      if (interactionIndex !== current.interactionIndex + 1) {
        throw new SessionStateError(
          "Interaction continuation lost turn ownership",
        );
      }
      const {
        responseId: _oldResponseId,
        providerEventId: _oldProviderEventId,
        providerState: _oldProviderState,
        diagnostic: _oldDiagnostic,
        ...stable
      } = current;
      const updated: InflightTurnSnapshot = {
        ...stable,
        interactionIndex,
        configuration,
        prefix,
        reducedItems: [],
        toolResults: [],
        lastSequenceNumber: -1,
        eventIndex: current.eventIndex + 1,
        status: "queued",
        updatedAt: new Date().toISOString(),
      };
      entry.snapshot = updated;
      entry.dirty = false;
      await writeJsonAtomically(
        this.inflightPath(sessionId, entry.archived),
        updated,
      );
      const metadata = overlayInflightMetadata(entry.baseMetadata, updated);
      this.#syncIndexEntry(metadata, {
        archived: entry.archived,
        hasInflight: true,
        journalMtimeMs: entry.journalMtimeMs,
        journalSize: entry.journalSize,
        preserveExistingPreview: true,
      });
      return metadata;
    });
  }

  async recordToolResult(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const entry = await this.#requireActiveTurn(sessionId, turnId);
      const current = entry.snapshot;
      if (current.interactionIndex !== interactionIndex) {
        throw new SessionStateError("Tool result lost turn ownership");
      }
      if (current.toolResults.some((existing) => existing.callId === callId)) {
        return overlayInflightMetadata(entry.baseMetadata, current);
      }
      const updated: InflightTurnSnapshot = {
        ...current,
        eventIndex: current.eventIndex + 1,
        toolResults: [...current.toolResults, { callId, item }],
        updatedAt: new Date().toISOString(),
      };
      entry.snapshot = updated;
      entry.dirty = false;
      await writeJsonAtomically(
        this.inflightPath(sessionId, entry.archived),
        updated,
      );
      return overlayInflightMetadata(entry.baseMetadata, updated);
    });
  }

  async recordTurnOutput(
    sessionId: string,
    turnId: string,
    output: TurnOutputCommit,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const entry = await this.#requireActiveTurn(sessionId, turnId);
      const current = entry.snapshot;
      if (
        output.interactionIndex !== undefined &&
        output.interactionIndex !== current.interactionIndex
      ) {
        throw new SessionStateError("Output commit lost interaction ownership");
      }
      const responseId = output.responseId ?? current.responseId;
      const slimResponse = stripRedundantResponseItems(output.response);
      return this.#sealTurn(
        sessionId,
        entry,
        {
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          kind: "turn.committed",
          sessionId,
          turnId,
          startedAt: current.startedAt,
          at: (output.now ?? new Date()).toISOString(),
          lineage: current.lineage,
          configuration: current.configuration,
          inputItems: current.inputItems,
          status: output.status,
          outputItems: output.items,
          ...(responseId === undefined ? {} : { responseId }),
          ...(slimResponse === undefined ? {} : { response: slimResponse }),
          ...(current.diagnostic === undefined
            ? {}
            : { error: current.diagnostic }),
        },
        output.usage,
      );
    });
  }

  async stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const entry = await this.#findActiveTurn(sessionId);
      if (!entry || entry.snapshot.turnId !== turnId) {
        return this.#getMetadataUnlocked(sessionId);
      }
      const current = entry.snapshot;
      const partialItems = [
        ...current.prefix,
        ...current.reducedItems,
        ...current.toolResults.map((tool) => tool.item),
      ];
      return this.#sealTurn(sessionId, entry, {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId,
        turnId,
        startedAt: current.startedAt,
        at: new Date().toISOString(),
        lineage: current.lineage,
        configuration: current.configuration,
        inputItems: current.inputItems,
        status: "cancelled",
        outputItems: partialItems,
        response: { localStop: true },
        ...(current.responseId === undefined
          ? {}
          : { responseId: current.responseId }),
      });
    });
  }

  async abortTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(sessionId, async () => {
      const entry = await this.#findActiveTurn(sessionId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      const current = entry.snapshot;
      if (current.responseId !== undefined) {
        throw new SessionStateError(
          `Cannot abort ${turnId} after response ${current.responseId} was created`,
        );
      }
      return this.#sealTurn(sessionId, entry, {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId,
        turnId,
        startedAt: current.startedAt,
        at: now.toISOString(),
        lineage: current.lineage,
        configuration: current.configuration,
        inputItems: current.inputItems,
        status: "failed",
        outputItems: [],
        error,
        aborted: true,
      });
    });
  }

  async failTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(sessionId, async () => {
      const entry = await this.#findActiveTurn(sessionId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      const current = entry.snapshot;
      const partialItems = [
        ...current.prefix,
        ...current.reducedItems,
        ...current.toolResults.map((tool) => tool.item),
      ];
      return this.#sealTurn(sessionId, entry, {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId,
        turnId,
        startedAt: current.startedAt,
        at: now.toISOString(),
        lineage: current.lineage,
        configuration: current.configuration,
        inputItems: current.inputItems,
        status: "failed",
        outputItems: partialItems,
        error,
        ...(current.responseId === undefined
          ? {}
          : { responseId: current.responseId }),
      });
    });
  }

  async getMetadata(sessionId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, () => this.#getMetadataUnlocked(sessionId));
  }

  async readJournal(sessionId: string): Promise<JournalRecord[]> {
    return this.withLock(sessionId, async () => {
      const loaded = await this.#loadSessionUnlocked(sessionId);
      return loaded.snapshot.records;
    });
  }

  async inspectSession(sessionId: string): Promise<StoredSessionSnapshot> {
    return this.withLock(sessionId, async () => {
      const loaded = await this.#loadSessionUnlocked(sessionId);
      return loaded.snapshot;
    });
  }

  /**
   * SQL-backed O(1) session query (disk directory scan runs once at store bootstrap
   * rather than re-statting 2N files on every query).
   */
  async querySessions(
    filter: SessionQueryFilter = {},
  ): Promise<SessionSummary[]> {
    await this.ensureFormat();
    const ready = await this.#ensureIndexSynced();
    if (!ready) return [];

    const normalizedFilter: SessionQueryFilter = {
      ...filter,
      includeArchived: filter.includeArchived ?? false,
    };
    const entries = this.#db().queryEntries(normalizedFilter);
    return entries
      .map((entry) => {
        const active = this.#activeTurns.get(entry.metadata.sessionId);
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

  async listSessions(): Promise<SessionMetadata[]> {
    await this.ensureFormat();
    const ready = await this.#ensureIndexSynced();
    if (!ready) return [];
    return this.#db()
      .queryEntries({ includeArchived: true })
      .map((entry) => {
        const active = this.#activeTurns.get(entry.metadata.sessionId);
        return active
          ? overlayInflightMetadata(active.baseMetadata, active.snapshot)
          : entry.metadata;
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async searchTurns(
    query: string,
    filter: TurnSearchFilter = {},
  ): Promise<SessionSearchHit[]> {
    await this.ensureFormat();
    const ready = await this.#ensureIndexSynced();
    if (!ready) return [];
    return this.#db().searchTurns(query, filter);
  }

  async searchSessions(
    query: string,
    options: TurnSearchFilter = {},
  ): Promise<SessionSearchHit[]> {
    return this.searchTurns(query, options);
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

  archivedSessionDirectory(sessionId: string): string {
    return path.join(this.archivedDirectory, sessionId);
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

  async #sealTurn(
    sessionId: string,
    entry: ActiveTurnEntry,
    committed: TurnCommittedRecord,
    finalSlotUsage?: TokenUsage,
  ): Promise<SessionMetadata> {
    const journalPath = this.journalPath(sessionId, entry.archived);
    const inflightPath = this.inflightPath(sessionId, entry.archived);

    let slots = entry.snapshot.interactionUsages;
    if (finalSlotUsage !== undefined) {
      const nextSlots = [...(slots ?? [])];
      while (nextSlots.length < entry.snapshot.interactionIndex) {
        nextSlots.push(null);
      }
      nextSlots[entry.snapshot.interactionIndex] = finalSlotUsage;
      slots = nextSlots;
    }
    const turnUsage =
      committed.usage ?? (slots ? summarizeTurnUsage(slots) : undefined);
    const finalRecord: TurnCommittedRecord =
      turnUsage === undefined ? committed : { ...committed, usage: turnUsage };

    const { mtimeMs, size } = await appendAndSync(journalPath, finalRecord);
    await rm(inflightPath, { force: true });
    this.#activeTurns.delete(sessionId);

    const {
      activeTurnId: _finishedTurnId,
      interactionIndex: _finishedInteraction,
      providerEventId: _finishedEventId,
      responseId: _oldResponseId,
      ...base
    } = entry.baseMetadata;
    const nextMeta: SessionMetadata = {
      ...base,
      ...(committed.responseId === undefined
        ? {}
        : { responseId: committed.responseId }),
      lastEventIndex: entry.snapshot.eventIndex + 1,
      lastSequenceNumber: entry.snapshot.lastSequenceNumber,
      status: committed.status,
      updatedAt:
        committed.at.localeCompare(base.updatedAt) < 0
          ? base.updatedAt
          : committed.at,
    };

    let preview = this.#db().getSession(sessionId)?.preview;
    const turnText = extractPlainTurnText(committed, nextMeta.binding.provider);
    if (
      preview === undefined &&
      committed.lineage.fork?.kind !== "transport_fallback"
    ) {
      const cleanUser = turnText.userText.replace(/\s+/g, " ").trim();
      if (cleanUser) preview = cleanUser.slice(0, 96);
    }

    this.#syncIndexEntry(nextMeta, {
      archived: entry.archived,
      hasInflight: false,
      journalMtimeMs: mtimeMs,
      journalSize: size,
      preview,
      ...(turnText.userText || turnText.assistantText
        ? {
            newTurn: {
              sessionId,
              turnId: committed.turnId,
              userText: turnText.userText,
              assistantText: turnText.assistantText,
            },
          }
        : {}),
    });
    return nextMeta;
  }

  async #requireActiveTurn(
    sessionId: string,
    turnId: string,
  ): Promise<ActiveTurnEntry> {
    const entry = await this.#findActiveTurn(sessionId);
    if (!entry || entry.snapshot.turnId !== turnId) {
      throw new SessionStateError(
        `Turn ${turnId} is not active for session ${sessionId}`,
      );
    }
    return entry;
  }

  async #findActiveTurn(sessionId: string): Promise<ActiveTurnEntry | undefined> {
    const inMemory = this.#activeTurns.get(sessionId);
    if (inMemory) return inMemory;
    const loaded = await this.#loadSessionUnlocked(sessionId);
    if (!loaded.snapshot.inflight) return undefined;
    const entry: ActiveTurnEntry = {
      archived: loaded.archived,
      baseMetadata: rebuildSealedMetadata(sessionId, loaded.snapshot.records),
      dirty: false,
      journalMtimeMs: loaded.location.journalMtimeMs,
      journalSize: loaded.location.journalSize,
      snapshot: loaded.snapshot.inflight,
    };
    this.#activeTurns.set(sessionId, entry);
    return entry;
  }

  async #getMetadataUnlocked(sessionId: string): Promise<SessionMetadata> {
    assertSafeId(sessionId);
    await this.ensureFormat();
    const active = this.#activeTurns.get(sessionId);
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
    const loaded = await this.#loadSessionFromLocation({
      sessionId,
      ...location,
    });
    this.#replaceSingleSessionIndex(sessionId, loaded);
    return loaded.snapshot.metadata;
  }

  async #loadSessionUnlocked(sessionId: string): Promise<{
    archived: boolean;
    location: DiskSessionLocation;
    snapshot: StoredSessionSnapshot;
  }> {
    assertSafeId(sessionId);
    await this.ensureFormat();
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

    const inMemory = this.#activeTurns.get(target.sessionId);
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
        if (inflight === undefined) {
          await rm(target.inflightPath, { force: true });
        }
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
      // Do not lock #indexReconciled = true before any directory exists so we never
      // eagerly create an empty index.sqlite on an untouched empty directory.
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

  private async withLock<T>(
    sessionId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    assertSafeId(sessionId);
    const previous = this.#locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => current);
    this.#locks.set(sessionId, chain);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.#locks.get(sessionId) === chain) {
        this.#locks.delete(sessionId);
      }
    }
  }
}
