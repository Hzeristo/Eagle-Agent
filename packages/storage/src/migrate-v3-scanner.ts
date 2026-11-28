import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  JournalRecord,
  SessionBinding,
  SessionCreatedRecord,
} from "@mas-chat/protocol";
import { isErrorCode, SAFE_ID } from "./fs-atomic.js";
import { parseJournal } from "./parse-journal.js";
import type { BoardSqlRevisionState } from "./state-types.js";

export interface DiscoveredV3Session {
  readonly archived: boolean;
  readonly binding: SessionBinding;
  readonly createdAt: string;
  readonly directory: string;
  readonly journalPath: string;
  readonly records: JournalRecord[];
  readonly sessionId: string;
  readonly updatedAt: string;
}

function sanitizeBotSlug(model: string): string {
  return model
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function deriveBotSeatIdentity(
  binding: SessionBinding,
  usedIds: Set<string>,
): { botId: string; displayName: string } {
  const preferred =
    binding.model === "gpt-6-astra"
      ? "astra"
      : binding.model === "gemini-4-argon"
        ? "argon"
        : binding.model === "gemini-4-carbon"
          ? "carbon"
          : `${binding.provider}-${sanitizeBotSlug(binding.model) || "bot"}`;

  let candidate = preferred;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${preferred}-${suffix++}`;
  }
  usedIds.add(candidate);
  return {
    botId: candidate,
    displayName: `${candidate} (${binding.model})`,
  };
}

export async function scanV3Group(
  groupDir: string,
  archived: boolean,
  seenSessionIds: Set<string>,
): Promise<DiscoveredV3Session[]> {
  let entries;
  try {
    entries = await readdir(groupDir, { withFileTypes: true });
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return [];
    throw error;
  }

  const sessions: DiscoveredV3Session[] = [];
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !SAFE_ID.test(entry.name) ||
      seenSessionIds.has(entry.name)
    ) {
      continue;
    }
    const sessionId = entry.name;
    const directory = path.join(groupDir, sessionId);
    const journalPath = path.join(directory, "turns.jsonl");
    let raw: string;
    try {
      raw = await readFile(journalPath, "utf8");
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) continue;
      throw error;
    }
    const records = parseJournal(raw, sessionId);
    const created = records[0] as SessionCreatedRecord;
    let updatedAt = created.at;
    for (const r of records) {
      if (r.at.localeCompare(updatedAt) > 0) updatedAt = r.at;
    }
    seenSessionIds.add(sessionId);
    sessions.push({
      sessionId,
      archived,
      binding: created.binding,
      createdAt: created.at,
      updatedAt,
      directory,
      journalPath,
      records,
    });
  }
  return sessions;
}

export async function readLegacyBoardState(
  rootDirectory: string,
): Promise<BoardSqlRevisionState | undefined> {
  const boardDir = path.join(rootDirectory, "board");
  const revPath = path.join(boardDir, ".revisions.json");
  try {
    const raw = JSON.parse(
      await readFile(revPath, "utf8"),
    ) as BoardSqlRevisionState;
    if (
      typeof raw.currentRevision === "number" &&
      Array.isArray(raw.history)
    ) {
      return raw;
    }
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
  }

  const boardPath = path.join(boardDir, "BOARD.md");
  try {
    const info = await stat(boardPath);
    const content = await readFile(boardPath, "utf8");
    return {
      currentRevision: 0,
      history: [
        {
          revision: 0,
          content,
          updatedAt: new Date(info.mtimeMs).toISOString(),
        },
      ],
    };
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

export async function removeStateSqliteFiles(root: string): Promise<void> {
  for (const name of ["state.sqlite", "state.sqlite-wal", "state.sqlite-shm"]) {
    await rm(path.join(root, name), { force: true });
  }
}

export async function quarantineLegacyV3Folders(root: string): Promise<void> {
  const legacyDir = path.join(root, "legacy-v3");
  for (const folder of ["sessions", "archive"]) {
    const src = path.join(root, folder);
    try {
      await stat(src);
      await mkdir(legacyDir, { recursive: true });
      await rename(src, path.join(legacyDir, folder));
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
  }
  for (const sqliteFile of [
    "index.sqlite",
    "index.sqlite-wal",
    "index.sqlite-shm",
  ]) {
    await rm(path.join(root, sqliteFile), { force: true });
  }
}
