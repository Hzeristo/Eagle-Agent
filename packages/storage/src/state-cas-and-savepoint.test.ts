import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isCodedDomainError, JOURNAL_SCHEMA_VERSION } from "@mas-chat/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquirePidSafeFileLock,
  DELIVERABLE_DISPOSITIONS,
  EPOCH_STATUSES,
  inspectDataDirectoryVersion,
  InvalidSessionIdError,
  JournalCorruptionError,
  migrateV3ToV4,
  PidSafeFileLockError,
  RunJournalStore,
  SESSION_STATE_ERROR_CODES,
  SessionStateError,
  SIGNAL_STATUSES,
  StateStore,
  WORKER_JOB_STATUSES,
} from "./index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-v4-cas-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  StateStore.closeAll();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Slice 4.5 Storage: CodedDomainError, exhaustive tuples, SAVEPOINT, CAS transitions, and atomic v3->v4 migration", () => {
  it("classifies all storage domain errors via CodedDomainError and exports exhaustive status tuples", () => {
    const invalidId = new InvalidSessionIdError("../bad");
    expect(isCodedDomainError(invalidId)).toBe(true);
    expect(invalidId.code).toBe("invalid_session_id");
    expect(invalidId.domainCategory).toBe("bad_request");

    const corrupt = new JournalCorruptionError(3, new SyntaxError("bad json"));
    expect(isCodedDomainError(corrupt)).toBe(true);
    expect(corrupt.code).toBe("journal_corrupt");
    expect(corrupt.domainCategory).toBe("unprocessable");

    const expectedCategories = {
      not_found: "not_found",
      conflict: "conflict",
      corrupt_state: "unprocessable",
      migration_required: "conflict",
      turn_ownership_lost: "conflict",
      invalid_input: "bad_request",
    } as const;
    for (const code of SESSION_STATE_ERROR_CODES) {
      const err = new SessionStateError(`err:${code}`, code);
      expect(isCodedDomainError(err)).toBe(true);
      expect(err.code).toBe(code);
      expect(err.domainCategory).toBe(expectedCategories[code]);
    }

    expect(WORKER_JOB_STATUSES).toContain("incomplete");
    expect(SIGNAL_STATUSES).toEqual(["pending", "staged", "consumed"]);
    expect(EPOCH_STATUSES).toEqual(["active", "rolled_over", "archived"]);
    expect(DELIVERABLE_DISPOSITIONS).toEqual([
      "pending",
      "adopted",
      "archived",
      "dismissed",
    ]);
  });

  it("supports reentrant nested SAVEPOINT transactions with isolated inner rollback (P1-9)", async () => {
    const root = await makeTempDir();
    const store = new StateStore(root);
    await store.initialize();

    const binding = {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    } as const;

    store.runInTransaction(() => {
      store.upsertBot({
        botId: "astra",
        displayName: "Astra",
        binding,
        maxToolRounds: 6,
      });

      // Nested savepoint depth=1 that fails and is caught: rolls back ONLY sp_1!
      expect(() =>
        store.runInTransaction(() => {
          store.upsertBot({
            botId: "rolled-back-bot",
            displayName: "Rolled Back",
            binding,
            maxToolRounds: 6,
          });
          // Depth=2 savepoint inside depth=1
          store.runInTransaction(() => {
            store.createEpoch({
              epochId: "ep-rolled-back",
              botId: "rolled-back-bot",
              binding,
              initialBoardRev: 0,
            });
          });
          throw new Error("abort inner savepoint");
        }),
      ).toThrow("abort inner savepoint");

      // Outer transaction remains healthy and commits ep-committed!
      store.createEpoch({
        epochId: "ep-committed",
        botId: "astra",
        binding,
        initialBoardRev: 0,
      });
    });

    expect(store.getBot("astra")?.activeEpochId).toBe("ep-committed");
    expect(store.getBot("rolled-back-bot")).toBeUndefined();
    expect(store.getEpoch("ep-rolled-back")).toBeUndefined();

    // Uncaught outer failure rolls back everything
    expect(() =>
      store.runInTransaction(() => {
        store.upsertBot({
          botId: "outer-abort",
          displayName: "Outer Abort",
          binding,
          maxToolRounds: 6,
        });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.getBot("outer-abort")).toBeUndefined();
  });

  it("enforces explicit CAS job/epoch/board/friction transitions and bounded listJobs", async () => {
    const root = await makeTempDir();
    const store = new StateStore(root);
    await store.initialize();

    const binding = {
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-carbon",
    } as const;

    store.upsertBot({
      botId: "carbon",
      displayName: "Carbon",
      binding,
      maxToolRounds: 6,
    });
    store.createEpoch({
      epochId: "ep-1",
      botId: "carbon",
      binding,
      initialBoardRev: 0,
    });

    // CAS archiveActiveEpoch
    const archivedEpoch = store.archiveActiveEpoch("ep-1", {
      summary: "Completed volume 1 check",
    });
    expect(archivedEpoch.status).toBe("archived");
    expect(archivedEpoch.summary).toBe("Completed volume 1 check");
    expect(() => store.archiveActiveEpoch("ep-1")).toThrow(SessionStateError);
    try {
      store.archiveActiveEpoch("ep-1");
    } catch (err) {
      expect((err as SessionStateError).code).toBe("conflict");
    }

    // CAS writeBoardRevisionState with expectedPriorRevision
    store.writeBoardRevisionState(
      {
        currentRevision: 1,
        history: [
          {
            revision: 1,
            content: "# Working Board\n",
            updatedAt: "2026-11-28T00:00:00.000Z",
          },
        ],
      },
      0,
    );
    expect(() =>
      store.writeBoardRevisionState(
        {
          currentRevision: 2,
          history: [],
        },
        0,
      ),
    ).toThrow(/Board revision conflict/);

    // Job CAS lifecycle + concurrent cancel guard on settleRunningJob
    store.createJob({
      jobId: "job-1",
      ownerBotId: "carbon",
      binding,
      brief: { objective: "Verify ch 3", refs: [] },
      seenBoardRev: 1,
      createdAt: "2026-11-28T01:00:00.000Z",
    });

    // Runtime guard rejects passing status to updateJob
    expect(() =>
      store.updateJob("job-1", { status: "running" } as never),
    ).toThrow(SessionStateError);

    // Disposition rejected while queued
    expect(() =>
      store.recordTerminalJobDisposition("job-1", "adopted"),
    ).toThrow(SessionStateError);

    const running = store.transitionJobQueuedToRunning("job-1", {
      activeTurnId: "t-job-1",
    });
    expect(running.status).toBe("running");
    expect(running.activeTurnId).toBe("t-job-1");
    expect(() => store.transitionJobQueuedToRunning("job-1")).toThrow(
      SessionStateError,
    );

    // Non-status progress metadata update succeeds
    const progressed = store.updateJob("job-1", {
      turnCount: 2,
      deliverableRef: "job:job-1",
      blockerQuestion: "Need appendix",
    });
    expect(progressed.turnCount).toBe(2);
    expect(progressed.deliverableRef).toBe("job:job-1");
    expect(progressed.blockerQuestion).toBe("Need appendix");

    // Settle running -> incomplete
    const settled = store.settleRunningJob("job-1", {
      status: "incomplete",
      deliverableSummary: "Partial table verified",
      deliverableSpilledChars: 420,
    });
    expect(settled?.status).toBe("incomplete");
    expect(settled?.activeTurnId).toBeUndefined();

    //Terminal disposition idempotency (`changed` flag)
    const firstDisp = store.recordTerminalJobDisposition("job-1", "adopted");
    expect(firstDisp.changed).toBe(true);
    expect(firstDisp.job.disposition).toBe("adopted");

    const repeatDisp = store.recordTerminalJobDisposition("job-1", "adopted");
    expect(repeatDisp.changed).toBe(false);

    // Concurrent cancel vs catch-block settleRunningJob(status='failed') race protection!
    store.createJob({
      jobId: "job-2",
      ownerBotId: "carbon",
      binding,
      brief: { objective: "Cancel race test", refs: [] },
      seenBoardRev: 1,
      createdAt: "2026-11-28T01:05:00.000Z",
    });
    store.addSubscriptions("job", "job-2", ["job:job-2", "board#focus"]);
    store.transitionJobQueuedToRunning("job-2");
    const cancelOut = store.cancelActiveJob("job-2", {
      error: { reason: "user_cancelled" },
    });
    expect(cancelOut.priorStatus).toBe("running");
    expect(cancelOut.job.status).toBe("cancelled");

    // Late catch block calling settleRunningJob("job-2", { status: "failed" }) MUST return undefined and preserve "cancelled"!
    expect(
      store.settleRunningJob("job-2", {
        status: "failed",
        error: { message: "aborted stream" },
      }),
    ).toBeUndefined();
    expect(store.getJob("job-2")?.status).toBe("cancelled");

    // Cancelled job cannot record deliverable disposition
    expect(() =>
      store.recordTerminalJobDisposition("job-2", "dismissed"),
    ).toThrow(SessionStateError);

    // Orphaned job subscriptions sweep removes settled job-2 subscriptions while keeping bot subscriptions
    store.addSubscriptions("bot", "carbon", ["board#focus"]);
    expect(store.sweepOrphanedJobSubscriptions()).toBe(2);
    expect(
      store.listSubscribersForScope("board#focus").map((s) => s.subscriberId),
    ).toEqual(["carbon"]);
    expect(store.removeSubscriptionsForSubscriber("bot", "carbon")).toBe(1);

    // Mandatory bounded listJobs validation
    expect(() => store.listJobs({ limit: 0 })).toThrow(SessionStateError);
    expect(() => store.listJobs({ limit: 501 })).toThrow(SessionStateError);
    expect(() =>
      store.listJobs({
        limit: 10,
        status: "queued",
        statuses: ["queued"],
      }),
    ).toThrow(SessionStateError);
    expect(
      store.listJobs({
        limit: 10,
        statuses: ["incomplete", "cancelled"],
      }),
    ).toHaveLength(2);

    // CAS markFrictionEventsConsumed only consumes once
    const f1 = store.recordFrictionEvent({
      kind: "step_preempted",
      actorId: "carbon",
      detail: { step: 1 },
    });
    const f2 = store.recordFrictionEvent({
      kind: "turn_coalesced",
      actorId: "carbon",
      detail: { merged: true },
    });
    expect(
      store.markFrictionEventsConsumed("dream-1", [f1.eventId, f2.eventId]),
    ).toBe(2);
    expect(
      store.markFrictionEventsConsumed("dream-2", [f1.eventId, f2.eventId]),
    ).toBe(0);

    // O(1) findEpochIdForTurn across both completed and cancelled turns
    store.createEpoch({
      epochId: "ep-2",
      botId: "carbon",
      binding,
      initialBoardRev: 1,
    });
    const journalStore = new RunJournalStore({ stateStore: store });
    await journalStore.createRunJournal("ep-2", binding);
    await journalStore.beginTurn("ep-2", "turn-cancelled-1", [], {
      model: "gemini-4-carbon",
      stream: true,
      store: true,
      background: true,
      tools: [],
    });
    await journalStore.stopTurn("ep-2", "turn-cancelled-1");
    expect(store.findEpochIdForTurn("carbon", "turn-cancelled-1")).toBe("ep-2");
    expect(store.findEpochIdForTurn("carbon", "missing-turn")).toBeUndefined();
  });

  it("keeps directory at Schema v3 if migrateV3ToV4 fails before final format.json commit, enforces daemon.lock mutual exclusion, and succeeds cleanly on retry", async () => {
    const root = await makeTempDir();
    await writeFile(
      path.join(root, "format.json"),
      JSON.stringify({ schemaVersion: 3 }),
      "utf8",
    );
    const sessionDir = path.join(root, "sessions", "s-retry-1");
    await mkdir(sessionDir, { recursive: true });
    const nowIso = "2026-11-27T00:00:00.000Z";
    const lines = [
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: "s-retry-1",
        at: nowIso,
        binding: {
          provider: "openai",
          api: "responses",
          model: "gpt-6-astra",
        },
      }),
      JSON.stringify({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-retry-1",
        turnId: "t-1",
        startedAt: nowIso,
        at: nowIso,
        lineage: { parentTurnId: null },
        configuration: {
          model: "gpt-6-astra",
          stream: true,
          store: false,
          background: true,
          tools: [],
        },
        inputItems: [{ role: "user", content: "Atomic migration check" }],
        status: "completed",
        outputItems: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Verified" }],
          },
        ],
      }),
    ];
    await writeFile(
      path.join(sessionDir, "turns.jsonl"),
      `${lines.join("\n")}\n`,
      "utf8",
    );

    // Concurrent daemon.lock holder MUST block migrateV3ToV4 with PidSafeFileLockError (409 Conflict)!
    const externalLock = await acquirePidSafeFileLock(
      path.join(root, "daemon.lock"),
    );
    await expect(migrateV3ToV4(root)).rejects.toThrow(PidSafeFileLockError);
    await externalLock.release();

    // Simulate crash AFTER DB writes but BEFORE format.json switch
    await expect(
      migrateV3ToV4(root, {
        onBeforeFormatSwitch: () => {
          throw new Error("simulated crash before format.json flip");
        },
      }),
    ).rejects.toThrow("simulated crash before format.json flip");

    // Directory MUST still inspect as v3 so retry is not blocked!
    expect(await inspectDataDirectoryVersion(root)).toBe(3);

    // Retry succeeds losslessly
    const retried = await migrateV3ToV4(root);
    expect(retried).toEqual({
      alreadyV4: false,
      createdBotIds: ["astra"],
      migratedEpochs: 1,
      migratedTurns: 1,
    });
    expect(await inspectDataDirectoryVersion(root)).toBe(4);

    const stateStore = new StateStore(root);
    await stateStore.initialize();
    expect(stateStore.findEpochIdForTurn("astra", "t-1")).toBe("s-retry-1");
  });
});
