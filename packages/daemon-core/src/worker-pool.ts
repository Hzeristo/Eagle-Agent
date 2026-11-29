import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  assertEntityRef,
  extractPlainTurnText,
  formatInlineAndSpill,
  isValidEntityRef,
  resolveTurns,
  toErrorRecord,
  TOOL_CAPABILITY_SCOPES,
  type EntityRef,
  type LocalToolHost,
  type RunBackend,
  type SessionBinding,
  type StoredSessionSnapshot,
  type ToolCapabilityScope,
  type ToolInvocationHook,
  type TurnExecution,
} from "@mas-chat/protocol";
import { resolveAmbientProvider, type AppConfig } from "@mas-chat/config";
import {
  extractRelatedEntityRefs,
  type BoardStore,
  type MemoryStore,
} from "@mas-chat/memory";
import {
  assertSafeId,
  SessionStateError,
  writeJsonAtomically,
  type DeliverableDisposition,
  type EntityEdgeRelation,
  type JobBrief,
  type JobRecord,
  type RunJournalStore,
  type StateStore,
  type TerminalWorkerJobStatus,
  type TriggerDeliveryPolicy,
  type WorkerJobStatus,
  type WorkerVisibility,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./effect-kernel.js";
import { buildLiveStateXml, steerTextItems } from "./live-state.js";
import {
  DEFAULT_RECALL_INLINE_BUDGET_CHARS,
  type DeliverableArtifact,
} from "./recall-tool.js";
import type {
  KernelEventBus,
  SubscriptionRouter,
  TriggerBatcher,
} from "./trigger-bus.js";
import type { KernelWatchdog } from "./watchdog.js";
import {
  createWorkerToolPack,
  workerToolDefinition,
  workerToolOperations,
} from "./worker-tool.js";

export { createWorkerToolPack, workerToolDefinition, workerToolOperations };

const FORBIDDEN_WORKER_CAPABILITIES = new Set<ToolCapabilityScope>([
  "personal_memory",
  "working_board",
  "worker_control",
]);

const VALID_CAPABILITY_SET: ReadonlySet<string> = new Set<string>(
  TOOL_CAPABILITY_SCOPES,
);

const BLOCKED_MARKER_RE = /^\s*\[?\s*BLOCKED\s*:\s*(.+?)\]?(?:\n|$)/i;

export interface DispatchWorkerJobInput {
  readonly allowedCapabilities?: readonly ToolCapabilityScope[];
  readonly binding?: SessionBinding;
  readonly deliveryPolicy?: TriggerDeliveryPolicy;
  readonly groupId?: string;
  readonly jobId?: string;
  readonly maxToolRounds?: number;
  readonly objective: string;
  readonly ownerBotId?: string;
  readonly refs?: readonly string[];
  readonly rubricRefs?: readonly string[];
  readonly scopeKeys?: readonly string[];
  readonly sourceTurnRef?: EntityRef;
  readonly uncachedTokenBudget?: number;
  readonly visibility?: WorkerVisibility;
}

export interface WorkerPoolDependencies {
  readonly boardStore: BoardStore;
  readonly config: AppConfig;
  readonly createWorkerToolHost: (options: {
    allowedCapabilities: readonly ToolCapabilityScope[];
    allowedRefs: Iterable<string>;
    jobId: string;
    onMintRef?: (ref: EntityRef) => void;
    onToolInvocationAttempt?: ToolInvocationHook;
    provider: SessionBinding["provider"];
  }) => LocalToolHost | undefined;
  readonly eventBus: KernelEventBus;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly now?: () => Date;
  readonly resolveBackend: (binding: SessionBinding) => RunBackend;
  readonly router: SubscriptionRouter;
  readonly stateStore: StateStore;
  readonly triggerBatcher: TriggerBatcher;
  readonly watchdog: KernelWatchdog;
}

interface ActiveJobSlot {
  readonly abortController: AbortController;
  execution?: TurnExecution;
  readonly jobId: string;
  readonly settled: Promise<void>;
}

function buildWorkerInstructions(
  developerPrompt: string,
  jobId: string,
  brief: JobBrief,
): string {
  const lines: string[] = [
    developerPrompt.trim(),
    "",
    `<job_brief id=${JSON.stringify(jobId)}>`,
    `Objective: ${brief.objective.trim()}`,
  ];
  if (brief.refs.length > 0) {
    lines.push(`Authorized Refs: ${brief.refs.join(", ")}`);
  }
  if (brief.rubricRefs && brief.rubricRefs.length > 0) {
    lines.push(
      `Authorized Methodological Rubrics (read first via recall): ${brief.rubricRefs.join(", ")}`,
    );
  }
  lines.push(
    "If completing the objective requires sources outside Authorized Refs or enabled tools, start your final response with `[BLOCKED: <concise reason and missing ref/capability>]`.",
    "</job_brief>",
  );
  return lines.join("\n");
}

function extractSummaryLine(text: string, fallback: string): string {
  const firstNonEmpty = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find((l) => l.length > 0);
  if (!firstNonEmpty) return fallback;
  return firstNonEmpty.length <= 160
    ? firstNonEmpty
    : `${firstNonEmpty.slice(0, 159).trimEnd()}…`;
}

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
    const created = await this.#prepareAndStageJob(input);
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
    void this.#executeJob(job, slot, resolveSettled, {
      kind: "attach",
      snapshot,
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

  #resolveDefaultWorkerBinding(ownerBotId: string | undefined): SessionBinding {
    if (ownerBotId) {
      const bot = this.#deps.stateStore.getBot(ownerBotId);
      if (bot?.workerBinding) return bot.workerBinding;
      if (bot) return bot.binding;
    }
    const selected = resolveAmbientProvider(this.#deps.config, {
      activeBots: this.#deps.stateStore.listBots(),
    });
    const profile = this.#deps.config.providers[selected];
    return {
      provider: profile.provider,
      api: profile.api,
      model: profile.model,
    } as SessionBinding;
  }

  /**
   * Two-phase Worker dispatch (`P1-8`): validates all brief fields, checks duplicate `jobId`
   * in SQLite, and verifies daily budget + `rubricRefs` + API credentials (`resolveBackend`)
   * BEFORE creating `jobs/<jobId>/job.json` or inserting into SQLite.
   */
  async #prepareAndStageJob(input: DispatchWorkerJobInput): Promise<JobRecord> {
    const now = this.#now();
    const objective = input.objective.trim();
    if (!objective) {
      throw new DaemonKernelError(
        "invalid_brief",
        "Worker JobBrief objective must not be empty",
      );
    }

    const jobId = input.jobId ?? `job-${randomUUID().slice(0, 8)}`;
    assertSafeId(jobId);
    if (this.#preparingJobIds.has(jobId) || this.#deps.stateStore.getJob(jobId)) {
      throw new SessionStateError(`Job '${jobId}' already exists`, "conflict");
    }

    if (input.ownerBotId !== undefined) assertSafeId(input.ownerBotId);
    let groupId: string | undefined;
    let groupRef: EntityRef | undefined;
    if (input.groupId !== undefined) {
      const trimmed = input.groupId.trim();
      if (!trimmed) {
        throw new DaemonKernelError(
          "invalid_brief",
          "groupId must not be empty when provided",
        );
      }
      groupRef = assertEntityRef(`group:${trimmed}`);
      groupId = trimmed;
    }
    if (input.sourceTurnRef !== undefined) assertEntityRef(input.sourceTurnRef);
    if (
      input.maxToolRounds !== undefined &&
      (!Number.isSafeInteger(input.maxToolRounds) || input.maxToolRounds < 1)
    ) {
      throw new DaemonKernelError(
        "invalid_brief",
        "maxToolRounds must be a positive integer",
      );
    }
    if (
      input.uncachedTokenBudget !== undefined &&
      (!Number.isSafeInteger(input.uncachedTokenBudget) ||
        input.uncachedTokenBudget < 1)
    ) {
      throw new DaemonKernelError(
        "invalid_brief",
        "uncachedTokenBudget must be a positive integer",
      );
    }

    this.#preparingJobIds.add(jobId);
    try {
      const budgetCap = this.#deps.config.daemon.dailyWorkerBudgetUsd;
      if (budgetCap !== null) {
        const spentToday = this.#deps.stateStore.getDailyBackgroundCostUsd(
          now.toISOString().slice(0, 10),
        );
        if (spentToday >= budgetCap) {
          throw new DaemonKernelError(
            "daily_budget_exceeded",
            `Daily background Worker budget exhausted ($${spentToday.toFixed(4)} / $${budgetCap.toFixed(2)} USD); foreground Bots remain unaffected`,
            { spentTodayUsd: spentToday, dailyBudgetUsd: budgetCap },
          );
        }
      }

      const refs = [
        ...new Set((input.refs ?? []).map((r) => assertEntityRef(r))),
      ];
      const rubricRefs = [
        ...new Set((input.rubricRefs ?? []).map((r) => assertEntityRef(r))),
      ];

      if (rubricRefs.length > 0) {
        const memIndex = await this.#deps.memoryStore.inspectIndex();
        const validRubricRefs = new Set(
          memIndex.topics.filter((t) => t.kind === "rubric").map((t) => t.ref),
        );
        for (const rRef of rubricRefs) {
          if (!validRubricRefs.has(rRef)) {
            throw new DaemonKernelError(
              "invalid_brief",
              `rubricRef '${rRef}' must reference an existing 'topics/*.md' file with frontmatter kind: "rubric"`,
            );
          }
        }
      }

      const requestedCaps = input.allowedCapabilities ?? [
        "public_web",
        "graph_recall",
      ];
      for (const cap of requestedCaps) {
        if (!VALID_CAPABILITY_SET.has(cap)) {
          throw new DaemonKernelError(
            "invalid_brief",
            `Unknown capability scope '${String(cap)}'`,
          );
        }
        if (FORBIDDEN_WORKER_CAPABILITIES.has(cap)) {
          throw new DaemonKernelError(
            "invalid_brief",
            `Worker jobs cannot be granted capability '${cap}' (depth=1 non-personalized isolation)`,
          );
        }
      }

      const binding =
        input.binding ?? this.#resolveDefaultWorkerBinding(input.ownerBotId);
      this.#deps.resolveBackend(binding);
      this.#deps.config.readWorkerPrompt();

      if (this.#deps.stateStore.getJob(jobId)) {
        throw new SessionStateError(`Job '${jobId}' already exists`, "conflict");
      }

      const brief: JobBrief = {
        objective,
        refs,
        ...(rubricRefs.length > 0 ? { rubricRefs } : {}),
        allowedCapabilities: [...requestedCaps],
        ...(input.scopeKeys && input.scopeKeys.length > 0
          ? { scopeKeys: [...new Set(input.scopeKeys)] }
          : {}),
        maxToolRounds:
          input.maxToolRounds ?? this.#deps.config.daemon.workerMaxToolRounds,
        uncachedTokenBudget:
          input.uncachedTokenBudget ??
          this.#deps.config.daemon.workerUncachedTokenLimit,
      };

      const visibility = input.visibility ?? "standard";
      const deliveryPolicy = input.deliveryPolicy ?? "notify";
      const createdAtIso = now.toISOString();
      const jobDir = this.#deps.journalStore.jobDirectory(jobId);

      await mkdir(jobDir, { recursive: true });
      await writeJsonAtomically(path.join(jobDir, "job.json"), {
        jobId,
        ...(input.ownerBotId ? { ownerBotId: input.ownerBotId } : {}),
        ...(groupId ? { groupId } : {}),
        visibility,
        deliveryPolicy,
        binding,
        brief,
        createdAt: createdAtIso,
      });
      await this.#deps.journalStore.createRunJournal(jobId, binding, {
        directory: jobDir,
        now,
      });

      const job = this.#deps.stateStore.runInTransaction(() => {
        const seenBoardRev = this.#deps.stateStore.getCurrentBoardRevision();
        const created = this.#deps.stateStore.createJob({
          jobId,
          ...(input.ownerBotId ? { ownerBotId: input.ownerBotId } : {}),
          ...(input.sourceTurnRef ? { sourceTurnRef: input.sourceTurnRef } : {}),
          ...(groupId ? { groupId } : {}),
          visibility,
          deliveryPolicy,
          binding,
          brief,
          seenBoardRev,
          createdAt: createdAtIso,
        });

        const autoScopes = new Set<string>([`job:${jobId}`]);
        if (created.visibility !== "isolated") {
          for (const ref of refs) {
            if (ref.startsWith("board#")) autoScopes.add(ref);
          }
          for (const key of brief.scopeKeys ?? []) autoScopes.add(key);
        }
        this.#deps.stateStore.addSubscriptions("job", jobId, [...autoScopes]);

        const edges: Array<{
          fromRef: EntityRef;
          relation: EntityEdgeRelation;
          toRef: EntityRef;
        }> = [];
        const jobEntityRef: EntityRef = `job:${jobId}`;
        if (input.sourceTurnRef) {
          edges.push({
            fromRef: jobEntityRef,
            relation: "spawned_by",
            toRef: input.sourceTurnRef,
          });
        }
        if (groupRef) {
          edges.push({
            fromRef: jobEntityRef,
            relation: "related_to",
            toRef: groupRef,
          });
        }
        for (const rRef of rubricRefs) {
          edges.push({
            fromRef: jobEntityRef,
            relation: "uses_rubric",
            toRef: rRef,
          });
        }
        for (const ref of refs) {
          edges.push({ fromRef: jobEntityRef, relation: "cites", toRef: ref });
        }
        this.#deps.stateStore.recordEntityEdges(edges);
        return created;
      });

      this.#deps.eventBus.publish({
        kind: "job_lifecycle",
        jobId,
        ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
        payload: { status: "queued", model: binding.model },
      });

      return job;
    } finally {
      this.#preparingJobIds.delete(jobId);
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
        void this.#executeJob(runningJob, slot, resolveSettled, {
          kind: "start",
        });
      }
    } finally {
      this.#draining = false;
    }
  }

  async #executeJob(
    job: JobRecord,
    slot: ActiveJobSlot,
    resolveSettled: () => void,
    mode:
      | { readonly kind: "start" }
      | { readonly kind: "attach"; readonly snapshot: StoredSessionSnapshot },
  ): Promise<void> {
    const { jobId, binding, brief } = job;
    const allowedClosure = [
      ...new Set<EntityRef>([...brief.refs, ...(brief.rubricRefs ?? [])]),
    ];
    const liveAllowedRefs = new Set<string>(allowedClosure);
    const mintedRefs = new Set<EntityRef>();
    const allowedCaps = (brief.allowedCapabilities ?? [
      "public_web",
      "graph_recall",
    ]) as ToolCapabilityScope[];

    const onMintRef = (mintedRef: EntityRef): void => {
      liveAllowedRefs.add(mintedRef);
      if (mintedRefs.has(mintedRef)) return;
      mintedRefs.add(mintedRef);
      if (this.#deps.stateStore.isOpen) {
        this.#deps.stateStore.recordEntityEdges([
          { fromRef: `job:${jobId}`, relation: "cites", toRef: mintedRef },
        ]);
      }
    };

    const invocationHook = this.#deps.watchdog.createToolInvocationHook({
      runId: jobId,
      provider: binding.provider,
      getExecution: () => slot.execution,
    });

    const workerHost = this.#deps.createWorkerToolHost({
      jobId,
      provider: binding.provider,
      allowedCapabilities: allowedCaps,
      allowedRefs: liveAllowedRefs,
      onMintRef,
      onToolInvocationAttempt: invocationHook,
    });

    let unregisterRouter: (() => void) | undefined;
    let uncachedBudgetTripped = false;
    let terminalStatusFromStream: WorkerJobStatus = "completed";

    const toolContext = {
      actor: "worker" as const,
      actorId: jobId,
      allowedCapabilities: new Set(allowedCaps),
      allowedRefs: liveAllowedRefs,
      mintAuthorizedRef: onMintRef,
      onToolInvocationAttempt: invocationHook,
    };
    const maxToolRounds =
      brief.maxToolRounds ?? this.#deps.config.daemon.workerMaxToolRounds;

    try {
      const backend = this.#deps.resolveBackend(binding);
      let execution: TurnExecution;

      if (mode.kind === "attach") {
        if (!backend.attach) {
          throw new DaemonKernelError(
            "invalid_arguments",
            `Backend '${binding.provider}' does not support attach`,
          );
        }
        if (slot.abortController.signal.aborted || this.#closed) {
          this.#finalizeCancelledBeforeExecution(job);
          return;
        }
        execution = backend.attach(mode.snapshot, {
          maxToolRounds,
          ...(workerHost ? { toolHost: workerHost } : {}),
          toolContext,
        });
      } else {
        const workerPrompt = this.#deps.config.readWorkerPrompt();
        const instructions = buildWorkerInstructions(
          workerPrompt.developerPrompt,
          jobId,
          brief,
        );
        const liveStateXml = buildLiveStateXml(this.#deps.stateStore, {
          viewerKind: "worker",
          viewerId: jobId,
          viewerVisibility: job.visibility,
        });
        const promptBody = `${brief.objective}\n\n${liveStateXml}`;
        const snapshot = await this.#deps.journalStore.inspectRun(jobId);

        // Zero-gap check right after `await inspectRun` before `backend.start()` (`P0-4`)!
        if (slot.abortController.signal.aborted || this.#closed) {
          this.#finalizeCancelledBeforeExecution(job);
          return;
        }

        execution = backend.start(backend.promptInput(promptBody), {
          session: snapshot,
          developerPrompt: instructions,
          sessionFollowingInstruction: workerPrompt.sessionFollowingInstruction,
          foldTriggerChars: this.#deps.config.foldTriggerChars,
          maxToolRounds,
          ...(workerHost ? { toolHost: workerHost } : {}),
          toolContext,
        });
      }

      slot.execution = execution;
      unregisterRouter = this.#deps.router.registerActiveJob(
        jobId,
        binding.provider,
        execution,
      );

      const uncachedCap =
        brief.uncachedTokenBudget ??
        this.#deps.config.daemon.workerUncachedTokenLimit;

      for await (const event of execution.events) {
        this.#deps.eventBus.publish({
          kind: "worker_turn_event",
          jobId,
          ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
          payload: event,
        });

        if (
          uncachedBudgetTripped &&
          event.kind === "tool" &&
          event.toolType === "function_call"
        ) {
          void execution.interrupt({
            kind: "abort_turn",
            reason: "uncached_token_budget_exceeded",
          });
        } else if (
          !uncachedBudgetTripped &&
          event.kind === "tool" &&
          event.sourceType === "local.tool.result"
        ) {
          const usages =
            this.#deps.journalStore.getActiveInflightUsages(jobId) ?? [];
          let cumulativeUncached = 0;
          for (const u of usages) {
            if (u) {
              cumulativeUncached += Math.max(
                0,
                u.inputTokens - u.cachedInputTokens,
              );
            }
          }
          if (cumulativeUncached >= uncachedCap) {
            uncachedBudgetTripped = true;
            execution.steer(
              steerTextItems(
                "Uncached input token budget reached; do not invoke further tools. Synthesize an interim Deliverable from verified evidence.",
                binding.provider,
              ),
            );
          }
        }

        if (event.kind === "terminal") {
          terminalStatusFromStream = event.status;
        }
      }

      const settledJob = await this.#sealDeliverableAndNotify(
        job,
        uncachedBudgetTripped ? "incomplete" : terminalStatusFromStream,
        this.#now().toISOString(),
      );
      if (settledJob) this.#settleJobWaiters(settledJob);
    } catch (error) {
      if (this.#deps.stateStore.isOpen) {
        const completedAt = this.#now().toISOString();
        const reasonMsg =
          error instanceof Error ? error.message : String(error);
        const failed = this.#deps.stateStore.settleRunningJob(jobId, {
          status: "failed",
          activeTurnId: null,
          blockedReason: reasonMsg,
          error: toErrorRecord(error),
          completedAt,
        });
        if (failed) {
          if (job.ownerBotId) {
            this.#deps.triggerBatcher.enqueueBotSignal({
              source: "worker",
              kind: "worker_blocked",
              targetBotId: job.ownerBotId,
              deliveryPolicy: "notify",
              ref: `job:${jobId}`,
              payload: {
                jobId,
                status: "failed",
                message: `Worker '${jobId}' failed: ${failed.blockedReason ?? "unknown error"}`,
              },
            });
          }
          this.#deps.eventBus.publish({
            kind: "job_lifecycle",
            jobId,
            ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
            payload: {
              status: "failed",
              error: failed.blockedReason ?? "error",
            },
          });
          this.#settleJobWaiters(failed);
        } else {
          const concurrentWinner = this.#deps.stateStore.getJob(jobId);
          if (concurrentWinner) this.#settleJobWaiters(concurrentWinner);
        }
      }
    } finally {
      unregisterRouter?.();
      this.#activeSlots.delete(jobId);
      this.#deps.watchdog.clearRun(jobId);
      if (this.#deps.stateStore.isOpen) {
        this.#deps.stateStore.removeSubscriptionsForSubscriber("job", jobId);
      }
      resolveSettled();
      if (!this.#closed && this.#deps.stateStore.isOpen) {
        this.#pumpQueue();
      }
    }
  }

  #finalizeCancelledBeforeExecution(job: JobRecord): void {
    if (!this.#deps.stateStore.isOpen) return;
    const current = this.#deps.stateStore.getJob(job.jobId);
    const cancelledJob =
      current && (current.status === "queued" || current.status === "running")
        ? this.#deps.stateStore.cancelActiveJob(job.jobId, {
            completedAt: this.#now().toISOString(),
          }).job
        : (current ?? job);
    this.#deps.eventBus.publish({
      kind: "job_lifecycle",
      jobId: job.jobId,
      ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
      payload: { status: "cancelled", model: job.binding.model },
    });
    this.#settleJobWaiters(cancelledJob);
  }

  async #sealDeliverableAndNotify(
    job: JobRecord,
    rawTerminalStatus: WorkerJobStatus,
    completedAt: string,
  ): Promise<JobRecord | undefined> {
    const { jobId, binding } = job;
    const records = await this.#deps.journalStore.readJournal(jobId);
    const turns = resolveTurns(records);
    const lastTurn = turns.at(-1);
    const committedRecord = [...records]
      .reverse()
      .find((r) => r.kind === "turn.committed");
    const assistantText = committedRecord
      ? extractPlainTurnText(committedRecord, binding.provider).assistantText
      : "";

    const blockedMatch = BLOCKED_MARKER_RE.exec(assistantText);
    const finalStatus: TerminalWorkerJobStatus = blockedMatch
      ? "blocked"
      : rawTerminalStatus === "completed" ||
          rawTerminalStatus === "incomplete" ||
          rawTerminalStatus === "cancelled" ||
          rawTerminalStatus === "failed"
        ? rawTerminalStatus
        : "completed";

    const blockedReason = blockedMatch ? blockedMatch[1]!.trim() : undefined;
    const summary = blockedReason
      ? `BLOCKED: ${blockedReason}`
      : extractSummaryLine(assistantText, `Job ${jobId} (${finalStatus})`);

    const citedRefs = extractRelatedEntityRefs(assistantText).filter(
      (r): r is EntityRef => isValidEntityRef(r),
    );
    const jobRef: EntityRef = `job:${jobId}`;

    const edges: Array<{
      fromRef: EntityRef;
      relation: EntityEdgeRelation;
      toRef: EntityRef;
    }> = citedRefs.map((ref) => ({
      fromRef: jobRef,
      relation: "cites" as const,
      toRef: ref,
    }));
    this.#deps.stateStore.recordEntityEdges(edges);

    const artifact: DeliverableArtifact = {
      jobId,
      ref: jobRef,
      ...(job.ownerBotId ? { ownerBotId: job.ownerBotId } : {}),
      ...(job.groupId ? { groupId: job.groupId } : {}),
      visibility: job.visibility,
      provider: binding.provider,
      model: binding.model,
      status: finalStatus,
      summary,
      ...(blockedReason ? { blockedReason } : {}),
      content: assistantText || summary,
      citedRefs,
      ...(lastTurn?.usage ? { usage: lastTurn.usage.totals } : {}),
      completedAt,
    };

    const jobDir = this.#deps.journalStore.jobDirectory(jobId);
    await writeJsonAtomically(path.join(jobDir, "deliverable.json"), artifact);

    const relatedRefs = this.#deps.stateStore.getOneHopRelatedRefs(jobRef);
    const inlineSpill = formatInlineAndSpill({
      ref: jobRef,
      content: artifact.content,
      summary,
      relatedRefs,
      inlineBudgetChars: DEFAULT_RECALL_INLINE_BUDGET_CHARS,
    });

    const sealedJob = this.#deps.stateStore.settleRunningJob(jobId, {
      status: finalStatus,
      activeTurnId: null,
      ...(blockedReason ? { blockedReason } : {}),
      deliverableRef: jobRef,
      deliverableSummary: summary,
      deliverableSpilledChars: inlineSpill.spilledChars,
      ...(lastTurn?.usage ? { usage: lastTurn.usage.totals } : {}),
      completedAt,
    });

    if (!sealedJob) {
      return this.#deps.stateStore.getJob(jobId);
    }

    if (job.ownerBotId) {
      const isBlocked = finalStatus === "blocked";
      this.#deps.triggerBatcher.enqueueBotSignal({
        source: "worker",
        kind: isBlocked ? "worker_blocked" : "worker_deliverable",
        targetBotId: job.ownerBotId,
        deliveryPolicy: isBlocked ? "notify" : job.deliveryPolicy,
        ref: jobRef,
        payload: {
          jobId,
          status: finalStatus,
          summary,
          ...(blockedReason ? { blockedReason } : {}),
          spilledChars: inlineSpill.spilledChars,
          formattedBlock: `<worker_${isBlocked ? "blocked" : "deliverable"} job=${JSON.stringify(jobId)} status=${JSON.stringify(finalStatus)}>\n${inlineSpill.formattedBlock}\n</worker_${isBlocked ? "blocked" : "deliverable"}>`,
        },
      });
    }

    this.#deps.eventBus.publish({
      kind: "job_lifecycle",
      jobId,
      ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
      payload: {
        status: finalStatus,
        summary,
        spilledChars: inlineSpill.spilledChars,
      },
    });

    return sealedJob;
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
