import { randomUUID } from "node:crypto";
import {
  Clock,
  Duration,
  Effect,
  Exit,
  FiberMap,
  Match,
  Metric,
  PubSub,
  Queue,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import {
  analyzeTurn,
  CellState,
  decideCellCommand,
  emptyRetiredWork,
  evaluateThreadGate,
  extractInlineEntityRefs,
  InterruptRequest,
  isCellStateSettled,
  makeTurnChannelController,
  omitUndefined,
  projectSingleTurn,
  resolveTurns,
  runScopedCellBurst,
  runTurnChannel,
  SuspendReason,
  ThreadCommand,
  TurnChannelMode,
  turnPathFromTurns,
  WaitChannel,
  WorkspaceEvent,
  workspaceEventSeq,
  type EntityRef,
  type JsonObject,
  type ProviderAdapter,
  type RetiredWork,
  type RunScopedToolContext,
  type SessionMetadata,
  type ThreadGateSpec,
  type ThreadSummarySnapshot,
  type ToolHubHost,
  type TurnCommittedRecord,
  type TurnJournalPort,
  type TurnStreamDeltaPayload,
  type TurnUsageSummary,
  type WorkspaceResourceKind,
} from "@mas-chat/protocol";
import type { BoardStore, MemoryStore } from "@mas-chat/memory";
import {
  SessionStateError,
  toThreadSummarySnapshot,
  type CreateThreadInput,
  type ListThreadsFilter,
  type OwnedChildThreadRecord,
  type RunJournalStore,
  type StateStore,
  type ThreadRecord,
} from "@mas-chat/storage";
import { DaemonKernelError, type KernelRuntime } from "./effect-kernel.js";
import {
  assembleFrozenFrameInstructions,
  buildLiveStateXml,
  composeTurnInputWithTail,
  steerTextItems,
} from "./live-state.js";
import { estimateUsageCostUsd } from "./pricing.js";
import { formatSubagentSummaryInline } from "./thread-tools.js";

const REPLAY_WINDOW_SIZE = 512;
const PUBSUB_CAPACITY = 1024;
const MAX_AUTO_HOP = 3;

const turnsCommittedMetric = Metric.counter("mas_chat_turns_committed");
const commandsDispatchedMetric = Metric.counter("mas_chat_commands_dispatched");
const suspensionsMetric = Metric.counter("mas_chat_thread_suspensions");

export interface EventStreamCursor {
  readonly bootId: string;
  readonly latestSeq: number;
  readonly oldestReplaySeq: number | null;
}

export interface SubscribeEventsOptions {
  readonly afterSeq?: number;
  readonly threadId?: string;
}

function eventMatchesThread(event: WorkspaceEvent, threadId: string): boolean {
  return Match.value(event).pipe(
    Match.tagsExhaustive({
      ThreadStateChanged: ({ thread }) => thread.threadId === threadId,
      TurnStreamDelta: (e) => e.threadId === threadId,
      TurnCommitted: (e) => e.threadId === threadId,
      WorkspaceResourceChanged: () => false,
    }),
  );
}

/**
 * Pure in-memory `WorkspaceEvent` fanout hub backed by `PubSub.sliding` + 512-entry
 * sequenced `ReplayWindow`. Zero SQLite event tables; `TurnStreamDelta` never enters replay.
 */
export class WorkspaceEventHub {
  readonly bootId = randomUUID();
  readonly #now: () => Date;
  readonly #pubsub: PubSub.PubSub<WorkspaceEvent>;
  readonly #replay: WorkspaceEvent[] = [];
  #seq = 0;

  private constructor(
    pubsub: PubSub.PubSub<WorkspaceEvent>,
    now: () => Date,
  ) {
    this.#pubsub = pubsub;
    this.#now = now;
  }

  static make(now: () => Date): Effect.Effect<WorkspaceEventHub> {
    return PubSub.sliding<WorkspaceEvent>(PUBSUB_CAPACITY).pipe(
      Effect.map((ps) => new WorkspaceEventHub(ps, now)),
    );
  }

  cursor(): EventStreamCursor {
    const oldest = this.#replay[0];
    return {
      bootId: this.bootId,
      latestSeq: this.#seq,
      oldestReplaySeq: oldest ? (workspaceEventSeq(oldest) ?? null) : null,
    };
  }

  publishThreadState(
    thread: ThreadSummarySnapshot,
    causationCommandId?: string,
  ): Effect.Effect<WorkspaceEvent> {
    return this.#publishSequenced((seq, at) =>
      WorkspaceEvent.ThreadStateChanged(
        omitUndefined({ seq, at, thread, causationCommandId }),
      ),
    );
  }

  publishTurnCommitted(input: {
    readonly causationCommandId?: string;
    readonly threadId: string;
    readonly turn: Extract<WorkspaceEvent, { readonly _tag: "TurnCommitted" }>["turn"];
    readonly usage?: TurnUsageSummary;
  }): Effect.Effect<WorkspaceEvent> {
    return this.#publishSequenced((seq, at) =>
      WorkspaceEvent.TurnCommitted(
        omitUndefined({
          seq,
          at,
          threadId: input.threadId,
          turn: input.turn,
          usage: input.usage,
          causationCommandId: input.causationCommandId,
        }),
      ),
    );
  }

  publishResourceChanged(input: {
    readonly author?: string;
    readonly changedKeys?: readonly string[];
    readonly resource: WorkspaceResourceKind;
    readonly revisionOrId: number | string;
  }): Effect.Effect<WorkspaceEvent> {
    return this.#publishSequenced((seq, at) =>
      WorkspaceEvent.WorkspaceResourceChanged(
        omitUndefined({
          seq,
          at,
          resource: input.resource,
          revisionOrId: input.revisionOrId,
          author: input.author,
          changedKeys: input.changedKeys,
        }),
      ),
    );
  }

  publishDelta(input: {
    readonly delta: Extract<WorkspaceEvent, { readonly _tag: "TurnStreamDelta" }>["delta"];
    readonly threadId: string;
    readonly turnId: string;
  }): Effect.Effect<void> {
    const ev = WorkspaceEvent.TurnStreamDelta({
      at: this.#now().toISOString(),
      threadId: input.threadId,
      turnId: input.turnId,
      delta: input.delta,
    });
    return PubSub.publish(this.#pubsub, ev).pipe(Effect.asVoid);
  }

  subscribeStream(
    options: SubscribeEventsOptions = {},
  ): Stream.Stream<WorkspaceEvent> {
    const afterSeq = options.afterSeq;
    const threadFilter = options.threadId;
    const filterFn = (ev: WorkspaceEvent): boolean =>
      threadFilter === undefined || eventMatchesThread(ev, threadFilter);

    const replaySlice =
      afterSeq === undefined
        ? []
        : this.#replay.filter((ev) => {
            const s = workspaceEventSeq(ev);
            return s !== undefined && s > afterSeq && filterFn(ev);
          });
    const lastReplayedSeq =
      replaySlice.length > 0
        ? (workspaceEventSeq(replaySlice.at(-1)!) ?? afterSeq ?? 0)
        : (afterSeq ?? 0);

    const live = Stream.fromPubSub(this.#pubsub).pipe(
      Stream.filter((ev) => {
        if (!filterFn(ev)) return false;
        const s = workspaceEventSeq(ev);
        return s === undefined || afterSeq === undefined || s > lastReplayedSeq;
      }),
    );
    return replaySlice.length > 0
      ? Stream.concat(Stream.fromIterable(replaySlice), live)
      : live;
  }

  shutdown(): Effect.Effect<void> {
    return PubSub.shutdown(this.#pubsub);
  }

  #publishSequenced(
    build: (seq: number, at: string) => WorkspaceEvent,
  ): Effect.Effect<WorkspaceEvent> {
    return Effect.suspend(() => {
      this.#seq += 1;
      const ev = build(this.#seq, this.#now().toISOString());
      this.#replay.push(ev);
      if (this.#replay.length > REPLAY_WINDOW_SIZE) {
        this.#replay.shift();
      }
      return PubSub.publish(this.#pubsub, ev).pipe(Effect.as(ev));
    });
  }
}

/**
 * Zero-callback `TurnJournalPort` decorator (`JournalCommitSink`):
 * After `RunJournalStore` seals a turn to `turns.jsonl`, atomically derives
 * `threads`, `turns_fts`, `usage_ledger`, and `entity_edges` inside ONE SQLite
 * transaction, then publishes `WorkspaceEvent.TurnCommitted`.
 */
/**
 * Single-turn execution capability facet closed over a fixed `(threadId, turnId)`.
 * Exposes zero `threadId` parameter and lives strictly for the duration of one `runScopedCellBurst`.
 */
export interface TurnBurstFacet {
  emitStreamDelta(delta: TurnStreamDeltaPayload): Effect.Effect<void>;
  reportStepProgress(
    stepIndex: number,
    wchan: WaitChannel,
    retired: RetiredWork,
  ): Effect.Effect<void>;
  sealCommittedTurn(record: TurnCommittedRecord | undefined): Promise<void>;
}

/**
 * JournalCommitSink: wraps flat `RunJournalStore` for a single `(threadId, turnId)` burst
 * and routes sealed `turn.committed` derivation exclusively through `TurnBurstFacet`.
 */
function createJournalCommitSink(deps: {
  readonly burstFacet: TurnBurstFacet;
  readonly journalStore: RunJournalStore;
  readonly threadId: string;
}): TurnJournalPort {
  const { burstFacet, journalStore, threadId } = deps;
  const assertBoundThread = (id: string): void => {
    if (id !== threadId) {
      throw new DaemonKernelError(
        "thread_conflict",
        `TurnBurstFacet bound to '${threadId}' rejected cross-thread journal write to '${id}'`,
      );
    }
  };

  return {
    getMetadata: (id) => {
      assertBoundThread(id);
      return journalStore.getMetadata(id);
    },
    beginTurn: (id, turnId, items, cfg, lineage) => {
      assertBoundThread(id);
      return journalStore.beginTurn(id, turnId, items, cfg, lineage);
    },
    checkpointTurn: (id, turnId, cp) => {
      assertBoundThread(id);
      return journalStore.checkpointTurn(id, turnId, cp);
    },
    flushTurn: (id, turnId) => {
      assertBoundThread(id);
      return journalStore.flushTurn(id, turnId);
    },
    recordToolResult: (id, turnId, idx, callId, item) => {
      assertBoundThread(id);
      return journalStore.recordToolResult(id, turnId, idx, callId, item);
    },
    beginInteraction: (id, turnId, idx, prefix, cfg) => {
      assertBoundThread(id);
      return journalStore.beginInteraction(id, turnId, idx, prefix, cfg);
    },
    async recordTurnOutput(id, turnId, output): Promise<SessionMetadata> {
      assertBoundThread(id);
      const meta = await journalStore.recordTurnOutput(id, turnId, output);
      await burstFacet.sealCommittedTurn(journalStore.takeLastSealedTurn(id));
      return meta;
    },
    async stopTurn(id, turnId): Promise<SessionMetadata> {
      assertBoundThread(id);
      const meta = await journalStore.stopTurn(id, turnId);
      await burstFacet.sealCommittedTurn(journalStore.takeLastSealedTurn(id));
      return meta;
    },
    async failTurnIfActive(id, turnId, err) {
      assertBoundThread(id);
      const meta = await journalStore.failTurnIfActive(id, turnId, err);
      await burstFacet.sealCommittedTurn(journalStore.takeLastSealedTurn(id));
      return meta;
    },
    async abortTurnIfActive(id, turnId, err) {
      assertBoundThread(id);
      const meta = await journalStore.abortTurnIfActive(id, turnId, err);
      await burstFacet.sealCommittedTurn(journalStore.takeLastSealedTurn(id));
      return meta;
    },
  };
}

type QueuedWork =
  | {
      readonly command: Extract<ThreadCommand, { readonly _tag: "Submit" }>;
      readonly kind: "submit";
    }
  | {
      readonly callId: string;
      readonly commandId: string;
      readonly kind: "resume";
      readonly output: JsonObject;
      readonly turnId: string;
    };

export interface CommandDispatchReceipt {
  readonly accepted: boolean;
  readonly commandId: string;
  readonly decision: string;
  readonly reason?: string;
  readonly threadId: string;
}

export interface AgentCellEngineDeps {
  readonly boardStore: BoardStore;
  readonly eventHub: WorkspaceEventHub;
  readonly foldTriggerChars: number | null;
  readonly getAdapter: (thread: ThreadRecord) => ProviderAdapter;
  readonly getToolHost: (thread: ThreadRecord) => ToolHubHost;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly now: () => Date;
  readonly readDeveloperPrompt: (thread: ThreadRecord) => string;
  readonly runtime: KernelRuntime;
  readonly stateStore: StateStore;
}

/**
 * On-demand Virtual Actor engine (`docs/daemon-architecture-design.md` §3.1):
 * - Single `FiberMap<ThreadId>` hosting active turns ONLY (`0` Fibers / `0` Queues when Idle/Suspended/Archived);
 * - Per-thread `SubscriptionRef<CellState>` driving zero-polling level-triggered `ThreadGateSpec` convergence;
 * - Closed 5-variant `ThreadCommand` CQRS reducer via `decideCellCommand` (`Match.tagsExhaustive`).
 */
export class AgentCellEngine {
  readonly #deps: AgentCellEngineDeps;
  readonly #engineScope: Scope.Closeable;
  readonly #activeFibers: FiberMap.FiberMap<string, void, never>;
  readonly #watchFibers: FiberMap.FiberMap<string, void, never>;
  readonly #statePublishMutex: Semaphore.Semaphore;
  readonly #activeQueues = new Map<string, Queue.Queue<QueuedWork>>();
  readonly #parkedFollowUps = new Map<string, QueuedWork[]>();
  readonly #activeControllers = new Map<
    string,
    ReturnType<typeof makeTurnChannelController>
  >();
  readonly #stateRefs = new Map<
    string,
    SubscriptionRef.SubscriptionRef<CellState>
  >();
  readonly #autoHopByThread = new Map<string, number>();

  private constructor(
    deps: AgentCellEngineDeps,
    scope: Scope.Closeable,
    activeFibers: FiberMap.FiberMap<string, void, never>,
    watchFibers: FiberMap.FiberMap<string, void, never>,
    statePublishMutex: Semaphore.Semaphore,
  ) {
    this.#deps = deps;
    this.#engineScope = scope;
    this.#activeFibers = activeFibers;
    this.#watchFibers = watchFibers;
    this.#statePublishMutex = statePublishMutex;
  }

  static make(deps: AgentCellEngineDeps): Effect.Effect<AgentCellEngine> {
    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const activeFibers = yield* FiberMap.make<string, void, never>().pipe(
        Scope.provide(scope),
      );
      const watchFibers = yield* FiberMap.make<string, void, never>().pipe(
        Scope.provide(scope),
      );
      const statePublishMutex = yield* Semaphore.make(1);
      return new AgentCellEngine(
        deps,
        scope,
        activeFibers,
        watchFibers,
        statePublishMutex,
      );
    });
  }

  activeFiberCount(): Effect.Effect<number> {
    return FiberMap.size(this.#activeFibers);
  }

  activeQueueCount(): number {
    return this.#activeQueues.size;
  }

  activeSubagentCount(): number {
    let count = 0;
    for (const threadId of this.#activeQueues.keys()) {
      const row = this.#deps.stateStore.getThread(threadId);
      if (row && row.parentThreadId !== null) count += 1;
    }
    return count;
  }

  activeWatchCount(): Effect.Effect<number> {
    return FiberMap.size(this.#watchFibers);
  }

  close(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      yield* Scope.close(this.#engineScope, Exit.void);
      this.#activeQueues.clear();
      this.#parkedFollowUps.clear();
      this.#activeControllers.clear();
      this.#stateRefs.clear();
    });
  }

  getStateRef(
    threadId: string,
  ): Effect.Effect<SubscriptionRef.SubscriptionRef<CellState>, DaemonKernelError> {
    return Effect.gen({ self: this }, function* () {
      const existing = this.#stateRefs.get(threadId);
      if (existing) return existing;
      const row = this.#deps.stateStore.getThread(threadId);
      if (!row) {
        return yield* Effect.fail(
          new DaemonKernelError("unknown_thread", `Thread '${threadId}' not found`),
        );
      }
      const ref = yield* SubscriptionRef.make(row.state);
      this.#stateRefs.set(threadId, ref);
      return ref;
    });
  }

  /**
   * Sole `threads`-table minting custodian: ensures `turns.jsonl` on disk BEFORE
   * inserting into SQLite (`0` orphan DB rows on FS failure), atomically records
   * optional `spawns` graph edges in the same transaction, seeds `SubscriptionRef`,
   * and publishes `WorkspaceEvent.ThreadStateChanged` under `#statePublishMutex`.
   */
  createThread(
    input: CreateThreadInput,
  ): Effect.Effect<ThreadSummarySnapshot, DaemonKernelError> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.tryPromise(() =>
        this.#deps.journalStore.ensureThreadJournal(
          input.threadId,
          input.binding,
        ),
      ).pipe(
        Effect.mapError(
          (error) =>
            new DaemonKernelError(
              "invalid_arguments",
              error instanceof Error ? error.message : String(error),
            ),
        ),
      );

      return yield* this.#statePublishMutex.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen({ self: this }, function* () {
            let row!: ThreadRecord;
            try {
              this.#deps.stateStore.runInTransaction(() => {
                row = this.#deps.stateStore.createThread(input);
                if (input.sourceTurnRef) {
                  this.#deps.stateStore.recordEntityEdges([
                    {
                      fromRef: input.sourceTurnRef,
                      relation: "spawns",
                      toRef: `thread:${input.threadId}` as EntityRef,
                    },
                  ]);
                }
              });
            } catch (error) {
              return yield* Effect.fail(
                new DaemonKernelError(
                  "invalid_arguments",
                  error instanceof Error ? error.message : String(error),
                ),
              );
            }
            const ref = yield* SubscriptionRef.make(row.state);
            this.#stateRefs.set(row.threadId, ref);
            const summary = toThreadSummarySnapshot(row);
            yield* this.#deps.eventHub.publishThreadState(summary);
            return summary;
          }),
        ),
      );
    });
  }

  syncThreadState(
    threadId: string,
    nextState: CellState,
    causationCommandId?: string,
    extraPatch?: { readonly archivedAt?: string | null },
  ): Effect.Effect<ThreadSummarySnapshot, DaemonKernelError> {
    return this.#statePublishMutex.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          const ref = yield* this.getStateRef(threadId);
          const updated = this.#deps.stateStore.transitionCellState(
            threadId,
            nextState,
            extraPatch?.archivedAt !== undefined
              ? { archivedAt: extraPatch.archivedAt }
              : undefined,
          );
          yield* SubscriptionRef.set(ref, nextState);
          const summary = toThreadSummarySnapshot(updated);
          yield* this.#deps.eventHub.publishThreadState(
            summary,
            causationCommandId,
          );
          return summary;
        }),
      ),
    );
  }

  getLiveThreadSummary(
    threadId: string,
  ): Effect.Effect<ThreadSummarySnapshot | undefined> {
    return Effect.gen({ self: this }, function* () {
      const row = this.#deps.stateStore.getThread(threadId);
      if (!row) return undefined;
      const existingRef = this.#stateRefs.get(threadId);
      const liveState = existingRef
        ? yield* SubscriptionRef.get(existingRef)
        : row.state;
      return toThreadSummarySnapshot({ ...row, state: liveState });
    });
  }

  listLiveThreadSummaries(
    filter?: ListThreadsFilter,
  ): Effect.Effect<ThreadSummarySnapshot[]> {
    return Effect.gen({ self: this }, function* () {
      const rows = this.#deps.stateStore.listThreads(filter);
      const out: ThreadSummarySnapshot[] = [];
      for (const row of rows) {
        const existingRef = this.#stateRefs.get(row.threadId);
        const liveState = existingRef
          ? yield* SubscriptionRef.get(existingRef)
          : row.state;
        out.push(toThreadSummarySnapshot({ ...row, state: liveState }));
      }
      return out;
    });
  }

  /**
   * Immediate metadata rename across `Idle`, `Running`, `Suspended`, and `Archived` states.
   * Enforces strict `SQLite Persist -> Read live SubscriptionRef<CellState> -> PubSub` ordering
   * so active stream progress (`stepIndex`, `wchan`, `retired`) is never overwritten and
   * `frozenInstructions` prefix cache remains untouched.
   */
  renameThreadByUser(
    threadId: string,
    title: string,
  ): Effect.Effect<ThreadSummarySnapshot, DaemonKernelError> {
    return this.#statePublishMutex.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          let updated: ThreadRecord;
          try {
            updated = this.#deps.stateStore.setUserTitle(threadId, title);
          } catch (error) {
            if (
              error instanceof SessionStateError &&
              error.code === "not_found"
            ) {
              return yield* Effect.fail(
                new DaemonKernelError("unknown_thread", error.message),
              );
            }
            return yield* Effect.fail(
              new DaemonKernelError(
                "invalid_arguments",
                error instanceof Error ? error.message : String(error),
              ),
            );
          }
          const existingRef = this.#stateRefs.get(threadId);
          const liveState = existingRef
            ? yield* SubscriptionRef.get(existingRef)
            : updated.state;
          const summary = toThreadSummarySnapshot({
            ...updated,
            state: liveState,
          });
          yield* this.#deps.eventHub.publishThreadState(summary);
          return summary;
        }),
      ),
    );
  }

  /**
   * Optimistic background auto-title sink (`WHERE title IS NULL OR title_source != 'user'`).
   * Never overwrites human renames; overlays live `SubscriptionRef<CellState>` before SSE publish.
   */
  trySetAutoTitle(
    threadId: string,
    title: string,
  ): Effect.Effect<boolean> {
    return this.#statePublishMutex.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          let updated: ThreadRecord | undefined;
          try {
            updated = this.#deps.stateStore.trySetAutoTitle(threadId, title);
          } catch {
            return false;
          }
          if (!updated) return false;
          const existingRef = this.#stateRefs.get(threadId);
          const liveState = existingRef
            ? yield* SubscriptionRef.get(existingRef)
            : updated.state;
          const summary = toThreadSummarySnapshot({
            ...updated,
            state: liveState,
          });
          yield* this.#deps.eventHub.publishThreadState(summary);
          return true;
        }),
      ),
    );
  }

  /** Reconciles orphaned Running threads & re-attaches active `thread_watches` on startup. */
  reconcileOnStartup(): Effect.Effect<
    { reconciledThreads: number; reattachedWatches: number },
    DaemonKernelError
  > {
    return Effect.gen({ self: this }, function* () {
      let reconciledThreads = 0;
      const threads = this.#deps.stateStore.listThreads({ includeArchived: false });
      for (const thread of threads) {
        const ref = yield* SubscriptionRef.make(thread.state);
        this.#stateRefs.set(thread.threadId, ref);

        const isRunningOrQueued =
          CellState.$is("Running")(thread.state) ||
          CellState.$is("Queued")(thread.state);
        if (!isRunningOrQueued) continue;

        const session = yield* Effect.tryPromise(() =>
          this.#deps.journalStore.getSession(thread.threadId),
        ).pipe(Effect.orElseSucceed(() => undefined));

        if (session?.inflight?.pendingDeferredCall) {
          const def = session.inflight.pendingDeferredCall;
          yield* this.syncThreadState(
            thread.threadId,
            CellState.Suspended(
              omitUndefined({
                turnId: session.inflight.turnId,
                pendingCallId: def.callId,
                reason: def.reason,
                deadlineAt: def.deadlineAt,
              }),
            ),
          );
          reconciledThreads += 1;
          continue;
        }
        if (session?.inflight) {
          yield* Effect.ignore(
            Effect.tryPromise(() =>
              this.#deps.journalStore.failTurnIfActive(
                thread.threadId,
                session.inflight!.turnId,
                { code: "daemon_restarted", message: "In-flight turn interrupted by daemon restart" },
              ),
            ),
          );
          const sealed = this.#deps.journalStore.takeLastSealedTurn(thread.threadId);
          if (sealed) {
            yield* Effect.ignore(
              this.#sealCommittedRecordEffect(thread.threadId, sealed),
            );
          }
        }
        const refreshed = this.#deps.stateStore.getThread(thread.threadId);
        yield* this.syncThreadState(
          thread.threadId,
          CellState.Idle({ turnCount: refreshed?.turnCount ?? thread.turnCount }),
        );
        reconciledThreads += 1;
      }

      let reattachedWatches = 0;
      for (const watch of this.#deps.stateStore.listActiveWatches()) {
        const watcher = this.#deps.stateStore.getThread(watch.watcherThreadId);
        const allOwned = watch.gate.threadIds.every(
          (childId) =>
            this.#deps.stateStore.getOwnedChildThread(
              watch.watcherThreadId,
              childId,
            ) !== undefined,
        );
        if (!watcher || !CellState.$is("Suspended")(watcher.state) || !allOwned) {
          this.#deps.stateStore.deleteWatch(watch.watchId);
          continue;
        }
        yield* this.#attachGateWatch(
          watch.watcherThreadId,
          watch.watchId,
          watch.callId,
          watch.gate,
          watch.deadlineAt,
        );
        reattachedWatches += 1;
      }

      return { reconciledThreads, reattachedWatches };
    });
  }

  /** Pure CQRS command dispatcher over the closed 5-variant `ThreadCommand` algebra. */
  dispatchCommand(
    threadId: string,
    command: ThreadCommand,
  ): Effect.Effect<CommandDispatchReceipt, DaemonKernelError> {
    return Effect.gen({ self: this }, function* () {
      yield* Metric.update(commandsDispatchedMetric, 1);
      const thread = this.#deps.stateStore.getThread(threadId);
      if (!thread) {
        return yield* Effect.fail(
          new DaemonKernelError("unknown_thread", `Thread '${threadId}' not found`),
        );
      }
      const stateRef = yield* this.getStateRef(threadId);
      const currentState = yield* SubscriptionRef.get(stateRef);

      if (ThreadCommand.$is("Submit")(command)) {
        if (command.source === "user") {
          this.#autoHopByThread.set(threadId, 0);
        } else {
          const hop = command.autoHop ?? (this.#autoHopByThread.get(threadId) ?? 0);
          if (hop >= MAX_AUTO_HOP) {
            return {
              accepted: false,
              commandId: command.commandId,
              threadId,
              decision: "IgnoreAutoHopLimit",
              reason: "auto_hop_limit_reached",
            };
          }
          this.#autoHopByThread.set(threadId, hop + 1);
        }
      }

      const decision = decideCellCommand(currentState, command);

      return yield* Match.value(decision).pipe(
        Match.tagsExhaustive({
          IgnoreStaleCommand: ({ commandId, reason }) =>
            Effect.succeed({
              accepted: false,
              commandId,
              threadId,
              decision: "IgnoreStaleCommand",
              reason,
            }),

          StartTurn: ({ command: sub }) =>
            Effect.gen({ self: this }, function* () {
              yield* this.#enqueueAndActivate(threadId, { kind: "submit", command: sub }, sub.commandId);
              return {
                accepted: true,
                commandId: sub.commandId,
                threadId,
                decision: "StartTurn",
              };
            }),

          EnqueueFollowUp: ({ command: sub }) =>
            Effect.gen({ self: this }, function* () {
              if (CellState.$is("Suspended")(currentState)) {
                const list = this.#parkedFollowUps.get(threadId) ?? [];
                list.push({ kind: "submit", command: sub });
                this.#parkedFollowUps.set(threadId, list);
              } else {
                yield* this.#enqueueAndActivate(
                  threadId,
                  { kind: "submit", command: sub },
                  sub.commandId,
                );
              }
              return {
                accepted: true,
                commandId: sub.commandId,
                threadId,
                decision: "EnqueueFollowUp",
              };
            }),

          DeliverToActiveTurn: ({ busyPolicy, command: sub }) =>
            Effect.gen({ self: this }, function* () {
              const ctrl = this.#activeControllers.get(threadId);
              if (!ctrl) {
                yield* this.#enqueueAndActivate(threadId, { kind: "submit", command: sub }, sub.commandId);
                return {
                  accepted: true,
                  commandId: sub.commandId,
                  threadId,
                  decision: "EnqueueFollowUp",
                };
              }
              const adapter = this.#deps.getAdapter(thread);
              const steerItems = steerTextItems(sub.prompt, adapter.provider);
              if (busyPolicy === "steer") {
                ctrl.steer(steerItems);
              } else if (busyPolicy === "preempt") {
                if (sub.source === "user") {
                  this.#recordFriction("user_interrupt_preempt", threadId, { prompt: sub.prompt });
                }
                yield* FiberMap.run(
                  this.#watchFibers,
                  `intr:${sub.commandId}`,
                  ctrl.interrupt(InterruptRequest.PreemptStep({ steerItems })).pipe(Effect.asVoid),
                );
              } else {
                // coalesce_or_steer
                if (sub.source === "user") {
                  this.#recordFriction("user_interrupt_coalesce", threadId, { prompt: sub.prompt });
                }
                yield* FiberMap.run(
                  this.#watchFibers,
                  `intr:${sub.commandId}`,
                  ctrl
                    .interrupt(
                      InterruptRequest.Coalesce({
                        mergedInput: adapter.promptInput(sub.prompt),
                        fallback: "steer",
                      }),
                    )
                    .pipe(Effect.asVoid),
                );
              }
              return {
                accepted: true,
                commandId: sub.commandId,
                threadId,
                decision: "DeliverToActiveTurn",
              };
            }),

          InterruptActiveTurn: ({ command: intr }) =>
            Effect.gen({ self: this }, function* () {
              const ctrl = this.#activeControllers.get(threadId);
              if (!ctrl) {
                return {
                  accepted: false,
                  commandId: intr.commandId,
                  threadId,
                  decision: "IgnoreStaleCommand",
                  reason: "not_running",
                };
              }
              const adapter = this.#deps.getAdapter(thread);
              const req: InterruptRequest =
                intr.mode === "abort_turn"
                  ? InterruptRequest.AbortTurn(omitUndefined({ reason: intr.text }))
                  : intr.mode === "preempt_step"
                    ? InterruptRequest.PreemptStep(
                        omitUndefined({
                          steerItems: intr.text
                            ? steerTextItems(intr.text, adapter.provider)
                            : undefined,
                        }),
                      )
                    : InterruptRequest.Coalesce({
                        mergedInput: intr.text ? adapter.promptInput(intr.text) : [],
                        fallback: "steer",
                      });
              if (intr.actorId === "user" && intr.mode === "coalesce") {
                this.#recordFriction("user_interrupt_coalesce", threadId, { mode: intr.mode });
              } else if (intr.actorId === "user" && intr.mode === "preempt_step") {
                this.#recordFriction("user_interrupt_preempt", threadId, { mode: intr.mode });
              }
              yield* FiberMap.run(
                this.#watchFibers,
                `intr:${intr.commandId}`,
                ctrl.interrupt(req).pipe(Effect.asVoid),
              );
              return {
                accepted: true,
                commandId: intr.commandId,
                threadId,
                decision: "InterruptActiveTurn",
              };
            }),

          DropQueuedSubmissions: ({ commandId }) =>
            Effect.gen({ self: this }, function* () {
              const q = this.#activeQueues.get(threadId);
              if (q) yield* Queue.clear(q);
              const fresh = this.#deps.stateStore.getThread(threadId);
              yield* this.syncThreadState(
                threadId,
                CellState.Idle({ turnCount: fresh?.turnCount ?? thread.turnCount }),
                commandId,
              );
              return { accepted: true, commandId, threadId, decision: "DropQueuedSubmissions" };
            }),

          CancelSuspendedTurn: ({ commandId, turnId }) =>
            Effect.gen({ self: this }, function* () {
              this.#parkedFollowUps.delete(threadId);
              yield* this.#clearWatchesForWatcher(threadId);
              yield* Effect.ignore(
                Effect.tryPromise(() => this.#deps.journalStore.stopTurn(threadId, turnId)),
              );
              const sealed = this.#deps.journalStore.takeLastSealedTurn(threadId);
              if (sealed) {
                yield* Effect.ignore(
                  this.#sealCommittedRecordEffect(threadId, sealed, {
                    causationCommandId: commandId,
                  }),
                );
              }
              const fresh = this.#deps.stateStore.getThread(threadId);
              yield* this.syncThreadState(
                threadId,
                CellState.Idle({ turnCount: fresh?.turnCount ?? thread.turnCount }),
                commandId,
              );
              return { accepted: true, commandId, threadId, decision: "CancelSuspendedTurn" };
            }),

          ResumeSuspendedTurn: ({ callId, commandId, output, turnId }) =>
            Effect.gen({ self: this }, function* () {
              yield* this.#clearWatchesForWatcher(threadId);
              const parked = this.#parkedFollowUps.get(threadId);
              this.#parkedFollowUps.delete(threadId);
              yield* this.#enqueueAndActivate(
                threadId,
                { kind: "resume", commandId, turnId, callId, output },
                commandId,
                parked,
              );
              return { accepted: true, commandId, threadId, decision: "ResumeSuspendedTurn" };
            }),

          RewindHead: ({ abortRunningFirst, commandId, resetContextStart, toTurnId }) =>
            Effect.gen({ self: this }, function* () {
              this.#parkedFollowUps.delete(threadId);
              yield* this.#clearWatchesForWatcher(threadId);
              if (abortRunningFirst) {
                yield* this.#abortThreadForControl(threadId, commandId);
              }
              const session = yield* Effect.tryPromise(() =>
                this.#deps.journalStore.getSession(threadId),
              ).pipe(
                Effect.mapError(
                  () =>
                    new DaemonKernelError(
                      "invalid_arguments",
                      `Thread '${threadId}' has no committed turns to rewind`,
                    ),
                ),
              );
              const turns = resolveTurns(session.records);
              if (!turns.some((t) => t.turnId === toTurnId)) {
                return yield* Effect.fail(
                  new DaemonKernelError(
                    "invalid_arguments",
                    `Turn '${toTurnId}' does not exist in thread '${threadId}'`,
                  ),
                );
              }
              const rewoundPath = turnPathFromTurns(turns, toTurnId);
              const contextStartDropped =
                thread.contextStartTurnId !== null &&
                !rewoundPath.some((t) => t.turnId === thread.contextStartTurnId);
              this.#deps.stateStore.rewindHead(
                threadId,
                toTurnId,
                resetContextStart === true || contextStartDropped,
              );
              this.#recordFriction("user_rewind", threadId, { toTurnId });
              const fresh = this.#deps.stateStore.getThread(threadId)!;
              yield* this.syncThreadState(
                threadId,
                CellState.Idle({ turnCount: fresh.turnCount }),
                commandId,
              );
              return { accepted: true, commandId, threadId, decision: "RewindHead" };
            }),

          ArchiveThread: ({ abortRunningFirst, commandId, exitKind }) =>
            Effect.gen({ self: this }, function* () {
              this.#parkedFollowUps.delete(threadId);
              if (abortRunningFirst) {
                yield* this.#abortThreadForControl(threadId, commandId);
              }
              yield* this.#clearWatchesForWatcher(threadId);
              yield* this.syncThreadState(
                threadId,
                CellState.Archived({ exitKind }),
                commandId,
                { archivedAt: this.#deps.now().toISOString() },
              );
              return { accepted: true, commandId, threadId, decision: "ArchiveThread" };
            }),
        }),
      );
    }).pipe(
      Effect.withSpan("thread.command.dispatch", {
        attributes: { threadId, commandTag: command._tag },
      }),
    );
  }

  /**
   * Evaluates a `ThreadGateSpec` strictly over owned child threads of `watcherThreadId`.
   * Rejects root threads, foreign/sibling children, or self with `unknown_subagent`.
   */
  evaluateOwnedGateSnapshot(
    watcherThreadId: string,
    gate: ThreadGateSpec,
  ): Effect.Effect<JsonObject | undefined> {
    return Effect.gen({ self: this }, function* () {
      const ids = gate.threadIds;
      const stateMap = new Map<string, CellState>();
      for (const id of ids) {
        const owned = this.#deps.stateStore.getOwnedChildThread(
          watcherThreadId,
          id,
        );
        if (!owned) {
          return {
            ok: false,
            error: {
              code: "unknown_subagent",
              message: `Subagent thread '${id}' is not an owned child of '${watcherThreadId}'`,
            },
          };
        }
        const ref = this.#stateRefs.get(id);
        stateMap.set(id, ref ? yield* SubscriptionRef.get(ref) : owned.state);
      }
      if (!evaluateThreadGate(gate, stateMap)) return undefined;
      return yield* this.#buildConvergencePayload(ids, stateMap);
    });
  }

  /** Inspects a SQL-verified `OwnedChildThreadRecord` status & latest Inline & Spill summary. */
  inspectOwnedChildSummary(
    ownedChild: OwnedChildThreadRecord,
  ): Effect.Effect<JsonObject> {
    return Effect.gen({ self: this }, function* () {
      const ref = this.#stateRefs.get(ownedChild.threadId);
      const state = ref ? yield* SubscriptionRef.get(ref) : ownedChild.state;
      const answer = yield* this.#extractLatestAssistantText(ownedChild);
      return omitUndefined({
        thread_id: ownedChild.threadId,
        parent_thread_id: ownedChild.parentThreadId,
        provider: ownedChild.binding.provider,
        model: ownedChild.binding.model,
        objective: ownedChild.objective,
        state: state as unknown as JsonObject,
        ...formatSubagentSummaryInline(ownedChild.threadId, answer),
      });
    });
  }

  // -------------------------------------------------------------------------
  // Private Virtual Actor activation, turn burst & gate watch machinery
  // -------------------------------------------------------------------------

  #recordFriction(
    kind: "user_interrupt_coalesce" | "user_interrupt_preempt" | "user_rewind",
    threadId: string,
    detail: JsonObject,
  ): void {
    this.#deps.stateStore.recordFrictionEvent({
      kind,
      actorId: "user",
      targetRef: `thread:${threadId}` as EntityRef,
      detail,
    });
  }

  #abortThreadForControl(
    threadId: string,
    causationCommandId?: string,
  ): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const q = this.#activeQueues.get(threadId);
      if (q) yield* Queue.clear(q);
      const ctrl = this.#activeControllers.get(threadId);
      if (ctrl) {
        yield* Effect.ignore(ctrl.interrupt(InterruptRequest.AbortTurn({ reason: "control" })));
      }
      yield* FiberMap.remove(this.#activeFibers, threadId);
      const session = yield* Effect.tryPromise(() =>
        this.#deps.journalStore.getSession(threadId),
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (session?.inflight) {
        yield* Effect.ignore(
          Effect.tryPromise(() =>
            this.#deps.journalStore.stopTurn(threadId, session.inflight!.turnId),
          ),
        );
        const sealed = this.#deps.journalStore.takeLastSealedTurn(threadId);
        if (sealed) {
          yield* Effect.ignore(
            this.#sealCommittedRecordEffect(
              threadId,
              sealed,
              omitUndefined({ causationCommandId }),
            ),
          );
        }
      }
    });
  }

  #clearWatchesForWatcher(watcherThreadId: string): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const watches = this.#deps.stateStore.listActiveWatches(watcherThreadId);
      for (const w of watches) {
        yield* FiberMap.remove(this.#watchFibers, w.watchId);
      }
      this.#deps.stateStore.deleteWatchesForWatcher(watcherThreadId);
    });
  }

  #enqueueAndActivate(
    threadId: string,
    work: QueuedWork,
    causationCommandId: string,
    trailingWork?: readonly QueuedWork[],
  ): Effect.Effect<void, DaemonKernelError> {
    return Effect.gen({ self: this }, function* () {
      const existing = this.#activeQueues.get(threadId);
      const queue = existing ?? (yield* Queue.unbounded<QueuedWork>());
      if (!existing) {
        this.#activeQueues.set(threadId, queue);
      }
      yield* Queue.offer(queue, work);
      if (trailingWork) {
        for (const extra of trailingWork) {
          yield* Queue.offer(queue, extra);
        }
      }

      if (!existing) {
        const pendingCount = yield* Queue.size(queue);
        yield* this.syncThreadState(
          threadId,
          CellState.Queued({ pendingCount: Math.max(1, pendingCount) }),
          causationCommandId,
        );
        yield* FiberMap.run(
          this.#activeFibers,
          threadId,
          this.#runActiveThreadLoop(threadId, queue),
        );
      }
    });
  }

  #runActiveThreadLoop(
    threadId: string,
    queue: Queue.Queue<QueuedWork>,
  ): Effect.Effect<void, never> {
    return Effect.gen({ self: this }, function* () {
      while (true) {
        const currentRow = this.#deps.stateStore.getThread(threadId);
        if (!currentRow || CellState.$is("Archived")(currentRow.state)) {
          break;
        }
        if (Queue.sizeUnsafe(queue) === 0) {
          yield* Effect.ignore(
            this.syncThreadState(
              threadId,
              CellState.Idle({ turnCount: currentRow.turnCount }),
            ),
          );
          if (Queue.sizeUnsafe(queue) > 0) {
            continue;
          }
          if (this.#activeQueues.get(threadId) === queue) {
            this.#activeQueues.delete(threadId);
          }
          break;
        }
        const nextWork = yield* Queue.take(queue);
        const suspended = yield* this.#executeOneWorkItem(threadId, nextWork, queue);
        if (suspended) {
          break;
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.gen({ self: this }, function* () {
          if (this.#activeQueues.get(threadId) === queue) {
            this.#activeQueues.delete(threadId);
            this.#activeControllers.delete(threadId);
          }
          yield* Queue.shutdown(queue);
        }),
      ),
    );
  }

  #executeOneWorkItem(
    threadId: string,
    work: QueuedWork,
    ownerQueue: Queue.Queue<QueuedWork>,
  ): Effect.Effect<boolean, never> {
    return Effect.gen({ self: this }, function* () {
      let thread = this.#deps.stateStore.getThread(threadId);
      if (!thread) return true;

      const adapter = this.#deps.getAdapter(thread);
      const toolHost = this.#deps.getToolHost(thread);
      const ctrl = makeTurnChannelController();
      this.#activeControllers.set(threadId, ctrl);

      const causationCommandId =
        work.kind === "submit" ? work.command.commandId : work.commandId;
      let boardRevForCommit: number | undefined;
      let rolloverForRun = false;
      let turnIdForRun: string;
      let channelMode: TurnChannelMode;

      let pendingTurnRotator: ((nextTurnId: string) => void) | undefined;

      if (work.kind === "submit") {
        const sub = work.command;
        turnIdForRun = `t_${randomUUID().slice(0, 12)}`;
        yield* Effect.tryPromise(() =>
          this.#deps.journalStore.ensureThreadJournal(threadId, thread!.binding),
        );

        // Handle explicit frame rollover: clears frozenInstructions now and advances
        // contextStartTurnId atomically in commitTurnHead only if the rollover turn completes.
        if (sub.rollover === true) {
          rolloverForRun = true;
          thread = this.#deps.stateStore.resetFrameForRollover(threadId);
        }

        // Freeze instructions once per context frame for Token-0 prefix cache stability
        let frozenInstructions = thread.frozenInstructions;
        let seenBoardRev = thread.seenBoardRev;
        if (!frozenInstructions) {
          const devPrompt = this.#deps.readDeveloperPrompt(thread);
          if (thread.mountPolicy.mountPersonalMemory) {
            const [memBlock, boardSnap] = yield* Effect.tryPromise(() =>
              Promise.all([
                this.#deps.memoryStore.buildEpochMemorySnapshot(),
                this.#deps.boardStore.buildEpochBoardSnapshot(),
              ]),
            );
            frozenInstructions = assembleFrozenFrameInstructions({
              developerPrompt: devPrompt,
              memoryPromptBlock: memBlock,
              boardPromptBlock: boardSnap.promptBlock,
            });
            seenBoardRev = boardSnap.revision;
          } else {
            frozenInstructions = assembleFrozenFrameInstructions({
              developerPrompt: devPrompt,
            });
          }
          thread = this.#deps.stateStore.sealFrozenFrame(
            threadId,
            frozenInstructions,
            seenBoardRev,
          );
        }

        // Dynamic tail: <board_delta> (if changed) + <live_state> (0 bytes if no active subagents)
        let boardDelta: string | null = null;
        if (thread.mountPolicy.mountWorkingBoardWrite) {
          boardDelta = yield* Effect.tryPromise(() =>
            this.#deps.boardStore.computeDeltaSince(thread!.seenBoardRev),
          );
          if (boardDelta !== null) {
            boardRevForCommit = (yield* Effect.tryPromise(() =>
              this.#deps.boardStore.read(),
            )).revision;
          }
        }
        const liveState = buildLiveStateXml(this.#deps.stateStore, threadId);
        const envelopePrompt = composeTurnInputWithTail(
          omitUndefined({
            userPrompt: sub.prompt,
            boardDelta,
            liveState,
          }),
        );

        const session = yield* Effect.tryPromise(() =>
          this.#deps.journalStore.getSession(threadId),
        );
        const turns = resolveTurns(session.records);
        const allowedRefSet = this.#buildAllowedRefSet(thread, sub.refs);
        const toolContext: RunScopedToolContext = omitUndefined({
          allowedCapabilities: new Set(toolHost.definitions.map((d) => d.capability)),
          allowedRefs: allowedRefSet,
        });

        channelMode = TurnChannelMode.Start(
          omitUndefined({
            turnId: turnIdForRun,
            turns,
            parentTurnId: thread.headTurnId,
            contextStartTurnId: rolloverForRun
              ? turnIdForRun
              : thread.contextStartTurnId,
            inputItems: adapter.promptInput(envelopePrompt),
            developerPrompt: frozenInstructions,
            foldTriggerChars: this.#deps.foldTriggerChars,
            maxToolRounds: thread.maxToolRounds,
            nextTurnId: () => {
              const rotated = `t_${randomUUID().slice(0, 12)}`;
              pendingTurnRotator?.(rotated);
              return rotated;
            },
            toolHost,
            toolContext,
          }),
        );
      } else {
        const session = yield* Effect.tryPromise(() =>
          this.#deps.journalStore.getSession(threadId),
        );
        turnIdForRun = work.turnId;
        const allowedRefSet = this.#buildAllowedRefSet(thread);
        const toolContext: RunScopedToolContext = omitUndefined({
          allowedCapabilities: new Set(toolHost.definitions.map((d) => d.capability)),
          allowedRefs: allowedRefSet,
        });
        channelMode = TurnChannelMode.Resume(
          omitUndefined({
            session,
            contextStartTurnId: thread.contextStartTurnId,
            maxToolRounds: thread.maxToolRounds,
            resolvedCall: { callId: work.callId, output: work.output },
            toolHost,
            toolContext,
          }),
        );
      }

      const {
        currentTurnId,
        facet: burstFacet,
        rebindTurnId,
        retire: retireBurstFacet,
      } = this.mintTurnBurstFacet(
        threadId,
        turnIdForRun,
        omitUndefined({
          causationCommandId,
          seenBoardRevAfterTurn: boardRevForCommit,
          advanceContextStartOnCompleted: rolloverForRun ? true : undefined,
        }),
      );
      pendingTurnRotator = rebindTurnId;
      const sink = createJournalCommitSink({
        threadId,
        journalStore: this.#deps.journalStore,
        burstFacet,
      });

      yield* Effect.ignore(
        this.syncThreadState(
          threadId,
          CellState.Running({
            turnId: turnIdForRun,
            stepIndex: 0,
            wchan: WaitChannel.ProviderTtft(),
            retired: emptyRetiredWork(),
          }),
          causationCommandId,
        ),
      );

      return yield* Effect.gen({ self: this }, function* () {
        const burstOutcome = yield* runScopedCellBurst(
          runTurnChannel({
            adapter,
            journal: sink,
            threadId,
            controller: ctrl,
            mode: channelMode,
            onProgress: (update) =>
              Match.value(update).pipe(
                Match.tagsExhaustive({
                  State: ({ retired, stepIndex, wchan }) =>
                    burstFacet.reportStepProgress(stepIndex, wchan, retired),
                  Delta: ({ delta }) => burstFacet.emitStreamDelta(delta),
                  Event: () => Effect.void,
                }),
              ),
          }).pipe(
            Effect.withSpan("thread.turn.burst", {
              attributes: { threadId, turnId: turnIdForRun },
            }),
          ),
        );

        this.#activeControllers.delete(threadId);

        return yield* Match.value(burstOutcome).pipe(
          Match.tagsExhaustive({
            Completed: () => Effect.succeed(false),
            Interrupted: () => Effect.succeed(false),
            Failed: ({ error }) =>
              Effect.gen({ self: this }, function* () {
                const diag = adapter.formatErrorDiagnostic(error);
                yield* Effect.ignore(
                  Effect.tryPromise(() =>
                    sink.failTurnIfActive(threadId, currentTurnId(), diag),
                  ),
                );
                return false;
              }),
            Suspended: ({ callId, deadlineAt, reason }) =>
              Effect.uninterruptible(
                Effect.gen({ self: this }, function* () {
                  yield* Metric.update(suspensionsMetric, 1);
                  // Relinquish queue ownership BEFORE publishing Suspended so an immediate
                  // ResolveCall (from a watch or caller) cleanly allocates a fresh queue/fiber.
                  if (this.#activeQueues.get(threadId) === ownerQueue) {
                    this.#activeQueues.delete(threadId);
                  }

                  let pendingWatch:
                    | { readonly gate: ThreadGateSpec; readonly watchId: string }
                    | undefined;
                  if (SuspendReason.$is("AwaitingThreads")(reason)) {
                    const allOwned = reason.gate.threadIds.every(
                      (childId) =>
                        this.#deps.stateStore.getOwnedChildThread(
                          threadId,
                          childId,
                        ) !== undefined,
                    );
                    if (allOwned) {
                      const watchId = `watch_${randomUUID().slice(0, 12)}`;
                      this.#deps.stateStore.createWatch(
                        omitUndefined({
                          watchId,
                          watcherThreadId: threadId,
                          callId,
                          gate: reason.gate,
                          deadlineAt,
                        }),
                      );
                      pendingWatch = { watchId, gate: reason.gate };
                    }
                  }

                  yield* Effect.ignore(
                    this.syncThreadState(
                      threadId,
                      CellState.Suspended(
                        omitUndefined({
                          turnId: currentTurnId(),
                          pendingCallId: callId,
                          reason,
                          deadlineAt,
                        }),
                      ),
                      causationCommandId,
                    ),
                  );

                  if (pendingWatch) {
                    yield* this.#attachGateWatch(
                      threadId,
                      pendingWatch.watchId,
                      callId,
                      pendingWatch.gate,
                      deadlineAt,
                    );
                  }
                  return true;
                }),
              ),
          }),
        );
      }).pipe(Effect.ensuring(Effect.sync(retireBurstFacet)));
    }).pipe(
      Effect.catch(() => Effect.succeed(false)),
    );
  }

  /**
   * Mints a single-turn `TurnBurstFacet` closed over `(threadId, turnIdForRun)`.
   * Calling `retire()` on burst scope exit permanently disables all three methods.
   */
  mintTurnBurstFacet(
    threadId: string,
    turnIdForRun: string,
    options?: {
      readonly advanceContextStartOnCompleted?: boolean;
      readonly causationCommandId?: string;
      readonly seenBoardRevAfterTurn?: number;
    },
  ): {
    readonly currentTurnId: () => string;
    readonly facet: TurnBurstFacet;
    readonly rebindTurnId: (nextTurnId: string) => void;
    readonly retire: () => void;
  } {
    let burstRetired = false;
    let activeTurnId = turnIdForRun;
    const ownedTurnIds = new Set<string>([turnIdForRun]);
    return {
      currentTurnId: () => activeTurnId,
      rebindTurnId: (nextTurnId: string) => {
        if (burstRetired) return;
        ownedTurnIds.add(nextTurnId);
        activeTurnId = nextTurnId;
      },
      retire: () => {
        burstRetired = true;
      },
      facet: {
        reportStepProgress: (stepIndex, wchan, retired) =>
          Effect.ignore(
            this.#statePublishMutex.withPermits(1)(
              Effect.uninterruptible(
                Effect.gen({ self: this }, function* () {
                  if (burstRetired) return;
                  const ref = yield* this.getStateRef(threadId);
                  const live = yield* SubscriptionRef.get(ref);
                  if (
                    !CellState.$is("Running")(live) ||
                    !ownedTurnIds.has(live.turnId)
                  ) {
                    return;
                  }
                  const nextState = CellState.Running({
                    turnId: activeTurnId,
                    stepIndex,
                    wchan,
                    retired,
                  });
                  const updated = this.#deps.stateStore.transitionCellState(
                    threadId,
                    nextState,
                  );
                  yield* SubscriptionRef.set(ref, nextState);
                  yield* this.#deps.eventHub.publishThreadState(
                    toThreadSummarySnapshot(updated),
                  );
                }),
              ),
            ),
          ),
        emitStreamDelta: (delta) =>
          burstRetired
            ? Effect.void
            : this.#deps.eventHub.publishDelta({
                threadId,
                turnId: activeTurnId,
                delta,
              }),
        sealCommittedTurn: async (record) => {
          if (burstRetired || !record) return;
          await this.#deps.runtime.runPromise(
            this.#sealCommittedRecordEffect(threadId, record, options),
          );
        },
      },
    };
  }

  #sealCommittedRecordEffect(
    threadId: string,
    record: TurnCommittedRecord,
    options?: {
      readonly advanceContextStartOnCompleted?: boolean;
      readonly causationCommandId?: string;
      readonly seenBoardRevAfterTurn?: number;
    },
  ): Effect.Effect<void> {
    return Effect.uninterruptible(
      Effect.gen({ self: this }, function* () {
        const thread = this.#deps.stateStore.getThread(threadId);
        if (!thread || CellState.$is("Archived")(thread.state)) return;

        const resolvedTurn = resolveTurns([record])[0]!;
        const anatomy = analyzeTurn(resolvedTurn, thread.binding.provider);
        const userText = anatomy.userInput.text;
        const assistantText = anatomy.finalAnswers
          .map((a) => a.text)
          .join("\n\n");
        const turnRef = `turn:${threadId}/${record.turnId}` as EntityRef;

        const citedRefs = extractInlineEntityRefs(assistantText);
        const toolReadRefs = extractInlineEntityRefs(
          JSON.stringify(record.outputItems),
        );
        const edges: Array<{
          fromRef: EntityRef;
          relation: "cites" | "reads";
          toRef: EntityRef;
        }> = [];
        for (const ref of citedRefs) {
          edges.push({ fromRef: turnRef, relation: "cites", toRef: ref });
        }
        for (const ref of toolReadRefs) {
          if (!citedRefs.includes(ref)) {
            edges.push({ fromRef: turnRef, relation: "reads", toRef: ref });
          }
        }

        const nextContextStartTurnId =
          options?.advanceContextStartOnCompleted === true &&
          record.status === "completed"
            ? record.turnId
            : thread.contextStartTurnId;

        let estimatedCostUsd: number | undefined;
        this.#deps.stateStore.runInTransaction(() => {
          this.#deps.stateStore.commitTurnHead(
            threadId,
            omitUndefined({
              headTurnId: record.turnId,
              contextStartTurnId: nextContextStartTurnId,
              turnCount: thread.turnCount + 1,
              foldedThroughTurnId:
                record.configuration.foldedThroughTurnId ?? null,
              seenBoardRev: options?.seenBoardRevAfterTurn,
              updatedAt: record.at,
            }),
          );

          if (record.status === "completed") {
            this.#deps.stateStore.indexCommittedTurn({
              threadId,
              binding: thread.binding,
              turnId: record.turnId,
              userText,
              assistantText,
              createdAt: record.at,
              archived: thread.archivedAt !== undefined,
            });
          }

          if (record.usage) {
            estimatedCostUsd = estimateUsageCostUsd(
              thread.binding.provider,
              thread.binding.model,
              record.usage.totals,
            );
            this.#deps.stateStore.recordUsage({
              threadId,
              turnId: record.turnId,
              provider: thread.binding.provider,
              model: thread.binding.model,
              usage: record.usage.totals,
              estimatedCostUsd,
              createdAt: record.at,
            });
          }

          if (edges.length > 0) {
            this.#deps.stateStore.recordEntityEdges(edges, this.#deps.now());
          }
        });

        const projected = projectSingleTurn(
          threadId,
          thread.binding.provider,
          resolvedTurn,
        );
        const usageSummary: TurnUsageSummary | undefined = record.usage
          ? omitUndefined({
              totals: record.usage.totals,
              callCount: record.usage.interactions.length,
              estimatedCostUsd,
            })
          : undefined;

        yield* Metric.update(turnsCommittedMetric, 1);
        yield* this.#deps.eventHub.publishTurnCommitted(
          omitUndefined({
            threadId,
            turn: projected,
            usage: usageSummary,
            causationCommandId: options?.causationCommandId,
          }),
        );
      }).pipe(
        Effect.withSpan("thread.turn.commit", {
          attributes: { threadId, turnId: record.turnId },
        }),
      ),
    );
  }

  #buildAllowedRefSet(
    thread: ThreadRecord,
    extraRefs?: readonly EntityRef[],
  ): Set<string> | undefined {
    if (thread.mountPolicy.mountPersonalMemory) return undefined;
    const refs = new Set<string>();
    for (const r of thread.mountPolicy.allowedRefs ?? []) refs.add(r);
    for (const r of thread.mountPolicy.rubricRefs ?? []) refs.add(r);
    for (const r of extraRefs ?? []) refs.add(r);
    return refs;
  }

  #attachGateWatch(
    watcherThreadId: string,
    watchId: string,
    callId: string,
    gate: ThreadGateSpec,
    deadlineAt?: string,
  ): Effect.Effect<void> {
    return FiberMap.run(
      this.#watchFibers,
      watchId,
      Effect.gen({ self: this }, function* () {
        const targetIds = gate.threadIds;
        const refs: Array<[string, SubscriptionRef.SubscriptionRef<CellState>]> = [];
        for (const id of targetIds) {
          const ref = yield* this.getStateRef(id).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (ref) refs.push([id, ref]);
        }

        const readAllStates = Effect.gen(function* () {
          const map = new Map<string, CellState>();
          for (const [id, ref] of refs) {
            map.set(id, yield* SubscriptionRef.get(ref));
          }
          return map;
        });

        const checkNow = Effect.gen(function* () {
          const states = yield* readAllStates;
          return evaluateThreadGate(gate, states) ? states : undefined;
        });

        const waitForGate: Effect.Effect<
          { readonly timedOut: false; readonly states: Map<string, CellState> },
          never
        > = Effect.gen(function* () {
          const immediate = yield* checkNow;
          if (immediate) return { timedOut: false as const, states: immediate };

          const merged = Stream.mergeAll(
            refs.map(([, ref]) => SubscriptionRef.changes(ref)),
            { concurrency: "unbounded" },
          );
          let satisfied: Map<string, CellState> | undefined;
          yield* merged.pipe(
            Stream.takeUntilEffect(() =>
              checkNow.pipe(
                Effect.map((s) => {
                  if (s) satisfied = s;
                  return s !== undefined;
                }),
              ),
            ),
            Stream.runDrain,
          );
          return {
            timedOut: false as const,
            states: satisfied ?? (yield* readAllStates),
          };
        });

        const outcome =
          deadlineAt !== undefined
            ? yield* Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                const delayMs = Math.max(0, Date.parse(deadlineAt) - nowMs);
                return yield* Effect.raceFirst(
                  waitForGate,
                  Effect.sleep(Duration.millis(delayMs)).pipe(
                    Effect.andThen(readAllStates),
                    Effect.map((states) => ({ timedOut: true as const, states })),
                  ),
                );
              })
            : yield* waitForGate;

        this.#deps.stateStore.deleteWatch(watchId);
        const payload = yield* this.#buildConvergencePayload(
          targetIds,
          outcome.states,
          outcome.timedOut,
        );
        yield* Effect.ignore(
          this.dispatchCommand(
            watcherThreadId,
            ThreadCommand.ResolveCall({
              commandId: `res_${randomUUID().slice(0, 12)}`,
              callId,
              output: payload,
              source: outcome.timedOut ? "timeout" : "watch",
            }),
          ),
        );
      }).pipe(Effect.ignore),
      { onlyIfMissing: true },
    ).pipe(Effect.asVoid);
  }

  #buildConvergencePayload(
    threadIds: readonly string[],
    states: ReadonlyMap<string, CellState>,
    timedOut = false,
  ): Effect.Effect<JsonObject> {
    return Effect.gen({ self: this }, function* () {
      const results: JsonObject[] = [];
      for (const id of threadIds) {
        const row = this.#deps.stateStore.getThread(id);
        const st = states.get(id) ?? row?.state;
        const answer = row ? yield* this.#extractLatestAssistantText(row) : "";
        const question =
          st && CellState.$is("Suspended")(st) && SuspendReason.$is("AskingParent")(st.reason)
            ? st.reason.question
            : undefined;
        results.push(
          omitUndefined({
            thread_id: id,
            settled: isCellStateSettled(st),
            state_tag: st?._tag ?? "Unknown",
            question,
            ...formatSubagentSummaryInline(id, answer),
          }),
        );
      }
      return {
        ok: !timedOut,
        timed_out: timedOut,
        threads: results,
      };
    });
  }

  #extractLatestAssistantText(thread: ThreadRecord): Effect.Effect<string> {
    return Effect.tryPromise(async () => {
      const session = await this.#deps.journalStore.getSession(thread.threadId);
      const turns = resolveTurns(session.records);
      const latest = turns.at(-1);
      if (!latest) return "";
      const anatomy = analyzeTurn(latest, thread.binding.provider);
      return anatomy.finalAnswers.map((a) => a.text).join("\n\n");
    }).pipe(Effect.orElseSucceed(() => ""));
  }
}
