import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  composeLocalToolHost,
  isErrnoCode,
  resolveTurns,
  type RunBackend,
  type SessionBinding,
  type TokenUsage,
  type TurnExecution,
} from "@mas-chat/protocol";
import type { AppConfig } from "@mas-chat/config";
import { writeTextAtomically, type MemoryStore } from "@mas-chat/memory";
import {
  acquirePidSafeFileLock,
  PidSafeFileLockError,
  type PidSafeFileLockHandle,
  type RunJournalStore,
  type StateStore,
} from "@mas-chat/storage";
import {
  buildDreamBriefPacket,
  createDreamMaintenanceToolPack,
  DREAM_SYSTEM_INSTRUCTIONS,
  harvestBoardArchives,
  harvestEpochTurnsSinceCursor,
  type DreamCursorState,
} from "./dream-harvest.js";
import { DaemonKernelError } from "./errors.js";
import { estimateUsageCostUsd, type ModelRateCard } from "./pricing.js";
import type { KernelEventBus } from "./trigger-bus.js";

export interface DreamRunOutcome {
  readonly consumedFrictionCount: number;
  readonly dreamId: string;
  readonly modifiedFiles: readonly string[];
  readonly removedInboxNotes: readonly string[];
  readonly snapshotId: string;
  readonly usage?: TokenUsage;
}

export interface DreamRunnerDependencies {
  readonly config: AppConfig;
  readonly customRates?: Readonly<Record<string, ModelRateCard>>;
  readonly dataDirectory: string;
  readonly eventBus: KernelEventBus;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly now?: () => Date;
  readonly resolveBackend?: (binding: SessionBinding) => RunBackend;
  readonly stateStore: StateStore;
}

interface ActiveDreamSession {
  execution?: TurnExecution;
  readonly settled: Promise<void>;
}

const MAX_PROMPTED_FRICTION_EVENTS = 200;

/**
 * Manual `Dream` Consolidation Engine (`docs/agent-memory-design.md` §5):
 * - Acquires suspend-safe `memory/.dream/dream.lock` via `acquirePidSafeFileLock` (`P0-3a`);
 * - Consumes ONLY the exact `eventIds` included in the Dream briefing (`P0-3b`);
 * - Slices `board/archive/*.md` by UTF-8 `Buffer` byte offset (`P0-3c`) and skips unchanged epochs (`P1-10`);
 * - Restricts `remove_inbox_note` to `snapshot.inboxFiles`, rolls back once on failure (`P0-3d`),
 *   and drains cleanly on `close()`.
 */
export class DreamRunner {
  readonly #deps: DreamRunnerDependencies;
  #activeSession: ActiveDreamSession | undefined;
  #closed = false;

  constructor(deps: DreamRunnerDependencies) {
    this.#deps = deps;
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  async runDream(options?: {
    binding?: SessionBinding;
    force?: boolean;
  }): Promise<DreamRunOutcome> {
    if (this.#closed) {
      throw new DaemonKernelError(
        "dream_disabled",
        "DreamRunner is shutting down",
      );
    }
    if (this.#deps.config.daemon.autoDream === "off" && !options?.force) {
      throw new DaemonKernelError(
        "dream_disabled",
        "Dream consolidation is disabled via MAS_CHAT_AUTO_DREAM=off",
      );
    }

    const binding = options?.binding ?? this.#resolveDefaultDreamBinding();
    // Verify backend credentials upfront when a backend resolver is configured
    const backend = this.#deps.resolveBackend
      ? this.#deps.resolveBackend(binding)
      : undefined;

    await this.#deps.memoryStore.initialize();
    const dreamDir = path.join(this.#deps.memoryStore.memoryRoot, ".dream");
    await mkdir(dreamDir, { recursive: true });
    const lockPath = path.join(dreamDir, "dream.lock");

    let lockHandle: PidSafeFileLockHandle;
    try {
      lockHandle = await acquirePidSafeFileLock(lockPath, {
        now: () => this.#now(),
      });
    } catch (error) {
      if (error instanceof PidSafeFileLockError) {
        throw new DaemonKernelError(
          "dream_locked",
          "Another Dream consolidation run is already holding memory/.dream/dream.lock",
          error.holderPid !== undefined
            ? { holderPid: error.holderPid }
            : undefined,
        );
      }
      throw error;
    }

    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const session: ActiveDreamSession = { settled };
    this.#activeSession = session;

    const dreamId = `dream-${randomUUID().slice(0, 8)}`;
    const now = this.#now();
    const todayIso = now.toISOString().slice(0, 10);

    try {
      const statePath = path.join(dreamDir, "state.json");
      let priorCursor: DreamCursorState = {
        lastDreamAt: "1970-01-01T00:00:00.000Z",
        lastDreamId: "none",
        auditedEpochTurns: {},
        auditedEpochWatermarks: {},
        auditedArchiveFiles: {},
      };
      try {
        priorCursor = JSON.parse(
          await readFile(statePath, "utf8"),
        ) as DreamCursorState;
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }

      const {
        dehydratedTurnsByRef,
        nextAuditedEpochTurns,
        nextAuditedEpochWatermarks,
        turnDigestLines,
      } = await harvestEpochTurnsSinceCursor({
        stateStore: this.#deps.stateStore,
        journalStore: this.#deps.journalStore,
        priorCursor,
      });

      const archiveRoot = path.join(
        this.#deps.dataDirectory,
        "board",
        "archive",
      );
      const nextAuditedArchiveFiles: Record<string, number> = {
        ...(priorCursor.auditedArchiveFiles ?? {}),
      };
      const archivedBoardLines = await harvestBoardArchives(
        archiveRoot,
        priorCursor.auditedArchiveFiles ?? {},
        nextAuditedArchiveFiles,
      );

      // Snapshot backup BEFORE reading inbox overview so `allowedInboxFiles` matches the backup
      const snapshotMeta = await this.#deps.memoryStore.createSnapshot(dreamId);
      const { snapshotId } = snapshotMeta;
      const allowedInboxFiles = new Set<string>(snapshotMeta.inboxFiles);

      const memIndex = await this.#deps.memoryStore.inspectIndex();
      const rawUnconsumed =
        this.#deps.stateStore.listUnconsumedFrictionEvents(1_000);
      const promptedNonRecall = rawUnconsumed
        .filter((ev) => ev.kind !== "recall_hit")
        .slice(0, MAX_PROMPTED_FRICTION_EVENTS);
      const aggregatedRecallHits = rawUnconsumed.filter(
        (ev) => ev.kind === "recall_hit",
      );
      const consumedEventIds = [
        ...promptedNonRecall.map((ev) => ev.eventId),
        ...aggregatedRecallHits.map((ev) => ev.eventId),
      ];
      const recallHitCounts = this.#deps.stateStore.getRecallHitCounts();

      const tracker = {
        modifiedFiles: new Set<string>(),
        removedNotes: new Set<string>(),
      };

      let dreamUsage: TokenUsage | undefined;

      if (backend) {
        const scratchRunDir = path.join(dreamDir, "runs", dreamId);
        const unregisterRun = this.#deps.journalStore.registerEphemeralRun(
          dreamId,
          scratchRunDir,
        );
        try {
          if (this.#closed) {
            throw new Error("Dream aborted due to daemon shutdown");
          }
          await this.#deps.journalStore.createRunJournal(dreamId, binding, {
            directory: scratchRunDir,
            now,
          });
          const snapshot = await this.#deps.journalStore.inspectRun(dreamId);
          const pack = createDreamMaintenanceToolPack({
            memoryStore: this.#deps.memoryStore,
            archiveRoot,
            dehydratedTurnsByRef,
            allowedInboxFiles,
            tracker,
          });
          const toolHost = composeLocalToolHost([pack], {
            actor: "dream",
            actorId: dreamId,
            allowedCapabilities: ["personal_memory"],
          });

          const promptPacket = buildDreamBriefPacket({
            todayIso,
            turnDigestLines,
            archivedBoardLines,
            memIndex,
            unconsumedFriction: promptedNonRecall,
            recallHitCounts,
          });

          const execution = backend.start(backend.promptInput(promptPacket), {
            session: snapshot,
            developerPrompt: DREAM_SYSTEM_INSTRUCTIONS,
            sessionFollowingInstruction: null,
            foldTriggerChars: this.#deps.config.foldTriggerChars,
            maxToolRounds: this.#deps.config.daemon.workerMaxToolRounds,
            toolHost,
            toolContext: {
              actor: "dream",
              actorId: dreamId,
            },
          });
          session.execution = execution;

          let terminalStatus = "completed";
          for await (const ev of execution.events) {
            if (ev.kind === "terminal") {
              terminalStatus = ev.status;
            }
          }
          if (terminalStatus === "failed" || terminalStatus === "cancelled") {
            throw new Error(
              `Dream backend terminated with status '${terminalStatus}'`,
            );
          }

          const dreamRecords =
            await this.#deps.journalStore.readJournal(dreamId);
          const resolvedDream = resolveTurns(dreamRecords);
          dreamUsage = resolvedDream.at(-1)?.usage?.totals;
        } catch (error) {
          await this.#deps.memoryStore.restoreSnapshot(snapshotId);
          throw error;
        } finally {
          unregisterRun();
          await rm(scratchRunDir, { recursive: true, force: true });
        }
      }

      // Mark ONLY the exact `consumedEventIds` included in this Dream run (`P0-3b`)!
      const consumedFrictionCount =
        this.#deps.stateStore.markFrictionEventsConsumed(
          dreamId,
          consumedEventIds,
        );

      const nextCursor: DreamCursorState = {
        lastDreamAt: now.toISOString(),
        lastDreamId: dreamId,
        auditedEpochTurns: nextAuditedEpochTurns,
        auditedEpochWatermarks: nextAuditedEpochWatermarks,
        auditedArchiveFiles: nextAuditedArchiveFiles,
      };
      await writeTextAtomically(
        statePath,
        `${JSON.stringify(nextCursor, null, 2)}\n`,
      );

      const ledgerPath = path.join(dreamDir, "ledger.jsonl");
      const ledgerEntry = {
        dreamId,
        at: now.toISOString(),
        snapshotId,
        provider: binding.provider,
        model: binding.model,
        modifiedFiles: [...tracker.modifiedFiles],
        removedInboxNotes: [...tracker.removedNotes],
        consumedFrictionCount,
        ...(dreamUsage ? { usage: dreamUsage } : {}),
      };
      const ledgerHandle = await open(ledgerPath, "a", 0o600);
      try {
        await ledgerHandle.writeFile(
          `${JSON.stringify(ledgerEntry)}\n`,
          "utf8",
        );
        await ledgerHandle.sync();
      } finally {
        await ledgerHandle.close();
      }

      if (dreamUsage) {
        this.#deps.stateStore.recordUsage({
          role: "dream",
          ownerId: dreamId,
          provider: binding.provider,
          model: binding.model,
          usage: dreamUsage,
          estimatedCostUsd: estimateUsageCostUsd(
            binding.provider,
            binding.model,
            dreamUsage,
            this.#deps.customRates,
          ),
          createdAt: now.toISOString(),
        });
      }

      const outcome: DreamRunOutcome = {
        dreamId,
        snapshotId,
        modifiedFiles: [...tracker.modifiedFiles],
        removedInboxNotes: [...tracker.removedNotes],
        consumedFrictionCount,
        ...(dreamUsage ? { usage: dreamUsage } : {}),
      };

      this.#deps.eventBus.publish({
        kind: "dream_completed",
        payload: {
          dreamId,
          snapshotId,
          modifiedCount: outcome.modifiedFiles.length,
          removedInboxCount: outcome.removedInboxNotes.length,
          consumedFrictionCount: outcome.consumedFrictionCount,
        },
      });

      return outcome;
    } finally {
      if (this.#activeSession === session) {
        this.#activeSession = undefined;
      }
      await lockHandle.release().catch(() => undefined);
      resolveSettled();
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const active = this.#activeSession;
    if (!active) return;
    if (active.execution) {
      await active.execution
        .interrupt({ kind: "abort_turn", reason: "daemon_shutdown" })
        .catch(() => undefined);
    }
    await Promise.allSettled([active.settled]);
  }

  #resolveDefaultDreamBinding(): SessionBinding {
    const selected = this.#deps.config.selectedBackend ?? "openai";
    const profile = this.#deps.config.providers[selected];
    return {
      provider: profile.provider,
      api: profile.api,
      model: profile.model,
    } as SessionBinding;
  }
}
