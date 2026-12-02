import { randomUUID } from "node:crypto";
import { watch as fsWatch } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Duration, Effect, Exit, Queue, Scope, Stream } from "effect";
import {
  publicConfig,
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
  type MemoryIndexOverview,
  type RawMemoryDocument,
} from "@mas-chat/memory";
import {
  compilePythonToolStubs,
  compileTypeScriptToolStubs,
  composeLocalToolHost,
  inspectSessionContext,
  isErrnoCode,
  omitUndefined,
  projectSanitizedTurns,
  ThreadCommand,
  toInternalUserThreadCommand,
  ToolOutcome,
  tryPromiseEffect,
  type BackendProvider,
  type BoardSnapshotDto,
  type EntityRef,
  type InboxCategory,
  type JsonObject,
  type MemorySearchScope,
  type ProjectedTurn,
  type SessionBinding,
  type SessionContextInspection,
  type ThreadMountPolicy,
  type ThreadSearchHit,
  type ThreadSummarySnapshot,
  type ToolHubHost,
  type ToolPack,
  type TurnSearchFilter,
  type UsageSummaryDto,
  type UserThreadCommand,
  type WorkspaceEvent,
  type WorkspaceResourceKind,
} from "@mas-chat/protocol";
import {
  RunJournalStore,
  StateStore,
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
import {
  createThreadToolPack,
  type OwnedChildFacet,
  type ParentSubagentFacet,
  type SpawnChildSpec,
} from "./thread-tools.js";

export interface DaemonKernelOptions {
  readonly adapterFactories?: BackendAdapterFactories;
  readonly config: AppConfig;
  readonly enableFsWatcher?: boolean;
  readonly extraToolPacks?: readonly ToolPack[];
  readonly now?: () => Date;
  readonly observers?: BackendRequestObservers;
  readonly runtime?: KernelRuntime;
}

export interface CreateRootThreadOptions {
  readonly binding?: SessionBinding;
  readonly maxToolRounds?: number;
  readonly objective?: string;
  readonly provider?: BackendProvider;
  readonly threadId?: string;
  readonly title?: string;
}

interface InternalCreateThreadOptions {
  readonly binding?: SessionBinding;
  readonly maxToolRounds?: number;
  readonly mountPolicy: Partial<ThreadMountPolicy> | null;
  readonly objective?: string;
  readonly parentThreadId: string | null;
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

export interface InspectThreadContextOptions {
  readonly foldTriggerChars?: number | null;
  readonly headTurnId: string | null;
}

export interface DaemonRuntimeStatusDto {
  readonly activeFibers: number;
  readonly activeQueues: number;
  readonly config: ReturnType<typeof publicConfig>;
  readonly cursor: EventStreamCursor;
  readonly dailySubagentBudgetUsd: number | null;
  readonly dataDirectory: string;
  readonly foldTriggerChars: number | null;
  readonly frameCeilingChars: number;
  readonly pid: number;
  readonly promptVersion: string;
  readonly startedAt: string;
  readonly subagentPromptVersion: string;
  readonly threads: readonly ThreadSummarySnapshot[];
  readonly unconsumedFrictionCount: number;
  readonly usage: UsageSummaryDto;
}

export interface BoardWorkbenchFacet {
  archiveSection(options: {
    readonly author?: string;
    readonly baseRevision?: number;
    readonly section: string;
    readonly summaryNote?: string;
  }): Promise<BoardArchiveOutcome>;
  patch(options: {
    readonly author?: string;
    readonly baseRevision?: number;
    readonly content?: string;
    readonly deleteSection?: string;
    readonly section?: string;
    readonly sectionContent?: string;
  }): Promise<BoardPatchOutcome>;
  read(): Promise<BoardSnapshotDto>;
  syncExternalDiskEdit(): Promise<{
    readonly changedSections: readonly string[];
    readonly fromRevision: number;
    readonly synced: boolean;
    readonly toRevision: number;
  }>;
}

export interface MemoryWorkbenchFacet {
  appendInboxNote(options: {
    readonly author?: string;
    readonly category: InboxCategory;
    readonly content: string;
    readonly slug: string;
    readonly sourceThreadId?: string;
    readonly sourceTurnId?: string;
  }): Promise<{
    readonly byteLength: number;
    readonly mtimeMs: number;
    readonly path: string;
  }>;
  inspectIndex(): Promise<MemoryIndexOverview>;
  readDocument(relPath: string): Promise<RawMemoryDocument>;
  readSpan(
    relPath: string,
    options?: { readonly endLine?: number; readonly startLine?: number },
  ): Promise<JsonObject>;
  removeInboxNote(relPath: string, author?: string): Promise<void>;
  search(
    queries: readonly string[],
    options?: { readonly limit?: number; readonly scope?: MemorySearchScope },
  ): ReturnType<MemoryStore["search"]>;
  writeFile(
    relPath: string,
    content: string,
    author?: string,
  ): Promise<{
    readonly byteLength: number;
    readonly mtimeMs: number;
    readonly path: string;
  }>;
}

/**
 * Loopback-authenticated workbench & HTTP/CLI Object-Capability Facet.
 * Exposes user-scoped thread creation, immediate live `renameThread`, sole `Rewind` authority
 * via `UserThreadCommand`, and pure read/inspect projections without exposing internal stores.
 */
export interface UserWorkbenchFacet {
  readonly board: BoardWorkbenchFacet;
  compileSdkStubs(
    mountPolicy: ThreadMountPolicy,
    language?: "python" | "typescript",
  ): string;
  createRootThread(
    options?: CreateRootThreadOptions,
  ): Promise<ThreadSummarySnapshot>;
  dispatchUserCommand(
    threadId: string,
    command: UserThreadCommand,
  ): Promise<CommandDispatchReceipt>;
  getEventStreamCursor(): EventStreamCursor;
  getRuntimeStatus(startedAt: string): Promise<DaemonRuntimeStatusDto>;
  getThread(threadId: string): Promise<ThreadSummarySnapshot | undefined>;
  getThreadDetail(threadId: string): Promise<ThreadDetailSnapshot>;
  getUsageSummary(dayUtc?: string): UsageSummaryDto;
  inspectThreadContext(
    threadId: string,
    options?: InspectThreadContextOptions,
  ): Promise<SessionContextInspection>;
  listThreads(filter?: ListThreadsFilter): Promise<ThreadSummarySnapshot[]>;
  readonly memory: MemoryWorkbenchFacet;
  recall(input: {
    readonly limit?: number;
    readonly offset?: number;
    readonly ref: string;
  }): Promise<JsonObject>;
  renameThread(
    threadId: string,
    title: string,
  ): Promise<ThreadSummarySnapshot>;
  searchTurns(query: string, filter?: TurnSearchFilter): ThreadSearchHit[];
  subscribeEvents(options?: SubscribeEventsOptions): Stream.Stream<WorkspaceEvent>;
}

/**
 * Narrow write-only facet reserved for non-blocking small-model auto-titling (`Slice 5.8.2`).
 * Enforces SQL `WHERE title IS NULL OR title_source != 'user'` so human renames can never be clobbered.
 */
export interface AutoTitleSink {
  trySetAutoTitle(threadId: string, title: string): Promise<boolean>;
}

export interface BootReconcileReport {
  readonly reattachedWatches: number;
  readonly reconciledThreads: number;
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
 * Encapsulates `#stateStore`, `#journalStore`, `#memoryStore`, `#boardStore`, and `#snapshotStore`
 * behind ECMAScript `#private` fields, boots atomically via `DaemonKernel.boot(...)`, and mints
 * distinct Object-Capability Facets (`workbench`, `autoTitleSink`, `forParentThread`).
 */
export class DaemonKernel {
  readonly config: AppConfig;
  readonly bootReport: BootReconcileReport;
  readonly workbench: UserWorkbenchFacet;
  readonly autoTitleSink: AutoTitleSink;

  readonly #stateStore: StateStore;
  readonly #journalStore: RunJournalStore;
  readonly #memoryStore: MemoryStore;
  readonly #boardStore: BoardStore;
  readonly #snapshotStore: SnapshotStore;
  readonly #backends: BackendRegistry;
  readonly #runtime: KernelRuntime;
  readonly #ownsRuntime: boolean;
  readonly #now: () => Date;
  readonly #extraToolPacks: readonly ToolPack[];
  readonly #selfWriteFingerprints = new Map<
    string,
    { readonly mtimeMs: number; readonly size: number }
  >();
  readonly #eventHub: WorkspaceEventHub;
  readonly #engine: AgentCellEngine;
  #watcherScope: Scope.Closeable | undefined;
  readonly #webToolPack: ToolPack | undefined;
  #closed = false;

  private constructor(deps: {
    readonly backends: BackendRegistry;
    readonly boardStore: BoardStore;
    readonly bootReport: BootReconcileReport;
    readonly config: AppConfig;
    readonly engine: AgentCellEngine;
    readonly eventHub: WorkspaceEventHub;
    readonly extraToolPacks: readonly ToolPack[];
    readonly journalStore: RunJournalStore;
    readonly memoryStore: MemoryStore;
    readonly now: () => Date;
    readonly ownsRuntime: boolean;
    readonly runtime: KernelRuntime;
    readonly snapshotStore: SnapshotStore;
    readonly stateStore: StateStore;
    readonly watcherScope?: Scope.Closeable;
    readonly webToolPack?: ToolPack;
  }) {
    this.config = deps.config;
    this.bootReport = deps.bootReport;
    this.#stateStore = deps.stateStore;
    this.#journalStore = deps.journalStore;
    this.#memoryStore = deps.memoryStore;
    this.#boardStore = deps.boardStore;
    this.#snapshotStore = deps.snapshotStore;
    this.#backends = deps.backends;
    this.#runtime = deps.runtime;
    this.#ownsRuntime = deps.ownsRuntime;
    this.#now = deps.now;
    this.#extraToolPacks = deps.extraToolPacks;
    this.#eventHub = deps.eventHub;
    this.#engine = deps.engine;
    this.#watcherScope = deps.watcherScope;
    this.#webToolPack = deps.webToolPack;

    this.workbench = this.#mintWorkbenchFacet();
    this.autoTitleSink = {
      trySetAutoTitle: (threadId, title) =>
        this.#runtime.runPromise(this.#engine.trySetAutoTitle(threadId, title)),
    };
  }

  /**
   * Atomic lifecycle factory: initializes SQLite + Markdown stores, wires `AgentCellEngine`,
   * attaches workspace `fs.watch` (when enabled), and executes startup reconciliation before
   * returning a fully ready `DaemonKernel` instance.
   */
  static async boot(options: DaemonKernelOptions): Promise<DaemonKernel> {
    const now = options.now ?? (() => new Date());
    const ownsRuntime = options.runtime === undefined;
    const runtime = options.runtime ?? makeKernelRuntime();
    const extraToolPacks = options.extraToolPacks ?? [];
    const enableFsWatcher = options.enableFsWatcher ?? false;

    const stateStore = new StateStore(options.config.dataDirectory, { now });
    const journalStore = new RunJournalStore({
      rootDirectory: options.config.dataDirectory,
      now,
      runtime,
    });
    const transcriptSearch = createTranscriptSearchPort(async (q, filter) =>
      stateStore.searchTurns(q, filter),
    );
    const memoryStore = new MemoryStore({
      dataDirectory: options.config.dataDirectory,
      seedReadingCraftPath: SEED_READING_CRAFT_TOPIC_PATH,
      ...(transcriptSearch ? { transcriptSearch } : {}),
    });
    const boardStore = new BoardStore({
      dataDirectory: options.config.dataDirectory,
      revisionBackend: stateStore.createBoardRevisionBackend(),
    });
    const webDir =
      options.config.localWebTools?.directory ??
      path.join(options.config.dataDirectory, "web-documents");
    const snapshotStore = new SnapshotStore(webDir);
    const webToolPack = options.config.localWebTools
      ? createWebToolPack(options.config.localWebTools)
      : undefined;
    const backends = createBackendRegistry(
      options.config,
      options.adapterFactories,
      options.observers,
    );

    try {
      await stateStore.initialize();
      await memoryStore.initialize();
      await boardStore.initialize();

      const eventHub = await runtime.runPromise(WorkspaceEventHub.make(now));
      let kernelRef: DaemonKernel | undefined;
      const engine = await runtime.runPromise(
        AgentCellEngine.make({
          stateStore,
          journalStore,
          memoryStore,
          boardStore,
          eventHub,
          runtime,
          now,
          foldTriggerChars: options.config.foldTriggerChars,
          getAdapter: (thread) => backends.get(thread.binding),
          getToolHost: (thread) => kernelRef!.#composeToolHostForThread(thread),
          readDeveloperPrompt: (thread) =>
            thread.parentThreadId === null
              ? options.config.readPrompt().developerPrompt
              : options.config.readSubagentPrompt().developerPrompt,
        }),
      );

      // Construct kernel handle BEFORE reconcileOnStartup so re-attached gate watches
      // that immediately resume a suspended parent thread can resolve `kernelRef`.
      const bootReportPlaceholder = {
        reconciledThreads: 0,
        reattachedWatches: 0,
      };
      kernelRef = new DaemonKernel(
        omitUndefined({
          config: options.config,
          stateStore,
          journalStore,
          memoryStore,
          boardStore,
          snapshotStore,
          backends,
          runtime,
          ownsRuntime,
          now,
          extraToolPacks,
          eventHub,
          engine,
          webToolPack,
          bootReport: bootReportPlaceholder,
        }),
      );

      if (enableFsWatcher) {
        await kernelRef.#startWorkspaceFsWatcher();
      }

      const reconciled = await runtime.runPromise(engine.reconcileOnStartup());
      Object.assign(bootReportPlaceholder, reconciled);
      return kernelRef;
    } catch (error) {
      await backends.resetConnections().catch(() => undefined);
      memoryStore.close();
      stateStore.close();
      if (ownsRuntime) {
        await runtime.dispose().catch(() => undefined);
      }
      throw error;
    }
  }

  get runtime(): KernelRuntime {
    return this.#runtime;
  }

  /**
   * Atomic system sleep-wake recovery: resets stale provider keep-alive/WS pools
   * and reconciles any interrupted turns or active watches in the exact required order.
   */
  async handleSystemWake(): Promise<BootReconcileReport> {
    await this.#backends.resetConnections();
    return this.#runtime.runPromise(this.#engine.reconcileOnStartup());
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#watcherScope) {
      const s = this.#watcherScope;
      this.#watcherScope = undefined;
      await this.#runtime
        .runPromise(Scope.close(s, Exit.void))
        .catch(() => undefined);
    }
    await this.#runtime.runPromise(this.#engine.close()).catch(() => undefined);
    await this.#runtime
      .runPromise(this.#eventHub.shutdown())
      .catch(() => undefined);
    await this.#backends.resetConnections().catch(() => undefined);
    this.#memoryStore.close();
    this.#stateStore.close();
    if (this.#ownsRuntime) {
      await this.#runtime.dispose().catch(() => undefined);
    }
  }

  /**
   * Mints a per-thread `ParentSubagentFacet` closed over `parentThreadId`.
   * Child operations require an unforgeable `OwnedChildFacet` resolved via SQLite
   * `WHERE thread_id = ? AND parent_thread_id = ?` (`unknown_subagent` on mismatch).
   */
  forParentThread(parentThreadId: string): ParentSubagentFacet {
    return {
      hasParent: () => {
        const self = this.#stateStore.getThread(parentThreadId);
        return self !== undefined && self.parentThreadId !== null;
      },
      evaluateOwnedGate: (gate) =>
        this.#runtime.runPromise(
          this.#engine.evaluateOwnedGateSnapshot(parentThreadId, gate),
        ),
      listOwnedChildren: async () => {
        const children = this.#stateStore.listThreads({ parentThreadId });
        const summaries: JsonObject[] = [];
        for (const child of children) {
          const owned = this.#stateStore.getOwnedChildThread(
            parentThreadId,
            child.threadId,
          );
          if (owned) {
            summaries.push(
              await this.#runtime.runPromise(
                this.#engine.inspectOwnedChildSummary(owned),
              ),
            );
          }
        }
        return summaries;
      },
      resolveOwnedChild: async (childThreadId): Promise<OwnedChildFacet> => {
        const owned = this.#stateStore.getOwnedChildThread(
          parentThreadId,
          childThreadId,
        );
        if (!owned) {
          throw new DaemonKernelError(
            "unknown_subagent",
            `Subagent thread '${childThreadId}' is not an owned child of '${parentThreadId}'`,
          );
        }
        return {
          threadId: owned.threadId,
          inspect: () =>
            this.#runtime.runPromise(
              this.#engine.inspectOwnedChildSummary(owned),
            ),
          submitFromParent: async (prompt, busyPolicy, refs) => {
            const receipt = await this.#dispatchInternalCommand(
              owned.threadId,
              ThreadCommand.Submit(
                omitUndefined({
                  commandId: `cmd_${randomUUID().slice(0, 12)}`,
                  prompt,
                  source: "parent" as const,
                  busyPolicy,
                  refs: refs ?? undefined,
                }),
              ),
            );
            return {
              ok: receipt.accepted,
              thread_id: owned.threadId,
              command_id: receipt.commandId,
              decision: receipt.decision,
            };
          },
          interruptFromParent: async () => {
            const receipt = await this.#dispatchInternalCommand(
              owned.threadId,
              ThreadCommand.Interrupt({
                commandId: `cmd_${randomUUID().slice(0, 12)}`,
                mode: "abort_turn",
                actorId: parentThreadId,
              }),
            );
            return {
              ok: receipt.accepted,
              thread_id: owned.threadId,
              decision: receipt.decision,
            };
          },
          archiveChild: async () => {
            const receipt = await this.#dispatchInternalCommand(
              owned.threadId,
              ThreadCommand.Archive({
                commandId: `cmd_${randomUUID().slice(0, 12)}`,
                exitKind: "cancelled",
              }),
            );
            return {
              ok: receipt.accepted,
              thread_id: owned.threadId,
              decision: receipt.decision,
            };
          },
        };
      },
      spawnAndSubmitChild: async (spec: SpawnChildSpec) => {
        const budget = this.config.daemon.dailySubagentBudgetUsd;
        const spend = this.#stateStore.getDailySubagentCostUsd();
        if (budget !== null && spend >= budget) {
          throw new DaemonKernelError(
            "daily_budget_exceeded",
            `Daily subagent budget (\$${budget}) exhausted (spent \$${spend.toFixed(4)})`,
          );
        }
        const activeSubagents = this.#engine.activeSubagentCount();
        if (activeSubagents >= this.config.daemon.maxConcurrentSubagents) {
          throw new DaemonKernelError(
            "concurrency_limit_exceeded",
            `Max concurrent subagents (${this.config.daemon.maxConcurrentSubagents}) reached`,
          );
        }

        const parentRow = this.#stateStore.getThread(parentThreadId);
        if (!parentRow) {
          throw new DaemonKernelError(
            "unknown_thread",
            `Parent thread '${parentThreadId}' not found`,
          );
        }

        const binding: SessionBinding = spec.provider
          ? this.#bindingForProvider(spec.provider, spec.model)
          : spec.model
            ? ({ ...parentRow.binding, model: spec.model } as SessionBinding)
            : parentRow.binding;

        const spawned = await this.#createThreadInternal(
          omitUndefined({
            parentThreadId,
            sourceTurnRef: spec.sourceTurnRef,
            objective: spec.objective ?? spec.task.slice(0, 140),
            binding,
            mountPolicy: omitUndefined({
              mountPersonalMemory: false,
              mountWorkingBoardWrite: false,
              mountSubagentControl: false,
              allowedRefs: spec.allowedRefs ?? undefined,
              rubricRefs: spec.rubricRefs ?? undefined,
            }),
          }),
        );

        try {
          await this.#dispatchInternalCommand(
            spawned.threadId,
            ThreadCommand.Submit(
              omitUndefined({
                commandId: `cmd_${randomUUID().slice(0, 12)}`,
                prompt: spec.task,
                source: "parent" as const,
                busyPolicy: "queue" as const,
                refs: spec.allowedRefs ?? undefined,
              }),
            ),
          );
        } catch (error) {
          await this.#dispatchInternalCommand(
            spawned.threadId,
            ThreadCommand.Archive({
              commandId: `cmd_${randomUUID().slice(0, 12)}`,
              exitKind: "faulted",
            }),
          ).catch(() => undefined);
          throw error;
        }

        return {
          ok: true,
          thread_id: spawned.threadId,
          ref: `thread:${spawned.threadId}`,
          provider: spawned.binding.provider,
          model: spawned.binding.model,
          status: "queued",
        };
      },
    };
  }

  // -------------------------------------------------------------------------
  // Private Capability Facet & Domain Mechanics
  // -------------------------------------------------------------------------

  #mintWorkbenchFacet(): UserWorkbenchFacet {
    return {
      createRootThread: (options = {}) =>
        this.#createThreadInternal({
          ...options,
          parentThreadId: null,
          mountPolicy: null,
        }),
      renameThread: (threadId, title) =>
        this.#runtime.runPromise(
          this.#engine.renameThreadByUser(threadId, title),
        ),
      dispatchUserCommand: (threadId, userCmd) =>
        this.#dispatchInternalCommand(
          threadId,
          toInternalUserThreadCommand(userCmd),
        ),
      getThread: (threadId) =>
        this.#runtime.runPromise(this.#engine.getLiveThreadSummary(threadId)),
      listThreads: (filter) =>
        this.#runtime.runPromise(this.#engine.listLiveThreadSummaries(filter)),
      getThreadDetail: (threadId) => this.#getThreadDetailInternal(threadId),
      inspectThreadContext: (threadId, options) =>
        this.#inspectThreadContextInternal(threadId, options),
      recall: (input) => this.#recallInternal(input),
      searchTurns: (query, filter) => this.#stateStore.searchTurns(query, filter),
      getUsageSummary: (dayUtc) => this.#getUsageSummaryInternal(dayUtc),
      getRuntimeStatus: (startedAt) => this.#getRuntimeStatusInternal(startedAt),
      getEventStreamCursor: () => this.#eventHub.cursor(),
      subscribeEvents: (options) => this.#eventHub.subscribeStream(options),
      compileSdkStubs: (mountPolicy, language) =>
        this.#compileSdkStubsInternal(mountPolicy, language),
      board: {
        read: () => this.#readBoardInternal(),
        patch: (options) => this.#patchBoardInternal(options),
        archiveSection: (options) => this.#archiveBoardSectionInternal(options),
        syncExternalDiskEdit: () => this.#boardStore.syncExternalDiskEdit(),
      },
      memory: {
        inspectIndex: () => this.#memoryStore.inspectIndex(),
        readDocument: (relPath) => this.#memoryStore.readRawDocument(relPath),
        readSpan: (relPath, options) =>
          this.#memoryStore.readSpan(relPath, options),
        search: (queries, options) =>
          this.#memoryStore.search(queries, options),
        writeFile: (relPath, content, author) =>
          this.#writeMemoryFileInternal(relPath, content, author),
        appendInboxNote: (options) => this.#appendMemoryInboxNoteInternal(options),
        removeInboxNote: (relPath, author) =>
          this.#removeMemoryInboxNoteInternal(relPath, author),
      },
    };
  }

  #dispatchInternalCommand(
    threadId: string,
    command: ThreadCommand,
  ): Promise<CommandDispatchReceipt> {
    return this.#runtime.runPromise(
      this.#engine.dispatchCommand(threadId, command),
    );
  }

  async #createThreadInternal(
    options: InternalCreateThreadOptions,
  ): Promise<ThreadSummarySnapshot> {
    const parentThreadId = options.parentThreadId;
    const isSubagent = parentThreadId !== null;
    const parentRow = isSubagent
      ? this.#stateStore.getThread(parentThreadId)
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
      ...omitUndefined(options.mountPolicy ?? {}),
    };
    const maxToolRounds =
      options.maxToolRounds ??
      (isSubagent
        ? this.config.daemon.subagentMaxToolRounds
        : this.config.daemon.rootMaxToolRounds);

    return this.#runtime.runPromise(
      this.#engine.createThread(
        omitUndefined({
          threadId,
          parentThreadId,
          frozenInstructions: null,
          sourceTurnRef: options.sourceTurnRef,
          title: options.title,
          objective: options.objective,
          binding,
          mountPolicy,
          maxToolRounds,
          seenBoardRev: this.#stateStore.getCurrentBoardRevision(),
        }),
      ),
    );
  }

  async #getThreadDetailInternal(
    threadId: string,
  ): Promise<ThreadDetailSnapshot> {
    const liveSummary = await this.#runtime.runPromise(
      this.#engine.getLiveThreadSummary(threadId),
    );
    if (!liveSummary) {
      throw new DaemonKernelError(
        "unknown_thread",
        `Thread '${threadId}' not found`,
      );
    }
    let turns: ProjectedTurn[] = [];
    let activeTurnId: string | undefined;
    try {
      const session = await this.#journalStore.getSession(threadId);
      activeTurnId = session.inflight?.turnId;
      turns = projectSanitizedTurns(
        threadId,
        liveSummary.binding.provider,
        session.records,
        session.inflight,
        liveSummary.headTurnId,
      );
    } catch {
      // Newly created thread with no committed turns yet.
    }
    return omitUndefined({
      thread: liveSummary,
      turns,
      activeTurnId,
    });
  }

  async #inspectThreadContextInternal(
    threadId: string,
    options?: InspectThreadContextOptions,
  ): Promise<SessionContextInspection> {
    const thread = this.#stateStore.getThread(threadId);
    if (!thread) {
      throw new DaemonKernelError(
        "unknown_thread",
        `Unknown thread '${threadId}'`,
      );
    }

    let snapshot;
    try {
      snapshot = await this.#journalStore.getSession(threadId);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        throw new DaemonKernelError(
          "unknown_thread",
          `Thread '${threadId}' has no journal yet`,
        );
      }
      throw error;
    }

    const activePrompt =
      thread.parentThreadId === null
        ? this.config.readPrompt()
        : this.config.readSubagentPrompt();
    const systemInstructions =
      thread.frozenInstructions ?? activePrompt.developerPrompt;
    const customSpecs = this.#composeToolHostForThread(thread).specs;
    const foldTriggerChars =
      options?.foldTriggerChars !== undefined
        ? options.foldTriggerChars
        : this.config.foldTriggerChars;

    return inspectSessionContext(
      snapshot.records,
      snapshot.metadata.binding,
      omitUndefined({
        contextStartTurnId: thread.contextStartTurnId,
        headTurnId:
          options?.headTurnId ?? snapshot.inflight?.turnId ?? thread.headTurnId,
        customSpecs,
        foldTriggerChars,
        developerPrompt: systemInstructions,
        inflight: snapshot.inflight,
      }),
    );
  }

  async #recallInternal(input: {
    readonly limit?: number;
    readonly offset?: number;
    readonly ref: string;
  }): Promise<JsonObject> {
    const pack = createRecallToolPack({
      boardStore: this.#boardStore,
      dataDirectory: this.config.dataDirectory,
      journalStore: this.#journalStore,
      memoryStore: this.#memoryStore,
      snapshotStore: this.#snapshotStore,
      stateStore: this.#stateStore,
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

  #getUsageSummaryInternal(dayUtc?: string): UsageSummaryDto {
    const byThread = this.#stateStore.summarizeUsageByThread(dayUtc);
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
      subagentDailySpendUsd: this.#stateStore.getDailySubagentCostUsd(today),
      subagentDailyBudgetUsd: this.config.daemon.dailySubagentBudgetUsd,
      ...omitUndefined({ windowStart: dayUtc }),
    };
  }

  async #getRuntimeStatusInternal(
    startedAt: string,
  ): Promise<DaemonRuntimeStatusDto> {
    const prompt = this.config.readPrompt();
    const subagentPrompt = this.config.readSubagentPrompt();
    const [threads, activeFibers] = await Promise.all([
      this.#runtime.runPromise(
        this.#engine.listLiveThreadSummaries({ includeArchived: true }),
      ),
      this.#runtime.runPromise(this.#engine.activeFiberCount()),
    ]);
    return {
      pid: process.pid,
      startedAt,
      dataDirectory: this.config.dataDirectory,
      promptVersion: prompt.version,
      subagentPromptVersion: subagentPrompt.version,
      config: publicConfig(this.config),
      dailySubagentBudgetUsd: this.config.daemon.dailySubagentBudgetUsd,
      foldTriggerChars: this.config.foldTriggerChars,
      frameCeilingChars: this.config.daemon.frameCeilingChars,
      activeFibers,
      activeQueues: this.#engine.activeQueueCount(),
      unconsumedFrictionCount: this.#stateStore.countUnconsumedFrictionEvents(),
      threads,
      usage: this.#getUsageSummaryInternal(),
      cursor: this.#eventHub.cursor(),
    };
  }

  async #readBoardInternal(): Promise<BoardSnapshotDto> {
    const snap: BoardSnapshot = await this.#boardStore.read();
    return {
      revision: snap.revision,
      updatedAt: snap.updatedAt,
      lineCount: snap.lineCount,
      byteLength: snap.byteLength,
      content: snap.content,
      sections: snap.sections.map((s) => ({ slug: s.slug, heading: s.heading })),
    };
  }

  async #patchBoardInternal(options: {
    readonly author?: string;
    readonly baseRevision?: number;
    readonly content?: string;
    readonly deleteSection?: string;
    readonly section?: string;
    readonly sectionContent?: string;
  }): Promise<BoardPatchOutcome> {
    const outcome = await this.#boardStore.patch(options);
    if (outcome.ok && outcome.changedSections.length > 0) {
      const boardAbsPath = path.join(this.#boardStore.boardRoot, "BOARD.md");
      if (outcome.mtimeMs !== undefined && outcome.byteLength !== undefined) {
        this.#registerSelfWrite(
          boardAbsPath,
          outcome.mtimeMs,
          outcome.byteLength,
        );
      }
      if (options.author === "user") {
        this.#stateStore.recordFrictionEvent({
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
        this.#eventHub.publishResourceChanged(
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

  async #archiveBoardSectionInternal(options: {
    readonly author?: string;
    readonly baseRevision?: number;
    readonly section: string;
    readonly summaryNote?: string;
  }): Promise<BoardArchiveOutcome> {
    const outcome = await this.#boardStore.archiveSection(options);
    const boardAbsPath = path.join(this.#boardStore.boardRoot, "BOARD.md");
    this.#registerSelfWrite(boardAbsPath, outcome.mtimeMs, outcome.byteLength);
    await this.#runtime.runPromise(
      this.#eventHub.publishResourceChanged(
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

  async #writeMemoryFileInternal(
    relPath: string,
    content: string,
    author = "user",
  ) {
    const written = await this.#memoryStore.writeManagedFile(relPath, content);
    this.#registerSelfWrite(
      path.join(this.#memoryStore.memoryRoot, written.path),
      written.mtimeMs,
      written.byteLength,
    );
    await this.#runtime.runPromise(
      this.#eventHub.publishResourceChanged({
        resource: "memory",
        revisionOrId: written.path,
        author,
        changedKeys: [written.path],
      }),
    );
    return written;
  }

  async #appendMemoryInboxNoteInternal(options: {
    readonly author?: string;
    readonly category: InboxCategory;
    readonly content: string;
    readonly slug: string;
    readonly sourceThreadId?: string;
    readonly sourceTurnId?: string;
  }) {
    const written = await this.#memoryStore.appendInboxNote(options);
    this.#registerSelfWrite(
      path.join(this.#memoryStore.memoryRoot, written.path),
      written.mtimeMs,
      written.byteLength,
    );
    await this.#runtime.runPromise(
      this.#eventHub.publishResourceChanged(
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

  async #removeMemoryInboxNoteInternal(
    relPath: string,
    author = "user",
  ): Promise<void> {
    await this.#memoryStore.removeInboxNote(relPath);
    await this.#runtime.runPromise(
      this.#eventHub.publishResourceChanged({
        resource: "memory",
        revisionOrId: relPath,
        author,
        changedKeys: [relPath],
      }),
    );
  }

  #composeToolHostForThread(thread: ThreadRecord): ToolHubHost {
    const managedMemoryPack = createMemoryToolPack({
      inspectIndex: () => this.#memoryStore.inspectIndex(),
      readSpan: (p, opts) => this.#memoryStore.readSpan(p, opts),
      search: (q, opts) => this.#memoryStore.search(q, opts),
      appendInboxNote: ({
        category,
        content,
        slug,
        sourceThreadId,
        sourceTurnId,
      }) =>
        this.#appendMemoryInboxNoteInternal(
          omitUndefined({
            category,
            content,
            slug,
            sourceThreadId,
            sourceTurnId,
          }),
        ),
    });
    const managedBoardPack = createBoardToolPack({
      read: () => this.#boardStore.read(),
      patch: ({
        author,
        baseRevision,
        content,
        deleteSection,
        section,
        sectionContent,
      }) =>
        this.#patchBoardInternal(
          omitUndefined({
            author,
            baseRevision,
            content,
            deleteSection,
            section,
            sectionContent,
          }),
        ),
      archiveSection: ({ author, baseRevision, section, summaryNote }) =>
        this.#archiveBoardSectionInternal(
          omitUndefined({
            author,
            baseRevision,
            section,
            summaryNote,
          }),
        ),
    });
    const recallPack = createRecallToolPack({
      boardStore: this.#boardStore,
      dataDirectory: this.config.dataDirectory,
      journalStore: this.#journalStore,
      memoryStore: this.#memoryStore,
      snapshotStore: this.#snapshotStore,
      stateStore: this.#stateStore,
    });
    const threadToolsPack = createThreadToolPack(
      this.forParentThread(thread.threadId),
    );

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

  #compileSdkStubsInternal(
    mountPolicy: ThreadMountPolicy,
    language: "python" | "typescript" = "typescript",
  ): string {
    const dummyThread: ThreadRecord = {
      threadId: "stub-preview",
      parentThreadId: null,
      frozenInstructions: null,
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
    const host = this.#composeToolHostForThread(dummyThread);
    return language === "python"
      ? compilePythonToolStubs(host.sdkOperations)
      : compileTypeScriptToolStubs(host.sdkOperations);
  }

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
      { dir: this.#boardStore.boardRoot, resource: "board" },
      { dir: this.#memoryStore.memoryRoot, resource: "memory" },
    ];

    const watchStreamForDir = (
      dir: string,
      resource: WorkspaceResourceKind,
    ): Stream.Stream<{
      absPath: string;
      rel: string;
      resource: WorkspaceResourceKind;
    }> =>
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
            const sync = await this.#boardStore.syncExternalDiskEdit();
            if (!sync.synced) return;
            this.#stateStore.recordFrictionEvent({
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
              this.#eventHub.publishResourceChanged({
                resource: "board",
                revisionOrId: sync.toRevision,
                author: "external_fs",
                changedKeys: sync.changedSections,
              }),
            );
            return;
          }
          await this.#runtime.runPromise(
            this.#eventHub.publishResourceChanged({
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
