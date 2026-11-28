import type { StoredSessionSnapshot } from "@mas-chat/protocol";
import type { DeliverableDisposition, JobRecord } from "@mas-chat/storage";
import { DaemonKernelError } from "./errors.js";
import { steerTextItems } from "./live-state.js";
import {
  prepareAndStageWorkerJob,
  type DispatchWorkerJobInput,
  type WorkerPoolDependencies,
} from "./worker-job-prep.js";
import {
  runWorkerExecutionSlot,
  type ActiveJobSlot,
} from "./worker-job-runner.js";
import {
  createWorkerToolPack,
  workerToolDefinition,
  workerToolOperations,
} from "./worker-tool.js";

export {
  createWorkerToolPack,
  workerToolDefinition,
  workerToolOperations,
  type DispatchWorkerJobInput,
  type WorkerPoolDependencies,
};

/**
 * Single-depth (`depth = 1`), zero-persona Background Worker scheduler with:
 * 1. Global concurrency semaphore (`maxConcurrentWorkers`, default 2) + FIFO queue;
 * 2. Zero-gap `ActiveJobSlot` registration before `inspectRun` (`P0-4`) + CAS state transitions;
 * 3. `ToolHub` canonical pre-execution fingerprint loop breaker (`P0-1`), uncached token ceiling,
 *    and daily background spend circuit breaker;
 * 4. Double-blind `groupId` / `visibility: "isolated"` isolation & `Inline & Spill` deliverables.
 */
export class WorkerPoolScheduler {
  readonly #deps: WorkerPoolDependencies;
  readonly #preparingJobIds = new Set<string>();
  readonly #activeSlots = new Map<string, ActiveJobSlot>();
  readonly #completionWaiters = new Map<
    string,
    Array<(job: JobRecord) => void>
  >();
  #draining = false;
  #closed = false;

  constructor(deps: WorkerPoolDependencies) {
    this.#deps = deps;
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  isJobRunning(jobId: string): boolean {
    return this.#activeSlots.has(jobId);
  }

  resumeQueuedJobs(): void {
    if (!this.#closed) {
      this.#pumpQueue();
    }
  }

  async dispatchJob(input: DispatchWorkerJobInput): Promise<JobRecord> {
    const created = await prepareAndStageWorkerJob(
      this.#deps,
      this.#preparingJobIds,
      input,
      this.#now(),
    );
    this.#pumpQueue();
    return this.#deps.stateStore.getJob(created.jobId) ?? created;
  }

  async reattachOrphanedJob(
    jobId: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<void> {
    if (this.#closed || this.#activeSlots.has(jobId)) return;
    let job = this.#deps.stateStore.getJob(jobId);
    if (!job) {
      throw new DaemonKernelError("unknown_job", `Unknown job '${jobId}'`);
    }
    if (job.status === "queued") {
      job = this.#deps.stateStore.transitionJobQueuedToRunning(jobId, {
        startedAt: this.#now().toISOString(),
      });
    } else if (job.status !== "running") {
      return;
    }

    const { resolveSettled, slot } = this.#registerSlotSynchronously(jobId);
    void runWorkerExecutionSlot({
      deps: this.#deps,
      activeSlots: this.#activeSlots,
      job,
      slot,
      resolveSettled,
      mode: { kind: "attach", snapshot },
      isClosed: () => this.#closed,
      nowFn: () => this.#now(),
      pumpQueue: () => this.#pumpQueue(),
      settleWaiters: (j) => this.#settleJobWaiters(j),
    });
  }

  async steerJob(
    jobId: string,
    message: string,
    mode: "steer" | "preempt_step" = "steer",
  ): Promise<{ accepted: boolean; mode: string }> {
    const clean = message.trim();
    if (!clean) {
      throw new DaemonKernelError(
        "invalid_arguments",
        "Worker steer message must not be empty",
      );
    }
    const job = this.#deps.stateStore.getJob(jobId);
    if (!job) {
      throw new DaemonKernelError("unknown_job", `Unknown job '${jobId}'`);
    }
    const exec = this.#activeSlots.get(jobId)?.execution;
    if (!exec) {
      throw new DaemonKernelError(
        "job_not_active",
        `Job '${jobId}' is not currently running (status='${job.status}')`,
      );
    }

    const steerItems = steerTextItems(clean, job.binding.provider);
    if (mode === "preempt_step") {
      const liveState = exec.inspectState();
      const outcome = await exec.interrupt({
        kind: "preempt_step",
        steerItems,
      });
      if (outcome.kind === "preempted_step") {
        this.#deps.stateStore.recordFrictionEvent({
          kind: "step_preempted",
          actorId: jobId,
          targetRef: `job:${jobId}`,
          detail: {
            phase: liveState.phase,
            interactionIndex: outcome.interactionIndex,
            visibleChars: liveState.visibleChars,
            steerText: clean,
          },
        });
        return { accepted: true, mode: "preempted_step" };
      }
      return { accepted: false, mode: outcome.kind };
    }

    const receipt = exec.steer(steerItems);
    return { accepted: receipt.accepted, mode: "steer" };
  }

  async cancelJob(jobId: string): Promise<JobRecord> {
    const job = this.#deps.stateStore.getJob(jobId);
    if (!job) {
      throw new DaemonKernelError("unknown_job", `Unknown job '${jobId}'`);
    }

    const slot = this.#activeSlots.get(jobId);
    if (slot) {
      slot.abortController.abort(new Error("cancelled"));
      if (slot.execution) {
        await slot.execution.interrupt({
          kind: "abort_turn",
          reason: "cancelled",
        });
      }
      await slot.settled;
      return this.#deps.stateStore.getJob(jobId) ?? job;
    }

    if (job.status === "queued" || job.status === "running") {
      const { job: cancelled } = this.#deps.stateStore.cancelActiveJob(jobId, {
        completedAt: this.#now().toISOString(),
      });
      this.#deps.stateStore.removeSubscriptionsForSubscriber("job", jobId);
      this.#deps.eventBus.publish({
        kind: "job_lifecycle",
        jobId,
        ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
        payload: { status: "cancelled", model: job.binding.model },
      });
      this.#settleJobWaiters(cancelled);
      return cancelled;
    }

    return job;
  }

  recordDeliverableDisposition(
    jobId: string,
    disposition: Exclude<DeliverableDisposition, "pending">,
  ): JobRecord {
    if (!this.#deps.stateStore.getJob(jobId)) {
      throw new DaemonKernelError("unknown_job", `Unknown job '${jobId}'`);
    }
    const { changed, job } =
      this.#deps.stateStore.recordTerminalJobDisposition(jobId, disposition);
    if (changed) {
      this.#deps.stateStore.recordFrictionEvent({
        kind: "deliverable_disposition",
        ...(job.ownerBotId ? { actorId: job.ownerBotId } : {}),
        targetRef: `job:${jobId}`,
        detail: {
          disposition,
          deliveryPolicy: job.deliveryPolicy,
          model: job.binding.model,
        },
      });
    }
    return job;
  }

  waitForJob(jobId: string): Promise<JobRecord> {
    const current = this.#deps.stateStore.getJob(jobId);
    if (!current) {
      return Promise.reject(
        new DaemonKernelError("unknown_job", `Unknown job '${jobId}'`),
      );
    }
    if (current.status !== "queued" && current.status !== "running") {
      return Promise.resolve(current);
    }
    return new Promise<JobRecord>((resolve) => {
      const list = this.#completionWaiters.get(jobId) ?? [];
      list.push(resolve);
      this.#completionWaiters.set(jobId, list);
    });
  }

  async waitForAllSettled(): Promise<void> {
    while (true) {
      const activeOrQueued = this.#deps.stateStore.listJobs({
        statuses: ["queued", "running"],
        limit: 500,
      });
      if (activeOrQueued.length === 0 && this.#activeSlots.size === 0) {
        return;
      }
      await Promise.all([
        ...activeOrQueued.map((j) => this.waitForJob(j.jobId)),
        ...[...this.#activeSlots.values()].map((s) => s.settled),
      ]);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    while (this.#activeSlots.size > 0) {
      const slots = [...this.#activeSlots.values()];
      for (const s of slots) {
        s.abortController.abort(new Error("daemon_shutdown"));
      }
      await Promise.allSettled(
        slots.map((s) =>
          s.execution
            ? s.execution.interrupt({
                kind: "abort_turn",
                reason: "daemon_shutdown",
              })
            : Promise.resolve(),
        ),
      );
      await Promise.allSettled(slots.map((s) => s.settled));
    }
  }

  #registerSlotSynchronously(jobId: string): {
    resolveSettled: () => void;
    slot: ActiveJobSlot;
  } {
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const slot: ActiveJobSlot = {
      jobId,
      abortController: new AbortController(),
      settled,
    };
    this.#activeSlots.set(jobId, slot);
    return { slot, resolveSettled };
  }

  #pumpQueue(): void {
    if (this.#draining || this.#closed || !this.#deps.stateStore.isOpen) return;
    this.#draining = true;
    try {
      const maxConcurrency = this.#deps.config.daemon.maxConcurrentWorkers;
      const fetchLimit = Math.min(500, Math.max(16, maxConcurrency * 4));

      while (this.#activeSlots.size < maxConcurrency && !this.#closed) {
        const queued = this.#deps.stateStore.listJobs({
          status: "queued",
          limit: fetchLimit,
        });
        const nextJob = queued.find((j) => !this.#activeSlots.has(j.jobId));
        if (!nextJob) break;

        let runningJob: JobRecord;
        try {
          runningJob = this.#deps.stateStore.transitionJobQueuedToRunning(
            nextJob.jobId,
            { startedAt: this.#now().toISOString() },
          );
        } catch {
          continue;
        }

        const { resolveSettled, slot } = this.#registerSlotSynchronously(
          runningJob.jobId,
        );
        this.#deps.eventBus.publish({
          kind: "job_lifecycle",
          jobId: runningJob.jobId,
          ...(runningJob.ownerBotId ? { botId: runningJob.ownerBotId } : {}),
          payload: { status: "running", model: runningJob.binding.model },
        });
        void runWorkerExecutionSlot({
          deps: this.#deps,
          activeSlots: this.#activeSlots,
          job: runningJob,
          slot,
          resolveSettled,
          mode: { kind: "start" },
          isClosed: () => this.#closed,
          nowFn: () => this.#now(),
          pumpQueue: () => this.#pumpQueue(),
          settleWaiters: (j) => this.#settleJobWaiters(j),
        });
      }
    } finally {
      this.#draining = false;
    }
  }

  #settleJobWaiters(job: JobRecord): void {
    const waiters = this.#completionWaiters.get(job.jobId);
    if (!waiters) return;
    this.#completionWaiters.delete(job.jobId);
    for (const resolve of waiters) {
      resolve(job);
    }
  }
}
