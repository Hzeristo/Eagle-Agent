import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  Cause,
  type Context,
  Deferred,
  Effect,
  Fiber,
  PartitionedSemaphore,
  Queue,
  Semaphore,
} from "effect";
import {
  assertEntityRef,
  buildTurnDigestPromptSlice,
  encodeNeutralReviewPacket,
  extractPlainTurnText,
  forEachStream,
  formatInlineAndSpill,
  inspectSessionContext,
  isErrnoCode,
  isValidEntityRef,
  resolveTurns,
  sanitizeGeneratedDigest,
  shouldPrewarmTurnDigest,
  toErrorRecord,
  TOOL_CAPABILITY_SCOPES,
  tryPromiseEffect,
  trySyncEffect,
  type BackendProvider,
  type EntityRef,
  type InterruptOutcome,
  type InterruptRequest,
  type JournalRecord,
  type LiveTurnState,
  type LocalToolHost,
  type NormalizedEvent,
  type RunBackend,
  type SessionBinding,
  type SteerReceipt,
  type StoredSessionSnapshot,
  type ToolCapabilityScope,
  type ToolInvocationContext,
  type ToolInvocationHook,
  type TurnCommittedRecord,
  type TurnDigestPromptSlice,
  type TurnExecution,
} from "@mas-chat/protocol";
import type { SidecarGeneratorReturn } from "@mas-chat/backends";
import { resolveAmbientProvider, type AppConfig, type PromptProfile } from "@mas-chat/config";
import { extractRelatedEntityRefs, type BoardStore, type MemoryStore } from "@mas-chat/memory";
import {
  assertSafeId,
  SessionStateError,
  writeJsonAtomically,
  type BotRecord,
  type DeliverableDisposition,
  type EntityEdgeRelation,
  type EpochCarryoverTurn,
  type EpochRecord,
  type EpochRolloverReason,
  type JobBrief,
  type JobRecord,
  type RunJournalStore,
  type SignalRecord,
  type StateStore,
  type TerminalWorkerJobStatus,
  type TriggerDeliveryPolicy,
  type WorkerJobStatus,
  type WorkerVisibility,
} from "@mas-chat/storage";
import {
  DaemonKernelError,
  makeBotCapabilityContext,
  makeKernelRuntime,
  makeWorkerCapabilityContext,
  runScopedCellBurst,
  trackForkedFiber,
  type CapSuspendGate,
  type CellBurstOutcome,
  type DaemonKernelErrorCode,
  type KernelRuntime,
} from "./effect-kernel.js";
import {
  assembleFrozenEpochInstructions,
  buildLiveStateXml,
  composeTurnInputWithTail,
  steerTextItems,
} from "./live-state.js";
import { estimateUsageCostUsd, type ModelRateCard } from "./pricing.js";
import { DEFAULT_RECALL_INLINE_BUDGET_CHARS, type DeliverableArtifact } from "./recall-tool.js";
import type { KernelEventBus, SubscriptionRouter, TriggerBatcher } from "./trigger-bus.js";
import type { KernelWatchdog } from "./watchdog.js";
import { createWorkerToolPack, workerToolDefinition, workerToolOperations } from "./worker-tool.js";

export { createWorkerToolPack, workerToolDefinition, workerToolOperations };

export function sameSessionBinding(a: SessionBinding, b: SessionBinding): boolean {
  return a.provider === b.provider && a.api === b.api && a.model === b.model;
}

export function buildNeutralReviewPrompt(input: {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly EntityRef[];
}): string {
  return encodeNeutralReviewPacket(input);
}

export interface RegisterBotInput {
  readonly binding: SessionBinding;
  readonly botId: string;
  readonly displayName?: string;
  readonly maxToolRounds?: number;
  readonly workerBinding?: SessionBinding;
}

export interface NeutralReviewRequest {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly string[];
  readonly reviewerBotId: string;
}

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

export interface AgentCellDependencies {
  readonly boardStore: BoardStore;
  readonly config: AppConfig;
  readonly createBotToolHost: (botId: string, provider: BackendProvider) => LocalToolHost | undefined;
  readonly createWorkerToolHost: (options: {
    allowedCapabilities: readonly ToolCapabilityScope[];
    allowedRefs: Iterable<string>;
    jobId: string;
    onMintRef?: (ref: EntityRef) => void;
    onToolInvocationAttempt?: ToolInvocationHook;
    provider: SessionBinding["provider"];
  }) => LocalToolHost | undefined;
  readonly customRates?: Readonly<Record<string, ModelRateCard>>;
  readonly eventBus: KernelEventBus;
  readonly generateTurnDigest?: (
    provider: BackendProvider,
    slice: TurnDigestPromptSlice,
  ) => Promise<SidecarGeneratorReturn>;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly now?: () => Date;
  readonly resolveBackend: (binding: SessionBinding) => RunBackend;
  readonly router: SubscriptionRouter;
  readonly runtime?: KernelRuntime;
  readonly stateStore: StateStore;
  readonly triggerBatcher: TriggerBatcher;
  readonly watchdog: KernelWatchdog;
}

type CellKey = `bot:${string}` | `job:${string}`;
type EpochStartPlan =
  | { readonly kind: "open_fresh"; readonly previousEpoch: EpochRecord | undefined }
  | {
      readonly kind: "rollover";
      readonly previousEpoch: EpochRecord;
      readonly reason: Exclude<EpochRolloverReason, "migrated_v3">;
    }
  | { readonly epoch: EpochRecord; readonly kind: "reuse"; readonly snapshot?: StoredSessionSnapshot };

interface PreparedBotTurn {
  readonly backend: RunBackend;
  readonly bot: BotRecord;
  readonly cleanPrompt: string;
  readonly epochPlan: EpochStartPlan;
  readonly preEncodedPrompt?: boolean;
  readonly promptProfile: PromptProfile;
  readonly reviewGroupRef?: EntityRef;
  readonly signal?: AbortSignal;
}

interface ActiveCellSlot {
  readonly actorId: string;
  cancelledBeforeStart: boolean;
  readonly cellKey: CellKey;
  execution?: TurnExecution;
  readonly kind: "bot" | "worker";
  priorSeenBoardRev?: number;
  readonly provider: BackendProvider;
  readonly runId: string;
  readonly settled: Deferred.Deferred<void>;
  readonly stagedSignals: SignalRecord[];
  readonly streamQueue?: Queue.Queue<NormalizedEvent, unknown | Cause.Done>;
}

const FORBIDDEN_WORKER_CAPS = new Set<ToolCapabilityScope>([
  "personal_memory",
  "working_board",
  "worker_control",
]);
const VALID_CAP_SET: ReadonlySet<string> = new Set<string>(TOOL_CAPABILITY_SCOPES);
const BLOCKED_MARKER_RE = /^\s*\[?\s*BLOCKED\s*:\s*(.+?)\]?(?:\n|$)/i;
const STREAM_QUEUE_CAPACITY = 8_192;

const failKernel = (
  code: DaemonKernelErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): Effect.Effect<never, DaemonKernelError> =>
  Effect.fail(new DaemonKernelError(code, message, details));

function assertPosIntOrBriefError(val: number | undefined, field: string): void {
  if (val !== undefined && (!Number.isSafeInteger(val) || val < 1)) {
    throw new DaemonKernelError("invalid_brief", `${field} must be a positive integer`);
  }
}

function buildWorkerInstructions(developerPrompt: string, jobId: string, brief: JobBrief): string {
  const lines = [
    developerPrompt.trim(),
    "",
    `<job_brief id=${JSON.stringify(jobId)}>`,
    `Objective: ${brief.objective.trim()}`,
  ];
  if (brief.refs.length > 0) lines.push(`Authorized Refs: ${brief.refs.join(", ")}`);
  if (brief.rubricRefs?.length) {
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
  const first = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find((l) => l.length > 0);
  if (!first) return fallback;
  return first.length <= 160 ? first : `${first.slice(0, 159).trimEnd()}…`;
}

function recordDeliveredWorkerEdges(
  stateStore: StateStore,
  botId: string,
  turnId: string | undefined,
  records: readonly SignalRecord[],
): void {
  if (!turnId || records.length === 0) return;
  const toRef: EntityRef = `turn:${botId}/${turnId}`;
  const edges = records
    .filter(
      (s): s is SignalRecord & { ref: EntityRef } =>
        s.source === "worker" && typeof s.ref === "string" && s.ref.startsWith("job:"),
    )
    .map((s) => ({ fromRef: s.ref, relation: "delivers_to" as const, toRef }));
  if (edges.length > 0) stateStore.recordEntityEdges(edges);
}

/**
 * Unified First-Class `AgentCell` Execution Engine (`docs/personal-agent-v5-design.md` §1.6 & §2.1).
 * Drives both Resident Bot Cells (`BotCapabilityEnv`) and Scoped Worker Cells (`WorkerCapabilityEnv`)
 * on one shared `ActiveCellSlot` table, `runScopedCellBurst` harness, `PartitionedSemaphore` pool,
 * per-bot `Semaphore`, and `Queue`-backed stream taps.
 */
export class AgentCell {
  readonly #deps: AgentCellDependencies;
  readonly #runtime: KernelRuntime;
  readonly #botLocks = new Map<string, { count: number; readonly sem: Semaphore.Semaphore }>();
  readonly #workerSemaphore: PartitionedSemaphore.PartitionedSemaphore<string>;
  readonly #preparingJobIds = new Set<string>();
  readonly #scheduledJobFibers = new Map<string, Fiber.Fiber<void, never>>();
  readonly #activeCells = new Map<CellKey, ActiveCellSlot>();
  readonly #jobWaiters = new Map<string, Set<Deferred.Deferred<JobRecord>>>();
  readonly #sidecarFibers = new Set<Fiber.Fiber<void, never>>();
  #closing = false;

  constructor(deps: AgentCellDependencies) {
    this.#deps = deps;
    this.#runtime = deps.runtime ?? makeKernelRuntime();
    this.#workerSemaphore = PartitionedSemaphore.makeUnsafe({
      permits: deps.config.daemon.maxConcurrentWorkers,
    });
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  isBotRunning(botId: string): boolean {
    return this.#activeCells.has(`bot:${botId}`);
  }

  isJobRunning(jobId: string): boolean {
    return this.#activeCells.has(`job:${jobId}`);
  }

  inspectLiveBotState(botId: string): LiveTurnState | undefined {
    return this.#activeCells.get(`bot:${botId}`)?.execution?.inspectState();
  }

  #withBotLock<A, E>(botId: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.suspend(() => {
      let entry = this.#botLocks.get(botId);
      if (!entry) {
        entry = { count: 0, sem: Semaphore.makeUnsafe(1) };
        this.#botLocks.set(botId, entry);
      }
      entry.count += 1;
      const locked = entry;
      return locked.sem.withPermits(1)(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            locked.count -= 1;
            if (locked.count === 0 && this.#botLocks.get(botId) === locked) {
              this.#botLocks.delete(botId);
            }
          }),
        ),
      );
    });
  }

  #createDetachedStreamIterable(
    queue: Queue.Queue<NormalizedEvent, unknown | Cause.Done>,
  ): AsyncIterable<NormalizedEvent> {
    let detached = false;
    const detach = (): Promise<IteratorResult<NormalizedEvent, void>> => {
      if (!detached) {
        detached = true;
        this.#runtime.runFork(Queue.shutdown(queue));
      }
      return Promise.resolve({ value: undefined, done: true });
    };
    return {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          detached
            ? Promise.resolve({ value: undefined, done: true })
            : this.#runtime.runPromise(
                Effect.matchEffect(Queue.take(queue), {
                  onSuccess: (value) => Effect.succeed({ value, done: false } as const),
                  onFailure: (err) =>
                    Cause.isDone(err) || detached
                      ? Effect.succeed({ value: undefined, done: true } as const)
                      : Effect.fail(err),
                }),
              ),
        return: () => detach(),
        throw: (err) => {
          void detach();
          return Promise.reject(err);
        },
      }),
    };
  }

  #forkSidecar(effect: Effect.Effect<void, unknown>): void {
    trackForkedFiber(this.#runtime, this.#sidecarFibers, effect);
  }

  #attachCellExecutionEffect(
    binding: SessionBinding,
    snapshot: StoredSessionSnapshot,
    maxToolRounds: number,
    toolHost: LocalToolHost | undefined,
    toolContext: Partial<ToolInvocationContext>,
  ): Effect.Effect<TurnExecution, unknown> {
    return Effect.gen({ self: this }, function* () {
      const backend = yield* trySyncEffect(() => this.#deps.resolveBackend(binding));
      if (!backend.attach) {
        return yield* failKernel(
          "invalid_arguments",
          `Backend '${binding.provider}' does not support attach`,
        );
      }
      return yield* trySyncEffect(() =>
        backend.attach!(snapshot, {
          maxToolRounds,
          ...(toolHost ? { toolHost } : {}),
          toolContext,
        }),
      );
    });
  }

  #preemptCellStepEffect(
    exec: TurnExecution,
    provider: BackendProvider,
    actorId: string,
    targetRef: EntityRef | undefined,
    cleanSteer: string,
    detailKey: "steerPrompt" | "steerText",
  ): Effect.Effect<InterruptOutcome, unknown> {
    const preState = exec.inspectState();
    return tryPromiseEffect(() =>
      exec.interrupt({ kind: "preempt_step", steerItems: steerTextItems(cleanSteer, provider) }),
    ).pipe(
      Effect.tap((outcome) =>
        Effect.sync(() => {
          if (outcome.kind === "preempted_step") {
            this.#deps.stateStore.recordFrictionEvent({
              kind: "step_preempted",
              actorId,
              ...(targetRef ? { targetRef } : {}),
              detail: {
                phase: preState.phase,
                interactionIndex: outcome.interactionIndex,
                visibleChars: preState.visibleChars,
                [detailKey]: cleanSteer,
              },
            });
          }
        }),
      ),
    );
  }

  #runCellBurstPumpEffect<R extends CapSuspendGate>(
    slot: ActiveCellSlot,
    capabilityContext: Context.Context<R>,
    program: Effect.Effect<void, unknown, R>,
    onOutcome: (outcome: CellBurstOutcome<void, unknown>) => void,
    onCleanup: () => void,
  ): Effect.Effect<void> {
    return runScopedCellBurst<void, unknown, R>(program)
      .pipe(
        Effect.provide(capabilityContext),
        Effect.tap((outcome) => Effect.sync(() => onOutcome(outcome))),
        Effect.ensuring(
          Effect.sync(() => {
            try {
              onCleanup();
            } finally {
              Deferred.doneUnsafe(slot.settled, Effect.void);
            }
          }),
        ),
      );
  }

  // -------------------------------------------------------------------------
  // Resident Bot Cell Public API
  // -------------------------------------------------------------------------

  ensureBot(input: RegisterBotInput): Promise<BotRecord> {
    return this.#runtime.runPromise(
      trySyncEffect(() => assertSafeId(input.botId)).pipe(
        Effect.andThen(this.#withBotLock(input.botId, this.#ensureBotEffect(input))),
      ),
    );
  }

  rolloverEpoch(
    botId: string,
    reason: Exclude<EpochRolloverReason, "migrated_v3"> = "manual",
  ): Promise<EpochRecord> {
    return this.#runtime.runPromise(
      this.#withBotLock(
        botId,
        Effect.gen({ self: this }, function* () {
          const bot = yield* this.#requireBotEffect(botId);
          if (this.isBotRunning(botId)) {
            return yield* failKernel(
              "bot_busy",
              `Cannot roll over epoch while bot '${botId}' has an active turn`,
            );
          }
          const prevEpoch = bot.activeEpochId
            ? this.#deps.stateStore.getEpoch(bot.activeEpochId)
            : undefined;
          return yield* this.#openFreshOrRolloverEpochEffect({
            bot,
            previousEpoch: prevEpoch,
            reason,
            emitRolloverEvent: true,
            now: this.#now(),
          });
        }),
      ),
    );
  }

  say(
    botId: string,
    prompt: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ epochId: string; events: AsyncIterable<NormalizedEvent>; turnId: string }> {
    return this.#runtime.runPromise(this.#startBotTurnEffect(botId, prompt, options));
  }

  sayNeutralReview(
    request: NeutralReviewRequest,
  ): Promise<{ epochId: string; events: AsyncIterable<NormalizedEvent>; turnId: string }> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        const cleanQuestion = request.question.trim();
        if (!cleanQuestion) {
          return yield* failKernel("invalid_arguments", "Neutral review question must not be empty");
        }
        const refs = yield* trySyncEffect(() => request.refs.map((r) => assertEntityRef(r)));
        let groupId: string | undefined;
        let reviewGroupRef: EntityRef | undefined;
        if (request.groupId !== undefined) {
          groupId = request.groupId.trim();
          if (!groupId) {
            return yield* failKernel("invalid_arguments", "groupId must not be empty when provided");
          }
          reviewGroupRef = yield* trySyncEffect(() => assertEntityRef(`group:${groupId}`));
        }
        const packet = buildNeutralReviewPrompt({
          question: cleanQuestion,
          refs,
          ...(groupId ? { groupId } : {}),
        });
        return yield* this.#startBotTurnEffect(request.reviewerBotId, packet, {
          preEncodedPrompt: true,
          ...(reviewGroupRef ? { reviewGroupRef } : {}),
        });
      }),
    );
  }

  tryDeliverPendingTriggersMidTurn(botId: string): boolean {
    const slot = this.#activeCells.get(`bot:${botId}`);
    if (!slot?.execution) return false;
    const drained = this.#deps.triggerBatcher.drainBotTriggerBatchXml(botId);
    if (!drained.xml) return false;
    if (!slot.execution.steer(steerTextItems(drained.xml, slot.provider)).accepted) {
      this.#deps.triggerBatcher.requeueBotSignals(drained.records);
      return false;
    }
    slot.stagedSignals.push(...drained.records);
    return true;
  }

  tryDeliverBoardDeltaMidTurn(botId: string, toRevision: number, deltaXml: string): boolean {
    const slot = this.#activeCells.get(`bot:${botId}`);
    if (!slot?.execution || !deltaXml.trim()) return false;
    const epoch = this.#deps.stateStore.getEpoch(slot.runId);
    if (!epoch || epoch.seenBoardRev >= toRevision) return false;
    if (!slot.execution.steer(steerTextItems(deltaXml.trim(), slot.provider)).accepted) {
      return false;
    }
    slot.priorSeenBoardRev ??= epoch.seenBoardRev;
    this.#deps.stateStore.updateEpoch(epoch.epochId, {
      seenBoardRev: toRevision,
      updatedAt: this.#now().toISOString(),
    });
    return true;
  }

  reattachOrphanedEpoch(
    botId: string,
    epochId: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#runtime.runPromise(
      this.#withBotLock(
        botId,
        Effect.gen({ self: this }, function* () {
          const bot = yield* this.#requireBotEffect(botId);
          if (this.isBotRunning(botId)) {
            return yield* failKernel("bot_busy", `Bot '${botId}' already has an active run`);
          }
          const provider = snapshot.metadata.binding.provider;
          const execution = yield* this.#attachCellExecutionEffect(
            snapshot.metadata.binding,
            snapshot,
            bot.maxToolRounds,
            this.#deps.createBotToolHost(botId, provider),
            { actor: "bot", actorId: botId },
          );
          return yield* this.#launchActiveBotCellEffect(bot, epochId, provider, execution);
        }),
      ),
    );
  }

  reattachAndDrainOrphanedEpoch(
    botId: string,
    epochId: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<void> {
    return this.#runtime.runPromise(
      tryPromiseEffect(() => this.reattachOrphanedEpoch(botId, epochId, snapshot)).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const slot = this.#activeCells.get(`bot:${botId}`);
            if (slot) this.#forkSidecar(Deferred.await(slot.settled));
          }),
        ),
        Effect.asVoid,
      ),
    );
  }

  steer(botId: string, text: string): SteerReceipt {
    const clean = text.trim();
    if (!clean) throw new DaemonKernelError("invalid_arguments", "Steer text must not be empty");
    const slot = this.#activeCells.get(`bot:${botId}`);
    if (!slot?.execution) {
      throw new DaemonKernelError("bot_busy", `Bot '${botId}' has no active turn to steer`);
    }
    return slot.execution.steer(steerTextItems(clean, slot.provider));
  }

  interrupt(
    botId: string,
    request:
      | { kind: "coalesce"; mergedPrompt: string }
      | { kind: "preempt_step"; steerPrompt: string }
      | { kind: "abort_turn"; reason?: string },
  ): Promise<InterruptOutcome> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        const slot = this.#activeCells.get(`bot:${botId}`);
        if (!slot?.execution) {
          return yield* failKernel("bot_busy", `Bot '${botId}' has no active turn to interrupt`);
        }
        const bot = yield* this.#requireBotEffect(botId);
        const preState = slot.execution.inspectState();

        if (request.kind === "preempt_step") {
          const targetRef: EntityRef | undefined = preState.turnId
            ? `turn:${bot.botId}/${preState.turnId}`
            : undefined;
          return yield* this.#preemptCellStepEffect(
            slot.execution,
            slot.provider,
            bot.botId,
            targetRef,
            request.steerPrompt.trim(),
            "steerPrompt",
          );
        }

        const rawRequest: InterruptRequest =
          request.kind === "coalesce"
            ? {
                kind: "coalesce",
                mergedInput: (yield* trySyncEffect(() =>
                  this.#deps.resolveBackend(bot.binding),
                )).promptInput(request.mergedPrompt.trim()),
              }
            : { kind: "abort_turn", ...(request.reason ? { reason: request.reason } : {}) };

        const outcome = yield* tryPromiseEffect(() => slot.execution!.interrupt(rawRequest));
        if (outcome.kind === "coalesced") {
          this.#deps.stateStore.recordFrictionEvent({
            kind: "turn_coalesced",
            actorId: bot.botId,
            targetRef: `turn:${bot.botId}/${outcome.turnId}`,
            detail: {
              previousTurnId: preState.turnId ?? null,
              mergedPrompt: request.kind === "coalesce" ? request.mergedPrompt.trim() : "",
            },
          });
        }
        return outcome;
      }),
    );
  }

  flushSidecars(): Promise<void> {
    return this.#runtime.runPromise(this.#flushSidecarsEffect());
  }

  #flushSidecarsEffect(): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      while (self.#sidecarFibers.size > 0) {
        yield* Fiber.awaitAll([...self.#sidecarFibers]);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Scoped Worker Cell Public API
  // -------------------------------------------------------------------------

  resumeQueuedJobs(): void {
    if (this.#closing || !this.#deps.stateStore.isOpen) return;
    for (const job of this.#deps.stateStore.listJobs({ status: "queued", limit: 500 })) {
      this.#scheduleQueuedWorker(job);
    }
  }

  dispatchJob(input: DispatchWorkerJobInput): Promise<JobRecord> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        const created = yield* this.#prepareAndStageJobEffect(input);
        this.#scheduleQueuedWorker(created);
        return this.#deps.stateStore.getJob(created.jobId) ?? created;
      }),
    );
  }

  reattachOrphanedJob(jobId: string, snapshot: StoredSessionSnapshot): Promise<void> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        if (this.#closing || this.isJobRunning(jobId)) return;
        let job = this.#deps.stateStore.getJob(jobId);
        if (!job) return yield* failKernel("unknown_job", `Unknown job '${jobId}'`);
        if (job.status === "queued") {
          job = this.#deps.stateStore.transitionJobQueuedToRunning(jobId, {
            startedAt: this.#now().toISOString(),
          });
        } else if (job.status !== "running") {
          return;
        }
        const slot = yield* this.#registerWorkerCellSlotEffect(job);
        this.#runtime.runFork(
          this.#executeWorkerCellEffect(job, slot, { kind: "attach", snapshot }),
        );
      }),
    );
  }

  steerJob(
    jobId: string,
    message: string,
    mode: "steer" | "preempt_step" = "steer",
  ): Promise<{ accepted: boolean; mode: string }> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        const clean = message.trim();
        if (!clean) {
          return yield* failKernel("invalid_arguments", "Worker steer message must not be empty");
        }
        const job = this.#deps.stateStore.getJob(jobId);
        if (!job) return yield* failKernel("unknown_job", `Unknown job '${jobId}'`);
        const exec = this.#activeCells.get(`job:${jobId}`)?.execution;
        if (!exec) {
          return yield* failKernel(
            "job_not_active",
            `Job '${jobId}' is not currently running (status='${job.status}')`,
          );
        }
        if (mode === "preempt_step") {
          const outcome = yield* this.#preemptCellStepEffect(
            exec,
            job.binding.provider,
            jobId,
            `job:${jobId}`,
            clean,
            "steerText",
          );
          return outcome.kind === "preempted_step"
            ? { accepted: true, mode: "preempted_step" }
            : { accepted: false, mode: outcome.kind };
        }
        return {
          accepted: exec.steer(steerTextItems(clean, job.binding.provider)).accepted,
          mode: "steer",
        };
      }),
    );
  }

  cancelJob(jobId: string): Promise<JobRecord> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        const job = this.#deps.stateStore.getJob(jobId);
        if (!job) return yield* failKernel("unknown_job", `Unknown job '${jobId}'`);

        const slot = this.#activeCells.get(`job:${jobId}`);
        if (slot) {
          slot.cancelledBeforeStart = true;
          if (slot.execution) {
            yield* tryPromiseEffect(() =>
              slot.execution!.interrupt({ kind: "abort_turn", reason: "cancelled" }),
            ).pipe(Effect.ignore);
          }
          yield* Deferred.await(slot.settled);
          return this.#deps.stateStore.getJob(jobId) ?? job;
        }

        const scheduledFiber = this.#scheduledJobFibers.get(jobId);
        if (scheduledFiber) {
          this.#scheduledJobFibers.delete(jobId);
          yield* Fiber.interrupt(scheduledFiber);
        }

        const current = this.#deps.stateStore.getJob(jobId) ?? job;
        if (current.status === "queued" || current.status === "running") {
          const { job: cancelled } = this.#deps.stateStore.cancelActiveJob(jobId, {
            completedAt: this.#now().toISOString(),
          });
          this.#deps.stateStore.removeSubscriptionsForSubscriber("job", jobId);
          this.#deps.eventBus.publish({
            kind: "job_lifecycle",
            jobId,
            ...(current.ownerBotId ? { botId: current.ownerBotId } : {}),
            payload: { status: "cancelled", model: current.binding.model },
          });
          this.#settleJobWaiters(cancelled);
          return cancelled;
        }
        return current;
      }),
    );
  }

  recordDeliverableDisposition(
    jobId: string,
    disposition: Exclude<DeliverableDisposition, "pending">,
  ): JobRecord {
    if (!this.#deps.stateStore.getJob(jobId)) {
      throw new DaemonKernelError("unknown_job", `Unknown job '${jobId}'`);
    }
    const { changed, job } = this.#deps.stateStore.recordTerminalJobDisposition(jobId, disposition);
    if (changed) {
      this.#deps.stateStore.recordFrictionEvent({
        kind: "deliverable_disposition",
        ...(job.ownerBotId ? { actorId: job.ownerBotId } : {}),
        targetRef: `job:${jobId}`,
        detail: { disposition, deliveryPolicy: job.deliveryPolicy, model: job.binding.model },
      });
    }
    return job;
  }

  waitForJobEffect(jobId: string): Effect.Effect<JobRecord, DaemonKernelError> {
    return Effect.gen({ self: this }, function* () {
      const current = this.#deps.stateStore.getJob(jobId);
      if (!current) return yield* failKernel("unknown_job", `Unknown job '${jobId}'`);
      if (current.status !== "queued" && current.status !== "running") return current;
      const waiter = yield* Deferred.make<JobRecord>();
      let set = this.#jobWaiters.get(jobId);
      if (!set) {
        set = new Set();
        this.#jobWaiters.set(jobId, set);
      }
      set.add(waiter);
      return yield* Deferred.await(waiter).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            set?.delete(waiter);
            if (set && set.size === 0 && this.#jobWaiters.get(jobId) === set) {
              this.#jobWaiters.delete(jobId);
            }
          }),
        ),
      );
    });
  }

  waitForJob(jobId: string): Promise<JobRecord> {
    return this.#runtime.runPromise(this.waitForJobEffect(jobId));
  }

  waitForAllSettled(): Promise<void> {
    return this.#runtime.runPromise(
      Effect.gen({ self: this }, function* () {
        while (true) {
          const activeOrQueued = this.#deps.stateStore.listJobs({
            statuses: ["queued", "running"],
            limit: 500,
          });
          const activeWorkers = [...this.#activeCells.values()].filter((s) => s.kind === "worker");
          if (activeOrQueued.length === 0 && activeWorkers.length === 0) return;
          yield* Effect.all(
            [
              ...activeOrQueued.map((j) => this.waitForJobEffect(j.jobId).pipe(Effect.ignore)),
              ...activeWorkers.map((s) => Deferred.await(s.settled)),
            ],
            { concurrency: "unbounded", discard: true },
          );
        }
      }),
    );
  }

  closeEffect(): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      self.#closing = true;
      const queuedFibers = [...self.#scheduledJobFibers.values()];
      self.#scheduledJobFibers.clear();
      if (queuedFibers.length > 0) {
        yield* Effect.forEach(queuedFibers, (f) => Fiber.interrupt(f), {
          concurrency: "unbounded",
          discard: true,
        });
      }
      while (self.#activeCells.size > 0) {
        const running = [...self.#activeCells.values()];
        for (const s of running) s.cancelledBeforeStart = true;
        yield* Effect.forEach(
          running,
          (s) =>
            s.execution
              ? tryPromiseEffect(() =>
                  s.execution!.interrupt({ kind: "abort_turn", reason: "daemon_shutdown" }),
                ).pipe(Effect.ignore)
              : Effect.void,
          { concurrency: "unbounded", discard: true },
        );
        yield* Effect.forEach(running, (s) => Deferred.await(s.settled), {
          concurrency: "unbounded",
          discard: true,
        });
      }
      yield* self.#flushSidecarsEffect();
    });
  }

  close(): Promise<void> {
    return this.#runtime.runPromise(this.closeEffect());
  }

  // -------------------------------------------------------------------------
  // Private Resident Bot Lifecycle
  // -------------------------------------------------------------------------

  #requireBotEffect(botId: string): Effect.Effect<BotRecord, DaemonKernelError> {
    const bot = this.#deps.stateStore.getBot(botId);
    return bot ? Effect.succeed(bot) : failKernel("unknown_bot", `Unknown bot '${botId}'`);
  }

  #ensureBotEffect(input: RegisterBotInput): Effect.Effect<BotRecord, unknown> {
    return Effect.gen({ self: this }, function* () {
      const isRunning = this.isBotRunning(input.botId);
      const now = this.#now();
      const existing = this.#deps.stateStore.getBot(input.botId);
      if (existing && isRunning && !sameSessionBinding(existing.binding, input.binding)) {
        return yield* failKernel(
          "bot_busy",
          `Cannot change binding of bot '${input.botId}' while a turn is active`,
        );
      }

      const bot = this.#deps.stateStore.upsertBot({
        botId: input.botId,
        displayName: input.displayName ?? `${input.botId} (${input.binding.model})`,
        binding: input.binding,
        ...(input.workerBinding ? { workerBinding: input.workerBinding } : {}),
        maxToolRounds: input.maxToolRounds ?? this.#deps.config.daemon.botMaxToolRounds,
        status: existing?.status ?? "idle",
        updatedAt: now.toISOString(),
      });

      const botDir = path.join(this.#deps.stateStore.rootDirectory, "bots", bot.botId);
      yield* tryPromiseEffect(async () => {
        await mkdir(path.join(botDir, "epochs"), { recursive: true });
        await writeJsonAtomically(path.join(botDir, "bot.json"), {
          botId: bot.botId,
          displayName: bot.displayName,
          binding: bot.binding,
          ...(bot.workerBinding ? { workerBinding: bot.workerBinding } : {}),
          maxToolRounds: bot.maxToolRounds,
          createdAt: bot.createdAt,
        });
      });

      const activeEpoch = bot.activeEpochId
        ? this.#deps.stateStore.getEpoch(bot.activeEpochId)
        : undefined;

      if (!activeEpoch || activeEpoch.status !== "active") {
        const opened = yield* this.#openFreshOrRolloverEpochEffect({
          bot,
          previousEpoch: activeEpoch,
          emitRolloverEvent: false,
          now,
        });
        return (
          this.#deps.stateStore.getBot(bot.botId) ?? {
            ...bot,
            activeEpochId: opened.epochId,
            updatedAt: now.toISOString(),
          }
        );
      }

      if (!isRunning && !sameSessionBinding(activeEpoch.binding, bot.binding)) {
        const rolled = yield* this.#openFreshOrRolloverEpochEffect({
          bot,
          previousEpoch: activeEpoch,
          reason: "manual",
          emitRolloverEvent: true,
          now,
        });
        return (
          this.#deps.stateStore.getBot(bot.botId) ?? {
            ...bot,
            activeEpochId: rolled.epochId,
            updatedAt: now.toISOString(),
          }
        );
      }
      return bot;
    });
  }

  #openFreshOrRolloverEpochEffect(options: {
    readonly bot: BotRecord;
    readonly emitRolloverEvent: boolean;
    readonly now: Date;
    readonly previousEpoch?: EpochRecord | undefined;
    readonly reason?: Exclude<EpochRolloverReason, "migrated_v3"> | undefined;
  }): Effect.Effect<EpochRecord, unknown> {
    return Effect.gen({ self: this }, function* () {
      const { bot, emitRolloverEvent, now, previousEpoch, reason } = options;
      let carryover: EpochCarryoverTurn[] = [];

      if (previousEpoch && emitRolloverEvent) {
        const records = yield* tryPromiseEffect<readonly JournalRecord[]>(() =>
          this.#deps.journalStore.readJournal(previousEpoch.epochId),
        ).pipe(
          Effect.catchIf(
            (err) => isErrnoCode(err, "ENOENT"),
            () => Effect.succeed<readonly JournalRecord[]>([]),
          ),
        );
        carryover = records
          .filter((r): r is TurnCommittedRecord => r.kind === "turn.committed" && r.status === "completed")
          .slice(-2)
          .map((rec) => {
            const plain = extractPlainTurnText(rec, previousEpoch.binding.provider);
            return {
              turnId: rec.turnId,
              userText: plain.userText.slice(0, 600),
              assistantText: plain.assistantText.slice(0, 1_200),
            };
          });
      }

      const epochId = `ep-${bot.botId}-${randomUUID().slice(0, 8)}`;
      const nowIso = now.toISOString();
      yield* tryPromiseEffect(() =>
        this.#deps.journalStore.createRunJournal(epochId, bot.binding, {
          directory: this.#deps.journalStore.epochDirectory(bot.botId, epochId),
          now,
        }),
      );

      const nextEpoch = yield* trySyncEffect(() =>
        this.#deps.stateStore.runInTransaction(() => {
          if (previousEpoch && previousEpoch.status === "active") {
            this.#deps.stateStore.archiveActiveEpoch(previousEpoch.epochId, {
              status: "rolled_over",
              ...(reason ? { rolloverReason: reason } : {}),
              closedAt: nowIso,
              updatedAt: nowIso,
            });
          }
          const boardRev = this.#deps.stateStore.getCurrentBoardRevision();
          const created = this.#deps.stateStore.createEpoch({
            epochId,
            botId: bot.botId,
            binding: bot.binding,
            status: "active",
            initialBoardRev: boardRev,
            seenBoardRev: boardRev,
            ...(previousEpoch ? { previousEpochId: previousEpoch.epochId } : {}),
            ...(carryover.length > 0 ? { carryover } : {}),
            createdAt: nowIso,
            updatedAt: nowIso,
            setAsActive: true,
          });
          if (previousEpoch && emitRolloverEvent) {
            this.#deps.stateStore.recordEntityEdges([
              {
                fromRef: `epoch:${created.epochId}`,
                relation: "supersedes",
                toRef: `epoch:${previousEpoch.epochId}`,
              },
            ]);
          }
          return created;
        }),
      );

      if (emitRolloverEvent) {
        this.#deps.eventBus.publish({
          kind: "epoch_rolled_over",
          botId: bot.botId,
          epochId: nextEpoch.epochId,
          payload: {
            reason: reason ?? "manual",
            previousEpochId: previousEpoch?.epochId ?? null,
            seq: nextEpoch.seq,
          },
        });
      }
      return nextEpoch;
    });
  }

  #startBotTurnEffect(
    botId: string,
    prompt: string,
    options?: { preEncodedPrompt?: boolean; reviewGroupRef?: EntityRef; signal?: AbortSignal },
  ): Effect.Effect<
    { epochId: string; events: AsyncIterable<NormalizedEvent>; turnId: string },
    unknown
  > {
    return this.#withBotLock(
      botId,
      Effect.gen({ self: this }, function* () {
        const prepared = yield* this.#prepareBotTurnEffect(botId, prompt, options);
        const started = yield* this.#commitBotTurnStartEffect(prepared);
        const events = yield* this.#launchActiveBotCellEffect(
          started.bot,
          started.epoch.epochId,
          started.epoch.binding.provider,
          started.execution,
        );
        return { epochId: started.epoch.epochId, turnId: started.turnId, events };
      }),
    );
  }

  #prepareBotTurnEffect(
    botId: string,
    prompt: string,
    options?: { preEncodedPrompt?: boolean; reviewGroupRef?: EntityRef; signal?: AbortSignal },
  ): Effect.Effect<PreparedBotTurn, unknown> {
    return Effect.gen({ self: this }, function* () {
      const cleanPrompt = prompt.trim();
      if (!cleanPrompt) return yield* failKernel("invalid_arguments", "Bot prompt must not be empty");
      const bot = yield* this.#requireBotEffect(botId);
      if (this.isBotRunning(botId)) {
        return yield* failKernel(
          "bot_busy",
          `Bot '${botId}' is already executing a turn; use steer() or interrupt() for full-duplex course correction`,
        );
      }

      const now = this.#now();
      const existingEpoch = bot.activeEpochId
        ? this.#deps.stateStore.getEpoch(bot.activeEpochId)
        : undefined;
      const promptProfile = yield* trySyncEffect(() => this.#deps.config.readPrompt());
      let epochPlan: EpochStartPlan;
      let targetBinding: SessionBinding = bot.binding;

      if (!existingEpoch || existingEpoch.status !== "active") {
        epochPlan = { kind: "open_fresh", previousEpoch: existingEpoch };
      } else if (!sameSessionBinding(existingEpoch.binding, bot.binding)) {
        epochPlan = { kind: "rollover", previousEpoch: existingEpoch, reason: "manual" };
      } else if (existingEpoch.turnCount === 0) {
        epochPlan = { kind: "reuse", epoch: existingEpoch };
        targetBinding = existingEpoch.binding;
      } else {
        const lastMs = Date.parse(existingEpoch.updatedAt);
        const currentBoardRev = this.#deps.stateStore.getCurrentBoardRevision();
        if (
          Number.isFinite(lastMs) &&
          now.getTime() - lastMs >= this.#deps.config.daemon.epochIdleRolloverMs &&
          existingEpoch.seenBoardRev < currentBoardRev
        ) {
          epochPlan = { kind: "rollover", previousEpoch: existingEpoch, reason: "idle" };
        } else {
          const snapshot = yield* tryPromiseEffect(() =>
            this.#deps.journalStore.inspectRun(existingEpoch.epochId),
          );
          const probeSpecs = this.#deps.createBotToolHost(
            bot.botId,
            snapshot.metadata.binding.provider,
          )?.specs;
          const inspection = inspectSessionContext(snapshot.records, snapshot.metadata.binding, {
            foldTriggerChars: this.#deps.config.foldTriggerChars,
            ...(existingEpoch.frozenInstructions
              ? { developerPrompt: existingEpoch.frozenInstructions }
              : {}),
            ...(promptProfile.sessionFollowingInstruction
              ? { sessionFollowingInstruction: promptProfile.sessionFollowingInstruction }
              : {}),
            ...(probeSpecs ? { customSpecs: probeSpecs } : {}),
          });
          if (
            inspection.systemInstructionChars + inspection.totals.outboundChars >=
            this.#deps.config.daemon.epochCeilingChars
          ) {
            epochPlan = { kind: "rollover", previousEpoch: existingEpoch, reason: "ceiling" };
          } else {
            epochPlan = { kind: "reuse", epoch: existingEpoch, snapshot };
            targetBinding = existingEpoch.binding;
          }
        }
      }

      const backend = yield* trySyncEffect(() => this.#deps.resolveBackend(targetBinding));
      return {
        bot,
        cleanPrompt,
        epochPlan,
        backend,
        promptProfile,
        ...(options?.preEncodedPrompt ? { preEncodedPrompt: true } : {}),
        ...(options?.reviewGroupRef ? { reviewGroupRef: options.reviewGroupRef } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      };
    });
  }

  #commitBotTurnStartEffect(prepared: PreparedBotTurn): Effect.Effect<
    { readonly bot: BotRecord; readonly epoch: EpochRecord; readonly execution: TurnExecution; readonly turnId: string },
    unknown
  > {
    return Effect.gen({ self: this }, function* () {
      const { backend, bot, cleanPrompt, epochPlan, promptProfile } = prepared;
      let curEpoch =
        epochPlan.kind === "reuse"
          ? epochPlan.epoch
          : yield* this.#openFreshOrRolloverEpochEffect({
              bot,
              previousEpoch: epochPlan.previousEpoch,
              ...(epochPlan.kind === "rollover" ? { reason: epochPlan.reason } : {}),
              emitRolloverEvent: epochPlan.kind === "rollover",
              now: this.#now(),
            });

      let frozenInstructions = curEpoch.frozenInstructions;
      const priorTurnSeenBoardRev = curEpoch.seenBoardRev;
      let seenBoardRev = curEpoch.seenBoardRev;
      let boardDelta: string | null = null;

      if (frozenInstructions === undefined) {
        const [memPromptBlock, boardSnap] = yield* Effect.all(
          [
            tryPromiseEffect(() => this.#deps.memoryStore.buildEpochMemorySnapshot()),
            tryPromiseEffect(() => this.#deps.boardStore.buildEpochBoardSnapshot()),
          ],
          { concurrency: "unbounded" },
        );
        frozenInstructions = assembleFrozenEpochInstructions({
          developerPrompt: promptProfile.developerPrompt,
          memoryPromptBlock: memPromptBlock,
          boardPromptBlock: boardSnap.promptBlock,
        });
        seenBoardRev = boardSnap.revision;
        curEpoch = this.#deps.stateStore.updateEpoch(curEpoch.epochId, {
          frozenInstructions,
          seenBoardRev,
          updatedAt: this.#now().toISOString(),
        });
      } else {
        const currentBoardSnap = yield* tryPromiseEffect(() => this.#deps.boardStore.read());
        boardDelta =
          seenBoardRev < currentBoardSnap.revision
            ? yield* tryPromiseEffect(() => this.#deps.boardStore.computeDeltaSince(seenBoardRev))
            : null;
        if (seenBoardRev !== currentBoardSnap.revision) {
          seenBoardRev = currentBoardSnap.revision;
          curEpoch = this.#deps.stateStore.updateEpoch(curEpoch.epochId, {
            seenBoardRev,
            updatedAt: this.#now().toISOString(),
          });
        }
      }

      const snapshot =
        (epochPlan.kind === "reuse" ? epochPlan.snapshot : undefined) ??
        (yield* tryPromiseEffect(() => this.#deps.journalStore.inspectRun(curEpoch.epochId)));
      const toolHost = this.#deps.createBotToolHost(bot.botId, curEpoch.binding.provider);
      const liveState = buildLiveStateXml(this.#deps.stateStore, {
        viewerKind: "bot",
        viewerId: bot.botId,
      });

      const drainedSignals = this.#deps.triggerBatcher.drainBotTriggerBatchXml(bot.botId);
      const composedPrompt = composeTurnInputWithTail({
        userPrompt: cleanPrompt,
        ...(prepared.preEncodedPrompt ? { preEncodedPrompt: true } : {}),
        ...(curEpoch.turnCount === 0 && curEpoch.carryover.length > 0
          ? {
              carryover: curEpoch.carryover,
              ...(curEpoch.previousEpochId ? { previousEpochId: curEpoch.previousEpochId } : {}),
            }
          : {}),
        boardDelta,
        triggerBatch: drainedSignals.xml,
        liveState,
      });

      const execution = yield* trySyncEffect(() =>
        backend.start(backend.promptInput(composedPrompt), {
          session: snapshot,
          developerPrompt: frozenInstructions,
          sessionFollowingInstruction: promptProfile.sessionFollowingInstruction,
          foldTriggerChars: this.#deps.config.foldTriggerChars,
          maxToolRounds: bot.maxToolRounds,
          ...(prepared.signal ? { signal: prepared.signal } : {}),
          ...(toolHost ? { toolHost } : {}),
          toolContext: { actor: "bot", actorId: bot.botId },
        }),
      ).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            this.#deps.triggerBatcher.requeueBotSignals(drainedSignals.records);
            if (boardDelta !== null && curEpoch.seenBoardRev !== priorTurnSeenBoardRev) {
              this.#deps.stateStore.updateEpoch(curEpoch.epochId, {
                seenBoardRev: priorTurnSeenBoardRev,
                updatedAt: this.#now().toISOString(),
              });
            }
          }),
        ),
      );

      const turnId = execution.turnId ?? "";
      recordDeliveredWorkerEdges(this.#deps.stateStore, bot.botId, turnId, drainedSignals.records);
      if (prepared.reviewGroupRef && turnId) {
        this.#deps.stateStore.recordEntityEdges([
          {
            fromRef: `turn:${bot.botId}/${turnId}`,
            relation: "related_to",
            toRef: prepared.reviewGroupRef,
          },
        ]);
      }
      return { bot, epoch: curEpoch, execution, turnId };
    });
  }

  #launchActiveBotCellEffect(
    bot: BotRecord,
    epochId: string,
    provider: BackendProvider,
    execution: TurnExecution,
  ): Effect.Effect<AsyncIterable<NormalizedEvent>> {
    return Effect.gen({ self: this }, function* () {
      const cellKey: CellKey = `bot:${bot.botId}`;
      const settled = yield* Deferred.make<void>();
      const streamQueue = yield* Queue.sliding<NormalizedEvent, unknown | Cause.Done>(
        STREAM_QUEUE_CAPACITY,
      );
      const slot: ActiveCellSlot = {
        cellKey,
        kind: "bot",
        actorId: bot.botId,
        runId: epochId,
        provider,
        execution,
        cancelledBeforeStart: false,
        stagedSignals: [],
        settled,
        streamQueue,
      };
      this.#activeCells.set(cellKey, slot);
      const nowIso = this.#now().toISOString();
      this.#deps.stateStore.updateBotState(bot.botId, { status: "running", updatedAt: nowIso });

      let completed = false;
      const commitConsumedMidTurnState = (): void => {
        if (!this.#deps.stateStore.isOpen || execution.inspectState().pendingSteerCount !== 0) {
          return;
        }
        if (slot.stagedSignals.length > 0) {
          recordDeliveredWorkerEdges(
            this.#deps.stateStore,
            bot.botId,
            execution.turnId,
            slot.stagedSignals.splice(0),
          );
        }
        delete slot.priorSeenBoardRev;
      };

      this.#runtime.runFork(
        this.#runCellBurstPumpEffect(
          slot,
          makeBotCapabilityContext(bot.botId, nowIso),
          forEachStream(execution.events, (event) =>
            Effect.sync(() => {
              commitConsumedMidTurnState();
              this.#deps.eventBus.publish({
                kind: "bot_turn_event",
                botId: bot.botId,
                epochId,
                payload: event,
              });
              if (event.kind === "terminal" && event.status === "completed") completed = true;
              Queue.offerUnsafe(streamQueue, event);
            }),
          ),
          (outcome) => {
            if (outcome._tag === "Failed") {
              Queue.failCauseUnsafe(streamQueue, Cause.fail(outcome.error));
            } else {
              Queue.endUnsafe(streamQueue);
            }
          },
          () => {
            try {
              commitConsumedMidTurnState();
              if (this.#deps.stateStore.isOpen) {
                if (slot.stagedSignals.length > 0) {
                  this.#deps.triggerBatcher.requeueBotSignals(slot.stagedSignals.splice(0));
                }
                if (slot.priorSeenBoardRev !== undefined) {
                  this.#deps.stateStore.updateEpoch(epochId, {
                    seenBoardRev: slot.priorSeenBoardRev,
                    updatedAt: this.#now().toISOString(),
                  });
                  delete slot.priorSeenBoardRev;
                }
              }
            } finally {
              if (this.#activeCells.get(cellKey) === slot) {
                this.#activeCells.delete(cellKey);
                if (this.#deps.stateStore.isOpen) {
                  this.#deps.stateStore.updateBotState(bot.botId, {
                    status: "idle",
                    updatedAt: this.#now().toISOString(),
                  });
                }
              }
              if (
                completed &&
                !this.#closing &&
                this.#deps.generateTurnDigest &&
                this.#deps.stateStore.isOpen
              ) {
                this.#forkSidecar(this.#maybePrewarmEpochDigestEffect(bot, epochId));
              }
            }
          },
        ),
      );
      return this.#createDetachedStreamIterable(streamQueue);
    });
  }

  #maybePrewarmEpochDigestEffect(bot: BotRecord, epochId: string): Effect.Effect<void, unknown> {
    if (!this.#deps.generateTurnDigest || this.#deps.config.foldTriggerChars === null) {
      return Effect.void;
    }
    const generateDigest = this.#deps.generateTurnDigest;
    return tryPromiseEffect(async () => {
      const records = await this.#deps.journalStore.readJournal(epochId);
      const target = resolveTurns(records).findLast((t) => t.status === "completed");
      if (!target || !shouldPrewarmTurnDigest(target, bot.binding.provider)) return;

      const customSpecs = this.#deps.createBotToolHost(bot.botId, bot.binding.provider)?.specs;
      const slice = buildTurnDigestPromptSlice(target, bot.binding.provider, customSpecs);
      const generated = await generateDigest(bot.binding.provider, slice);
      const clean =
        typeof generated === "string" ? sanitizeGeneratedDigest(generated) : generated?.text;
      const usage =
        typeof generated === "object" && generated !== null ? generated.usage : undefined;
      if (!clean || !this.#deps.stateStore.isOpen) return;

      const wrote = await this.#deps.journalStore.setTurnDigest(epochId, target.turnId, clean, {
        ...(usage ? { usage } : {}),
      });
      if (wrote && usage && this.#deps.stateStore.isOpen) {
        const model =
          this.#deps.config.providers[bot.binding.provider].titleModel ?? bot.binding.model;
        this.#deps.stateStore.recordUsage({
          role: "sidecar",
          ownerId: bot.botId,
          turnId: target.turnId,
          provider: bot.binding.provider,
          model,
          usage,
          estimatedCostUsd: estimateUsageCostUsd(
            bot.binding.provider,
            model,
            usage,
            this.#deps.customRates,
          ),
          createdAt: this.#now().toISOString(),
        });
      }
    });
  }

  // -------------------------------------------------------------------------
  // Private Scoped Worker Staging, Partitioned Pool & Burst Execution
  // -------------------------------------------------------------------------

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
    return { provider: profile.provider, api: profile.api, model: profile.model } as SessionBinding;
  }

  #prepareAndStageJobEffect(input: DispatchWorkerJobInput): Effect.Effect<JobRecord, unknown> {
    return Effect.gen({ self: this }, function* () {
      const preflight = yield* trySyncEffect(() => {
        const now = this.#now();
        const objective = input.objective.trim();
        if (!objective) {
          throw new DaemonKernelError("invalid_brief", "Worker JobBrief objective must not be empty");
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
          groupId = input.groupId.trim();
          if (!groupId) {
            throw new DaemonKernelError("invalid_brief", "groupId must not be empty when provided");
          }
          groupRef = assertEntityRef(`group:${groupId}`);
        }
        if (input.sourceTurnRef !== undefined) assertEntityRef(input.sourceTurnRef);
        assertPosIntOrBriefError(input.maxToolRounds, "maxToolRounds");
        assertPosIntOrBriefError(input.uncachedTokenBudget, "uncachedTokenBudget");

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
        const rubricRefs = [...new Set((input.rubricRefs ?? []).map((r) => assertEntityRef(r)))];
        const requestedCaps = input.allowedCapabilities ?? ["public_web", "graph_recall"];
        for (const cap of requestedCaps) {
          if (!VALID_CAP_SET.has(cap)) {
            throw new DaemonKernelError("invalid_brief", `Unknown capability scope '${String(cap)}'`);
          }
          if (FORBIDDEN_WORKER_CAPS.has(cap)) {
            throw new DaemonKernelError(
              "invalid_brief",
              `Worker jobs cannot be granted capability '${cap}' (depth=1 non-personalized isolation)`,
            );
          }
        }
        return { now, objective, jobId, groupId, groupRef, refs, rubricRefs, requestedCaps };
      });

      const { now, objective, jobId, groupId, groupRef, refs, rubricRefs, requestedCaps } = preflight;
      this.#preparingJobIds.add(jobId);

      return yield* Effect.gen({ self: this }, function* () {
        if (rubricRefs.length > 0) {
          const memIndex = yield* tryPromiseEffect(() => this.#deps.memoryStore.inspectIndex());
          const validRubrics = new Set(
            memIndex.topics.filter((t) => t.kind === "rubric").map((t) => t.ref),
          );
          for (const rRef of rubricRefs) {
            if (!validRubrics.has(rRef)) {
              return yield* failKernel(
                "invalid_brief",
                `rubricRef '${rRef}' must reference an existing 'topics/*.md' file with frontmatter kind: "rubric"`,
              );
            }
          }
        }

        const binding = yield* trySyncEffect(() => {
          const resolved = input.binding ?? this.#resolveDefaultWorkerBinding(input.ownerBotId);
          this.#deps.resolveBackend(resolved);
          this.#deps.config.readWorkerPrompt();
          if (this.#deps.stateStore.getJob(jobId)) {
            throw new SessionStateError(`Job '${jobId}' already exists`, "conflict");
          }
          return resolved;
        });

        const brief: JobBrief = {
          objective,
          refs,
          ...(rubricRefs.length > 0 ? { rubricRefs } : {}),
          allowedCapabilities: [...requestedCaps],
          ...(input.scopeKeys?.length ? { scopeKeys: [...new Set(input.scopeKeys)] } : {}),
          maxToolRounds: input.maxToolRounds ?? this.#deps.config.daemon.workerMaxToolRounds,
          uncachedTokenBudget:
            input.uncachedTokenBudget ?? this.#deps.config.daemon.workerUncachedTokenLimit,
        };
        const visibility = input.visibility ?? "standard";
        const deliveryPolicy = input.deliveryPolicy ?? "notify";
        const createdAtIso = now.toISOString();
        const jobDir = this.#deps.journalStore.jobDirectory(jobId);

        yield* tryPromiseEffect(async () => {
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
        });

        const job = yield* trySyncEffect(() =>
          this.#deps.stateStore.runInTransaction(() => {
            const created = this.#deps.stateStore.createJob({
              jobId,
              ...(input.ownerBotId ? { ownerBotId: input.ownerBotId } : {}),
              ...(input.sourceTurnRef ? { sourceTurnRef: input.sourceTurnRef } : {}),
              ...(groupId ? { groupId } : {}),
              visibility,
              deliveryPolicy,
              binding,
              brief,
              seenBoardRev: this.#deps.stateStore.getCurrentBoardRevision(),
              createdAt: createdAtIso,
            });

            const autoScopes = new Set<string>([`job:${jobId}`]);
            if (created.visibility !== "isolated") {
              for (const ref of refs) if (ref.startsWith("board#")) autoScopes.add(ref);
              for (const key of brief.scopeKeys ?? []) autoScopes.add(key);
            }
            this.#deps.stateStore.addSubscriptions("job", jobId, [...autoScopes]);

            const jobEntityRef: EntityRef = `job:${jobId}`;
            const edges: Array<{ fromRef: EntityRef; relation: EntityEdgeRelation; toRef: EntityRef }> = [
              ...(input.sourceTurnRef
                ? [{ fromRef: jobEntityRef, relation: "spawned_by" as const, toRef: input.sourceTurnRef }]
                : []),
              ...(groupRef
                ? [{ fromRef: jobEntityRef, relation: "related_to" as const, toRef: groupRef }]
                : []),
              ...rubricRefs.map((toRef) => ({ fromRef: jobEntityRef, relation: "uses_rubric" as const, toRef })),
              ...refs.map((toRef) => ({ fromRef: jobEntityRef, relation: "cites" as const, toRef })),
            ];
            this.#deps.stateStore.recordEntityEdges(edges);
            return created;
          }),
        );

        this.#deps.eventBus.publish({
          kind: "job_lifecycle",
          jobId,
          ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
          payload: { status: "queued", model: binding.model },
        });
        return job;
      }).pipe(Effect.ensuring(Effect.sync(() => void this.#preparingJobIds.delete(jobId))));
    });
  }

  #registerWorkerCellSlotEffect(job: JobRecord): Effect.Effect<ActiveCellSlot> {
    return Effect.map(Deferred.make<void>(), (settled) => {
      const cellKey: CellKey = `job:${job.jobId}`;
      const slot: ActiveCellSlot = {
        cellKey,
        kind: "worker",
        actorId: job.jobId,
        runId: job.jobId,
        provider: job.binding.provider,
        cancelledBeforeStart: false,
        stagedSignals: [],
        settled,
      };
      this.#activeCells.set(cellKey, slot);
      return slot;
    });
  }

  #scheduleQueuedWorker(job: JobRecord): void {
    const { jobId } = job;
    if (
      this.#closing ||
      !this.#deps.stateStore.isOpen ||
      this.#scheduledJobFibers.has(jobId) ||
      this.isJobRunning(jobId)
    ) {
      return;
    }
    const partitionKey = job.ownerBotId ?? job.groupId ?? jobId;
    const fiber = this.#runtime.runFork(
      this.#workerSemaphore
        .withPermits(partitionKey, 1)(
          Effect.gen({ self: this }, function* () {
            this.#scheduledJobFibers.delete(jobId);
            if (this.#closing || !this.#deps.stateStore.isOpen) return;
            const runningJob = yield* trySyncEffect(() =>
              this.#deps.stateStore.transitionJobQueuedToRunning(jobId, {
                startedAt: this.#now().toISOString(),
              }),
            ).pipe(Effect.option);
            if (runningJob._tag === "None") return;

            const slot = yield* this.#registerWorkerCellSlotEffect(runningJob.value);
            this.#deps.eventBus.publish({
              kind: "job_lifecycle",
              jobId: runningJob.value.jobId,
              ...(runningJob.value.ownerBotId ? { botId: runningJob.value.ownerBotId } : {}),
              payload: { status: "running", model: runningJob.value.binding.model },
            });
            yield* this.#executeWorkerCellEffect(runningJob.value, slot, { kind: "start" });
          }),
        )
        .pipe(Effect.ensuring(Effect.sync(() => void this.#scheduledJobFibers.delete(jobId)))),
    );
    if (!this.isJobRunning(jobId) && this.#deps.stateStore.getJob(jobId)?.status === "queued") {
      this.#scheduledJobFibers.set(jobId, fiber);
    }
  }

  #executeWorkerCellEffect(
    job: JobRecord,
    slot: ActiveCellSlot,
    mode: { readonly kind: "start" } | { readonly kind: "attach"; readonly snapshot: StoredSessionSnapshot },
  ): Effect.Effect<void> {
    const { jobId, binding, brief } = job;
    const liveAllowedRefs = new Set<string>([...brief.refs, ...(brief.rubricRefs ?? [])]);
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
    const toolContext: Partial<ToolInvocationContext> = {
      actor: "worker",
      actorId: jobId,
      allowedCapabilities: new Set(allowedCaps),
      allowedRefs: liveAllowedRefs,
      mintAuthorizedRef: onMintRef,
      onToolInvocationAttempt: invocationHook,
    };
    const maxToolRounds = brief.maxToolRounds ?? this.#deps.config.daemon.workerMaxToolRounds;
    let unregisterRouter: (() => void) | undefined;

    return this.#runCellBurstPumpEffect(
      slot,
      makeWorkerCapabilityContext(jobId, this.#now().toISOString()),
      Effect.gen({ self: this }, function* () {
        let execution: TurnExecution;
        if (mode.kind === "attach") {
          if (slot.cancelledBeforeStart || this.#closing) {
            this.#finalizeCancelledBeforeExecution(job);
            return;
          }
          execution = yield* this.#attachCellExecutionEffect(
            binding,
            mode.snapshot,
            maxToolRounds,
            workerHost,
            toolContext,
          );
        } else {
          const [backend, workerPrompt] = yield* trySyncEffect(() => [
            this.#deps.resolveBackend(binding),
            this.#deps.config.readWorkerPrompt(),
          ] as const);
          const instructions = buildWorkerInstructions(workerPrompt.developerPrompt, jobId, brief);
          const liveStateXml = buildLiveStateXml(this.#deps.stateStore, {
            viewerKind: "worker",
            viewerId: jobId,
            viewerVisibility: job.visibility,
          });
          const snapshot = yield* tryPromiseEffect(() => this.#deps.journalStore.inspectRun(jobId));
          if (slot.cancelledBeforeStart || this.#closing) {
            this.#finalizeCancelledBeforeExecution(job);
            return;
          }
          execution = yield* trySyncEffect(() =>
            backend.start(backend.promptInput(`${brief.objective}\n\n${liveStateXml}`), {
              session: snapshot,
              developerPrompt: instructions,
              sessionFollowingInstruction: workerPrompt.sessionFollowingInstruction,
              foldTriggerChars: this.#deps.config.foldTriggerChars,
              maxToolRounds,
              ...(workerHost ? { toolHost: workerHost } : {}),
              toolContext,
            }),
          );
        }

        slot.execution = execution;
        unregisterRouter = this.#deps.router.registerActiveJob(jobId, binding.provider, execution);

        const uncachedCap =
          brief.uncachedTokenBudget ?? this.#deps.config.daemon.workerUncachedTokenLimit;
        let uncachedBudgetTripped = false;
        let terminalStatusFromStream: WorkerJobStatus = "completed";

        yield* forEachStream(execution.events, (event) =>
          Effect.sync(() => {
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
              let cumulativeUncached = 0;
              for (const u of this.#deps.journalStore.getActiveInflightUsages(jobId) ?? []) {
                if (u) cumulativeUncached += Math.max(0, u.inputTokens - u.cachedInputTokens);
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
            if (event.kind === "terminal") terminalStatusFromStream = event.status;
          }),
        );

        const settledJob = yield* this.#sealDeliverableAndNotifyEffect(
          job,
          uncachedBudgetTripped ? "incomplete" : terminalStatusFromStream,
          this.#now().toISOString(),
        );
        if (settledJob) this.#settleJobWaiters(settledJob);
      }),
      (outcome) => {
        if (outcome._tag !== "Failed" || !this.#deps.stateStore.isOpen) return;
        const error = outcome.error;
        const completedAt = this.#now().toISOString();
        const reasonMsg = error instanceof Error ? error.message : String(error);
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
            payload: { status: "failed", error: failed.blockedReason ?? "error" },
          });
          this.#settleJobWaiters(failed);
        } else {
          const winner = this.#deps.stateStore.getJob(jobId);
          if (winner) this.#settleJobWaiters(winner);
        }
      },
      () => {
        unregisterRouter?.();
        this.#activeCells.delete(slot.cellKey);
        this.#deps.watchdog.clearRun(jobId);
        if (this.#deps.stateStore.isOpen) {
          this.#deps.stateStore.removeSubscriptionsForSubscriber("job", jobId);
          if (!this.#closing) this.resumeQueuedJobs();
        }
      },
    );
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

  #sealDeliverableAndNotifyEffect(
    job: JobRecord,
    rawTerminalStatus: WorkerJobStatus,
    completedAt: string,
  ): Effect.Effect<JobRecord | undefined, unknown> {
    return tryPromiseEffect(async () => {
      const { jobId, binding } = job;
      const records = await this.#deps.journalStore.readJournal(jobId);
      const lastTurn = resolveTurns(records).at(-1);
      const committedRecord = [...records].reverse().find((r) => r.kind === "turn.committed");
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

      const citedRefs = extractRelatedEntityRefs(assistantText).filter((r): r is EntityRef =>
        isValidEntityRef(r),
      );
      const jobRef: EntityRef = `job:${jobId}`;
      this.#deps.stateStore.recordEntityEdges(
        citedRefs.map((toRef) => ({ fromRef: jobRef, relation: "cites" as const, toRef })),
      );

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
      await writeJsonAtomically(
        path.join(this.#deps.journalStore.jobDirectory(jobId), "deliverable.json"),
        artifact,
      );

      const inlineSpill = formatInlineAndSpill({
        ref: jobRef,
        content: artifact.content,
        summary,
        relatedRefs: this.#deps.stateStore.getOneHopRelatedRefs(jobRef),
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
      if (!sealedJob) return this.#deps.stateStore.getJob(jobId);

      if (job.ownerBotId) {
        const isBlocked = finalStatus === "blocked";
        const tag = isBlocked ? "worker_blocked" : "worker_deliverable";
        this.#deps.triggerBatcher.enqueueBotSignal({
          source: "worker",
          kind: tag,
          targetBotId: job.ownerBotId,
          deliveryPolicy: isBlocked ? "notify" : job.deliveryPolicy,
          ref: jobRef,
          payload: {
            jobId,
            status: finalStatus,
            summary,
            ...(blockedReason ? { blockedReason } : {}),
            spilledChars: inlineSpill.spilledChars,
            formattedBlock: `<${tag} job=${JSON.stringify(jobId)} status=${JSON.stringify(finalStatus)}>\n${inlineSpill.formattedBlock}\n</${tag}>`,
          },
        });
      }

      this.#deps.eventBus.publish({
        kind: "job_lifecycle",
        jobId,
        ...(job.ownerBotId ? { botId: job.ownerBotId } : {}),
        payload: { status: finalStatus, summary, spilledChars: inlineSpill.spilledChars },
      });
      return sealedJob;
    });
  }

  #settleJobWaiters(job: JobRecord): void {
    const waiters = this.#jobWaiters.get(job.jobId);
    if (!waiters) return;
    this.#jobWaiters.delete(job.jobId);
    for (const waiter of waiters) Deferred.doneUnsafe(waiter, Effect.succeed(job));
  }
}
