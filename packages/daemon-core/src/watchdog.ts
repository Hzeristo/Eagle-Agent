import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  isErrnoCode,
  type BackendProvider,
  type RunBackend,
  type SessionBinding,
  type StoredSessionSnapshot,
  type ToolInvocationAttempt,
  type ToolInvocationHook,
  type ToolInvocationHookResult,
  type TurnExecution,
} from "@mas-chat/protocol";
import type {
  RunJournalStore,
  StateStore,
  WorkerJobRecord,
} from "@mas-chat/storage";
import { steerTextItems } from "./live-state.js";

export interface OrphanReconciliationSummary {
  readonly cancelledBackgroundRuns: readonly string[];
  readonly failedUnrecoverableRuns: readonly string[];
  readonly reattachedRuns: readonly string[];
}

export interface ReconcileOrphansOptions {
  readonly isBotRunning: (botId: string) => boolean;
  readonly isJobRunning: (jobId: string) => boolean;
  readonly reattachEpoch?: (
    botId: string,
    epochId: string,
    snapshot: StoredSessionSnapshot,
  ) => Promise<void>;
  readonly reattachJob?: (
    jobId: string,
    snapshot: StoredSessionSnapshot,
  ) => Promise<void>;
  readonly resolveBackend: (binding: SessionBinding) => RunBackend;
  readonly strategy?: "attach_or_cancel" | "cancel_all";
}

interface LoopState {
  lastFingerprint: string;
  readonly seenCallIds: Set<string>;
  streak: number;
  warned: boolean;
}

function hashToolFingerprint(toolName: string, canonicalArgs: string): string {
  return createHash("sha256")
    .update(toolName, "utf8")
    .update("\0", "utf8")
    .update(canonicalArgs, "utf8")
    .digest("hex");
}

async function hasInflightOnDisk(directory: string): Promise<boolean> {
  try {
    const info = await stat(path.join(directory, "inflight.json"));
    return info.isFile();
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * Zero-LLM-token deterministic control loop (`docs/daemon-architecture-design.md` §3.4.4):
 * 1. Cold-start & wake-from-sleep orphan turn reconciliation (`attach`, `cancelOrphaned`,
 *    leftover `inflight.json` cleanup even when `activeTurnId === null`, and orphaned subscription sweep);
 * 2. Provider-independent `ToolHub` pre-execution canonical fingerprint loop breaker (`P0-1`).
 */
export class KernelWatchdog {
  readonly #stateStore: StateStore;
  readonly #journalStore: RunJournalStore;
  readonly #now: () => Date;
  readonly #loopStates = new Map<string, LoopState>();

  constructor(
    stateStore: StateStore,
    journalStore: RunJournalStore,
    options?: { now?: () => Date },
  ) {
    this.#stateStore = stateStore;
    this.#journalStore = journalStore;
    this.#now = options?.now ?? (() => new Date());
  }

  async reconcileOrphans(
    options: ReconcileOrphansOptions,
  ): Promise<OrphanReconciliationSummary> {
    const strategy = options.strategy ?? "cancel_all";
    const reattachedRuns: string[] = [];
    const cancelledBackgroundRuns: string[] = [];
    const failedUnrecoverableRuns: string[] = [];

    // 1. Reconcile orphaned Resident Bot epochs (including leftover inflight.json with activeTurnId == NULL)
    for (const epoch of this.#stateStore.listEpochs()) {
      if (options.isBotRunning(epoch.botId)) continue;
      const epochDir = this.#journalStore.epochDirectory(
        epoch.botId,
        epoch.epochId,
      );
      const hasInflight =
        epoch.activeTurnId !== undefined || (await hasInflightOnDisk(epochDir));
      if (!hasInflight) continue;

      let snapshot: StoredSessionSnapshot | undefined;
      try {
        snapshot = await this.#journalStore.inspectRun(epoch.epochId);
      } catch {
        snapshot = undefined;
      }

      if (!snapshot?.inflight) {
        if (epoch.activeTurnId !== undefined) {
          this.#stateStore.updateEpoch(epoch.epochId, { activeTurnId: null });
        }
        this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
        continue;
      }

      const isAttachableBg =
        snapshot.inflight.responseId !== undefined &&
        snapshot.inflight.configuration.background === true;

      let backend: RunBackend | undefined;
      if (isAttachableBg) {
        try {
          backend = options.resolveBackend(epoch.binding);
        } catch {
          backend = undefined;
        }
      }

      if (
        epoch.status === "active" &&
        isAttachableBg &&
        strategy === "attach_or_cancel" &&
        options.reattachEpoch &&
        backend?.attach
      ) {
        try {
          await options.reattachEpoch(epoch.botId, epoch.epochId, snapshot);
          reattachedRuns.push(epoch.epochId);
          continue;
        } catch {
          // Fall through to remote cancel / local fail if reattach fails.
        }
      }

      if (isAttachableBg && backend?.cancelOrphaned) {
        try {
          await backend.cancelOrphaned(snapshot);
          this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
          cancelledBackgroundRuns.push(epoch.epochId);
          continue;
        } catch {
          // Fall through to local failTurnIfActive if remote orphan cancel fails.
        }
      }

      await this.#journalStore.failTurnIfActive(
        epoch.epochId,
        snapshot.inflight.turnId,
        {
          code: "orphan_reconciled",
          message: "Orphaned turn reconciled on daemon startup",
        },
      );
      this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
      failedUnrecoverableRuns.push(epoch.epochId);
    }

    // 2. Reconcile orphaned Background Worker jobs (CAS state transitions + leftover inflight.json)
    for (const job of this.#stateStore.listAllJobsForExport()) {
      if (options.isJobRunning(job.jobId)) continue;
      const jobDir = this.#journalStore.jobDirectory(job.jobId);
      const isOrphanCandidate =
        job.status === "running" ||
        job.activeTurnId !== undefined ||
        (await hasInflightOnDisk(jobDir));
      if (!isOrphanCandidate) continue;

      let snapshot: StoredSessionSnapshot | undefined;
      try {
        snapshot = await this.#journalStore.inspectRun(job.jobId);
      } catch {
        snapshot = undefined;
      }

      if (!snapshot?.inflight) {
        this.#settleOrphanedJobFailed(
          job,
          "Orphaned worker job had no inflight checkpoint",
        );
        failedUnrecoverableRuns.push(job.jobId);
        continue;
      }

      const isAttachableBg =
        snapshot.inflight.responseId !== undefined &&
        snapshot.inflight.configuration.background === true;

      let backend: RunBackend | undefined;
      if (isAttachableBg) {
        try {
          backend = options.resolveBackend(job.binding);
        } catch {
          backend = undefined;
        }
      }

      if (
        (job.status === "running" || job.status === "queued") &&
        isAttachableBg &&
        strategy === "attach_or_cancel" &&
        options.reattachJob &&
        backend?.attach
      ) {
        try {
          await options.reattachJob(job.jobId, snapshot);
          reattachedRuns.push(job.jobId);
          continue;
        } catch {
          // Fall through to remote cancel / local fail if reattach fails.
        }
      }

      if (isAttachableBg && backend?.cancelOrphaned) {
        try {
          await backend.cancelOrphaned(snapshot);
          this.#settleOrphanedJobCancelled(job);
          cancelledBackgroundRuns.push(job.jobId);
          continue;
        } catch {
          // Fall through to local failTurnIfActive.
        }
      }

      await this.#journalStore.failTurnIfActive(
        job.jobId,
        snapshot.inflight.turnId,
        {
          code: "orphan_reconciled",
          message: "Orphaned worker job reconciled on daemon startup",
        },
      );
      this.#settleOrphanedJobFailed(
        job,
        "Orphaned worker job reconciled on daemon startup",
      );
      failedUnrecoverableRuns.push(job.jobId);
    }

    if (this.#stateStore.isOpen) {
      this.#stateStore.sweepOrphanedJobSubscriptions();
    }

    return {
      reattachedRuns,
      cancelledBackgroundRuns,
      failedUnrecoverableRuns,
    };
  }

  /**
   * Creates a provider-neutral `ToolInvocationHook` bound to a live Worker run:
   * hashes `(attempt.toolName, attempt.canonicalArgs)`, deduplicates identical `callId` retries,
   * steers a warning at `streak === 3`, and aborts the looping turn at `streak >= 4`.
   */
  createToolInvocationHook(options: {
    readonly getExecution: () => TurnExecution | undefined;
    readonly provider: BackendProvider;
    readonly runId: string;
  }): ToolInvocationHook {
    return (attempt: ToolInvocationAttempt): ToolInvocationHookResult =>
      this.recordToolInvocationAttempt(
        options.runId,
        options.provider,
        attempt,
        options.getExecution(),
      );
  }

  recordToolInvocationAttempt(
    runId: string,
    provider: BackendProvider,
    attempt: Pick<ToolInvocationAttempt, "callId" | "canonicalArgs" | "toolName">,
    execution?: TurnExecution,
  ): ToolInvocationHookResult {
    const fingerprint = hashToolFingerprint(
      attempt.toolName,
      attempt.canonicalArgs,
    );
    let state = this.#loopStates.get(runId);
    if (!state) {
      state = {
        lastFingerprint: fingerprint,
        seenCallIds: new Set<string>(),
        streak: 0,
        warned: false,
      };
      this.#loopStates.set(runId, state);
    }

    if (attempt.callId && state.seenCallIds.has(attempt.callId)) {
      return undefined;
    }
    if (attempt.callId) {
      state.seenCallIds.add(attempt.callId);
    }

    if (state.lastFingerprint !== fingerprint) {
      state.lastFingerprint = fingerprint;
      state.streak = 1;
      state.warned = false;
      return undefined;
    }

    state.streak += 1;
    if (state.streak === 3 && !state.warned) {
      state.warned = true;
      if (execution) {
        const warning = steerTextItems(
          `Watchdog loop guard: tool '${attempt.toolName}' was called 3 consecutive times with identical parameters. Do not repeat this call; synthesize from existing evidence or report [BLOCKED: <reason>].`,
          provider,
        );
        execution.steer(warning);
      }
      return undefined;
    }

    if (state.streak >= 4) {
      if (execution) {
        void execution.interrupt({
          kind: "abort_turn",
          reason: "watchdog_identical_tool_loop",
        });
      }
      return {
        blocked: true,
        code: "watchdog_identical_tool_loop",
        message: `Watchdog aborted turn after ${state.streak} consecutive identical calls to '${attempt.toolName}'`,
      };
    }

    return undefined;
  }

  clearRun(runId: string): void {
    this.#loopStates.delete(runId);
  }

  #settleOrphanedJobCancelled(job: WorkerJobRecord): void {
    const completedAt = this.#now().toISOString();
    const latest = this.#stateStore.getJob(job.jobId) ?? job;
    if (latest.status === "queued" || latest.status === "running") {
      this.#stateStore.cancelActiveJob(job.jobId, { completedAt });
    } else if (latest.activeTurnId !== undefined) {
      this.#stateStore.updateJob(job.jobId, { activeTurnId: null });
    }
  }

  #settleOrphanedJobFailed(job: WorkerJobRecord, reason: string): void {
    const completedAt = this.#now().toISOString();
    let latest = this.#stateStore.getJob(job.jobId) ?? job;
    if (latest.status === "queued") {
      latest = this.#stateStore.transitionJobQueuedToRunning(job.jobId, {
        startedAt: completedAt,
      });
    }
    if (latest.status === "running") {
      this.#stateStore.settleRunningJob(job.jobId, {
        status: "failed",
        activeTurnId: null,
        blockedReason: reason,
        error: { code: "orphan_reconciled", message: reason },
        completedAt,
      });
    } else if (latest.activeTurnId !== undefined) {
      this.#stateStore.updateJob(job.jobId, { activeTurnId: null });
    }
  }
}
