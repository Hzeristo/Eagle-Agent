import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  assertEntityRef,
  extractPlainTurnText,
  formatInlineAndSpill,
  isValidEntityRef,
  resolveTurns,
  type EntityRef,
  type LocalToolDefinition,
  type LocalToolHost,
  type RunBackend,
  type SessionBinding,
  type ToolCapabilityScope,
  type ToolInvocationContext,
  type ToolOperationSpec,
  type ToolPack,
  type TurnExecution,
} from "@mas-chat/protocol";
import { DAEMON_TOOL_SPECS } from "./daemon-tool-specs.js";
import type { AppConfig } from "@mas-chat/config";
import {
  extractRelatedEntityRefs,
  type BoardStore,
  type MemoryStore,
} from "@mas-chat/memory";
import {
  writeJsonAtomically,
  type DeliverableDisposition,
  type EntityEdgeRelation,
  type JobBrief,
  type JobRecord,
  type RunJournalStore,
  type StateStore,
  type TriggerDeliveryPolicy,
  type WorkerJobStatus,
  type WorkerVisibility,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./errors.js";
import { buildLiveStateXml, steerTextItems } from "./live-state.js";
import { DEFAULT_RECALL_INLINE_BUDGET_CHARS, type DeliverableArtifact } from "./recall-tool.js";
import type {
  KernelEventBus,
  SubscriptionRouter,
  TriggerBatcher,
} from "./trigger-bus.js";
import type { KernelWatchdog } from "./watchdog.js";

/**
 * Capabilities reserved strictly for foreground Resident Bots (`depth = 1` non-personalized boundary):
 * Workers may be granted objective research/compute capabilities (`public_web`, `graph_recall`,
 * `sandbox_artifact`, `local_vault_ro`, `academic_api`, `state_kg`, `skill_bank`), never personal/control scopes.
 */
const FORBIDDEN_WORKER_CAPABILITIES = new Set<ToolCapabilityScope>([
  "personal_memory",
  "working_board",
  "worker_control",
]);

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
 * 2. Per-job `maxToolRounds = 24`, uncached input token ceiling, & Watchdog loop breaker;
 * 3. Daily background spend circuit breaker (`dailyWorkerBudgetUsd`, default $2.00);
 * 4. Double-blind `groupId` / `visibility: "isolated"` isolation & `Inline & Spill` deliverables.
 */
export class WorkerPoolScheduler {
  readonly #deps: WorkerPoolDependencies;
  readonly #inFlightJobIds = new Set<string>();
  readonly #runningExecutions = new Map<string, TurnExecution>();
  readonly #executionTasks = new Set<Promise<void>>();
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
    return this.#inFlightJobIds.has(jobId);
  }

  async dispatchJob(input: DispatchWorkerJobInput): Promise<JobRecord> {
    const objective = input.objective.trim();
    if (!objective) {
      throw new DaemonKernelError(
        "invalid_brief",
        "Worker JobBrief objective must not be empty",
      );
    }

    const now = this.#now();
    // Circuit Breaker 3: Daily background spend ceiling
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

    const refs = [...new Set((input.refs ?? []).map((r) => assertEntityRef(r)))];
    const rubricRefs = [
      ...new Set((input.rubricRefs ?? []).map((r) => assertEntityRef(r))),
    ];

    // Enforce that every `rubricRef` points strictly to a `mem:topics/*.md` document with `kind === "rubric"`.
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

    // Enforce single-depth (`depth = 1`) zero-persona capability boundary.
    const requestedCaps = input.allowedCapabilities ?? [
      "public_web",
      "graph_recall",
    ];
    for (const cap of requestedCaps) {
      if (FORBIDDEN_WORKER_CAPABILITIES.has(cap)) {
        throw new DaemonKernelError(
          "invalid_brief",
          `Worker jobs cannot be granted capability '${cap}' (depth=1 non-personalized isolation)`,
        );
      }
    }

    const binding = input.binding ?? this.#resolveDefaultWorkerBinding(input.ownerBotId);
    const jobId = input.jobId ?? `job-${randomUUID().slice(0, 8)}`;
    const seenBoardRev = this.#deps.stateStore.getCurrentBoardRevision();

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

    // Stage `job.json` and `turns.jsonl` BEFORE publishing `'queued'` into SQLite so
    // concurrent `#pumpQueue()` wakes never observe a half-staged job directory!
    const jobDir = this.#deps.journalStore.jobDirectory(jobId);
    await mkdir(jobDir, { recursive: true });
    await writeJsonAtomically(path.join(jobDir, "job.json"), {
      jobId,
      ...(input.ownerBotId ? { ownerBotId: input.ownerBotId } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      visibility,
      deliveryPolicy,
      binding,
      brief,
      createdAt: createdAtIso,
    });
    await this.#deps.journalStore.createRunJournal(jobId, binding, {
      directory: jobDir,
    });

    const job = this.#deps.stateStore.createJob({
      jobId,
      ...(input.ownerBotId ? { ownerBotId: input.ownerBotId } : {}),
      ...(input.sourceTurnRef ? { sourceTurnRef: input.sourceTurnRef } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      visibility,
      deliveryPolicy,
      binding,
      brief,
      seenBoardRev,
      createdAt: createdAtIso,
    });

    // Auto-subscribe M:N scopes (`job:<id>`, any `board#*` in refs, plus explicit `scopeKeys`)
    // unless `visibility === "isolated"` (double-blind jobs only subscribe to their own control channel).
    const autoScopes = new Set<string>([`job:${jobId}`]);
    if (job.visibility !== "isolated") {
      for (const ref of refs) {
        if (ref.startsWith("board#")) autoScopes.add(ref);
      }
      for (const key of brief.scopeKeys ?? []) {
        autoScopes.add(key);
      }
    }
    this.#deps.stateStore.addSubscriptions("job", jobId, [...autoScopes]);

    // Record initial causal edges in `entity_edges`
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
    if (input.groupId) {
      edges.push({
        fromRef: jobEntityRef,
        relation: "related_to",
        toRef: `group:${input.groupId}`,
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
      edges.push({
        fromRef: jobEntityRef,
        relation: "cites",
        toRef: ref,
      });
    }
    this.#deps.stateStore.recordEntityEdges(edges);

    this.#deps.eventBus.publish({
      kind: "job_lifecycle",
      jobId,
      ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
      payload: { status: "queued", model: binding.model },
    });

    this.#pumpQueue();
    return this.#deps.stateStore.getJob(jobId)!;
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
    const exec = this.#runningExecutions.get(jobId);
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
    if (job.status === "queued") {
      const cancelled = this.#deps.stateStore.updateJob(jobId, {
        status: "cancelled",
        completedAt: this.#now().toISOString(),
      });
      this.#deps.stateStore.removeSubscriber("job", jobId);
      this.#settleJobWaiters(cancelled);
      return cancelled;
    }

    const exec = this.#runningExecutions.get(jobId);
    if (exec) {
      await exec.interrupt({ kind: "abort_turn", reason: "cancelled" });
      return this.waitForJob(jobId);
    }
    return job;
  }

  recordDeliverableDisposition(
    jobId: string,
    disposition: Exclude<DeliverableDisposition, "pending">,
  ): JobRecord {
    const updated = this.#deps.stateStore.updateJob(jobId, { disposition });
    this.#deps.stateStore.recordFrictionEvent({
      kind: "deliverable_disposition",
      ...(updated.ownerBotId ? { actorId: updated.ownerBotId } : {}),
      targetRef: `job:${jobId}`,
      detail: {
        disposition,
        deliveryPolicy: updated.deliveryPolicy,
        model: updated.binding.model,
      },
    });
    return updated;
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
      const activeOrQueued = this.#deps.stateStore
        .listJobs()
        .filter((j) => j.status === "queued" || j.status === "running");
      if (activeOrQueued.length === 0 && this.#runningExecutions.size === 0) {
        return;
      }
      await Promise.all(activeOrQueued.map((j) => this.waitForJob(j.jobId)));
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const running = [...this.#runningExecutions.values()];
    await Promise.allSettled(
      running.map((exec) =>
        exec.interrupt({ kind: "abort_turn", reason: "daemon_shutdown" }),
      ),
    );
    while (this.#executionTasks.size > 0) {
      await Promise.allSettled([...this.#executionTasks]);
    }
  }

  #resolveDefaultWorkerBinding(ownerBotId: string | undefined): SessionBinding {
    if (ownerBotId) {
      const bot = this.#deps.stateStore.getBot(ownerBotId);
      if (bot?.workerBinding) return bot.workerBinding;
      if (bot) return bot.binding;
    }
    const selected = this.#deps.config.selectedBackend ?? "openai";
    const profile = this.#deps.config.providers[selected];
    return {
      provider: profile.provider,
      api: profile.api,
      model: profile.model,
    } as SessionBinding;
  }

  #pumpQueue(): void {
    if (this.#draining || this.#closed) return;
    this.#draining = true;
    try {
      const maxConcurrency = this.#deps.config.daemon.maxConcurrentWorkers;
      while (this.#inFlightJobIds.size < maxConcurrency && !this.#closed) {
        const queued = this.#deps.stateStore.listJobs({ status: "queued" });
        const nextJob = queued.find((j) => !this.#inFlightJobIds.has(j.jobId));
        if (!nextJob) break;
        this.#inFlightJobIds.add(nextJob.jobId);
        const task = this.#executeJob(nextJob).finally(() => {
          this.#executionTasks.delete(task);
        });
        this.#executionTasks.add(task);
      }
    } finally {
      this.#draining = false;
    }
  }

  async #executeJob(job: JobRecord): Promise<void> {
    const { jobId, binding, brief } = job;
    const startedAt = this.#now().toISOString();
    this.#deps.stateStore.updateJob(jobId, {
      status: "running",
      startedAt,
    });
    this.#deps.eventBus.publish({
      kind: "job_lifecycle",
      jobId,
      ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
      payload: { status: "running", model: binding.model },
    });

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
          {
            fromRef: `job:${jobId}`,
            relation: "cites",
            toRef: mintedRef,
          },
        ]);
      }
    };

    const workerHost = this.#deps.createWorkerToolHost({
      jobId,
      provider: binding.provider,
      allowedCapabilities: allowedCaps,
      allowedRefs: liveAllowedRefs,
      onMintRef,
    });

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

    let unregisterRouter: (() => void) | undefined;
    let uncachedBudgetTripped = false;
    let terminalStatusFromStream: WorkerJobStatus = "completed";

    try {
      const backend = this.#deps.resolveBackend(binding);
      const snapshot = await this.#deps.journalStore.inspectRun(jobId);
      const execution = backend.start(backend.promptInput(promptBody), {
        session: snapshot,
        developerPrompt: instructions,
        sessionFollowingInstruction: workerPrompt.sessionFollowingInstruction,
        foldTriggerChars: this.#deps.config.foldTriggerChars,
        maxToolRounds:
          brief.maxToolRounds ?? this.#deps.config.daemon.workerMaxToolRounds,
        ...(workerHost ? { toolHost: workerHost } : {}),
        toolContext: {
          actor: "worker",
          actorId: jobId,
          allowedCapabilities: new Set(allowedCaps),
          allowedRefs: liveAllowedRefs,
          mintAuthorizedRef: onMintRef,
        },
      });

      this.#runningExecutions.set(jobId, execution);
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

        await this.#deps.watchdog.observeWorkerEvent(
          jobId,
          binding.provider,
          event,
          execution,
        );

        // Circuit Breaker 2: Uncached input token ceiling check via live inflight usage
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

      await this.#sealDeliverableAndNotify(
        job,
        uncachedBudgetTripped ? "incomplete" : terminalStatusFromStream,
      );
    } catch (error) {
      const completedAt = this.#now().toISOString();
      const failed = this.#deps.stateStore.updateJob(jobId, {
        status: "failed",
        activeTurnId: null,
        blockedReason: error instanceof Error ? error.message : String(error),
        completedAt,
      });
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
        payload: { status: "failed", error: failed.blockedReason ?? "error" },
      });
      this.#settleJobWaiters(failed);
    } finally {
      unregisterRouter?.();
      this.#runningExecutions.delete(jobId);
      this.#inFlightJobIds.delete(jobId);
      this.#deps.watchdog.clearRun(jobId);
      this.#deps.stateStore.removeSubscriber("job", jobId);
      this.#pumpQueue();
    }
  }

  async #sealDeliverableAndNotify(
    job: JobRecord,
    rawTerminalStatus: WorkerJobStatus,
  ): Promise<void> {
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
    const finalStatus: Extract<
      WorkerJobStatus,
      "completed" | "blocked" | "incomplete" | "cancelled" | "failed"
    > = blockedMatch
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
    const completedAt = this.#now().toISOString();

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

    const sealedJob = this.#deps.stateStore.updateJob(jobId, {
      status: finalStatus,
      activeTurnId: null,
      ...(blockedReason ? { blockedReason } : {}),
      deliverableSummary: summary,
      deliverableSpilledChars: inlineSpill.spilledChars,
      completedAt,
    });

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

    this.#settleJobWaiters(sealedJob);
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

export const workerToolDefinition: LocalToolDefinition = {
  name: "worker",
  capability: "worker_control",
  mutability: "state_mutating",
  description:
    "Dispatch, steer, inspect, or cancel isolated non-personalized background Worker jobs (`depth = 1`, `maxToolRounds = 24`). Use `spawn` for multi-step reading/verification tasks; Workers deliver an `Inline & Spill` summary and never see personal `user.md` or `MEMORY.md`.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: ["spawn", "steer", "status", "cancel"],
        description:
          "'spawn' dispatches a new background Worker; 'steer' sends a mid-flight course correction; 'status' inspects jobs; 'cancel' aborts a job.",
      },
      objective: {
        type: "string",
        description:
          "Self-contained objective for action='spawn'. Include all required context objectively without framing bias.",
      },
      refs: {
        type: "array",
        items: { type: "string" },
        description:
          "Authorized EntityRefs for action='spawn' (e.g. ['doc:abc123', 'board#focus', 'turn:astra/turn-1']).",
      },
      rubric_refs: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional methodological rubrics (`mem:topics/*.md` with `kind: 'rubric'`, e.g. ['mem:topics/reading-craft.md']) for action='spawn'.",
      },
      delivery_policy: {
        type: "string",
        enum: ["notify", "stage_silent"],
        description:
          "Delivery policy for action='spawn': 'notify' (default) or 'stage_silent' (quiet background staging).",
      },
      group_id: {
        type: "string",
        description:
          "Optional group identifier for double-blind multi-worker verification batches.",
      },
      visibility: {
        type: "string",
        enum: ["standard", "isolated"],
        description:
          "Use 'isolated' for double-blind twin jobs so workers cannot observe siblings.",
      },
      job_id: {
        type: "string",
        description:
          "Target job ID for action='steer', 'status', or 'cancel'.",
      },
      message: {
        type: "string",
        description: "Course-correction instruction for action='steer'.",
      },
      mode: {
        type: "string",
        enum: ["steer", "preempt_step"],
        description:
          "Steer mode for action='steer': 'steer' (step boundary, default) or 'preempt_step' (surgical step preemption).",
      },
    },
    required: ["action"],
  },
};

export const workerToolOperations: readonly ToolOperationSpec[] = [
  {
    id: "worker_status",
    toolName: "worker",
    action: "status",
    capability: "worker_control",
    mutability: "read_only",
    summary:
      "Inspect a specific background Worker job or list recent Worker jobs and their deliverable status.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        job_id: { type: "string" },
      },
      required: [],
    },
    returns: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        job_id: { type: "string" },
        ref: { type: "string" },
        status: { type: "string" },
        model: { type: "string" },
        summary: { type: "string" },
        spilled_chars: { type: "integer" },
        jobs: { type: "array", items: { type: "object" } },
      },
      required: ["ok"],
    },
  },
  {
    id: "worker_spawn",
    toolName: "worker",
    action: "spawn",
    capability: "worker_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Dispatch an isolated non-personalized background Worker job (top-level declarative only).",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        objective: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
        rubric_refs: { type: "array", items: { type: "string" } },
        delivery_policy: {
          type: "string",
          enum: ["notify", "stage_silent"],
        },
        group_id: { type: "string" },
        visibility: { type: "string", enum: ["standard", "isolated"] },
      },
      required: ["objective"],
    },
    returns: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        job_id: { type: "string" },
        ref: { type: "string" },
        status: { type: "string" },
        model: { type: "string" },
        delivery_policy: { type: "string" },
      },
      required: ["ok", "job_id", "ref", "status"],
    },
  },
  {
    id: "worker_steer",
    toolName: "worker",
    action: "steer",
    capability: "worker_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Send a mid-flight course correction or surgical step preemption to an active Worker job.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        job_id: { type: "string" },
        message: { type: "string" },
        mode: { type: "string", enum: ["steer", "preempt_step"] },
      },
      required: ["job_id", "message"],
    },
    returns: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        job_id: { type: "string" },
        accepted: { type: "boolean" },
        mode: { type: "string" },
      },
      required: ["ok", "job_id", "accepted"],
    },
  },
  {
    id: "worker_cancel",
    toolName: "worker",
    action: "cancel",
    capability: "worker_control",
    mutability: "state_mutating",
    exposure: "top_level",
    summary: "Cancel a queued or running background Worker job.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        job_id: { type: "string" },
      },
      required: ["job_id"],
    },
    returns: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        job_id: { type: "string" },
        status: { type: "string" },
      },
      required: ["ok", "job_id", "status"],
    },
  },
];

export function createWorkerToolPack(
  scheduler: WorkerPoolScheduler,
  stateStore: StateStore,
): ToolPack {
  return {
    name: "worker",
    definitions: [workerToolDefinition],
    operations: workerToolOperations,
    specs: { worker: DAEMON_TOOL_SPECS.worker },
    async execute(_name, args, context: ToolInvocationContext) {
      if (context.actor === "worker") {
        return {
          ok: false,
          error: {
            code: "capability_denied",
            message:
              "Workers have depth = 1 and are forbidden from spawning sub-workers",
          },
        };
      }

      const action = typeof args.action === "string" ? args.action.trim() : "";
      try {
        if (action === "spawn") {
          const objective =
            typeof args.objective === "string" ? args.objective : "";
          const refs = Array.isArray(args.refs)
            ? args.refs.filter((r): r is string => typeof r === "string")
            : [];
          const rubricRefs = Array.isArray(args.rubric_refs)
            ? args.rubric_refs.filter((r): r is string => typeof r === "string")
            : [];
          const deliveryPolicy =
            args.delivery_policy === "stage_silent"
              ? ("stage_silent" as const)
              : ("notify" as const);
          const visibility =
            args.visibility === "isolated"
              ? ("isolated" as const)
              : ("standard" as const);
          const groupId =
            typeof args.group_id === "string" && args.group_id.trim()
              ? args.group_id.trim()
              : undefined;
          const sourceTurnRef: EntityRef | undefined =
            context.actorId && context.turnId
              ? (`turn:${context.actorId}/${context.turnId}` as EntityRef)
              : undefined;

          const created = await scheduler.dispatchJob({
            objective,
            refs,
            rubricRefs,
            deliveryPolicy,
            visibility,
            ...(groupId ? { groupId } : {}),
            ...(context.actorId ? { ownerBotId: context.actorId } : {}),
            ...(sourceTurnRef ? { sourceTurnRef } : {}),
          });

          return {
            ok: true,
            job_id: created.jobId,
            ref: `job:${created.jobId}`,
            status: created.status,
            model: created.binding.model,
            delivery_policy: created.deliveryPolicy,
          };
        }

        if (action === "steer") {
          const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
          const message = typeof args.message === "string" ? args.message : "";
          const mode =
            args.mode === "preempt_step" ? "preempt_step" : "steer";
          const res = await scheduler.steerJob(jobId, message, mode);
          return {
            ok: true,
            job_id: jobId,
            accepted: res.accepted,
            mode: res.mode,
          };
        }

        if (action === "cancel") {
          const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
          const cancelled = await scheduler.cancelJob(jobId);
          return {
            ok: true,
            job_id: cancelled.jobId,
            status: cancelled.status,
          };
        }

        if (action === "status") {
          const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
          if (jobId) {
            const job = stateStore.getJob(jobId);
            if (!job) {
              return {
                ok: false,
                error: { code: "unknown_job", message: `Unknown job '${jobId}'` },
              };
            }
            return {
              ok: true,
              job_id: job.jobId,
              ref: `job:${job.jobId}`,
              status: job.status,
              model: job.binding.model,
              ...(job.deliverableSummary
                ? { summary: job.deliverableSummary }
                : {}),
              ...(job.blockedReason ? { blocked_reason: job.blockedReason } : {}),
              spilled_chars: job.deliverableSpilledChars,
            };
          }
          const jobs = stateStore
            .listJobs(
              context.actorId ? { ownerBotId: context.actorId } : undefined,
            )
            .slice(-16)
            .map((j) => ({
              job_id: j.jobId,
              ref: `job:${j.jobId}`,
              status: j.status,
              model: j.binding.model,
              ...(j.deliverableSummary ? { summary: j.deliverableSummary } : {}),
              spilled_chars: j.deliverableSpilledChars,
            }));
          return { ok: true, jobs };
        }

        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: `Unsupported worker action '${action}'`,
          },
        };
      } catch (error) {
        const code =
          error instanceof DaemonKernelError ? error.code : "worker_error";
        return {
          ok: false,
          error: {
            code,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
}
