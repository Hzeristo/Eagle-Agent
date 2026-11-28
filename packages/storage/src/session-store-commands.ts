import { mkdir, open, rename } from "node:fs/promises";
import path from "node:path";
import {
  deriveSessionPreview,
  JOURNAL_SCHEMA_VERSION,
  resolveTurns,
  type HistoricalJournalRecord,
  type JournalRecord,
  type SessionBinding,
  type SessionCreatedRecord,
  type SessionForkMetadata,
  type SessionMetadata,
  type SessionTitledRecord,
  type SessionTitleSource,
  type StoredSessionSnapshot,
  type TokenUsage,
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import { appendAndSync } from "./fs-atomic.js";
import type { SessionIndexDb } from "./index-db.js";
import type { JournalTurnEngine } from "./journal-turn-engine.js";
import {
  extractIndexedTurns,
  initialMetadata,
  overlayInflightMetadata,
  rebuildSealedMetadata,
  type IndexedTurnText,
  type SessionIndexEntry,
} from "./metadata.js";
import {
  loadSessionFromDiskLocation,
  locateDiskSession,
  scanDiskSessionDirectories,
  type ActiveSessionContext,
  type DiskSessionLocation,
} from "./session-disk-scanner.js";
import {
  replaceSingleSessionInIndex,
  syncSessionIndexEntry,
} from "./session-store-adapter.js";

export async function createV3SessionOnDisk(
  sessionsDirectory: string,
  db: SessionIndexDb,
  sessionId: string,
  binding: SessionBinding,
  now: Date,
): Promise<SessionMetadata> {
  const at = now.toISOString();
  const directory = path.join(sessionsDirectory, sessionId);
  await mkdir(sessionsDirectory, { recursive: true });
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
  syncSessionIndexEntry(db, metadata, {
    archived: false,
    hasInflight: false,
    journalMtimeMs: mtimeMs,
    journalSize: size,
  });
  return metadata;
}

export async function createV3ForkedSessionOnDisk(
  sessionsDirectory: string,
  db: SessionIndexDb,
  sessionId: string,
  history: HistoricalJournalRecord[],
  fork: SessionForkMetadata,
  binding: SessionBinding,
  now: Date,
): Promise<SessionMetadata> {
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
  const directory = path.join(sessionsDirectory, sessionId);
  await mkdir(sessionsDirectory, { recursive: true });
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
  db.replaceSession(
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

export async function archiveV3SessionUnlocked(
  sessionsDirectory: string,
  archivedDirectory: string,
  db: SessionIndexDb,
  sessionId: string,
  inspected: {
    archived: boolean;
    location: DiskSessionLocation;
    snapshot: StoredSessionSnapshot;
  },
): Promise<SessionMetadata> {
  if (inspected.archived) return inspected.snapshot.metadata;
  if (inspected.snapshot.metadata.activeTurnId !== undefined) {
    throw new SessionStateError(
      `Session ${sessionId} is still running and cannot be archived`,
      "conflict",
    );
  }
  const source = path.join(sessionsDirectory, sessionId);
  const target = path.join(archivedDirectory, sessionId);
  await mkdir(archivedDirectory, { recursive: true });
  await rename(source, target);
  const turns = resolveTurns(inspected.snapshot.records);
  const preview = deriveSessionPreview(
    turns,
    inspected.snapshot.metadata.binding.provider,
    inspected.snapshot.metadata.fork,
  );
  syncSessionIndexEntry(db, inspected.snapshot.metadata, {
    archived: true,
    hasInflight: false,
    journalMtimeMs: inspected.location.journalMtimeMs,
    journalSize: inspected.location.journalSize,
    preview,
  });
  return inspected.snapshot.metadata;
}

export async function appendV3SessionTitleUnlocked(
  db: SessionIndexDb,
  engine: JournalTurnEngine<ActiveSessionContext>,
  sessionId: string,
  clean: string,
  source: SessionTitleSource,
  current: SessionMetadata,
  location: DiskSessionLocation,
  options: { now?: Date; usage?: TokenUsage },
): Promise<SessionMetadata> {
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
  const active = engine.getActiveEntry(sessionId);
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
  syncSessionIndexEntry(db, nextMeta, {
    archived: location.archived,
    hasInflight: nextMeta.activeTurnId !== undefined,
    journalMtimeMs: mtimeMs,
    journalSize: size,
    preserveExistingPreview: true,
  });
  return nextMeta;
}

export async function rebuildV3IndexFromDisk(
  sessionsDirectory: string,
  archivedDirectory: string,
  db: SessionIndexDb,
  engine: JournalTurnEngine<ActiveSessionContext>,
): Promise<void> {
  const diskEntries = await scanDiskSessionDirectories(
    sessionsDirectory,
    archivedDirectory,
  );
  const rebuilt: Array<{
    entry: SessionIndexEntry;
    turns: readonly IndexedTurnText[];
  }> = [];

  for (const disk of diskEntries) {
    const loaded = await loadSessionFromDiskLocation(disk, engine);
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

  db.rebuildAll(rebuilt);
}

export async function resolveV3MetadataUnlocked(options: {
  readonly archivedDirectory: string;
  readonly engine: JournalTurnEngine<ActiveSessionContext>;
  readonly getDb: () => SessionIndexDb;
  readonly indexReconciled: boolean;
  readonly isDbOpen: boolean;
  readonly sessionId: string;
  readonly sessionsDirectory: string;
}): Promise<SessionMetadata> {
  const {
    archivedDirectory,
    engine,
    getDb,
    indexReconciled,
    isDbOpen,
    sessionId,
    sessionsDirectory,
  } = options;
  const active = engine.getActiveEntry(sessionId);
  if (active) {
    return overlayInflightMetadata(active.baseMetadata, active.snapshot);
  }
  if (indexReconciled) {
    const indexed = getDb().getSession(sessionId);
    if (indexed && !indexed.hasInflight) {
      return indexed.metadata;
    }
  }
  const location = await locateDiskSession(
    sessionsDirectory,
    archivedDirectory,
    sessionId,
  );
  if (isDbOpen) {
    const indexed = getDb().getSession(sessionId);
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
  const loaded = await loadSessionFromDiskLocation(
    { sessionId, ...location },
    engine,
  );
  if (isDbOpen) {
    replaceSingleSessionInIndex(getDb(), sessionId, loaded);
  }
  return loaded.snapshot.metadata;
}
