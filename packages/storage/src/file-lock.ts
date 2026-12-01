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
import {
  Cause,
  Clock,
  Data,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Scope,
} from "effect";
import {
  forkScopedHeartbeat,
  isErrnoCode,
  isJsonObject,
  omitUndefined,
  tryPromiseEffect,
  type CodedDomainError,
  type DomainErrorCategory,
} from "@mas-chat/protocol";

const DEFAULT_STALE_AFTER_MS = 15_000;
const DEFAULT_HEARTBEAT_EVERY_MS = 5_000;

export type FileLockRuntime = Pick<
  ManagedRuntime.ManagedRuntime<never, never>,
  "runFork" | "runPromise"
>;

export interface PidSafeFileLockOptions {
  readonly heartbeatEveryMs?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly now?: () => Date;
  readonly runtime?: FileLockRuntime;
  readonly staleAfterMs?: number;
}

export interface PidSafeFileLockHandle {
  readonly lockPath: string;
  readonly ownerToken: string;
  release(): Promise<void>;
  touch(): Promise<void>;
}

export interface PidSafeFileLockEffectHandle {
  readonly lockPath: string;
  readonly ownerToken: string;
  readonly release: Effect.Effect<void, unknown>;
  readonly touch: Effect.Effect<void>;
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
  return omitUndefined({
    pid: parsed.pid,
    ownerToken:
      typeof parsed.ownerToken === "string" && parsed.ownerToken.length > 0
        ? parsed.ownerToken
        : undefined,
  });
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
      `${JSON.stringify({ pid: process.pid, ownerToken, startedAt })}\n`,
      "utf8",
    );
    await handle.sync();
    return true;
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) return false;
    throw error;
  } finally {
    if (handle) await handle.close();
  }
}

async function inspectExistingLock(
  lockPath: string,
  staleAfterMs: number,
  nowMs: number,
  checkAlive: (pid: number) => boolean,
): Promise<{
  readonly holderPid?: number;
  readonly ownerToken?: string;
  readonly stale: boolean;
}> {
  try {
    const [info, rawText] = await Promise.all([
      stat(lockPath),
      readFile(lockPath, "utf8"),
    ]);
    const payload = parseValidLockPayload(rawText);
    if (payload !== undefined) {
      if (payload.pid === process.pid || checkAlive(payload.pid)) {
        // Desktop suspend-safe liveness: NEVER evict a live PID's lock regardless of mtimeMs age.
        return { stale: false, holderPid: payload.pid };
      }
      return omitUndefined({ stale: true, ownerToken: payload.ownerToken });
    }
    return { stale: nowMs - info.mtimeMs >= staleAfterMs };
  } catch (error) {
    return { stale: isErrnoCode(error, "ENOENT") };
  }
}

/**
 * Atomically reclaims a stale lock via `rename(lockPath, reclaimTmpPath)` and
 * UNCONDITIONALLY re-reads `reclaimTmpPath` (`P2-6`) so a live contender that won
 * `open("wx")` right before our `rename` immediately gets its lock restored.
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
    return isErrnoCode(error, "ENOENT") ? "reclaimed" : "contended";
  }

  let restoredLiveWinner = false;
  try {
    const reclaimed = parseValidLockPayload(
      await readFile(reclaimTmpPath, "utf8"),
    );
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

async function acquireRawLockFile(
  resolvedLockPath: string,
  staleAfterMs: number,
  nowMs: number,
  checkAlive: (pid: number) => boolean,
): Promise<{ ownerToken: string }> {
  await mkdir(path.dirname(resolvedLockPath), { recursive: true });
  const ownerToken = randomUUID();
  const startedAt = new Date(nowMs).toISOString();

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
      nowMs,
      checkAlive,
    );
    observedHolderPid = inspection.holderPid;
    if (
      inspection.stale &&
      (await tryReclaimStaleLock(
        resolvedLockPath,
        inspection.ownerToken,
        checkAlive,
      )) === "reclaimed"
    ) {
      acquired = await tryWriteExclusiveLock(
        resolvedLockPath,
        ownerToken,
        startedAt,
      );
    }
  }

  if (!acquired) {
    throw new PidSafeFileLockError(resolvedLockPath, observedHolderPid);
  }
  return { ownerToken };
}

async function releaseRawLockFile(
  resolvedLockPath: string,
  ownerToken: string,
): Promise<void> {
  try {
    const current = parseValidLockPayload(
      await readFile(resolvedLockPath, "utf8"),
    );
    if (current?.ownerToken !== ownerToken) return;
    await rm(resolvedLockPath, { force: true });
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }
}

/**
 * Pure `Effect` `Scope`-managed PID + `ownerToken` exclusive file lock (`0o600 wx`)
 * with `Schedule.spaced` heartbeat (`TestClock`-deterministic, zero `setInterval`).
 */
export function acquirePidSafeFileLockEffect(
  lockPath: string,
  options: Omit<PidSafeFileLockOptions, "runtime"> = {},
): Effect.Effect<PidSafeFileLockEffectHandle, unknown, Scope.Scope> {
  return Effect.gen(function* () {
    const resolvedLockPath = path.resolve(lockPath);
    const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    const heartbeatEveryMs =
      options.heartbeatEveryMs ?? DEFAULT_HEARTBEAT_EVERY_MS;
    const checkAlive = options.isProcessAlive ?? isProcessAlive;
    const initialMs = options.now
      ? options.now().getTime()
      : yield* Clock.currentTimeMillis;

    const { ownerToken } = yield* tryPromiseEffect(() =>
      acquireRawLockFile(resolvedLockPath, staleAfterMs, initialMs, checkAlive),
    );

    let released = false;
    let heartbeatFiber: Fiber.Fiber<number, never> | undefined;

    const touch: Effect.Effect<void> = Effect.gen(function* () {
      if (released) return;
      const nowDate = options.now
        ? options.now()
        : new Date(yield* Clock.currentTimeMillis);
      yield* Effect.ignore(
        tryPromiseEffect(() => utimes(resolvedLockPath, nowDate, nowDate)),
      );
    });

    const release: Effect.Effect<void, unknown> = Effect.gen(function* () {
      if (released) return;
      released = true;
      if (heartbeatFiber) {
        const target = heartbeatFiber;
        heartbeatFiber = undefined;
        yield* Fiber.interrupt(target);
      }
      yield* tryPromiseEffect(() =>
        releaseRawLockFile(resolvedLockPath, ownerToken),
      );
    });

    yield* Effect.addFinalizer(() => Effect.ignore(release));
    if (heartbeatEveryMs > 0) {
      heartbeatFiber = yield* forkScopedHeartbeat(heartbeatEveryMs, touch);
    }

    return { lockPath: resolvedLockPath, ownerToken, touch, release };
  });
}

/** Thin Promise facade over `acquirePidSafeFileLockEffect` for non-Effect callers. */
export async function acquirePidSafeFileLock(
  lockPath: string,
  options: PidSafeFileLockOptions = {},
): Promise<PidSafeFileLockHandle> {
  const ownedRuntime = options.runtime
    ? undefined
    : ManagedRuntime.make(Layer.empty);
  const runtime = options.runtime ?? ownedRuntime!;
  const { runtime: _ignored, ...effectOpts } = options;
  const scope = await runtime.runPromise(Scope.make());
  const exit = await runtime.runPromise(
    acquirePidSafeFileLockEffect(lockPath, effectOpts).pipe(
      Scope.provide(scope),
      Effect.exit,
    ),
  );
  if (!Exit.isSuccess(exit)) {
    await runtime.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
    await ownedRuntime?.dispose().catch(() => undefined);
    throw Cause.squash(exit.cause);
  }

  const handle = exit.value;
  let released = false;
  return {
    lockPath: handle.lockPath,
    ownerToken: handle.ownerToken,
    touch: () => runtime.runPromise(handle.touch),
    release: async () => {
      if (released) return;
      released = true;
      try {
        await runtime.runPromise(handle.release);
      } finally {
        await runtime
          .runPromise(Scope.close(scope, Exit.void))
          .catch(() => undefined);
        await ownedRuntime?.dispose().catch(() => undefined);
      }
    },
  };
}
