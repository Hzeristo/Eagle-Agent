import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import {
  isErrnoCode,
  tryPromiseEffect,
  trySyncEffect,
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
import { makeKernelRuntime, type KernelRuntime } from "./effect-kernel.js";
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

function hasInflightOnDiskEffect(
  directory: string,
): Effect.Effect<boolean, unknown> {
  return tryPromiseEffect(() => stat(path.join(directory, "inflight.json"))).pipe(
    Effect.map((info) => info.isFile()),
    Effect.catchIf(
      (err) => isErrnoCode(err, "ENOENT"),
      () => Effect.succeed(false),
    ),
  );
}

/**
 * Zero-LLM-token deterministic control loop (`docs/daemon-architecture-design.md` §3.4.4).
 */
export class KernelWatchdog {
  readonly #stateStore: StateStore;
  readonly #journalStore: RunJournalStore;
  readonly #runtime: KernelRuntime;
  readonly #now: () => Date;
  readonly #loopStates = new Map<string, LoopState>();

  constructor(
    stateStore: StateStore,
    journalStore: RunJournalStore,
    options?: { now?: () => Date; runtime?: KernelRuntime },
  ) {
    this.#stateStore = stateStore;
    this.#journalStore = journalStore;
    this.#now = options?.now ?? (() => new Date());
    this.#runtime = options?.runtime ?? makeKernelRuntime();
  }

  reconcileOrphansEffect(
    options: ReconcileOrphansOptions,
  ): Effect.Effect<OrphanReconciliationSummary, unknown> {
    const strategy = options.strategy ?? "cancel_all";
    const reattachedRuns: string[] = [];
    const cancelledBackgroundRuns: string[] = [];
    const failedUnrecoverableRuns: string[] = [];

    const reconcileTarget = (target: {
      readonly binding: SessionBinding;
      readonly canReattach: boolean;
      readonly directory: string;
      readonly failMessage: string;
      readonly hasActiveMarker: boolean;
      readonly onCancelled: () => void;
      readonly onFailed: () => void;
      readonly onMissingInflight: () => void;
      readonly reattach?: (snapshot: StoredSessionSnapshot) => Promise<void>;
      readonly runId: string;
    }): Effect.Effect<void, unknown> =>
      Effect.gen({ self: this }, function* () {
        const isCandidate =
          target.hasActiveMarker ||
          (yield* hasInflightOnDiskEffect(target.directory));
        if (!isCandidate) return;

        const snapOpt = yield* tryPromiseEffect(() =>
          this.#journalStore.inspectRun(target.runId),
        ).pipe(Effect.option);
        const snapshot =
          snapOpt._tag === "Some" ? snapOpt.value : undefined;

        if (!snapshot?.inflight) {
          target.onMissingInflight();
          return;
        }

        const isAttachableBg =
          snapshot.inflight.responseId !== undefined &&
          snapshot.inflight.configuration.background === true;

        const backendOpt = isAttachableBg
          ? yield* trySyncEffect(() =>
              options.resolveBackend(target.binding),
            ).pipe(Effect.option)
          : { _tag: "None" as const };
        const backend =
          backendOpt._tag === "Some" ? backendOpt.value : undefined;

        if (
          target.canReattach &&
          isAttachableBg &&
          strategy === "attach_or_cancel" &&
          target.reattach &&
          backend?.attach
        ) {
          const reattached = yield* tryPromiseEffect(() =>
            target.reattach!(snapshot),
          ).pipe(Effect.option);
          if (reattached._tag === "Some") {
            reattachedRuns.push(target.runId);
            return;
          }
        }

        if (isAttachableBg && backend?.cancelOrphaned) {
          const cancelled = yield* tryPromiseEffect(() =>
            backend.cancelOrphaned!(snapshot),
          ).pipe(Effect.option);
          if (cancelled._tag === "Some") {
            target.onCancelled();
            cancelledBackgroundRuns.push(target.runId);
            return;
          }
        }

        yield* tryPromiseEffect(() =>
          this.#journalStore.failTurnIfActive(
            target.runId,
            snapshot.inflight!.turnId,
            {
              code: "orphan_reconciled",
              message: target.failMessage,
            },
          ),
        );
        target.onFailed();
        failedUnrecoverableRuns.push(target.runId);
      });

    return Effect.gen({ self: this }, function* () {
      for (const epoch of this.#stateStore.listEpochs()) {
        if (options.isBotRunning(epoch.botId)) continue;
        yield* reconcileTarget({
          runId: epoch.epochId,
          binding: epoch.binding,
          directory: this.#journalStore.epochDirectory(
            epoch.botId,
            epoch.epochId,
          ),
          hasActiveMarker: epoch.activeTurnId !== undefined,
          canReattach: epoch.status === "active",
          failMessage: "Orphaned turn reconciled on daemon startup",
          ...(options.reattachEpoch
            ? {
                reattach: (snap) =>
                  options.reattachEpoch!(epoch.botId, epoch.epochId, snap),
              }
            : {}),
          onMissingInflight: () => {
            if (epoch.activeTurnId !== undefined) {
              this.#stateStore.updateEpoch(epoch.epochId, {
                activeTurnId: null,
              });
            }
            this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
          },
          onCancelled: () => {
            this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
          },
          onFailed: () => {
            this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
          },
        });
      }

      for (const job of this.#stateStore.listAllJobsForExport()) {
        if (options.isJobRunning(job.jobId)) continue;
        yield* reconcileTarget({
          runId: job.jobId,
          binding: job.binding,
          directory: this.#journalStore.jobDirectory(job.jobId),
          hasActiveMarker:
            job.status === "running" || job.activeTurnId !== undefined,
          canReattach: job.status === "running" || job.status === "queued",
          failMessage: "Orphaned worker job reconciled on daemon startup",
          ...(options.reattachJob
            ? { reattach: (snap) => options.reattachJob!(job.jobId, snap) }
            : {}),
          onMissingInflight: () => {
            this.#settleOrphanedJobFailed(
              job,
              "Orphaned worker job had no inflight checkpoint",
            );
            failedUnrecoverableRuns.push(job.jobId);
          },
          onCancelled: () => {
            this.#settleOrphanedJobCancelled(job);
          },
          onFailed: () => {
            this.#settleOrphanedJobFailed(
              job,
              "Orphaned worker job reconciled on daemon startup",
            );
          },
        });
      }

      if (this.#stateStore.isOpen) {
        this.#stateStore.sweepOrphanedJobSubscriptions();
      }

      return {
        reattachedRuns,
        cancelledBackgroundRuns,
        failedUnrecoverableRuns,
      };
    });
  }

  reconcileOrphans(
    options: ReconcileOrphansOptions,
  ): Promise<OrphanReconciliationSummary> {
    return this.#runtime.runPromise(this.reconcileOrphansEffect(options));
  }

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
      execution?.steer(
        steerTextItems(
          `Watchdog loop guard: tool '${attempt.toolName}' was called 3 consecutive times with identical parameters. Do not repeat this call; synthesize from existing evidence or report [BLOCKED: <reason>].`,
          provider,
        ),
      );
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
