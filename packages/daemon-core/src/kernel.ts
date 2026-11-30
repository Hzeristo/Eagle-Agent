import path from "node:path";
import { Effect, Fiber } from "effect";
import {
  tryPromiseEffect,
  type BackendProvider,
  type EntityRef,
  type JsonObject,
  type LocalToolHost,
  type ProtocolToolSpec,
  type RecallActorKind,
  type ToolCapabilityScope,
  type ToolInvocationHook,
  type ToolPack,
} from "@mas-chat/protocol";
import {
  createBackendRegistry,
  type BackendFactories,
  type BackendRegistry,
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
import { AgentCell, createWorkerToolPack } from "./agent-cell.js";
import { DreamRunner } from "./dream-runner.js";
import {
  makeKernelRuntime,
  trackForkedFiber,
  type KernelRuntime,
} from "./effect-kernel.js";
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
  readonly runtime?: KernelRuntime;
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
 */
export class DaemonKernel {
  readonly config: AppConfig;
  readonly runtime: KernelRuntime;
  readonly stateStore: StateStore;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly boardStore: BoardStore;
  readonly snapshotStore: SnapshotStore;
  readonly eventBus: KernelEventBus;
  readonly router: SubscriptionRouter;
  readonly triggerBatcher: TriggerBatcher;
  readonly watchdog: KernelWatchdog;
  readonly cells: AgentCell;
  readonly dreamRunner: DreamRunner;
  readonly backends: BackendRegistry;

  readonly #ownsRuntime: boolean;
  readonly #now: () => Date;
  readonly #orphanStrategy: "attach_or_cancel" | "cancel_all";
  readonly #pendingFibers = new Set<Fiber.Fiber<void, never>>();
  readonly #recallPack: ToolPack;
  #closingPromise: Promise<void> | undefined;
  #initialized = false;

  constructor(config: AppConfig, options: DaemonKernelOptions = {}) {
    this.config = config;
    this.#ownsRuntime = options.runtime === undefined;
    this.runtime = options.runtime ?? makeKernelRuntime();
    this.#now = options.now ?? (() => new Date());
    this.#orphanStrategy = options.orphanStrategy ?? "cancel_all";

    this.eventBus = new KernelEventBus({ now: this.#now });
    this.stateStore = new StateStore(config.dataDirectory, { now: this.#now });
    this.router = new SubscriptionRouter(this.stateStore, this.runtime);
    this.triggerBatcher = new TriggerBatcher(
      this.stateStore,
      this.eventBus,
      this.router,
      this.runtime,
    );

    this.journalStore = new RunJournalStore({
      stateStore: this.stateStore,
      now: this.#now,
      runtime: this.runtime,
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
      runtime: this.runtime,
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

    this.cells = new AgentCell({
      config,
      runtime: this.runtime,
      stateStore: this.stateStore,
      journalStore: this.journalStore,
      memoryStore: this.memoryStore,
      boardStore: this.boardStore,
      eventBus: this.eventBus,
      router: this.router,
      triggerBatcher: this.triggerBatcher,
      watchdog: this.watchdog,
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
      generateTurnDigest: (provider, slice) =>
        this.backends.generateTurnDigest(provider, slice),
    });

    dynamicPacks.push(createWorkerToolPack(this.cells, this.stateStore));

    this.triggerBatcher.onBotWake((botId) => {
      this.cells.tryDeliverPendingTriggersMidTurn(botId);
    });

    this.dreamRunner = new DreamRunner({
      config,
      runtime: this.runtime,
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

  initializeEffect(): Effect.Effect<OrphanReconciliationSummary, unknown> {
    if (this.#initialized) {
      return Effect.succeed({
        reattachedRuns: [],
        cancelledBackgroundRuns: [],
        failedUnrecoverableRuns: [],
      });
    }
    return Effect.gen({ self: this }, function* () {
      yield* tryPromiseEffect(() => this.stateStore.initialize());
      yield* Effect.all(
        [
          tryPromiseEffect(() => this.memoryStore.initialize()),
          tryPromiseEffect(() => this.boardStore.initialize()),
        ],
        { concurrency: "unbounded", discard: true },
      );
      this.#initialized = true;
      const summary = yield* this.reconcileOrphansEffect();
      this.cells.resumeQueuedJobs();
      return summary;
    });
  }

  initialize(): Promise<OrphanReconciliationSummary> {
    return this.runtime.runPromise(this.initializeEffect());
  }

  reconcileOrphansEffect(
    strategyOverride?: "attach_or_cancel" | "cancel_all",
  ): Effect.Effect<OrphanReconciliationSummary, unknown> {
    return this.watchdog.reconcileOrphansEffect({
      strategy: strategyOverride ?? this.#orphanStrategy,
      isBotRunning: (botId) => this.cells.isBotRunning(botId),
      isJobRunning: (jobId) => this.cells.isJobRunning(jobId),
      resolveBackend: (binding) => this.backends.get(binding),
      reattachEpoch: (botId, epochId, snapshot) =>
        this.cells.reattachAndDrainOrphanedEpoch(botId, epochId, snapshot),
      reattachJob: (jobId, snapshot) =>
        this.cells.reattachOrphanedJob(jobId, snapshot),
    });
  }

  reconcileOrphans(
    strategyOverride?: "attach_or_cancel" | "cancel_all",
  ): Promise<OrphanReconciliationSummary> {
    return this.runtime.runPromise(this.reconcileOrphansEffect(strategyOverride));
  }

  resetTransportsEffect(): Effect.Effect<void> {
    return this.backends.resetConnectionsEffect();
  }

  resetTransports(): Promise<void> {
    return this.runtime.runPromise(this.resetTransportsEffect());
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

  recall(input: {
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

  closeEffect(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.all(
        [
          this.cells.closeEffect(),
          this.dreamRunner.closeEffect(),
          this.triggerBatcher.closeEffect(),
        ],
        { concurrency: "unbounded", discard: true },
      );
      while (this.#pendingFibers.size > 0) {
        yield* Fiber.awaitAll([...this.#pendingFibers]);
      }
      yield* this.backends.resetConnectionsEffect();
      this.memoryStore.close();
      this.stateStore.close();
    });
  }

  close(): Promise<void> {
    this.#closingPromise ??= this.runtime
      .runPromise(this.closeEffect())
      .finally(() => (this.#ownsRuntime ? this.runtime.dispose() : undefined));
    return this.#closingPromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #forkKernelTask(effect: Effect.Effect<unknown, unknown>): void {
    trackForkedFiber(this.runtime, this.#pendingFibers, effect);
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
      if (this.cells.isBotRunning(bot.botId)) {
        this.cells.tryDeliverBoardDeltaMidTurn(
          bot.botId,
          mutation.toRevision,
          mutation.delta,
        );
      }
    }

    for (const slug of mutation.changedSections) {
      const scopeKey = `board#${slug}`;
      this.#forkKernelTask(
        this.router.routeScopeEventEffect({
          scopeKey,
          source: "board",
          message: mutation.delta,
          ref: scopeKey as EntityRef,
        }),
      );
    }
  }
}
