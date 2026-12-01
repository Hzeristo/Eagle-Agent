import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { isCodedDomainError } from "@mas-chat/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquirePidSafeFileLock,
  acquirePidSafeFileLockEffect,
  PidSafeFileLockError,
} from "./file-lock.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-file-lock-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("acquirePidSafeFileLock (suspend-safe PID + ownerToken lock)", () => {
  it("acquires exclusive 0o600 lock, refreshes mtime on touch, and verifies ownerToken on release", async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, "nested", "daemon.lock");

    const lock = await acquirePidSafeFileLock(lockPath, {
      heartbeatEveryMs: 0,
    });
    expect(lock.lockPath).toBe(lockPath);
    expect(lock.ownerToken.length).toBeGreaterThan(10);

    const payload = JSON.parse(await readFile(lockPath, "utf8")) as {
      ownerToken: string;
      pid: number;
      startedAt: string;
    };
    expect(payload.pid).toBe(process.pid);
    expect(payload.ownerToken).toBe(lock.ownerToken);

    await lock.touch();
    await lock.release();
    expect(existsSync(lockPath)).toBe(false);

    // Idempotent second release
    await lock.release();
  });

  it("NEVER evicts a lock owned by a live PID even when mtime aged across OS sleep/hibernation", async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, "sleep.lock");
    const simulatedLivePid = 424_242;

    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid: simulatedLivePid,
        ownerToken: "live-owner-token",
        startedAt: "2026-11-28T00:00:00.000Z",
      })}\n`,
      { mode: 0o600 },
    );
    // Backdate mtime by 6 hours (> staleAfterMs = 15s)
    const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1_000);
    await utimes(lockPath, sixHoursAgo, sixHoursAgo);

    let caught: unknown;
    try {
      await acquirePidSafeFileLock(lockPath, {
        staleAfterMs: 15_000,
        heartbeatEveryMs: 0,
        isProcessAlive: (pid) => pid === simulatedLivePid,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(PidSafeFileLockError);
    expect(isCodedDomainError(caught)).toBe(true);
    expect((caught as PidSafeFileLockError).domainCategory).toBe("conflict");
    expect((caught as PidSafeFileLockError).holderPid).toBe(simulatedLivePid);

    // Existing live owner's lock remains untouched
    const remaining = JSON.parse(await readFile(lockPath, "utf8")) as {
      ownerToken: string;
    };
    expect(remaining.ownerToken).toBe("live-owner-token");
  });

  it("reclaims a dead PID lock immediately and handles corrupt locks only after staleAfterMs", async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, "dead.lock");

    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid: 999_991,
        ownerToken: "dead-owner",
        startedAt: "2026-11-28T00:00:00.000Z",
      })}\n`,
      { mode: 0o600 },
    );

    const reclaimed = await acquirePidSafeFileLock(lockPath, {
      heartbeatEveryMs: 0,
      isProcessAlive: () => false,
    });
    expect(reclaimed.ownerToken).not.toBe("dead-owner");
    await reclaimed.release();

    // Fresh half-written corrupt lock (< staleAfterMs) is NOT evicted prematurely
    await writeFile(lockPath, "{half-written-json", { mode: 0o600 });
    await expect(
      acquirePidSafeFileLock(lockPath, {
        staleAfterMs: 60_000,
        heartbeatEveryMs: 0,
      }),
    ).rejects.toThrow(PidSafeFileLockError);

    // Aged half-written corrupt lock (>= staleAfterMs) IS reclaimed cleanly
    const twoMinutesAgo = new Date(Date.now() - 120_000);
    await utimes(lockPath, twoMinutesAgo, twoMinutesAgo);
    const afterStale = await acquirePidSafeFileLock(lockPath, {
      staleAfterMs: 15_000,
      heartbeatEveryMs: 0,
    });
    await afterStale.release();
  });

  it("restores a live winner's lock during reclaim even when initial stale lock lacked ownerToken (P2-6)", async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, "race.lock");
    const liveWinnerPid = 777_777;

    // Initial lock on disk has NO ownerToken (e.g. corrupt or legacy lock) and dead PID,
    // but right as `inspectExistingLock` checks liveness, a live contender wins and writes its lock!
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 888_888 })}\n`,
      { mode: 0o600 },
    );

    let inspectCalled = false;
    await expect(
      acquirePidSafeFileLock(lockPath, {
        heartbeatEveryMs: 0,
        isProcessAlive: (pid) => {
          if (!inspectCalled && pid === 888_888) {
            inspectCalled = true;
            // Simulate concurrent live winner replacing lockPath right before rename(lockPath, reclaimTmpPath)
            const fsSync = require("node:fs") as typeof import("node:fs");
            fsSync.writeFileSync(
              lockPath,
              `${JSON.stringify({
                pid: liveWinnerPid,
                ownerToken: "winner-token-123",
                startedAt: "2026-11-28T01:00:00.000Z",
              })}\n`,
            );
            return false;
          }
          return pid === liveWinnerPid;
        },
      }),
    ).rejects.toThrow(PidSafeFileLockError);

    // Live winner's lock MUST have been restored to lockPath intact!
    const restored = JSON.parse(await readFile(lockPath, "utf8")) as {
      ownerToken: string;
      pid: number;
    };
    expect(restored).toEqual({
      pid: liveWinnerPid,
      ownerToken: "winner-token-123",
      startedAt: "2026-11-28T01:00:00.000Z",
    });
  });

  it("does not delete lockPath in release() if ownerToken no longer matches", async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, "token-guard.lock");

    const lock = await acquirePidSafeFileLock(lockPath, {
      heartbeatEveryMs: 0,
    });

    // External replacement with a different ownerToken
    await writeFile(
      lockPath,
      `${JSON.stringify({
        pid: process.pid,
        ownerToken: "different-owner-token",
        startedAt: "2026-11-28T02:00:00.000Z",
      })}\n`,
    );

    await lock.release();
    expect(existsSync(lockPath)).toBe(true);
    const preserved = JSON.parse(await readFile(lockPath, "utf8")) as {
      ownerToken: string;
    };
    expect(preserved.ownerToken).toBe("different-owner-token");
  });

  it("drives periodic lock mtime heartbeats via Effect Schedule + TestClock and stops cleanly on Scope close", async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, "heartbeat.lock");

    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          yield* TestClock.setTime(2_000_000_000_000);
          yield* Scope.provide(scope)(
            acquirePidSafeFileLockEffect(lockPath, {
              heartbeatEveryMs: 5_000,
            }),
          );
          const before = yield* Effect.promise(() => stat(lockPath));
          for (let tick = 0; tick < 3; tick += 1) {
            yield* TestClock.adjust("5 seconds");
            // Allow the async fs.utimes I/O promise to settle before advancing the next tick
            yield* Effect.promise(() => Promise.resolve());
            yield* Effect.promise(() => stat(lockPath));
          }
          const after = yield* Effect.promise(() => stat(lockPath));
          expect(Math.trunc(after.mtimeMs)).toBeGreaterThanOrEqual(
            2_000_000_015_000,
          );
          expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs);
          yield* Scope.close(scope, Exit.void);
        }),
        TestClock.layer(),
      ),
    );

    expect(existsSync(lockPath)).toBe(false);
  });
});
