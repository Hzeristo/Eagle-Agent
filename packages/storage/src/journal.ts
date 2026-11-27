import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";

import {
  deriveSessionPreview,
  extractPlainTurnText,
  isJsonObject,
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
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
  type SessionSearchHit,
  type SessionSummary,
  type SessionTitledRecord,
  type SessionTitleSource,
  type StoredSessionSnapshot,
  type TerminalStatus,
  type TurnCommittedRecord,
  type TurnDigestRecord,
  type TurnLineage,
} from "@mas-chat/protocol";

import { InvalidSessionIdError, SessionStateError } from "./errors.js";
import {
  indexedRowToSummary,
  SessionIndexDb,
  type IndexedSessionRow,
  type IndexedTurnText,
} from "./index-db.js";
import { parseInflight, parseJournal } from "./parse-journal.js";

export { parseInflight, parseJournal } from "./parse-journal.js";
export type { HistoricalJournalRecord, StoredSessionSnapshot };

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
}

export interface TurnOutputCommit {
  interactionIndex?: number;
  items: NativeItem[];
  now?: Date;
  response?: JsonObject;
  responseId?: string;
  status: TerminalStatus;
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

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) {
    throw new InvalidSessionIdError(id);
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return isJsonObject(error) && error.code === code;
}

async function appendAndSync(
  filePath: string,
  record: JournalRecord,
): Promise<{ mtimeMs: number; size: number }> {
  const file = await open(filePath, "a");
  try {
    await file.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await file.sync();
    const info = await file.stat();
    return { mtimeMs: Math.trunc(info.mtimeMs), size: info.size };
  } finally {
    await file.close();
  }
}

async function writeJsonAtomically(
  filePath: string,
  value: unknown,
): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(temporaryPath, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporaryPath, filePath);
}

function initialMetadata(
  sessionId: string,
  created: SessionCreatedRecord,
): SessionMetadata {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    binding: created.binding,
    lastEventIndex: -1,
    sessionId,
    status: "idle",
    lastSequenceNumber: -1,
    createdAt: created.at,
    updatedAt: created.at,
    ...(created.fork === undefined ? {} : { fork: created.fork }),
  };
}

function overlayInflightMetadata(
  base: SessionMetadata,
  inflight: InflightTurnSnapshot,
): SessionMetadata {
  const {
    responseId: _oldResponseId,
    providerEventId: _oldEventId,
    activeTurnId: _oldTurnId,
    interactionIndex: _oldInteraction,
    ...stable
  } = base;
  return {
    ...stable,
    activeTurnId: inflight.turnId,
    interactionIndex: inflight.interactionIndex,
    lastEventIndex: inflight.eventIndex,
    lastSequenceNumber: inflight.lastSequenceNumber,
    ...(inflight.providerEventId === undefined
      ? {}
      : { providerEventId: inflight.providerEventId }),
    ...(inflight.responseId === undefined
      ? {}
      : { responseId: inflight.responseId }),
    status: inflight.status,
    updatedAt:
      inflight.updatedAt.localeCompare(base.updatedAt) < 0
        ? base.updatedAt
        : inflight.updatedAt,
  };
}

function rebuildSealedMetadata(
  sessionId: string,
  records: readonly JournalRecord[],
): SessionMetadata {
  const created = records[0] as SessionCreatedRecord;
  let metadata = initialMetadata(sessionId, created);

  for (let index = 1; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.kind === "session.titled") {
      metadata = {
        ...metadata,
        title: record.title,
        titleSource: record.source,
      };
    } else if (record.kind === "turn.committed") {
      const { responseId: _prevResponseId, ...withoutPrev } = metadata;
      metadata = {
        ...withoutPrev,
        ...(record.responseId === undefined
          ? {}
          : { responseId: record.responseId }),
        lastSequenceNumber: -1,
        lastEventIndex: -1,
        status: record.status,
        updatedAt:
          record.at.localeCompare(metadata.updatedAt) < 0
            ? metadata.updatedAt
            : record.at,
      };
    }
  }

  return metadata;
}

function toIndexedRow(
  metadata: SessionMetadata,
  archived: boolean,
  preview: string | undefined,
  journalMtimeMs: number,
  journalSize: number,
  hasInflight: boolean,
): IndexedSessionRow {
  return {
    sessionId: metadata.sessionId,
    archived,
    binding: metadata.binding,
    status: metadata.status,
    ...(metadata.activeTurnId === undefined
      ? {}
      : { activeTurnId: metadata.activeTurnId }),
    ...(metadata.interactionIndex === undefined
      ? {}
      : { interactionIndex: metadata.interactionIndex }),
    lastEventIndex: metadata.lastEventIndex,
    lastSequenceNumber: metadata.lastSequenceNumber,
    ...(metadata.providerEventId === undefined
      ? {}
      : { providerEventId: metadata.providerEventId }),
    ...(metadata.responseId === undefined
      ? {}
      : { responseId: metadata.responseId }),
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
    ...(metadata.title === undefined ? {} : { title: metadata.title }),
    ...(metadata.titleSource === undefined
      ? {}
      : { titleSource: metadata.titleSource }),
    ...(preview === undefined ? {} : { preview }),
    ...(metadata.fork === undefined ? {} : { fork: metadata.fork }),
    journalMtimeMs,
    journalSize,
    hasInflight,
  };
}

function rowToMetadata(row: IndexedSessionRow): SessionMetadata {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: row.sessionId,
    binding: row.binding,
    status: row.status,
    ...(row.activeTurnId === undefined
      ? {}
      : { activeTurnId: row.activeTurnId }),
    ...(row.interactionIndex === undefined
      ? {}
      : { interactionIndex: row.interactionIndex }),
    lastEventIndex: row.lastEventIndex,
    lastSequenceNumber: row.lastSequenceNumber,
    ...(row.providerEventId === undefined
      ? {}
      : { providerEventId: row.providerEventId }),
    ...(row.responseId === undefined ? {} : { responseId: row.responseId }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.title === undefined ? {} : { title: row.title }),
    ...(row.titleSource === undefined ? {} : { titleSource: row.titleSource }),
    ...(row.fork === undefined ? {} : { fork: row.fork }),
  };
}

function extractIndexedTurns(
  sessionId: string,
  records: readonly JournalRecord[],
  provider: SessionBinding["provider"],
): IndexedTurnText[] {
  const result: IndexedTurnText[] = [];
  for (const record of records) {
    if (record.kind !== "turn.committed") continue;
    const { userText, assistantText } = extractPlainTurnText(record, provider);
    if (userText || assistantText) {
      result.push({
        sessionId,
        turnId: record.turnId,
        userText,
        assistantText,
      });
    }
  }
  return result;
}

export class SessionStore {
  static readonly #openStores = new Set<SessionStore>();

  /** Closes all open SQLite handles across instances (useful for Windows test teardown). */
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
  readonly #locks = new Map<string, Promise<void>>();
  // Zero idle session RAM: only actively running in-process turns live here;
  // deleted immediately once the turn seals into turns.jsonl.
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
    SessionStore.#openStores.delete(this);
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
    this.#db().upsertSession(
      toIndexedRow(metadata, false, undefined, mtimeMs, size, false),
    );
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
      toIndexedRow(metadata, false, preview, mtimeMs, size, false),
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
      this.#db().upsertSession(
        toIndexedRow(
          inspected.snapshot.metadata,
          true,
          preview,
          inspected.location.journalMtimeMs,
          inspected.location.journalSize,
          false,
        ),
      );
      return inspected.snapshot.metadata;
    });
  }

  async setSessionTitle(
    sessionId: string,
    title: string,
    source: SessionTitleSource = "user",
    options: { now?: Date; onlyIfNotUserTitled?: boolean } = {},
  ): Promise<SessionMetadata> {
    const clean = title.replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 120) {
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
      const existingRow = this.#db().getSession(sessionId);
      this.#db().upsertSession(
        toIndexedRow(
          nextMeta,
          location.archived,
          existingRow?.preview,
          mtimeMs,
          size,
          nextMeta.activeTurnId !== undefined,
        ),
      );
      return nextMeta;
    });
  }

  async setTurnDigest(
    sessionId: string,
    turnId: string,
    digest: string,
    options: { now?: Date } = {},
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
      if (!target || target.status !== "completed" || target.digest !== undefined) {
        return false;
      }

      // Cold-watermark immutability lock: never mutate a turn already covered by
      // any sealed or active turn's `foldedThroughTurnId` prefix.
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
      const existingRow = this.#db().getSession(sessionId);
      const preview =
        existingRow?.preview ??
        deriveSessionPreview(
          turns,
          loaded.snapshot.metadata.binding.provider,
          loaded.snapshot.metadata.fork,
        );
      this.#db().upsertSession(
        toIndexedRow(
          loaded.snapshot.metadata,
          loaded.archived,
          preview,
          mtimeMs,
          size,
          loaded.snapshot.metadata.activeTurnId !== undefined,
        ),
      );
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
      if (
        lineage !== undefined &&
        lineage.parentTurnId !== null &&
        !turns.some((turn) => turn.turnId === lineage.parentTurnId)
      ) {
        throw new SessionStateError(
          `Turn ${turnId} references an unknown parent`,
        );
      }
      if (
        typeof configuration.foldedThroughTurnId === "string" &&
        !turns.some((turn) => turn.turnId === configuration.foldedThroughTurnId)
      ) {
        throw new SessionStateError(
          `Turn ${turnId} references an unknown folded watermark ${configuration.foldedThroughTurnId}`,
        );
      }
      if (
        !(
          configuration.store === false ||
          (snapshot.metadata.binding.provider === "gemini" &&
            configuration.background === true &&
            configuration.store === true)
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
      this.#db().upsertSession(
        toIndexedRow(
          metadata,
          location.archived,
          preview,
          location.journalMtimeMs,
          location.journalSize,
          true,
        ),
      );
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
        await writeJsonAtomically(this.inflightPath(sessionId, entry.archived), updated);
        entry.dirty = false;
        const existingRow = this.#db().getSession(sessionId);
        this.#db().upsertSession(
          toIndexedRow(
            metadata,
            entry.archived,
            existingRow?.preview,
            entry.journalMtimeMs,
            entry.journalSize,
            true,
          ),
        );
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
        const existingRow = this.#db().getSession(sessionId);
        this.#db().upsertSession(
          toIndexedRow(
            metadata,
            entry.archived,
            existingRow?.preview,
            entry.journalMtimeMs,
            entry.journalSize,
            true,
          ),
        );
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
      const existingRow = this.#db().getSession(sessionId);
      this.#db().upsertSession(
        toIndexedRow(
          metadata,
          entry.archived,
          existingRow?.preview,
          entry.journalMtimeMs,
          entry.journalSize,
          true,
        ),
      );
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
      return this.#sealTurn(sessionId, entry, {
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
        ...(output.response === undefined ? {} : { response: output.response }),
        ...(current.diagnostic === undefined
          ? {}
          : { error: current.diagnostic }),
      });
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

  async listSessions(): Promise<SessionMetadata[]> {
    const summaries = await this.listSessionSummaries();
    return Promise.all(
      summaries.map((summary) => this.getMetadata(summary.sessionId)),
    );
  }

  async listSessionSummaries(): Promise<SessionSummary[]> {
    await this.ensureFormat();
    const diskEntries = await this.#scanSessionDirectories();
    if (diskEntries.length === 0) {
      if (this.#indexDb.isOpen) {
        this.#db().rebuildAll([]);
      }
      return [];
    }

    await this.#syncIndexWithDisk(diskEntries);
    return this.#db()
      .listSessions()
      .map((row) => {
        const active = this.#activeTurns.get(row.sessionId);
        if (!active) return indexedRowToSummary(row);
        const liveMeta = overlayInflightMetadata(
          active.baseMetadata,
          active.snapshot,
        );
        return {
          ...indexedRowToSummary(row),
          status: liveMeta.status,
          ...(liveMeta.activeTurnId === undefined
            ? {}
            : { activeTurnId: liveMeta.activeTurnId }),
          ...(liveMeta.responseId === undefined
            ? {}
            : { responseId: liveMeta.responseId }),
          updatedAt: liveMeta.updatedAt,
        };
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async listSessionSnapshots(): Promise<StoredSessionSnapshot[]> {
    const summaries = await this.listSessionSummaries();
    const snapshots: StoredSessionSnapshot[] = [];
    for (const summary of summaries) {
      snapshots.push(await this.inspectSession(summary.sessionId));
    }
    return snapshots.sort((left, right) =>
      right.metadata.updatedAt.localeCompare(left.metadata.updatedAt),
    );
  }

  async searchSessions(
    query: string,
    options: { includeArchived?: boolean; limit?: number } = {},
  ): Promise<SessionSearchHit[]> {
    await this.ensureFormat();
    const diskEntries = await this.#scanSessionDirectories();
    if (diskEntries.length === 0) return [];
    await this.#syncIndexWithDisk(diskEntries);
    return this.#db().search(query, options);
  }

  /** Explicitly wipes and rebuilds index.sqlite from turns.jsonl + inflight.json. */
  async rebuildIndex(): Promise<void> {
    await this.ensureFormat();
    const diskEntries = await this.#scanSessionDirectories();
    const rebuilt: Array<{
      row: IndexedSessionRow;
      turns: readonly IndexedTurnText[];
    }> = [];

    for (const entry of diskEntries) {
      const loaded = await this.#loadSessionFromLocation(entry);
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
        row: toIndexedRow(
          loaded.snapshot.metadata,
          entry.archived,
          preview,
          entry.journalMtimeMs,
          entry.journalSize,
          loaded.snapshot.inflight !== undefined,
        ),
        turns: extractIndexedTurns(
          entry.sessionId,
          loaded.snapshot.records,
          loaded.snapshot.metadata.binding.provider,
        ),
      });
    }

    this.#db().rebuildAll(rebuilt);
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

  async #sealTurn(
    sessionId: string,
    entry: ActiveTurnEntry,
    committed: TurnCommittedRecord,
  ): Promise<SessionMetadata> {
    const journalPath = this.journalPath(sessionId, entry.archived);
    const inflightPath = this.inflightPath(sessionId, entry.archived);

    // 1. Append sealed turn to canonical turns.jsonl + fsync first.
    const { mtimeMs, size } = await appendAndSync(journalPath, committed);
    // 2. Remove ephemeral inflight.json and release active in-memory state immediately.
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

    const existingRow = this.#db().getSession(sessionId);
    let preview = existingRow?.preview;
    if (preview === undefined && committed.lineage.fork?.kind !== "transport_fallback") {
      const { userText } = extractPlainTurnText(
        committed,
        nextMeta.binding.provider,
      );
      const cleanUser = userText.replace(/\s+/g, " ").trim();
      if (cleanUser) preview = cleanUser.slice(0, 96);
    }

    const turnText = extractPlainTurnText(committed, nextMeta.binding.provider);
    this.#db().upsertSession(
      toIndexedRow(nextMeta, entry.archived, preview, mtimeMs, size, false),
      turnText.userText || turnText.assistantText
        ? {
            sessionId,
            turnId: committed.turnId,
            userText: turnText.userText,
            assistantText: turnText.assistantText,
          }
        : undefined,
    );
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
      return rowToMetadata(indexed);
    }
    const loaded = await this.#loadSessionFromLocation({
      sessionId,
      ...location,
    });
    this.#syncSingleSessionIndex(sessionId, loaded);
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
    const loaded = await this.#loadSessionFromLocation({
      sessionId,
      ...location,
    });
    return loaded;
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

  #syncSingleSessionIndex(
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
      toIndexedRow(
        loaded.snapshot.metadata,
        loaded.archived,
        preview,
        loaded.location.journalMtimeMs,
        loaded.location.journalSize,
        loaded.snapshot.inflight !== undefined,
      ),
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
    const missing = Object.assign(
      new Error(`ENOENT: no such session '${sessionId}'`),
      { code: "ENOENT" },
    );
    throw missing;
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

  async #syncIndexWithDisk(
    diskEntries: ReadonlyArray<DiskSessionLocation & { sessionId: string }>,
  ): Promise<void> {
    const indexedById = new Map(
      this.#db()
        .listSessions()
        .map((row) => [row.sessionId, row] as const),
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
      this.#syncSingleSessionIndex(disk.sessionId, loaded);
    }

    const removed: string[] = [];
    for (const indexedId of indexedById.keys()) {
      if (!seenIds.has(indexedId)) removed.push(indexedId);
    }
    if (removed.length > 0) {
      this.#db().deleteSessions(removed);
    }
  }

  async ensureFormat(): Promise<void> {
    this.#formatReady ??= this.#checkFormat();
    return this.#formatReady;
  }

  async #checkFormat(): Promise<void> {
    const marker = path.join(this.rootDirectory, "format.json");
    try {
      const format = JSON.parse(await readFile(marker, "utf8")) as {
        schemaVersion?: number;
      };
      if (format.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
        throw new SessionStateError(
          "Unsupported data format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        );
      }
      return;
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
    for (const directory of [this.sessionsDirectory, this.archivedDirectory]) {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isErrorCode(error, "ENOENT")) continue;
        throw error;
      }
      if (entries.some((entry) => entry.isDirectory())) {
        throw new SessionStateError(
          "Unmarked data directory; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        );
      }
    }
    await mkdir(this.rootDirectory, { recursive: true });
    try {
      const file = await open(marker, "wx");
      try {
        await file.writeFile(
          JSON.stringify({ schemaVersion: JOURNAL_SCHEMA_VERSION }) + "\n",
        );
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!isErrorCode(error, "EEXIST")) throw error;
      this.#formatReady = undefined;
      return this.ensureFormat();
    }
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
