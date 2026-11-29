import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import * as Data from "effect/Data";
import {
  isErrnoCode,
  isJsonObject,
  type CodedDomainError,
  type DomainErrorCategory,
} from "@mas-chat/protocol";

const DEFAULT_STALE_AFTER_MS = 15_000;
const DEFAULT_HEARTBEAT_EVERY_MS = 5_000;

export interface PidSafeFileLockOptions {
  readonly heartbeatEveryMs?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly now?: () => Date;
  readonly staleAfterMs?: number;
}

export interface PidSafeFileLockHandle {
  readonly lockPath: string;
  readonly ownerToken: string;
  release(): Promise<void>;
  touch(): Promise<void>;
}

export class PidSafeFileLockError
  extends Data.TaggedError("PidSafeFileLockError")<{
    readonly code: "file_lock_held";
    readonly domainCategory: DomainErrorCategory;
    readonly holderPid: number | undefined;
    readonly lockPath: string;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(lockPath: string, holderPid?: number) {
    super({
      code: "file_lock_held",
      domainCategory: "conflict",
      lockPath,
      holderPid,
      message:
        holderPid !== undefined
          ? `Lock '${lockPath}' is already held by live PID ${holderPid}`
          : `Lock '${lockPath}' is already held by another active owner`,
    });
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, "EPERM");
  }
}

interface ParsedLockPayload {
  readonly ownerToken?: string;
  readonly pid: number;
}

function parseValidLockPayload(rawText: string): ParsedLockPayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (
    !isJsonObject(parsed) ||
    typeof parsed.pid !== "number" ||
    !Number.isSafeInteger(parsed.pid) ||
    parsed.pid <= 0
  ) {
    return undefined;
  }
  return {
    pid: parsed.pid,
    ...(typeof parsed.ownerToken === "string" && parsed.ownerToken.length > 0
      ? { ownerToken: parsed.ownerToken }
      : {}),
  };
}

async function tryWriteExclusiveLock(
  lockPath: string,
  ownerToken: string,
  startedAt: string,
): Promise<boolean> {
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
    await handle.writeFile(
      `${JSON.stringify({
        pid: process.pid,
        ownerToken,
        startedAt,
      })}\n`,
      "utf8",
    );
    await handle.sync();
    return true;
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) {
      return false;
    }
    throw error;
  } finally {
    if (handle) await handle.close();
  }
}

interface ExistingLockInspection {
  readonly holderPid?: number;
  readonly ownerToken?: string;
  readonly stale: boolean;
}

async function inspectExistingLock(
  lockPath: string,
  staleAfterMs: number,
  nowMs: number,
  checkAlive: (pid: number) => boolean,
): Promise<ExistingLockInspection> {
  try {
    const [info, rawText] = await Promise.all([
      stat(lockPath),
      readFile(lockPath, "utf8"),
    ]);
    const ageMs = nowMs - info.mtimeMs;
    const payload = parseValidLockPayload(rawText);
    if (payload !== undefined) {
      if (payload.pid === process.pid || checkAlive(payload.pid)) {
        // Desktop suspend-safe liveness: NEVER evict a live PID's lock regardless of mtimeMs age.
        return { stale: false, holderPid: payload.pid };
      }
      return {
        stale: true,
        ...(payload.ownerToken !== undefined
          ? { ownerToken: payload.ownerToken }
          : {}),
      };
    }
    // Corrupt or half-written lock from an interrupted open("wx") crash.
    return { stale: ageMs >= staleAfterMs };
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return { stale: true };
    return { stale: false };
  }
}

/**
 * Atomically reclaims a stale lock via `rename(lockPath, reclaimTmpPath)` and
 * UNCONDITIONALLY re-reads `reclaimTmpPath` (`P2-6`) so a live contender that won
 * `open("wx")` right before our `rename` (even when `expectedOwnerToken === undefined`)
 * immediately gets its lock restored rather than unlinked.
 */
async function tryReclaimStaleLock(
  lockPath: string,
  expectedOwnerToken: string | undefined,
  checkAlive: (pid: number) => boolean,
): Promise<"reclaimed" | "restored_live_winner" | "contended"> {
  const reclaimTmpPath = `${lockPath}.reclaim.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await rename(lockPath, reclaimTmpPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return "reclaimed";
    }
    return "contended";
  }

  let restoredLiveWinner = false;
  try {
    const rawReclaimed = await readFile(reclaimTmpPath, "utf8");
    const reclaimed = parseValidLockPayload(rawReclaimed);
    if (
      reclaimed !== undefined &&
      reclaimed.ownerToken !== expectedOwnerToken &&
      (reclaimed.pid === process.pid || checkAlive(reclaimed.pid))
    ) {
      await rename(reclaimTmpPath, lockPath);
      restoredLiveWinner = true;
      return "restored_live_winner";
    }
  } catch {
    // Corrupt/unreadable file or restore failed; clean up reclaimTmpPath in finally.
  } finally {
    if (!restoredLiveWinner) {
      await rm(reclaimTmpPath, { force: true }).catch(() => undefined);
    }
  }

  return "reclaimed";
}

/**
 * Suspend-safe PID + `ownerToken` exclusive file lock (`0o600 wx`) shared across
 * `daemon.lock` and `memory/.dream/dream.lock`.
 */
export async function acquirePidSafeFileLock(
  lockPath: string,
  options: PidSafeFileLockOptions = {},
): Promise<PidSafeFileLockHandle> {
  const resolvedLockPath = path.resolve(lockPath);
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const heartbeatEveryMs =
    options.heartbeatEveryMs ?? DEFAULT_HEARTBEAT_EVERY_MS;
  const nowFn = options.now ?? (() => new Date());
  const checkAlive = options.isProcessAlive ?? isProcessAlive;

  await mkdir(path.dirname(resolvedLockPath), { recursive: true });

  const ownerToken = randomUUID();
  const startedAt = nowFn().toISOString();

  let acquired = await tryWriteExclusiveLock(
    resolvedLockPath,
    ownerToken,
    startedAt,
  );
  let observedHolderPid: number | undefined;

  if (!acquired) {
    const inspection = await inspectExistingLock(
      resolvedLockPath,
      staleAfterMs,
      nowFn().getTime(),
      checkAlive,
    );
    observedHolderPid = inspection.holderPid;
    if (inspection.stale) {
      const outcome = await tryReclaimStaleLock(
        resolvedLockPath,
        inspection.ownerToken,
        checkAlive,
      );
      if (outcome === "reclaimed") {
        acquired = await tryWriteExclusiveLock(
          resolvedLockPath,
          ownerToken,
          nowFn().toISOString(),
        );
      }
    }
  }

  if (!acquired) {
    throw new PidSafeFileLockError(resolvedLockPath, observedHolderPid);
  }

  let released = false;

  const touch = async (): Promise<void> => {
    if (released) return;
    const now = nowFn();
    await utimes(resolvedLockPath, now, now).catch(() => undefined);
  };

  const heartbeat =
    heartbeatEveryMs > 0
      ? setInterval(() => {
          void touch();
        }, heartbeatEveryMs)
      : undefined;
  heartbeat?.unref();

  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
    }
    try {
      const currentRaw = await readFile(resolvedLockPath, "utf8");
      const current = parseValidLockPayload(currentRaw);
      if (current?.ownerToken !== ownerToken) {
        return;
      }
      await rm(resolvedLockPath, { force: true });
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  };

  return {
    lockPath: resolvedLockPath,
    ownerToken,
    touch,
    release,
  };
}
