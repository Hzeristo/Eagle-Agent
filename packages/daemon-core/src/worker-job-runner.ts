import path from "node:path";
import {
  extractPlainTurnText,
  formatInlineAndSpill,
  isValidEntityRef,
  resolveTurns,
  toErrorRecord,
  type EntityRef,
  type StoredSessionSnapshot,
  type ToolCapabilityScope,
  type TurnExecution,
} from "@mas-chat/protocol";
import { extractRelatedEntityRefs } from "@mas-chat/memory";
import {
  writeJsonAtomically,
  type EntityEdgeRelation,
  type JobRecord,
  type TerminalWorkerJobStatus,
  type WorkerJobStatus,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./errors.js";
import { buildLiveStateXml, steerTextItems } from "./live-state.js";
import {
  DEFAULT_RECALL_INLINE_BUDGET_CHARS,
  type DeliverableArtifact,
} from "./recall-tool.js";
import {
  buildWorkerInstructions,
  type WorkerPoolDependencies,
} from "./worker-job-prep.js";

const BLOCKED_MARKER_RE = /^\s*\[?\s*BLOCKED\s*:\s*(.+?)\]?(?:\n|$)/i;

export interface ActiveJobSlot {
  readonly abortController: AbortController;
  execution?: TurnExecution;
  readonly jobId: string;
  readonly settled: Promise<void>;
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

export async function sealWorkerDeliverableAndNotify(
  deps: WorkerPoolDependencies,
  job: JobRecord,
  rawTerminalStatus: WorkerJobStatus,
  completedAt: string,
): Promise<JobRecord | undefined> {
  const { jobId, binding } = job;
  const records = await deps.journalStore.readJournal(jobId);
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
  deps.stateStore.recordEntityEdges(edges);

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

  const jobDir = deps.journalStore.jobDirectory(jobId);
  await writeJsonAtomically(path.join(jobDir, "deliverable.json"), artifact);

  const relatedRefs = deps.stateStore.getOneHopRelatedRefs(jobRef);
  const inlineSpill = formatInlineAndSpill({
    ref: jobRef,
    content: artifact.content,
    summary,
    relatedRefs,
    inlineBudgetChars: DEFAULT_RECALL_INLINE_BUDGET_CHARS,
  });

  const sealedJob = deps.stateStore.settleRunningJob(jobId, {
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
    return deps.stateStore.getJob(jobId);
  }

  if (job.ownerBotId) {
    const isBlocked = finalStatus === "blocked";
    deps.triggerBatcher.enqueueBotSignal({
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

  deps.eventBus.publish({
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

function finalizeCancelledBeforeExecution(
  deps: WorkerPoolDependencies,
  job: JobRecord,
  nowFn: () => Date,
  settleWaiters: (job: JobRecord) => void,
): void {
  if (!deps.stateStore.isOpen) return;
  const current = deps.stateStore.getJob(job.jobId);
  const cancelledJob =
    current && (current.status === "queued" || current.status === "running")
      ? deps.stateStore.cancelActiveJob(job.jobId, {
          completedAt: nowFn().toISOString(),
        }).job
      : (current ?? job);
  deps.eventBus.publish({
    kind: "job_lifecycle",
    jobId: job.jobId,
    ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
    payload: { status: "cancelled", model: job.binding.model },
  });
  settleWaiters(cancelledJob);
}

export async function runWorkerExecutionSlot(options: {
  readonly activeSlots: Map<string, ActiveJobSlot>;
  readonly deps: WorkerPoolDependencies;
  readonly isClosed: () => boolean;
  readonly job: JobRecord;
  readonly mode:
    | { readonly kind: "start" }
    | { readonly kind: "attach"; readonly snapshot: StoredSessionSnapshot };
  readonly nowFn: () => Date;
  readonly pumpQueue: () => void;
  readonly resolveSettled: () => void;
  readonly settleWaiters: (job: JobRecord) => void;
  readonly slot: ActiveJobSlot;
}): Promise<void> {
  const {
    activeSlots,
    deps,
    isClosed,
    job,
    mode,
    nowFn,
    pumpQueue,
    resolveSettled,
    settleWaiters,
    slot,
  } = options;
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
    if (deps.stateStore.isOpen) {
      deps.stateStore.recordEntityEdges([
        { fromRef: `job:${jobId}`, relation: "cites", toRef: mintedRef },
      ]);
    }
  };

  const invocationHook = deps.watchdog.createToolInvocationHook({
    runId: jobId,
    provider: binding.provider,
    getExecution: () => slot.execution,
  });

  const workerHost = deps.createWorkerToolHost({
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
    brief.maxToolRounds ?? deps.config.daemon.workerMaxToolRounds;

  try {
    const backend = deps.resolveBackend(binding);
    let execution: TurnExecution;

    if (mode.kind === "attach") {
      if (!backend.attach) {
        throw new DaemonKernelError(
          "invalid_arguments",
          `Backend '${binding.provider}' does not support attach`,
        );
      }
      if (slot.abortController.signal.aborted || isClosed()) {
        finalizeCancelledBeforeExecution(deps, job, nowFn, settleWaiters);
        return;
      }
      execution = backend.attach(mode.snapshot, {
        maxToolRounds,
        ...(workerHost ? { toolHost: workerHost } : {}),
        toolContext,
      });
    } else {
      const workerPrompt = deps.config.readWorkerPrompt();
      const instructions = buildWorkerInstructions(
        workerPrompt.developerPrompt,
        jobId,
        brief,
      );
      const liveStateXml = buildLiveStateXml(deps.stateStore, {
        viewerKind: "worker",
        viewerId: jobId,
        viewerVisibility: job.visibility,
      });
      const promptBody = `${brief.objective}\n\n${liveStateXml}`;
      const snapshot = await deps.journalStore.inspectRun(jobId);

      // Zero-gap check right after `await inspectRun` before `backend.start()` (`P0-4`)!
      if (slot.abortController.signal.aborted || isClosed()) {
        finalizeCancelledBeforeExecution(deps, job, nowFn, settleWaiters);
        return;
      }

      execution = backend.start(backend.promptInput(promptBody), {
        session: snapshot,
        developerPrompt: instructions,
        sessionFollowingInstruction: workerPrompt.sessionFollowingInstruction,
        foldTriggerChars: deps.config.foldTriggerChars,
        maxToolRounds,
        ...(workerHost ? { toolHost: workerHost } : {}),
        toolContext,
      });
    }

    slot.execution = execution;
    unregisterRouter = deps.router.registerActiveJob(
      jobId,
      binding.provider,
      execution,
    );

    const uncachedCap =
      brief.uncachedTokenBudget ??
      deps.config.daemon.workerUncachedTokenLimit;

    for await (const event of execution.events) {
      deps.eventBus.publish({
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
        const usages = deps.journalStore.getActiveInflightUsages(jobId) ?? [];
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

    const settledJob = await sealWorkerDeliverableAndNotify(
      deps,
      job,
      uncachedBudgetTripped ? "incomplete" : terminalStatusFromStream,
      nowFn().toISOString(),
    );
    if (settledJob) settleWaiters(settledJob);
  } catch (error) {
    if (deps.stateStore.isOpen) {
      const completedAt = nowFn().toISOString();
      const reasonMsg = error instanceof Error ? error.message : String(error);
      const failed = deps.stateStore.settleRunningJob(jobId, {
        status: "failed",
        activeTurnId: null,
        blockedReason: reasonMsg,
        error: toErrorRecord(error),
        completedAt,
      });
      if (failed) {
        if (job.ownerBotId) {
          deps.triggerBatcher.enqueueBotSignal({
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
        deps.eventBus.publish({
          kind: "job_lifecycle",
          jobId,
          ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
          payload: { status: "failed", error: failed.blockedReason ?? "error" },
        });
        settleWaiters(failed);
      } else {
        const concurrentWinner = deps.stateStore.getJob(jobId);
        if (concurrentWinner) settleWaiters(concurrentWinner);
      }
    }
  } finally {
    unregisterRouter?.();
    activeSlots.delete(jobId);
    deps.watchdog.clearRun(jobId);
    if (deps.stateStore.isOpen) {
      deps.stateStore.removeSubscriptionsForSubscriber("job", jobId);
    }
    resolveSettled();
    if (!isClosed() && deps.stateStore.isOpen) {
      pumpQueue();
    }
  }
}
