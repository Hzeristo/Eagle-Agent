import {
  deriveSessionPreview,
  extractPlainTurnText,
  resolveTurns,
  type SessionMetadata,
  type StoredSessionSnapshot,
} from "@mas-chat/protocol";
import type { SessionIndexDb } from "./index-db.js";
import type { JournalTurnEngineAdapter } from "./journal-turn-engine.js";
import { extractIndexedTurns, type IndexedTurnText } from "./metadata.js";
import type {
  ActiveSessionContext,
  DiskSessionLocation,
} from "./session-disk-scanner.js";

export function syncSessionIndexEntry(
  db: SessionIndexDb,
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
    ? (options.preview ?? db.getSession(metadata.sessionId)?.preview)
    : options.preview;
  db.upsertSession(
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

export function replaceSingleSessionInIndex(
  db: SessionIndexDb,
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
  db.replaceSession(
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

export async function reconcileSessionIndexWithDisk(options: {
  readonly diskEntries: ReadonlyArray<
    DiskSessionLocation & { sessionId: string }
  >;
  readonly getDb: () => SessionIndexDb;
  readonly isDbOpen: boolean;
  readonly loadFromLocation: (
    disk: DiskSessionLocation & { sessionId: string },
  ) => Promise<{
    archived: boolean;
    location: DiskSessionLocation;
    snapshot: StoredSessionSnapshot;
  }>;
}): Promise<boolean> {
  const { diskEntries, getDb, isDbOpen, loadFromLocation } = options;
  if (diskEntries.length === 0) {
    if (isDbOpen) {
      getDb().rebuildAll([]);
    }
    return false;
  }

  const db = getDb();
  const indexedById = new Map(
    db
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

    const loaded = await loadFromLocation(disk);
    replaceSingleSessionInIndex(db, disk.sessionId, loaded);
  }

  const removed: string[] = [];
  for (const indexedId of indexedById.keys()) {
    if (!seenIds.has(indexedId)) removed.push(indexedId);
  }
  if (removed.length > 0) {
    db.deleteSessions(removed);
  }
  return true;
}

export function createSessionStoreEngineAdapter(deps: {
  readonly getDb: () => SessionIndexDb;
  readonly inflightPath: (sessionId: string, archived: boolean) => string;
  readonly journalPath: (sessionId: string, archived: boolean) => string;
  readonly loadSessionUnlocked: (sessionId: string) => Promise<{
    archived: boolean;
    location: DiskSessionLocation;
    snapshot: StoredSessionSnapshot;
  }>;
}): JournalTurnEngineAdapter<ActiveSessionContext> {
  return {
    loadUnlocked: async (sessionId) => {
      const loaded = await deps.loadSessionUnlocked(sessionId);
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
      inflightPath: deps.inflightPath(sessionId, ctx.archived),
      journalPath: deps.journalPath(sessionId, ctx.archived),
    }),
    onTurnBegun: ({ id, context, inflight, metadata, records }) => {
      const db = deps.getDb();
      const existingPreview = db.getSession(id)?.preview;
      const preview =
        existingPreview ??
        deriveSessionPreview(
          resolveTurns(records, inflight),
          metadata.binding.provider,
          metadata.fork,
        );
      syncSessionIndexEntry(db, metadata, {
        archived: context.archived,
        hasInflight: true,
        journalMtimeMs: context.journalMtimeMs,
        journalSize: context.journalSize,
        preview,
      });
    },
    onInflightFlushed: ({ context, metadata }) => {
      syncSessionIndexEntry(deps.getDb(), metadata, {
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
      const db = deps.getDb();
      let preview = db.getSession(id)?.preview;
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
      syncSessionIndexEntry(db, metadata, {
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
      const db = deps.getDb();
      const fallbackPreview = deriveSessionPreview(
        turns,
        loaded.snapshot.metadata.binding.provider,
        loaded.snapshot.metadata.fork,
      );
      syncSessionIndexEntry(db, loaded.snapshot.metadata, {
        archived: loaded.archived,
        hasInflight: loaded.snapshot.metadata.activeTurnId !== undefined,
        journalMtimeMs,
        journalSize,
        preview: db.getSession(id)?.preview ?? fallbackPreview,
      });
    },
  };
}
