import { randomUUID } from "node:crypto";
import { open, rename } from "node:fs/promises";
import type { JournalRecord } from "@mas-chat/protocol";
import { InvalidSessionIdError } from "./state-types.js";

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
