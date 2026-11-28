import { randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { isErrnoCode, isJsonObject } from "@mas-chat/protocol";
import {
  inspectDataDirectoryVersion,
  type DataDirectoryFormatState,
} from "@mas-chat/storage";

export const DAEMON_LOCK_FILE = "daemon.lock";
export const DAEMON_META_FILE = "daemon.json";

const STALE_AFTER_MS = 15_000;
const HEARTBEAT_EVERY_MS = 5_000;

export type DaemonLeaseErrorCode =
  | "daemon_already_running"
  | "legacy_v3_migration_required"
  | "unsupported_data_format";

export class DaemonLeaseError extends Error {
  readonly code: DaemonLeaseErrorCode;

  constructor(code: DaemonLeaseErrorCode, message: string) {
    super(message);
    this.name = "DaemonLeaseError";
    this.code = code;
  }
}

export interface DaemonEndpointMetadata {
  readonly baseUrl: string;
  readonly dataDirectory: string;
  readonly host: string;
  readonly pid: number;
  readonly port: number;
  readonly startedAt: string;
  readonly token: string;
}

export interface DaemonLeaseHandle {
  readonly metaPath: string;
  publishEndpoint(
    endpoint: Omit<DaemonEndpointMetadata, "token">,
  ): Promise<DaemonEndpointMetadata>;
  release(): Promise<void>;
  readonly token: string;
  touch(): Promise<void>;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, "EPERM");
  }
}

async function tryAcquireExclusiveLockFile(
  lockPath: string,
  ownerToken: string,
): Promise<boolean> {
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
    await handle.writeFile(
      `${JSON.stringify({
        pid: process.pid,
        ownerToken,
        startedAt: new Date().toISOString(),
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
  readonly ownerToken?: string;
  readonly stale: boolean;
}

async function inspectExistingLock(
  lockPath: string,
): Promise<ExistingLockInspection> {
  try {
    const [info, rawText] = await Promise.all([
      stat(lockPath),
      readFile(lockPath, "utf8"),
    ]);
    const ageMs = Date.now() - info.mtimeMs;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      // Half-written/corrupt lock file from an interrupted open("wx") crash
      return { stale: ageMs >= STALE_AFTER_MS };
    }
    if (
      isJsonObject(parsed) &&
      typeof parsed.pid === "number" &&
      Number.isSafeInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      if (parsed.pid === process.pid || isProcessAlive(parsed.pid)) {
        // NEVER evict a live process's lock even if mtimeMs aged across OS sleep/hibernation!
        return { stale: false };
      }
      return {
        stale: true,
        ...(typeof parsed.ownerToken === "string"
          ? { ownerToken: parsed.ownerToken }
          : {}),
      };
    }
    return { stale: ageMs >= STALE_AFTER_MS };
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return { stale: true };
    return { stale: false };
  }
}

async function tryReclaimStaleLock(
  lockPath: string,
  expectedOwnerToken: string | undefined,
): Promise<void> {
  const reclaimPath = `${lockPath}.reclaim.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await rename(lockPath, reclaimPath);
  } catch {
    // Another contender already reclaimed or removed the stale lock.
    return;
  }
  let restoredToLiveOwner = false;
  try {
    if (expectedOwnerToken !== undefined) {
      const reclaimed = JSON.parse(await readFile(reclaimPath, "utf8")) as unknown;
      if (
        isJsonObject(reclaimed) &&
        typeof reclaimed.ownerToken === "string" &&
        reclaimed.ownerToken !== expectedOwnerToken &&
        typeof reclaimed.pid === "number" &&
        isProcessAlive(reclaimed.pid)
      ) {
        // A live contender won `open("wx")` right before our `rename`; put its lock back if vacant.
        await rename(reclaimPath, lockPath).catch(() => undefined);
        restoredToLiveOwner = true;
      }
    }
  } catch {
    // Unreadable or already cleaned up
  } finally {
    if (!restoredToLiveOwner) {
      await rm(reclaimPath, { force: true }).catch(() => undefined);
    }
  }
}

export async function acquireDaemonLease(options: {
  readonly dataDirectory: string;
  readonly tokenOverride?: string;
}): Promise<DaemonLeaseHandle> {
  const dataDir = path.resolve(options.dataDirectory);
  let formatState: DataDirectoryFormatState;
  try {
    formatState = await inspectDataDirectoryVersion(dataDir);
  } catch (error) {
    throw new DaemonLeaseError(
      "unsupported_data_format",
      error instanceof Error ? error.message : String(error),
    );
  }
  if (formatState === 3) {
    throw new DaemonLeaseError(
      "legacy_v3_migration_required",
      `Data directory '${dataDir}' uses legacy Schema v3. Run 'mas-chat migrate' explicitly before starting the v4 daemon.`,
    );
  }

  await mkdir(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, DAEMON_LOCK_FILE);
  const ownerToken = randomUUID();

  let acquired = await tryAcquireExclusiveLockFile(lockPath, ownerToken);
  if (!acquired) {
    const existing = await inspectExistingLock(lockPath);
    if (existing.stale) {
      await tryReclaimStaleLock(lockPath, existing.ownerToken);
      acquired = await tryAcquireExclusiveLockFile(lockPath, ownerToken);
    }
  }
  if (!acquired) {
    throw new DaemonLeaseError(
      "daemon_already_running",
      `Another mas-chat daemon instance already holds '${lockPath}'.`,
    );
  }

  const touchLock = async (): Promise<void> => {
    const now = new Date();
    await utimes(lockPath, now, now).catch(() => undefined);
  };

  const heartbeat = setInterval(() => {
    void touchLock();
  }, HEARTBEAT_EVERY_MS);
  heartbeat.unref();

  const token =
    options.tokenOverride?.trim() || randomBytes(32).toString("hex");
  const metaPath = path.join(dataDir, DAEMON_META_FILE);
  let released = false;

  return {
    token,
    metaPath,
    touch: touchLock,
    async publishEndpoint(endpoint) {
      const full: DaemonEndpointMetadata = {
        ...endpoint,
        token,
      };
      const tmpPath = `${metaPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
      await writeFile(tmpPath, `${JSON.stringify(full, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      if (process.platform !== "win32") {
        await chmod(tmpPath, 0o600).catch(() => undefined);
      }
      await rename(tmpPath, metaPath);
      return full;
    },
    async release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      await rm(metaPath, { force: true }).catch(() => undefined);
      try {
        const current = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
        if (isJsonObject(current) && current.ownerToken === ownerToken) {
          await rm(lockPath, { force: true });
        }
      } catch {
        // Already removed or unreadable
      }
    },
  };
}
