import path from "node:path";
import type {
  BackendProvider,
  EntityRef,
  JsonObject,
  LocalToolHost,
  ProtocolToolSpec,
  RecallActorKind,
  ToolCapabilityScope,
  ToolInvocationHook,
  ToolPack,
} from "@mas-chat/protocol";
import {
  createBackendRegistry,
  type BackendFactories,
  type BackendRequestObservers,
} from "@mas-chat/backends";
import {
  SEED_READING_CRAFT_TOPIC_PATH,
  type AppConfig,
} from "@mas-chat/config";
import {
  BoardStore,
  createTranscriptSearchPort,
  MemoryStore,
  type BoardMutationEvent,
} from "@mas-chat/memory";
import {
  RunJournalStore,
  StateStore,
  type BotRecord,
  type JobRecord,
  type UsageRoleRollup,
} from "@mas-chat/storage";
import { SnapshotStore } from "@mas-chat/web-tools";
import { BotSupervisor } from "./bot-supervisor.js";
import { DreamRunner } from "./dream-runner.js";
import { estimateUsageCostUsd, type ModelRateCard } from "./pricing.js";
import { createRecallToolPack } from "./recall-tool.js";
import {
  KernelEventBus,
  SubscriptionRouter,
  TriggerBatcher,
  type KernelStreamEvent,
} from "./trigger-bus.js";
import {
  KernelWatchdog,
  type OrphanReconciliationSummary,
} from "./watchdog.js";
import { createWorkerToolPack, WorkerPoolScheduler } from "./worker-pool.js";

const DEFAULT_BOT_CAPABILITIES: readonly ToolCapabilityScope[] = [
  "public_web",
  "personal_memory",
  "working_board",
  "worker_control",
  "graph_recall",
];

function chainToolHooks(
  first?: ToolInvocationHook,
  second?: ToolInvocationHook,
): ToolInvocationHook | undefined {
  if (!first) return second;
  if (!second) return first;
  return (attempt) => first(attempt) ?? second(attempt);
}

export interface DaemonKernelOptions {
  readonly backends?: BackendFactories;
  readonly customRates?: Readonly<Record<string, ModelRateCard>>;
  readonly extraToolPacks?: readonly ToolPack[];
  readonly now?: () => Date;
  readonly observers?: BackendRequestObservers;
  readonly orphanStrategy?: "attach_or_cancel" | "cancel_all";
}

export interface KernelInspectionSnapshot {
  readonly boardRevision: number;
  readonly bootId: string;
  readonly bots: readonly BotRecord[];
  readonly dailyBackgroundCostUsd: number;
  readonly jobs: readonly JobRecord[];
  readonly latestEventSeq: number;
  readonly oldestBufferedSeq: number;
  readonly usageByRole: readonly UsageRoleRollup[];
}

/**
 * Single-writer event-driven Multi-Bot & Background Worker Kernel (`@mas-chat/daemon-core`, Layer 4).
 * Zero HTTP/CLI/React dependencies; embeds cleanly in tests and powers `apps/daemon`.
 */
export class DaemonKernel {
  readonly config: AppConfig;
  readonly stateStore: StateStore;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly boardStore: BoardStore;
  readonly snapshotStore: SnapshotStore;
  readonly eventBus: KernelEventBus;
  readonly router: SubscriptionRouter;
  readonly triggerBatcher: TriggerBatcher;
  readonly watchdog: KernelWatchdog;
  readonly workerPool: WorkerPoolScheduler;
  readonly botSupervisor: BotSupervisor;
  readonly dreamRunner: DreamRunner;
  readonly backends: ReturnType<typeof createBackendRegistry>;

  readonly #now: () => Date;
  readonly #orphanStrategy: "attach_or_cancel" | "cancel_all";
  readonly #pendingKernelTasks = new Set<Promise<void>>();
  readonly #recallPack: ToolPack;
  #initialized = false;

  constructor(config: AppConfig, options: DaemonKernelOptions = {}) {
    this.config = config;
    this.#now = options.now ?? (() => new Date());
    this.#orphanStrategy = options.orphanStrategy ?? "cancel_all";

    this.eventBus = new KernelEventBus({ now: this.#now });
    this.stateStore = new StateStore(config.dataDirectory, { now: this.#now });
    this.router = new SubscriptionRouter(this.stateStore);
    this.triggerBatcher = new TriggerBatcher(
      this.stateStore,
      this.eventBus,
      this.router,
    );

    this.journalStore = new RunJournalStore({
      stateStore: this.stateStore,
      now: this.#now,
      onTurnCommitted: (ev) => {
        if (!ev.record.usage || !this.stateStore.isOpen) return;
        const usage = ev.record.usage.totals;
        this.stateStore.recordUsage({
          role: ev.kind === "epoch" ? "bot" : "worker",
          ownerId: ev.kind === "epoch" ? (ev.botId ?? ev.runId) : ev.runId,
          turnId: ev.record.turnId,
          provider: ev.provider,
          model: ev.model,
          usage,
          estimatedCostUsd: estimateUsageCostUsd(
            ev.provider,
            ev.model,
            usage,
            options.customRates,
          ),
          createdAt: ev.record.at,
        });
      },
    });

    this.snapshotStore = new SnapshotStore(
      path.join(config.dataDirectory, "web-documents"),
    );

    const transcriptSearch = createTranscriptSearchPort((query, filter) =>
      this.journalStore.searchTurns(query, filter),
    );

    this.memoryStore = new MemoryStore({
      dataDirectory: config.dataDirectory,
      seedReadingCraftPath: SEED_READING_CRAFT_TOPIC_PATH,
      ...(transcriptSearch ? { transcriptSearch } : {}),
      onRecallHit: (hit) => {
        if (!this.stateStore.isOpen) return;
        this.stateStore.recordFrictionEvent({
          kind: "recall_hit",
          actorId: hit.actor,
          targetRef: hit.ref as EntityRef,
          detail: { path: hit.path, memoryKind: hit.kind },
        });
      },
    });

    this.boardStore = new BoardStore({
      dataDirectory: config.dataDirectory,
      revisionBackend: this.stateStore.createBoardRevisionBackend(),
      onMutation: (mutation) => this.#handleBoardMutation(mutation),
    });

    const resolveCustomSpecs = (
      provider: BackendProvider,
    ): Readonly<Record<string, ProtocolToolSpec>> | undefined =>
      this.backends.createToolHostForRole({ provider, actor: "bot" })?.specs;

    const recallPack = createRecallToolPack({
      dataDirectory: config.dataDirectory,
      stateStore: this.stateStore,
      journalStore: this.journalStore,
      memoryStore: this.memoryStore,
      boardStore: this.boardStore,
      snapshotStore: this.snapshotStore,
      resolveCustomSpecs,
    });
    this.#recallPack = recallPack;

    this.watchdog = new KernelWatchdog(this.stateStore, this.journalStore, {
      now: this.#now,
    });

    const dynamicPacks: ToolPack[] = [
      recallPack,
      ...(options.extraToolPacks ?? []),
    ];

    this.backends = createBackendRegistry(
      this.journalStore,
      config,
      options.backends,
      options.observers,
      dynamicPacks,
      { memoryStore: this.memoryStore, boardStore: this.boardStore },
    );

    this.workerPool = new WorkerPoolScheduler({
      config,
      stateStore: this.stateStore,
      journalStore: this.journalStore,
      memoryStore: this.memoryStore,
      boardStore: this.boardStore,
      eventBus: this.eventBus,
      router: this.router,
      triggerBatcher: this.triggerBatcher,
      watchdog: this.watchdog,
      now: this.#now,
      resolveBackend: (binding) => this.backends.get(binding),
      createWorkerToolHost: ({
        jobId,
        provider,
        allowedCapabilities,
        allowedRefs,
        onMintRef,
        onToolInvocationAttempt,
      }) => {
        const mergedHook = chainToolHooks(
          options.observers?.onToolInvocationAttempt,
          onToolInvocationAttempt,
        );
        return this.backends.createToolHostForRole({
          provider,
          actor: "worker",
          actorId: jobId,
          allowedCapabilities,
          allowedRefs,
          ...(onMintRef ? { onMintRef } : {}),
          ...(mergedHook ? { onToolInvocationAttempt: mergedHook } : {}),
        });
      },
    });

    dynamicPacks.push(createWorkerToolPack(this.workerPool, this.stateStore));

    this.botSupervisor = new BotSupervisor({
      config,
      stateStore: this.stateStore,
      journalStore: this.journalStore,
      memoryStore: this.memoryStore,
      boardStore: this.boardStore,
      eventBus: this.eventBus,
      triggerBatcher: this.triggerBatcher,
      now: this.#now,
      ...(options.customRates ? { customRates: options.customRates } : {}),
      resolveBackend: (binding) => this.backends.get(binding),
      createBotToolHost: (
        botId: string,
        provider: BackendProvider,
      ): LocalToolHost | undefined =>
        this.backends.createToolHostForRole({
          provider,
          actor: "bot",
          actorId: botId,
          allowedCapabilities: DEFAULT_BOT_CAPABILITIES,
        }),
      generateTurnDigest: (provider, slice) =>
        this.backends.generateTurnDigest(provider, slice),
    });

    this.triggerBatcher.onBotWake((botId) => {
      this.botSupervisor.tryDeliverPendingTriggersMidTurn(botId);
    });

    this.dreamRunner = new DreamRunner({
      config,
      dataDirectory: config.dataDirectory,
      stateStore: this.stateStore,
      journalStore: this.journalStore,
      memoryStore: this.memoryStore,
      eventBus: this.eventBus,
      now: this.#now,
      ...(options.customRates ? { customRates: options.customRates } : {}),
      resolveBackend: (binding) => this.backends.get(binding),
      resolveCustomSpecs,
    });
  }

  async initialize(): Promise<OrphanReconciliationSummary> {
    if (this.#initialized) {
      return {
        reattachedRuns: [],
        cancelledBackgroundRuns: [],
        failedUnrecoverableRuns: [],
      };
    }
    await this.stateStore.initialize();
    await Promise.all([
      this.memoryStore.initialize(),
      this.boardStore.initialize(),
    ]);
    this.#initialized = true;
    const summary = await this.reconcileOrphans();
    this.workerPool.resumeQueuedJobs();
    return summary;
  }

  async reconcileOrphans(
    strategyOverride?: "attach_or_cancel" | "cancel_all",
  ): Promise<OrphanReconciliationSummary> {
    return this.watchdog.reconcileOrphans({
      strategy: strategyOverride ?? this.#orphanStrategy,
      isBotRunning: (botId) => this.botSupervisor.isBotRunning(botId),
      isJobRunning: (jobId) => this.workerPool.isJobRunning(jobId),
      resolveBackend: (binding) => this.backends.get(binding),
      reattachEpoch: (botId, epochId, snapshot) =>
        this.botSupervisor.reattachAndDrainOrphanedEpoch(
          botId,
          epochId,
          snapshot,
        ),
      reattachJob: (jobId, snapshot) =>
        this.workerPool.reattachOrphanedJob(jobId, snapshot),
    });
  }

  /** Drains/rotates warm OpenAI WebSocket & Gemini Keep-Alive sockets upon OS wake from sleep. */
  async resetTransports(): Promise<void> {
    await this.backends.resetConnections();
  }

  inspectStatus(): KernelInspectionSnapshot {
    const dayUtc = this.#now().toISOString().slice(0, 10);
    return {
      bootId: this.eventBus.bootId,
      boardRevision: this.stateStore.getCurrentBoardRevision(),
      bots: this.stateStore.listBots(),
      jobs: this.stateStore.listJobs({ limit: 100 }),
      dailyBackgroundCostUsd: this.stateStore.getDailyBackgroundCostUsd(dayUtc),
      usageByRole: this.stateStore.summarizeUsageByRole(),
      latestEventSeq: this.eventBus.latestSeq,
      oldestBufferedSeq: this.eventBus.oldestBufferedSeq,
    };
  }

  subscribeEvents(
    listener: (event: KernelStreamEvent) => void,
    afterSeq?: number,
  ): () => void {
    return this.eventBus.subscribe(listener, afterSeq);
  }

  async recall(input: {
    readonly actor?: RecallActorKind;
    readonly limit?: number;
    readonly offset?: number;
    readonly ref: string;
  }): Promise<JsonObject> {
    return this.#recallPack.execute(
      "recall",
      {
        ref: input.ref,
        ...(input.offset === undefined ? {} : { offset: input.offset }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
      {
        actor: input.actor ?? "user",
        invocationId: "kernel-recall",
        sessionId: "",
        turnId: "",
      },
    );
  }

  async close(): Promise<void> {
    await Promise.allSettled([
      this.botSupervisor.close(),
      this.workerPool.close(),
      this.dreamRunner.close(),
      this.triggerBatcher.close(),
    ]);
    while (this.#pendingKernelTasks.size > 0) {
      await Promise.allSettled([...this.#pendingKernelTasks]);
    }
    await this.backends.resetConnections();
    this.memoryStore.close();
    this.stateStore.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #trackKernelTask(promise: Promise<unknown>): void {
    const tracked = promise
      .then(() => undefined)
      .finally(() => this.#pendingKernelTasks.delete(tracked));
    this.#pendingKernelTasks.add(tracked);
  }

  #handleBoardMutation(mutation: BoardMutationEvent): void {
    if (!this.stateStore.isOpen) return;

    this.eventBus.publish({
      kind: "board_updated",
      payload: {
        kind: mutation.kind,
        fromRevision: mutation.fromRevision,
        toRevision: mutation.toRevision,
        changedSections: [...mutation.changedSections],
        ...(mutation.author ? { author: mutation.author } : {}),
      },
    });

    if (mutation.author === "user" || mutation.author === "external") {
      const primaryRef: EntityRef | undefined = mutation.changedSections[0]
        ? (`board#${mutation.changedSections[0]}` as EntityRef)
        : undefined;
      this.stateStore.recordFrictionEvent({
        kind: "board_user_override",
        actorId: mutation.author,
        ...(primaryRef ? { targetRef: primaryRef } : {}),
        detail: {
          fromRevision: mutation.fromRevision,
          toRevision: mutation.toRevision,
          changedSections: [...mutation.changedSections],
          ...(mutation.delta ? { delta: mutation.delta } : {}),
        },
      });
    }

    if (!mutation.delta) return;

    for (const bot of this.stateStore.listBots()) {
      if (this.botSupervisor.isBotRunning(bot.botId)) {
        this.botSupervisor.tryDeliverBoardDeltaMidTurn(
          bot.botId,
          mutation.toRevision,
          mutation.delta,
        );
      }
    }

    for (const slug of mutation.changedSections) {
      const scopeKey = `board#${slug}`;
      this.#trackKernelTask(
        this.router.routeScopeEvent({
          scopeKey,
          source: "board",
          message: mutation.delta,
          ref: scopeKey as EntityRef,
        }),
      );
    }
  }
}
