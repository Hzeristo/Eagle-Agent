import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  InflightTurnSnapshot,
  StoredSessionSnapshot,
} from "@mas-chat/protocol";
import { isErrorCode, SAFE_ID } from "./fs-atomic.js";
import type { JournalTurnEngine } from "./journal-turn-engine.js";
import { overlayInflightMetadata, rebuildSealedMetadata } from "./metadata.js";
import { parseInflight, parseJournal } from "./parse-journal.js";

export interface ActiveSessionContext {
  archived: boolean;
  journalMtimeMs: number;
  journalSize: number;
}

export interface DiskSessionLocation {
  archived: boolean;
  directory: string;
  inflightExists: boolean;
  inflightPath: string;
  journalMtimeMs: number;
  journalPath: string;
  journalSize: number;
}

export async function locateDiskSession(
  sessionsDirectory: string,
  archivedDirectory: string,
  sessionId: string,
): Promise<DiskSessionLocation> {
  for (const archived of [false, true]) {
    const directory = path.join(
      archived ? archivedDirectory : sessionsDirectory,
      sessionId,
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

export async function scanDiskSessionDirectories(
  sessionsDirectory: string,
  archivedDirectory: string,
): Promise<Array<DiskSessionLocation & { sessionId: string }>> {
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
    ...(await readDir(sessionsDirectory, false)),
    ...(await readDir(archivedDirectory, true)),
  ];
  const results: Array<DiskSessionLocation & { sessionId: string }> = [];
  for (const { entry, archived } of entries) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
    const directory = path.join(
      archived ? archivedDirectory : sessionsDirectory,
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

export async function loadSessionFromDiskLocation(
  target: DiskSessionLocation & { sessionId: string },
  engine: JournalTurnEngine<ActiveSessionContext>,
): Promise<{
  archived: boolean;
  location: DiskSessionLocation;
  snapshot: StoredSessionSnapshot;
}> {
  const text = await readFile(target.journalPath, "utf8");
  const records = parseJournal(text, target.sessionId);
  const baseMetadata = rebuildSealedMetadata(target.sessionId, records);

  const inMemory = engine.getActiveEntry(target.sessionId);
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
