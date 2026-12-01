import { randomUUID } from "node:crypto";
import { open, rename } from "node:fs/promises";
import {
  assertSafeId,
  isErrnoCode,
  SAFE_ID_PATTERN,
  type JournalRecord,
} from "@mas-chat/protocol";

export { assertSafeId, isErrnoCode as isErrorCode, SAFE_ID_PATTERN as SAFE_ID };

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
