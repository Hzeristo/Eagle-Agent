import type {
  BackendProvider,
  JsonObject,
  NormalizedEvent,
  RunBackend,
  SessionBinding,
  StoredSessionSnapshot,
  TurnExecution,
} from "@mas-chat/protocol";
import type { RunJournalStore, StateStore } from "@mas-chat/storage";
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
  lastSignature: string;
  streak: number;
  warned: boolean;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Zero-LLM-token deterministic control loop (`docs/daemon-architecture-design.md` §3.4.4):
 * 1. Cold-start & wake-from-sleep orphan turn reconciliation (`attach` or `cancelOrphaned`);
 * 2. Identical tool-call streak loop detection (`streak >= 3` injects steer warning, `>= 4` aborts).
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

    // 1. Reconcile orphaned Resident Bot epochs
    for (const epoch of this.#stateStore.listEpochs()) {
      if (!epoch.activeTurnId) continue;
      if (options.isBotRunning(epoch.botId)) continue;

      const snapshot = await this.#journalStore.inspectRun(epoch.epochId);
      if (!snapshot.inflight) {
        this.#stateStore.updateEpoch(epoch.epochId, { activeTurnId: null });
        this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
        continue;
      }

      const isAttachableBg =
        snapshot.inflight.responseId !== undefined &&
        snapshot.inflight.configuration.background === true;
      const backend = options.resolveBackend(epoch.binding);

      if (
        isAttachableBg &&
        strategy === "attach_or_cancel" &&
        options.reattachEpoch &&
        backend.attach
      ) {
        await options.reattachEpoch(epoch.botId, epoch.epochId, snapshot);
        reattachedRuns.push(epoch.epochId);
        continue;
      }

      if (isAttachableBg && backend.cancelOrphaned) {
        try {
          await backend.cancelOrphaned(snapshot);
          this.#stateStore.updateBotState(epoch.botId, { status: "idle" });
          cancelledBackgroundRuns.push(epoch.epochId);
          continue;
        } catch {
          // Fall through to failTurnIfActive if remote orphan cancel cannot reach server.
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

    // 2. Reconcile orphaned Background Worker jobs
    for (const job of this.#stateStore.listJobs()) {
      const isOrphanCandidate =
        job.status === "running" || job.activeTurnId !== undefined;
      if (!isOrphanCandidate || options.isJobRunning(job.jobId)) continue;

      let snapshot: StoredSessionSnapshot | undefined;
      try {
        snapshot = await this.#journalStore.inspectRun(job.jobId);
      } catch {
        snapshot = undefined;
      }

      if (!snapshot?.inflight) {
        this.#stateStore.updateJob(job.jobId, {
          status: "failed",
          activeTurnId: null,
          completedAt: this.#now().toISOString(),
        });
        failedUnrecoverableRuns.push(job.jobId);
        continue;
      }

      const isAttachableBg =
        snapshot.inflight.responseId !== undefined &&
        snapshot.inflight.configuration.background === true;
      const backend = options.resolveBackend(job.binding);

      if (
        isAttachableBg &&
        strategy === "attach_or_cancel" &&
        options.reattachJob &&
        backend.attach
      ) {
        await options.reattachJob(job.jobId, snapshot);
        reattachedRuns.push(job.jobId);
        continue;
      }

      if (isAttachableBg && backend.cancelOrphaned) {
        try {
          await backend.cancelOrphaned(snapshot);
          this.#stateStore.updateJob(job.jobId, {
            status: "cancelled",
            activeTurnId: null,
            completedAt: this.#now().toISOString(),
          });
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
      this.#stateStore.updateJob(job.jobId, {
        status: "failed",
        activeTurnId: null,
        completedAt: this.#now().toISOString(),
      });
      failedUnrecoverableRuns.push(job.jobId);
    }

    return {
      reattachedRuns,
      cancelledBackgroundRuns,
      failedUnrecoverableRuns,
    };
  }

  /**
   * Monitors both top-level `function_call` and PTC/workbench `local.tool.subcall` events
   * (`toolType === "function_call"`) on a live Worker run and breaks identical-argument loops (`streak >= 3`).
   */
  async observeWorkerEvent(
    runId: string,
    provider: BackendProvider,
    event: NormalizedEvent,
    execution: TurnExecution,
  ): Promise<"ok" | "warned" | "aborted_loop"> {
    if (event.kind !== "tool" || event.toolType !== "function_call") {
      return "ok";
    }

    const sigObj: JsonObject = {
      name: event.name ?? "",
      descriptor: (event.descriptor ?? {}) as unknown as JsonObject,
    };
    const signature = canonicalJson(sigObj);
    const prev = this.#loopStates.get(runId);

    if (!prev || prev.lastSignature !== signature) {
      this.#loopStates.set(runId, {
        lastSignature: signature,
        streak: 1,
        warned: false,
      });
      return "ok";
    }

    prev.streak += 1;
    if (prev.streak === 3 && !prev.warned) {
      prev.warned = true;
      const warning = steerTextItems(
        `Watchdog loop guard: tool '${event.name ?? "tool"}' was called 3 consecutive times with identical parameters. Do not repeat this call; synthesize from existing evidence or report [BLOCKED: <reason>].`,
        provider,
      );
      execution.steer(warning);
      return "warned";
    }

    if (prev.streak >= 4) {
      void execution.interrupt({
        kind: "abort_turn",
        reason: "watchdog_identical_tool_loop",
      });
      return "aborted_loop";
    }

    return "ok";
  }

  clearRun(runId: string): void {
    this.#loopStates.delete(runId);
  }
}
