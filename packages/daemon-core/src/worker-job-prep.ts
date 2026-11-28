import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  assertEntityRef,
  TOOL_CAPABILITY_SCOPES,
  type EntityRef,
  type LocalToolHost,
  type RunBackend,
  type SessionBinding,
  type ToolCapabilityScope,
  type ToolInvocationHook,
} from "@mas-chat/protocol";
import type { AppConfig } from "@mas-chat/config";
import type { BoardStore, MemoryStore } from "@mas-chat/memory";
import {
  assertSafeId,
  SessionStateError,
  writeJsonAtomically,
  type EntityEdgeRelation,
  type JobBrief,
  type JobRecord,
  type RunJournalStore,
  type StateStore,
  type TriggerDeliveryPolicy,
  type WorkerVisibility,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./errors.js";
import type {
  KernelEventBus,
  SubscriptionRouter,
  TriggerBatcher,
} from "./trigger-bus.js";
import type { KernelWatchdog } from "./watchdog.js";

export const FORBIDDEN_WORKER_CAPABILITIES = new Set<ToolCapabilityScope>([
  "personal_memory",
  "working_board",
  "worker_control",
]);

const VALID_CAPABILITY_SET: ReadonlySet<string> = new Set<string>(
  TOOL_CAPABILITY_SCOPES,
);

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

export function buildWorkerInstructions(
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

function resolveDefaultWorkerBinding(
  deps: WorkerPoolDependencies,
  ownerBotId: string | undefined,
): SessionBinding {
  if (ownerBotId) {
    const bot = deps.stateStore.getBot(ownerBotId);
    if (bot?.workerBinding) return bot.workerBinding;
    if (bot) return bot.binding;
  }
  const selected = deps.config.selectedBackend ?? "openai";
  const profile = deps.config.providers[selected];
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
export async function prepareAndStageWorkerJob(
  deps: WorkerPoolDependencies,
  preparingJobIds: Set<string>,
  input: DispatchWorkerJobInput,
  now: Date,
): Promise<JobRecord> {
  const objective = input.objective.trim();
  if (!objective) {
    throw new DaemonKernelError(
      "invalid_brief",
      "Worker JobBrief objective must not be empty",
    );
  }

  const jobId = input.jobId ?? `job-${randomUUID().slice(0, 8)}`;
  assertSafeId(jobId);
  if (preparingJobIds.has(jobId) || deps.stateStore.getJob(jobId)) {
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

  preparingJobIds.add(jobId);
  try {
    const budgetCap = deps.config.daemon.dailyWorkerBudgetUsd;
    if (budgetCap !== null) {
      const spentToday = deps.stateStore.getDailyBackgroundCostUsd(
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

    if (rubricRefs.length > 0) {
      const memIndex = await deps.memoryStore.inspectIndex();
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
      input.binding ?? resolveDefaultWorkerBinding(deps, input.ownerBotId);
    deps.resolveBackend(binding);
    deps.config.readWorkerPrompt();

    if (deps.stateStore.getJob(jobId)) {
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
        input.maxToolRounds ?? deps.config.daemon.workerMaxToolRounds,
      uncachedTokenBudget:
        input.uncachedTokenBudget ?? deps.config.daemon.workerUncachedTokenLimit,
    };

    const visibility = input.visibility ?? "standard";
    const deliveryPolicy = input.deliveryPolicy ?? "notify";
    const createdAtIso = now.toISOString();
    const jobDir = deps.journalStore.jobDirectory(jobId);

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
    await deps.journalStore.createRunJournal(jobId, binding, {
      directory: jobDir,
      now,
    });

    const job = deps.stateStore.runInTransaction(() => {
      const seenBoardRev = deps.stateStore.getCurrentBoardRevision();
      const created = deps.stateStore.createJob({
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
      deps.stateStore.addSubscriptions("job", jobId, [...autoScopes]);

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
      deps.stateStore.recordEntityEdges(edges);
      return created;
    });

    deps.eventBus.publish({
      kind: "job_lifecycle",
      jobId,
      ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
      payload: { status: "queued", model: binding.model },
    });

    return job;
  } finally {
    preparingJobIds.delete(jobId);
  }
}
