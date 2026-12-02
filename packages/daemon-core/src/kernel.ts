import { randomUUID } from "node:crypto";
import { watch as fsWatch } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Duration, Effect, Exit, Queue, Scope, Stream } from "effect";
import {
  SEED_READING_CRAFT_TOPIC_PATH,
  type AppConfig,
} from "@mas-chat/config";
import {
  createBackendRegistry,
  type BackendAdapterFactories,
  type BackendRegistry,
  type BackendRequestObservers,
} from "@mas-chat/backends";
import {
  BoardStore,
  createBoardToolPack,
  createMemoryToolPack,
  createTranscriptSearchPort,
  MemoryStore,
  type BoardArchiveOutcome,
  type BoardPatchOutcome,
  type BoardSnapshot,
  type InboxCategory,
  type MemoryIndexOverview,
  type MemorySearchScope,
  type RawMemoryDocument,
} from "@mas-chat/memory";
import {
  compilePythonToolStubs,
  compileTypeScriptToolStubs,
  composeLocalToolHost,
  omitUndefined,
  projectSanitizedTurns,
  ThreadCommand,
  ToolOutcome,
  tryPromiseEffect,
  type BackendProvider,
  type BoardSnapshotDto,
  type EntityRef,
  type JsonObject,
  type ProjectedTurn,
  type SessionBinding,
  type ThreadMountPolicy,
  type ThreadSearchHit,
  type ThreadSummarySnapshot,
  type ToolHubHost,
  type ToolPack,
  type TurnSearchFilter,
  type UsageSummaryDto,
  type WorkspaceEvent,
  type WorkspaceResourceKind,
} from "@mas-chat/protocol";
import {
  RunJournalStore,
  StateStore,
  toThreadSummarySnapshot,
  type ListThreadsFilter,
  type ThreadRecord,
} from "@mas-chat/storage";
import { createWebToolPack, SnapshotStore } from "@mas-chat/web-tools";
import {
  AgentCellEngine,
  WorkspaceEventHub,
  type CommandDispatchReceipt,
  type EventStreamCursor,
  type SubscribeEventsOptions,
} from "./agent-cell.js";
import {
  capabilitiesForMountPolicy,
  DaemonKernelError,
  makeKernelRuntime,
  type KernelRuntime,
} from "./effect-kernel.js";
import { createRecallToolPack } from "./recall-tool.js";
import { createThreadToolPack } from "./thread-tools.js";

export interface DaemonKernelOptions {
  readonly adapterFactories?: BackendAdapterFactories;
  readonly config: AppConfig;
  readonly enableFsWatcher?: boolean;
  readonly extraToolPacks?: readonly ToolPack[];
  readonly now?: () => Date;
  readonly observers?: BackendRequestObservers;
  readonly runtime?: KernelRuntime;
}

export interface CreateThreadOptions {
  readonly binding?: SessionBinding;
  readonly maxToolRounds?: number;
  readonly mountPolicy?: Partial<ThreadMountPolicy>;
  readonly objective?: string;
  readonly parentThreadId?: string | null;
  readonly provider?: BackendProvider;
  readonly sourceTurnRef?: EntityRef;
  readonly threadId?: string;
  readonly title?: string;
}

export interface ThreadDetailSnapshot {
  readonly activeTurnId?: string;
  readonly thread: ThreadSummarySnapshot;
  readonly turns: readonly ProjectedTurn[];
}

const DEFAULT_ROOT_MOUNT_POLICY: ThreadMountPolicy = {
  mountPersonalMemory: true,
  mountWorkingBoardWrite: true,
  mountSubagentControl: true,
};

const DEFAULT_SUBAGENT_MOUNT_POLICY: ThreadMountPolicy = {
  mountPersonalMemory: false,
  mountWorkingBoardWrite: false,
  mountSubagentControl: false,
};

/**
 * Unified Schema v5 Daemon Kernel (`docs/daemon-architecture-design.md` §2–§3).
 * Owns `StateStore`, flat `RunJournalStore`, pure `MemoryStore` & `BoardStore`,
 * single workspace-wide `SnapshotStore`, stateless `BackendRegistry`,
 * managed board/memory write chokepoint (self-write fingerprint + `fs.watch` debounce),
 * and on-demand `FiberMap<ThreadId>` `AgentCellEngine`.
 */
export class DaemonKernel {
  readonly config: AppConfig;
  readonly stateStore: StateStore;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly boardStore: BoardStore;
  readonly snapshotStore: SnapshotStore;
  readonly backends: BackendRegistry;
  readonly #runtime: KernelRuntime;
  readonly #ownsRuntime: boolean;
  readonly #now: () => Date;
  readonly #extraToolPacks: readonly ToolPack[];
  readonly #enableFsWatcher: boolean;
  readonly #selfWriteFingerprints = new Map<
    string,
    { readonly mtimeMs: number; readonly size: number }
  >();
  #eventHub: WorkspaceEventHub | undefined;
  #engine: AgentCellEngine | undefined;
  #watcherScope: Scope.Closeable | undefined;
  #webToolPack: ToolPack | undefined;
  #initialized = false;

  constructor(options: DaemonKernelOptions) {
    this.config = options.config;
    this.#now = options.now ?? (() => new Date());
    this.#ownsRuntime = options.runtime === undefined;
    this.#runtime = options.runtime ?? makeKernelRuntime();
    this.#extraToolPacks = options.extraToolPacks ?? [];
    this.#enableFsWatcher = options.enableFsWatcher ?? false;

    this.stateStore = new StateStore(options.config.dataDirectory, {
      now: this.#now,
    });
    this.journalStore = new RunJournalStore({
      rootDirectory: options.config.dataDirectory,
      now: this.#now,
      runtime: this.#runtime,
    });
    const transcriptSearch = createTranscriptSearchPort(async (q, filter) =>
      this.stateStore.searchTurns(q, filter),
    );
    this.memoryStore = new MemoryStore({
      dataDirectory: options.config.dataDirectory,
      seedReadingCraftPath: SEED_READING_CRAFT_TOPIC_PATH,
      ...(transcriptSearch ? { transcriptSearch } : {}),
    });
    this.boardStore = new BoardStore({
      dataDirectory: options.config.dataDirectory,
      revisionBackend: this.stateStore.createBoardRevisionBackend(),
    });
    const webDir =
      options.config.localWebTools?.directory ??
      path.join(options.config.dataDirectory, "web-documents");
    this.snapshotStore = new SnapshotStore(webDir);
    if (options.config.localWebTools) {
      this.#webToolPack = createWebToolPack(options.config.localWebTools);
    }
    this.backends = createBackendRegistry(
      options.config,
      options.adapterFactories,
      options.observers,
    );
  }

  get runtime(): KernelRuntime {
    return this.#runtime;
  }

  get eventHub(): WorkspaceEventHub {
    if (!this.#eventHub) {
      throw new DaemonKernelError(
        "thread_conflict",
        "DaemonKernel.initialize() must be called first",
      );
    }
    return this.#eventHub;
  }

  get engine(): AgentCellEngine {
    if (!this.#engine) {
      throw new DaemonKernelError(
        "thread_conflict",
        "DaemonKernel.initialize() must be called first",
      );
    }
    return this.#engine;
  }

  async initialize(): Promise<void> {
    if (this.#initialized) return;
    await this.stateStore.initialize();
    await this.memoryStore.initialize();
    await this.boardStore.initialize();

    this.#eventHub = await this.#runtime.runPromise(
      WorkspaceEventHub.make(this.#now),
    );
    this.#engine = await this.#runtime.runPromise(
      AgentCellEngine.make({
        stateStore: this.stateStore,
        journalStore: this.journalStore,
        memoryStore: this.memoryStore,
        boardStore: this.boardStore,
        eventHub: this.#eventHub,
        runtime: this.#runtime,
        now: this.#now,
        foldTriggerChars: this.config.foldTriggerChars,
        getAdapter: (thread) => this.backends.get(thread.binding),
        getToolHost: (thread) => this.composeToolHostForThread(thread),
        readDeveloperPrompt: (thread) =>
          thread.parentThreadId === null
            ? this.config.readPrompt().developerPrompt
            : this.config.readSubagentPrompt().developerPrompt,
      }),
    );

    if (this.#enableFsWatcher) {
      await this.#startWorkspaceFsWatcher();
    }
    this.#initialized = true;
  }

  async reconcileOnStartup(): Promise<{
    reattachedWatches: number;
    reconciledThreads: number;
  }> {
    return this.#runtime.runPromise(this.engine.reconcileOnStartup());
  }

  async close(): Promise<void> {
    if (this.#watcherScope) {
      const s = this.#watcherScope;
      this.#watcherScope = undefined;
      await this.#runtime.runPromise(Scope.close(s, Exit.void)).catch(() => undefined);
    }
    if (this.#engine) {
      await this.#runtime.runPromise(this.#engine.close()).catch(() => undefined);
      this.#engine = undefined;
    }
    if (this.#eventHub) {
      await this.#runtime.runPromise(this.#eventHub.shutdown()).catch(() => undefined);
      this.#eventHub = undefined;
    }
    await this.backends.resetConnections().catch(() => undefined);
    this.memoryStore.close();
    this.stateStore.close();
    if (this.#ownsRuntime) {
      await this.#runtime.dispose().catch(() => undefined);
    }
    this.#initialized = false;
  }

  activeFiberCount(): Promise<number> {
    return this.#runtime.runPromise(this.engine.activeFiberCount());
  }

  activeQueueCount(): number {
    return this.engine.activeQueueCount();
  }

  // -------------------------------------------------------------------------
  // Unified Thread Lifecycle & CQRS Commands
  // -------------------------------------------------------------------------

  async createThread(
    options: CreateThreadOptions = {},
  ): Promise<ThreadSummarySnapshot> {
    const parentThreadId = options.parentThreadId ?? null;
    const isSubagent = parentThreadId !== null;
    const parentRow = isSubagent
      ? this.stateStore.getThread(parentThreadId)
      : undefined;
    if (isSubagent && !parentRow) {
      throw new DaemonKernelError(
        "unknown_thread",
        `Parent thread '${parentThreadId}' not found`,
      );
    }

    const binding: SessionBinding =
      options.binding ??
      (options.provider
        ? this.#bindingForProvider(options.provider)
        : parentRow
          ? parentRow.binding
          : this.#bindingForProvider(this.config.selectedBackend ?? "openai"));

    const threadId =
      options.threadId ??
      `${isSubagent ? "sub" : "thr"}_${randomUUID().slice(0, 12)}`;
    const basePolicy = isSubagent
      ? DEFAULT_SUBAGENT_MOUNT_POLICY
      : DEFAULT_ROOT_MOUNT_POLICY;
    const mountPolicy: ThreadMountPolicy = {
      ...basePolicy,
      ...options.mountPolicy,
    };
    const maxToolRounds =
      options.maxToolRounds ??
      (isSubagent
        ? this.config.daemon.subagentMaxToolRounds
        : this.config.daemon.rootMaxToolRounds);

    const row = this.stateStore.createThread(
      omitUndefined({
        threadId,
        parentThreadId,
        sourceTurnRef: options.sourceTurnRef,
        title: options.title,
        objective: options.objective,
        binding,
        mountPolicy,
        maxToolRounds,
        seenBoardRev: this.stateStore.getCurrentBoardRevision(),
      }),
    );
    await this.journalStore.ensureThreadJournal(threadId, binding);

    if (options.sourceTurnRef) {
      this.stateStore.recordEntityEdges([
        {
          fromRef: options.sourceTurnRef,
          relation: "spawns",
          toRef: `thread:${threadId}` as EntityRef,
        },
      ]);
    }

    const summary = toThreadSummarySnapshot(row);
    await this.#runtime.runPromise(this.eventHub.publishThreadState(summary));
    return summary;
  }

  getThread(threadId: string): ThreadSummarySnapshot | undefined {
    const row = this.stateStore.getThread(threadId);
    return row ? toThreadSummarySnapshot(row) : undefined;
  }

  listThreads(filter?: ListThreadsFilter): ThreadSummarySnapshot[] {
    return this.stateStore.listThreads(filter).map(toThreadSummarySnapshot);
  }

  async getThreadDetail(threadId: string): Promise<ThreadDetailSnapshot> {
    const row = this.stateStore.getThread(threadId);
    if (!row) {
      throw new DaemonKernelError("unknown_thread", `Thread '${threadId}' not found`);
    }
    let turns: ProjectedTurn[] = [];
    let activeTurnId: string | undefined;
    try {
      const session = await this.journalStore.getSession(threadId);
      activeTurnId = session.metadata.activeTurnId;
      turns = projectSanitizedTurns(
        threadId,
        row.binding.provider,
        session.records,
        session.inflight,
        row.headTurnId,
      );
    } catch {
      // Newly created thread with no turns yet.
    }
    return omitUndefined({
      thread: toThreadSummarySnapshot(row),
      turns,
      activeTurnId,
    });
  }

  dispatchCommand(
    threadId: string,
    command: ThreadCommand,
  ): Promise<CommandDispatchReceipt> {
    return this.#runtime.runPromise(this.engine.dispatchCommand(threadId, command));
  }

  // -------------------------------------------------------------------------
  // Events, Queries & Usage
  // -------------------------------------------------------------------------

  getEventStreamCursor(): EventStreamCursor {
    return this.eventHub.cursor();
  }

  subscribeEvents(options?: SubscribeEventsOptions): Stream.Stream<WorkspaceEvent> {
    return this.eventHub.subscribeStream(options);
  }

  searchTurns(query: string, filter?: TurnSearchFilter): ThreadSearchHit[] {
    return this.stateStore.searchTurns(query, filter);
  }

  async recall(input: {
    readonly limit?: number;
    readonly offset?: number;
    readonly ref: string;
  }): Promise<JsonObject> {
    const pack = createRecallToolPack({
      boardStore: this.boardStore,
      dataDirectory: this.config.dataDirectory,
      journalStore: this.journalStore,
      memoryStore: this.memoryStore,
      snapshotStore: this.snapshotStore,
      stateStore: this.stateStore,
    });
    const out = await pack.execute(
      "recall",
      omitUndefined({
        ref: input.ref,
        offset: input.offset,
        limit: input.limit,
      }),
      {
        threadId: "system",
        turnId: "system",
        invocationId: `recall_${randomUUID().slice(0, 8)}`,
      },
    );
    if ("_tag" in out) {
      return ToolOutcome.$is("Immediate")(out)
        ? (out.output as JsonObject)
        : {
            ok: false,
            error: {
              code: "deferred_not_supported",
              message: "Recall cannot defer",
            },
          };
    }
    return out;
  }

  getUsageSummary(dayUtc?: string): UsageSummaryDto {
    const byThread = this.stateStore.summarizeUsageByThread(dayUtc);
    const totals = {
      inputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      visibleOutputTokens: 0,
      toolUseTokens: 0,
      totalTokens: 0,
    };
    let estimatedCostUsd = 0;
    let totalCalls = 0;
    for (const row of byThread) {
      totalCalls += row.callCount;
      estimatedCostUsd += row.estimatedCostUsd;
      totals.inputTokens += row.totals.inputTokens;
      totals.cachedInputTokens += row.totals.cachedInputTokens;
      totals.reasoningTokens += row.totals.reasoningTokens;
      totals.visibleOutputTokens += row.totals.visibleOutputTokens;
      totals.toolUseTokens += row.totals.toolUseTokens;
      totals.totalTokens += row.totals.totalTokens;
    }
    const today = dayUtc ?? this.#now().toISOString().slice(0, 10);
    return {
      byThread,
      totals,
      totalCalls,
      estimatedCostUsd: Math.round(estimatedCostUsd * 1e8) / 1e8,
      subagentDailySpendUsd: this.stateStore.getDailySubagentCostUsd(today),
      subagentDailyBudgetUsd: this.config.daemon.dailySubagentBudgetUsd,
      ...omitUndefined({ windowStart: dayUtc }),
    };
  }

  resetProviderConnections(): Promise<void> {
    return this.backends.resetConnections();
  }

  // -------------------------------------------------------------------------
  // Managed Board & Memory Read/Write Chokepoint (zero *Store callbacks!)
  // -------------------------------------------------------------------------

  async readBoard(): Promise<BoardSnapshotDto> {
    const snap: BoardSnapshot = await this.boardStore.read();
    return {
      revision: snap.revision,
      updatedAt: snap.updatedAt,
      lineCount: snap.lineCount,
      byteLength: snap.byteLength,
      content: snap.content,
      sections: snap.sections.map((s) => ({ slug: s.slug, heading: s.heading })),
    };
  }

  async patchBoard(options: {
    readonly author?: string;
    readonly baseRevision?: number;
    readonly content?: string;
    readonly deleteSection?: string;
    readonly section?: string;
    readonly sectionContent?: string;
  }): Promise<BoardPatchOutcome> {
    const outcome = await this.boardStore.patch(options);
    if (outcome.ok && outcome.changedSections.length > 0) {
      const boardAbsPath = path.join(this.boardStore.boardRoot, "BOARD.md");
      if (outcome.mtimeMs !== undefined && outcome.byteLength !== undefined) {
        this.#registerSelfWrite(boardAbsPath, outcome.mtimeMs, outcome.byteLength);
      }
      if (options.author === "user") {
        this.stateStore.recordFrictionEvent({
          kind: "board_user_override",
          actorId: "user",
          targetRef: "board#working-board" as EntityRef,
          detail: {
            revision: outcome.revision,
            changedSections: [...outcome.changedSections],
          },
        });
      }
      await this.#runtime.runPromise(
        this.eventHub.publishResourceChanged(
          omitUndefined({
            resource: "board" as const,
            revisionOrId: outcome.revision,
            author: options.author,
            changedKeys: outcome.changedSections,
          }),
        ),
      );
    }
    return outcome;
  }

  async archiveBoardSection(options: {
    readonly author?: string;
    readonly baseRevision?: number;
    readonly section: string;
    readonly summaryNote?: string;
  }): Promise<BoardArchiveOutcome> {
    const outcome = await this.boardStore.archiveSection(options);
    const boardAbsPath = path.join(this.boardStore.boardRoot, "BOARD.md");
    this.#registerSelfWrite(boardAbsPath, outcome.mtimeMs, outcome.byteLength);
    await this.#runtime.runPromise(
      this.eventHub.publishResourceChanged(
        omitUndefined({
          resource: "board" as const,
          revisionOrId: outcome.revision,
          author: options.author,
          changedKeys: [outcome.removedSectionSlug],
        }),
      ),
    );
    return outcome;
  }

  inspectMemory(): Promise<MemoryIndexOverview> {
    return this.memoryStore.inspectIndex();
  }

  readMemoryDocument(relPath: string): Promise<RawMemoryDocument> {
    return this.memoryStore.readRawDocument(relPath);
  }

  readMemorySpan(
    relPath: string,
    options?: { endLine?: number; startLine?: number },
  ): Promise<JsonObject> {
    return this.memoryStore.readSpan(relPath, options);
  }

  searchMemory(
    queries: readonly string[],
    options?: { limit?: number; scope?: MemorySearchScope },
  ) {
    return this.memoryStore.search(queries, options);
  }

  async writeMemoryFile(
    relPath: string,
    content: string,
    author = "user",
  ) {
    const written = await this.memoryStore.writeManagedFile(relPath, content);
    this.#registerSelfWrite(
      path.join(this.memoryStore.memoryRoot, written.path),
      written.mtimeMs,
      written.byteLength,
    );
    await this.#runtime.runPromise(
      this.eventHub.publishResourceChanged({
        resource: "memory",
        revisionOrId: written.path,
        author,
        changedKeys: [written.path],
      }),
    );
    return written;
  }

  async appendMemoryInboxNote(options: {
    readonly author?: string;
    readonly category: InboxCategory;
    readonly content: string;
    readonly slug: string;
    readonly sourceThreadId?: string;
    readonly sourceTurnId?: string;
  }) {
    const written = await this.memoryStore.appendInboxNote(options);
    this.#registerSelfWrite(
      path.join(this.memoryStore.memoryRoot, written.path),
      written.mtimeMs,
      written.byteLength,
    );
    await this.#runtime.runPromise(
      this.eventHub.publishResourceChanged(
        omitUndefined({
          resource: "memory" as const,
          revisionOrId: written.path,
          author: options.author ?? options.sourceThreadId,
          changedKeys: [written.path],
        }),
      ),
    );
    return written;
  }

  async removeMemoryInboxNote(relPath: string, author = "user"): Promise<void> {
    await this.memoryStore.removeInboxNote(relPath);
    await this.#runtime.runPromise(
      this.eventHub.publishResourceChanged({
        resource: "memory",
        revisionOrId: relPath,
        author,
        changedKeys: [relPath],
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Per-Thread ToolHost Composition & SDK Stub Compilation
  // -------------------------------------------------------------------------

  composeToolHostForThread(thread: ThreadRecord): ToolHubHost {
    const managedMemoryPack = createMemoryToolPack({
      inspectIndex: () => this.memoryStore.inspectIndex(),
      readSpan: (p, opts) => this.memoryStore.readSpan(p, opts),
      search: (q, opts) => this.memoryStore.search(q, opts),
      appendInboxNote: (opts) => this.appendMemoryInboxNote(opts),
    });
    const managedBoardPack = createBoardToolPack({
      read: () => this.boardStore.read(),
      patch: (opts) => this.patchBoard(opts),
      archiveSection: (opts) => this.archiveBoardSection(opts),
    });
    const recallPack = createRecallToolPack({
      boardStore: this.boardStore,
      dataDirectory: this.config.dataDirectory,
      journalStore: this.journalStore,
      memoryStore: this.memoryStore,
      snapshotStore: this.snapshotStore,
      stateStore: this.stateStore,
    });
    const threadToolsPack = createThreadToolPack({
      hasParentThread: (id) =>
        this.stateStore.getThread(id)?.parentThreadId !== null &&
        this.stateStore.getThread(id)?.parentThreadId !== undefined,
      evaluateGateImmediate: (_watcherId, gate) =>
        this.#runtime.runPromise(this.engine.evaluateGateSnapshot(gate)),
      inspectSubagents: async ({ parentThreadId, threadId }) => {
        if (threadId) {
          const item = await this.#runtime.runPromise(
            this.engine.inspectThreadSummary(threadId),
          );
          return { ok: true, subagent: item };
        }
        const children = this.stateStore.listThreads({ parentThreadId });
        const summaries = await Promise.all(
          children.map((c) =>
            this.#runtime.runPromise(this.engine.inspectThreadSummary(c.threadId)),
          ),
        );
        return { ok: true, subagents: summaries };
      },
      spawnSubagent: async (input) => {
        const budget = this.config.daemon.dailySubagentBudgetUsd;
        const spend = this.stateStore.getDailySubagentCostUsd();
        if (budget !== null && spend >= budget) {
          throw new DaemonKernelError(
            "daily_budget_exceeded",
            `Daily subagent budget (\$${budget}) exhausted (spent \$${spend.toFixed(4)})`,
          );
        }
        const activeSubagents = this.engine.activeSubagentCount();
        if (activeSubagents >= this.config.daemon.maxConcurrentSubagents) {
          throw new DaemonKernelError(
            "concurrency_limit_exceeded",
            `Max concurrent subagents (${this.config.daemon.maxConcurrentSubagents}) reached`,
          );
        }
        const parentRow = this.stateStore.getThread(input.parentThreadId);
        const binding: SessionBinding = input.provider
          ? this.#bindingForProvider(input.provider, input.model)
          : input.model && parentRow
            ? ({ ...parentRow.binding, model: input.model } as SessionBinding)
            : (parentRow?.binding ??
              this.#bindingForProvider(this.config.selectedBackend ?? "openai"));

        const spawned = await this.createThread(
          omitUndefined({
            parentThreadId: input.parentThreadId,
            sourceTurnRef: input.sourceTurnRef,
            objective: input.objective ?? input.task.slice(0, 140),
            binding,
            mountPolicy: omitUndefined({
              mountPersonalMemory: false,
              mountWorkingBoardWrite: false,
              mountSubagentControl: false,
              allowedRefs: input.allowedRefs,
              rubricRefs: input.rubricRefs,
            }),
          }),
        );

        await this.dispatchCommand(
          spawned.threadId,
          ThreadCommand.Submit(
            omitUndefined({
              commandId: `cmd_${randomUUID().slice(0, 12)}`,
              prompt: input.task,
              source: "parent" as const,
              busyPolicy: "queue" as const,
              refs: input.allowedRefs,
            }),
          ),
        );
        return {
          ok: true,
          thread_id: spawned.threadId,
          ref: `thread:${spawned.threadId}`,
          provider: spawned.binding.provider,
          model: spawned.binding.model,
          status: "queued",
        };
      },
      sendToSubagent: async (input) => {
        const receipt = await this.dispatchCommand(
          input.threadId,
          ThreadCommand.Submit(
            omitUndefined({
              commandId: `cmd_${randomUUID().slice(0, 12)}`,
              prompt: input.prompt,
              source: "parent" as const,
              busyPolicy: input.busyPolicy,
              refs: input.refs,
            }),
          ),
        );
        return {
          ok: receipt.accepted,
          thread_id: input.threadId,
          command_id: receipt.commandId,
          decision: receipt.decision,
        };
      },
      abortSubagent: async (input) => {
        const cmd = input.archive
          ? ThreadCommand.Archive({
              commandId: `cmd_${randomUUID().slice(0, 12)}`,
              exitKind: "cancelled",
            })
          : ThreadCommand.Interrupt({
              commandId: `cmd_${randomUUID().slice(0, 12)}`,
              mode: "abort_turn",
              actorId: input.actorThreadId,
            });
        const receipt = await this.dispatchCommand(input.threadId, cmd);
        return {
          ok: receipt.accepted,
          thread_id: input.threadId,
          decision: receipt.decision,
        };
      },
    });

    const builtinPacks: ToolPack[] = [
      ...(this.#webToolPack ? [this.#webToolPack] : []),
      managedMemoryPack,
      managedBoardPack,
      recallPack,
      threadToolsPack,
    ];
    const extraNames = new Set(
      this.#extraToolPacks.flatMap((p) => p.definitions.map((d) => d.name)),
    );
    const packs = [
      ...builtinPacks.filter((p) =>
        p.definitions.every((d) => !extraNames.has(d.name)),
      ),
      ...this.#extraToolPacks,
    ];

    return composeLocalToolHost(packs, {
      threadId: thread.threadId,
      allowedCapabilities: capabilitiesForMountPolicy(thread.mountPolicy),
    });
  }

  compileSdkStubs(
    mountPolicy: ThreadMountPolicy,
    language: "python" | "typescript" = "typescript",
  ): string {
    const dummyThread: ThreadRecord = {
      threadId: "stub-preview",
      parentThreadId: null,
      binding: this.#bindingForProvider(this.config.selectedBackend ?? "openai"),
      state: { _tag: "Idle", turnCount: 0 } as ThreadRecord["state"],
      maxToolRounds: 6,
      headTurnId: null,
      contextStartTurnId: null,
      foldedThroughTurnId: null,
      seenBoardRev: 0,
      mountPolicy,
      turnCount: 0,
      createdAt: this.#now().toISOString(),
      updatedAt: this.#now().toISOString(),
    };
    const host = this.composeToolHostForThread(dummyThread);
    return language === "python"
      ? compilePythonToolStubs(host.sdkOperations)
      : compileTypeScriptToolStubs(host.sdkOperations);
  }

  // -------------------------------------------------------------------------
  // Private helpers: self-write echo suppression & debounced `fs.watch`
  // -------------------------------------------------------------------------

  #bindingForProvider(
    provider: BackendProvider,
    modelOverride?: string,
  ): SessionBinding {
    if (provider === "openai") {
      return {
        provider: "openai",
        api: "responses",
        model: modelOverride ?? this.config.providers.openai.model,
      };
    }
    return {
      provider: "gemini",
      api: "interactions",
      model: modelOverride ?? this.config.providers.gemini.model,
    };
  }

  #registerSelfWrite(absPath: string, mtimeMs: number, size: number): void {
    this.#selfWriteFingerprints.set(path.resolve(absPath), {
      mtimeMs: Math.trunc(mtimeMs),
      size,
    });
  }

  async #isSelfWriteEcho(absPath: string): Promise<boolean> {
    const resolved = path.resolve(absPath);
    const expected = this.#selfWriteFingerprints.get(resolved);
    if (!expected) return false;
    try {
      const info = await stat(resolved);
      if (
        Math.trunc(info.mtimeMs) === expected.mtimeMs &&
        info.size === expected.size
      ) {
        this.#selfWriteFingerprints.delete(resolved);
        return true;
      }
    } catch {
      // Deleted externally -> not an echo.
    }
    return false;
  }

  async #startWorkspaceFsWatcher(): Promise<void> {
    const scope = await this.#runtime.runPromise(Scope.make());
    this.#watcherScope = scope;

    const watchDirs: Array<{ dir: string; resource: WorkspaceResourceKind }> = [
      { dir: this.boardStore.boardRoot, resource: "board" },
      { dir: this.memoryStore.memoryRoot, resource: "memory" },
    ];

    const watchStreamForDir = (
      dir: string,
      resource: WorkspaceResourceKind,
    ): Stream.Stream<{ absPath: string; rel: string; resource: WorkspaceResourceKind }> =>
      Stream.callback((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            try {
              return fsWatch(dir, { recursive: true }, (_ev, filename) => {
                if (typeof filename !== "string" || !filename.endsWith(".md")) {
                  return;
                }
                Queue.offerUnsafe(queue, {
                  resource,
                  rel: filename.replaceAll("\\", "/"),
                  absPath: path.join(dir, filename),
                });
              });
            } catch {
              return undefined;
            }
          }),
          (watcher) => Effect.sync(() => watcher?.close()),
        ),
      );

    const merged = Stream.mergeAll(
      watchDirs.map((w) => watchStreamForDir(w.dir, w.resource)),
      { concurrency: "unbounded" },
    ).pipe(Stream.debounce(Duration.millis(300)));

    this.#runtime.runFork(
      Stream.runForEach(merged, (change) =>
        tryPromiseEffect(async () => {
          if (await this.#isSelfWriteEcho(change.absPath)) return;
          if (change.resource === "board" && change.rel === "BOARD.md") {
            const sync = await this.boardStore.syncExternalDiskEdit();
            if (!sync.synced) return;
            this.stateStore.recordFrictionEvent({
              kind: "board_user_override",
              actorId: "external_fs",
              targetRef: "board#working-board" as EntityRef,
              detail: {
                fromRevision: sync.fromRevision,
                toRevision: sync.toRevision,
                changedSections: [...sync.changedSections],
              },
            });
            await this.#runtime.runPromise(
              this.eventHub.publishResourceChanged({
                resource: "board",
                revisionOrId: sync.toRevision,
                author: "external_fs",
                changedKeys: sync.changedSections,
              }),
            );
            return;
          }
          await this.#runtime.runPromise(
            this.eventHub.publishResourceChanged({
              resource: change.resource,
              revisionOrId: change.rel,
              author: "external_fs",
              changedKeys: [change.rel],
            }),
          );
        }).pipe(Effect.ignore),
      ).pipe(Scope.provide(scope)),
    );
  }
}
