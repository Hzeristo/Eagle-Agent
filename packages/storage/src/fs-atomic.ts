import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import {
  isErrnoCode,
  JOURNAL_SCHEMA_VERSION,
  type JournalRecord,
} from "@mas-chat/protocol";
import { InvalidSessionIdError, SessionStateError } from "./state-types.js";

export { isErrnoCode as isErrorCode } from "@mas-chat/protocol";

export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) {
    throw new InvalidSessionIdError(id);
  }
}

export async function appendAndSync(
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

export async function writeJsonAtomically(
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

export async function verifyDataDirectoryFormat(
  rootDirectory: string,
  sessionsDirectory: string,
  archivedDirectory: string,
): Promise<"ready" | "empty"> {
  const marker = path.join(rootDirectory, "format.json");
  try {
    const format = JSON.parse(await readFile(marker, "utf8")) as {
      schemaVersion?: number;
    };
    if (format.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
      throw new SessionStateError(
        "Unsupported data format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        "migration_required",
      );
    }
    return "ready";
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }

  for (const directory of [sessionsDirectory, archivedDirectory]) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) continue;
      throw error;
    }
    if (entries.some((entry) => entry.isDirectory())) {
      throw new SessionStateError(
        "Unmarked data directory; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        "migration_required",
      );
    }
  }

  return "empty";
}

export async function ensureDataDirectoryFormat(
  rootDirectory: string,
  sessionsDirectory: string,
  archivedDirectory: string,
): Promise<void> {
  const state = await verifyDataDirectoryFormat(
    rootDirectory,
    sessionsDirectory,
    archivedDirectory,
  );
  if (state === "ready") return;

  await mkdir(rootDirectory, { recursive: true });
  const marker = path.join(rootDirectory, "format.json");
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
    if (!isErrnoCode(error, "EEXIST")) throw error;
    return ensureDataDirectoryFormat(
      rootDirectory,
      sessionsDirectory,
      archivedDirectory,
    );
  }
}
