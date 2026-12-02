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
  WaitChannel,
  WorkspaceEvent,
  workspaceEventSeq,
  type EntityRef,
  type JsonObject,
  type NativeItem,
  type ProviderAdapter,
  type RunScopedToolContext,
  type SessionMetadata,
  type ThreadGateSpec,
  type ThreadSummarySnapshot,
  type ToolHubHost,
  type TurnCommittedRecord,
  type TurnJournalPort,
  type TurnUsageSummary,
  type WorkspaceResourceKind,
} from "@mas-chat/protocol";
import type { BoardStore, MemoryStore } from "@mas-chat/memory";
import {
  toThreadSummarySnapshot,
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
function createJournalCommitSink(deps: {
  readonly causationCommandId?: string;
  readonly eventHub: WorkspaceEventHub;
  readonly journalStore: RunJournalStore;
  readonly now: () => Date;
  readonly runtime: KernelRuntime;
  readonly seenBoardRevAfterTurn?: number;
  readonly stateStore: StateStore;
}): TurnJournalPort {
  const {
    causationCommandId,
    eventHub,
    journalStore,
    now,
    runtime,
    seenBoardRevAfterTurn,
    stateStore,
  } = deps;

  const commitDerivedArtifacts = async (
    threadId: string,
    record: TurnCommittedRecord | undefined,
  ): Promise<void> => {
    if (!record) return;
    const thread = stateStore.getThread(threadId);
    if (!thread) return;

    const resolvedTurn = resolveTurns([record])[0]!;
    const anatomy = analyzeTurn(resolvedTurn, thread.binding.provider);
    const userText = anatomy.userInput.text;
    const assistantText = anatomy.finalAnswers.map((a) => a.text).join("\n\n");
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

    let estimatedCostUsd: number | undefined;
    stateStore.runInTransaction(() => {
      stateStore.updateThread(threadId, {
        headTurnId: record.turnId,
        turnCount: thread.turnCount + 1,
        foldedThroughTurnId: record.configuration.foldedThroughTurnId ?? null,
        ...(seenBoardRevAfterTurn !== undefined
          ? { seenBoardRev: seenBoardRevAfterTurn }
          : {}),
        updatedAt: record.at,
      });

      if (record.status === "completed") {
        stateStore.indexCommittedTurn({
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
        stateStore.recordUsage({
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
        stateStore.recordEntityEdges(edges, now());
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

    await runtime.runPromise(
      Effect.gen(function* () {
        yield* Metric.update(turnsCommittedMetric, 1);
        yield* eventHub.publishTurnCommitted(
          omitUndefined({
            threadId,
            turn: projected,
            usage: usageSummary,
            causationCommandId,
          }),
        );
      }).pipe(Effect.withSpan("thread.turn.commit", { attributes: { threadId, turnId: record.turnId } })),
    );
  };

  return {
    getMetadata: (id) => journalStore.getMetadata(id),
    beginTurn: (id, turnId, items, cfg, lineage) =>
      journalStore.beginTurn(id, turnId, items, cfg, lineage),
    checkpointTurn: (id, turnId, cp) =>
      journalStore.checkpointTurn(id, turnId, cp),
    flushTurn: (id, turnId) => journalStore.flushTurn(id, turnId),
    recordToolResult: (id, turnId, idx, callId, item) =>
      journalStore.recordToolResult(id, turnId, idx, callId, item),
    beginInteraction: (id, turnId, idx, prefix, cfg) =>
      journalStore.beginInteraction(id, turnId, idx, prefix, cfg),
    async recordTurnOutput(id, turnId, output): Promise<SessionMetadata> {
      const meta = await journalStore.recordTurnOutput(id, turnId, output);
      await commitDerivedArtifacts(id, journalStore.takeLastSealedTurn(id));
      return meta;
    },
    async stopTurn(id, turnId): Promise<SessionMetadata> {
      const meta = await journalStore.stopTurn(id, turnId);
      await commitDerivedArtifacts(id, journalStore.takeLastSealedTurn(id));
      return meta;
    },
    async failTurnIfActive(id, turnId, err) {
      const meta = await journalStore.failTurnIfActive(id, turnId, err);
      await commitDerivedArtifacts(id, journalStore.takeLastSealedTurn(id));
      return meta;
    },
    async abortTurnIfActive(id, turnId, err) {
      const meta = await journalStore.abortTurnIfActive(id, turnId, err);
      await commitDerivedArtifacts(id, journalStore.takeLastSealedTurn(id));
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
  ) {
    this.#deps = deps;
    this.#engineScope = scope;
    this.#activeFibers = activeFibers;
    this.#watchFibers = watchFibers;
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
      return new AgentCellEngine(deps, scope, activeFibers, watchFibers);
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

  syncThreadState(
    threadId: string,
    nextState: CellState,
    causationCommandId?: string,
    extraPatch?: { readonly archivedAt?: string | null },
  ): Effect.Effect<ThreadSummarySnapshot, DaemonKernelError> {
    return Effect.gen({ self: this }, function* () {
      const ref = yield* this.getStateRef(threadId);
      const updated = this.#deps.stateStore.updateThread(threadId, {
        state: nextState,
        ...(extraPatch?.archivedAt !== undefined
          ? { archivedAt: extraPatch.archivedAt }
          : {}),
      });
      yield* SubscriptionRef.set(ref, nextState);
      const summary = toThreadSummarySnapshot(updated);
      yield* this.#deps.eventHub.publishThreadState(summary, causationCommandId);
      return summary;
    });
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
        if (!watcher || !CellState.$is("Suspended")(watcher.state)) {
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
              if (abortRunningFirst) {
                yield* this.#abortThreadForControl(threadId);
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
              this.#deps.stateStore.updateThread(threadId, {
                headTurnId: toTurnId,
                ...(resetContextStart
                  ? { contextStartTurnId: toTurnId, frozenInstructions: null }
                  : {}),
              });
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
                yield* this.#abortThreadForControl(threadId);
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

  /** Evaluates a `ThreadGateSpec` immediately against current states (level-triggered). */
  evaluateGateSnapshot(gate: ThreadGateSpec): Effect.Effect<JsonObject | undefined> {
    return Effect.gen({ self: this }, function* () {
      const ids = gate.threadIds;
      const stateMap = new Map<string, CellState>();
      for (const id of ids) {
        const row = this.#deps.stateStore.getThread(id);
        if (!row) {
          return {
            ok: false,
            error: { code: "unknown_thread", message: `Target thread '${id}' not found` },
          };
        }
        const ref = this.#stateRefs.get(id);
        stateMap.set(id, ref ? yield* SubscriptionRef.get(ref) : row.state);
      }
      if (!evaluateThreadGate(gate, stateMap)) return undefined;
      return yield* this.#buildConvergencePayload(ids, stateMap);
    });
  }

  /** Inspects child subagent status & latest Inline & Spill summary. */
  inspectThreadSummary(threadId: string): Effect.Effect<JsonObject, DaemonKernelError> {
    return Effect.gen({ self: this }, function* () {
      const row = this.#deps.stateStore.getThread(threadId);
      if (!row) {
        return yield* Effect.fail(
          new DaemonKernelError("unknown_thread", `Thread '${threadId}' not found`),
        );
      }
      const ref = this.#stateRefs.get(threadId);
      const state = ref ? yield* SubscriptionRef.get(ref) : row.state;
      const answer = yield* this.#extractLatestAssistantText(row);
      return omitUndefined({
        thread_id: row.threadId,
        parent_thread_id: row.parentThreadId,
        provider: row.binding.provider,
        model: row.binding.model,
        objective: row.objective,
        state: state as unknown as JsonObject,
        ...formatSubagentSummaryInline(row.threadId, answer),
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

  #abortThreadForControl(threadId: string): Effect.Effect<void> {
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
      let turnIdForRun: string;
      let channelMode: TurnChannelMode;

      if (work.kind === "submit") {
        const sub = work.command;
        yield* Effect.tryPromise(() =>
          this.#deps.journalStore.ensureThreadJournal(threadId, thread!.binding),
        );

        // Handle explicit frame rollover (refreshes frozenInstructions + advances contextStartTurnId)
        if (sub.rollover === true) {
          thread = this.#deps.stateStore.updateThread(threadId, {
            contextStartTurnId: thread.headTurnId,
            frozenInstructions: null,
          });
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
          thread = this.#deps.stateStore.updateThread(threadId, {
            frozenInstructions,
            seenBoardRev,
          });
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
        turnIdForRun = `t_${randomUUID().slice(0, 12)}`;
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
            contextStartTurnId: thread.contextStartTurnId,
            inputItems: adapter.promptInput(envelopePrompt),
            developerPrompt: frozenInstructions,
            foldTriggerChars: this.#deps.foldTriggerChars,
            maxToolRounds: thread.maxToolRounds,
            nextTurnId: () => `t_${randomUUID().slice(0, 12)}`,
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

      const sink = createJournalCommitSink(
        omitUndefined({
          stateStore: this.#deps.stateStore,
          journalStore: this.#deps.journalStore,
          eventHub: this.#deps.eventHub,
          runtime: this.#deps.runtime,
          now: this.#deps.now,
          causationCommandId,
          seenBoardRevAfterTurn: boardRevForCommit,
        }),
      );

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
                State: ({ retired, stepIndex, turnId, wchan }) =>
                  Effect.ignore(
                    this.syncThreadState(
                      threadId,
                      CellState.Running({ turnId, stepIndex, wchan, retired }),
                    ),
                  ),
                Delta: ({ delta, turnId }) =>
                  this.#deps.eventHub.publishDelta({ threadId, turnId, delta }),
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
                  sink.failTurnIfActive(threadId, turnIdForRun, diag),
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

                yield* Effect.ignore(
                  this.syncThreadState(
                    threadId,
                    CellState.Suspended(
                      omitUndefined({
                        turnId: turnIdForRun,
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
    }).pipe(
      Effect.catch(() => Effect.succeed(false)),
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
