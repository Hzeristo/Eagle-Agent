import path from "node:path";
import {
  CellState,
  classifyInflightTurn,
  CommittedBase,
  CommittedFrame,
  committedBaseCoords,
  extractInlineEntityRefs,
  extractPlainTurnText,
  hydrateThreadFromPersistence,
  omitUndefined,
  resolveTurns,
  SuspendReason,
  turnPathFromTurns,
  validateSuspendReasonForIdentity,
  type EntityRef,
  type InflightTurnSnapshot,
  type JsonObject,
  type RunSession,
  type SessionBinding,
  type Thread,
  type ThreadSearchHit,
  type ThreadUsageRowDto,
  type TokenUsage,
  type TurnCommittedRecord,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import { BoardRepo } from "./repos/board-repo.js";
import { FtsUsageRepo, type IndexCommittedTurnInput, type RecordUsageInput } from "./repos/fts-usage-repo.js";
import { GraphFrictionRepo } from "./repos/graph-friction-repo.js";
import {
  ThreadsRepo,
  type ListThreadsFilter,
  type WatchMaterializationSpec,
} from "./repos/threads-repo.js";
import { ensureV5DataDirectoryFormat, inspectDataDirectoryVersion, SqliteKernelDb } from "./sqlite-kernel-db.js";
import {
  SessionStateError,
  type BoardSqlRevisionState,
  type EntityEdgeRelation,
  type FrictionEventKind,
  type FrictionEventRecord,
  type OwnedChildThreadRecord,
  type PersistedThreadRecord,
  type ReconciledThreadEntry,
  type ThreadWatchRecord,
} from "./state-types.js";
import { ThreadJournalFiles } from "./thread-journal.js";

export { ensureV5DataDirectoryFormat, inspectDataDirectoryVersion };
export {
  FRICTION_EVENT_KINDS,
  FRAME_ROLLOVER_REASONS,
  InvalidSessionIdError,
  JournalCorruptionError,
  SCHEMA_VERSION_V5,
  SESSION_STATE_ERROR_CODES,
  SessionStateError,
  toThreadSummarySnapshot,
  type BoardSqlRevisionEntry,
  type BoardSqlRevisionState,
  type DataDirectoryFormatState,
  type EntityEdgeRecord,
  type EntityEdgeRelation,
  type FrameRolloverReason,
  type FrictionEventKind,
  type FrictionEventRecord,
  type OwnedChildThreadRecord,
  type PersistedThreadRecord,
  type ReconciledThreadEntry,
  type SessionStateErrorCode,
  type ThreadWatchRecord,
  type UsageLedgerEntry,
} from "./state-types.js";
export type { IndexCommittedTurnInput, ListThreadsFilter, RecordUsageInput };

export interface SnapshotExtras {
  readonly friction?: {
    readonly actorId?: string;
    readonly detail: JsonObject;
    readonly kind: FrictionEventKind;
    readonly targetRef?: EntityRef;
  };
  readonly usageEntries?: ReadonlyArray<{
    readonly createdAt?: string;
    readonly estimatedCostUsd: number;
    readonly stepEpoch: number;
    readonly turnId: string;
    readonly usage: TokenUsage;
  }>;
}

export interface CommitTurnSnapshotInput {
  readonly edges?: ReadonlyArray<{ fromRef: EntityRef; relation: EntityEdgeRelation; toRef: EntityRef }>;
  readonly friction?: SnapshotExtras["friction"];
  readonly ftsText?: { readonly assistantText: string; readonly userText: string } | null;
  readonly record: TurnCommittedRecord;
  readonly thread: Thread;
  readonly usageEntries?: ReadonlyArray<{ readonly estimatedCostUsd: number; readonly stepEpoch: number; readonly usage: TokenUsage }>;
}

export interface ReconcileStartupOptions {
  readonly estimateCostUsd?: (binding: SessionBinding, usage: TokenUsage) => number;
}

/**
 * Unified Schema v5 Thread persistence custodian (`turns.jsonl` + stateless 5-milestone `inflight.json`
 * + single-transaction `state.sqlite`). Sole workspace consumer is `@mas-chat/daemon-core`.
 */
export class StateStore {
  readonly rootDirectory: string;
  readonly dbPath: string;
  readonly #now: () => Date;
  readonly #kernelDb: SqliteKernelDb;
  readonly #journal: ThreadJournalFiles;
  readonly #threads: ThreadsRepo;
  readonly #board: BoardRepo;
  readonly #ftsUsage: FtsUsageRepo;
  readonly #graphFriction: GraphFrictionRepo;

  constructor(rootDirectory: string, options?: { now?: () => Date }) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.dbPath = path.join(this.rootDirectory, "state.sqlite");
    this.#now = options?.now ?? (() => new Date());
    this.#kernelDb = new SqliteKernelDb(this.dbPath);
    this.#journal = new ThreadJournalFiles(this.rootDirectory);
    this.#threads = new ThreadsRepo(this.#kernelDb, this.#now);
    this.#board = new BoardRepo(this.#kernelDb, this.#now);
    this.#ftsUsage = new FtsUsageRepo(this.#kernelDb, this.#now);
    this.#graphFriction = new GraphFrictionRepo(this.#kernelDb, this.#now);
  }

  get isOpen(): boolean {
    return this.#kernelDb.isOpen;
  }

  async initialize(): Promise<void> {
    await ensureV5DataDirectoryFormat(this.rootDirectory);
    this.#kernelDb.openAndEnsureSchema();
  }

  close(): void {
    this.#kernelDb.close();
  }

  runInTransaction<T>(fn: () => T): T {
    return this.#kernelDb.runInTransaction(fn);
  }

  journalPath(threadId: string): string {
    return this.#journal.journalPath(threadId);
  }

  inflightPath(threadId: string): string {
    return this.#journal.inflightPath(threadId);
  }

  // --- Unified Thread Persistence (`turns.jsonl` + `inflight.json` + `state.sqlite`) ---

  async createThread(thread: Thread): Promise<PersistedThreadRecord> {
    const id = thread.identity;
    if (this.#threads.getThread(id.threadId)) {
      throw new SessionStateError(`Thread '${id.threadId}' already exists`, "conflict");
    }
    if (id.parentThreadId !== null && !this.#threads.getThread(id.parentThreadId)) {
      throw new SessionStateError(`Parent thread '${id.parentThreadId}' does not exist`, "not_found");
    }
    await this.#journal.ensureCreated(id.threadId, id.binding, id.createdAt);
    return this.#kernelDb.runInTransaction(() => {
      const inserted = this.#threads.insertThread(thread);
      if (id.sourceTurnRef !== null) {
        this.#graphFriction.recordEntityEdges([
          {
            fromRef: id.sourceTurnRef,
            relation: "spawns",
            toRef: `thread:${id.threadId}` as EntityRef,
          },
        ]);
      }
      return inserted;
    });
  }

  async writeInflightCheckpoint(threadId: string, snapshot: InflightTurnSnapshot): Promise<void> {
    await this.#journal.writeInflightAtomic(threadId, snapshot);
  }

  async clearInflightCheckpoint(threadId: string): Promise<void> {
    await this.#journal.removeInflight(threadId);
  }

  /**
   * Canonical Write-Ahead turn seal:
   * 1. `turns.jsonl` append + `fsync` (fact source)
   * 1. Write-Ahead `appendCommittedTurn` to `turns.jsonl`
   * 2. Single SQLite `BEGIN IMMEDIATE` transaction syncing `threads`, `thread_watches`,
   *    `turns_fts`, idempotent `(thread_id, turn_id, step_epoch)` `usage_ledger`, `entity_edges`, and `friction_events`
   * 3. Unlink `inflight.json` AFTER SQLite commit (so a crash mid-commit never loses `inflight.json`'s `stepEpoch` or `authorizedRefs`).
   */
  async commitTurnAndSaveSnapshot(input: CommitTurnSnapshotInput): Promise<PersistedThreadRecord> {
    const threadId = input.thread.identity.threadId;
    if (input.record.sessionId !== threadId) {
      throw new SessionStateError(`Turn record sessionId '${input.record.sessionId}' mismatches '${threadId}'`, "invalid_input");
    }
    await this.#journal.appendCommittedTurn(threadId, input.record);

    const saved = this.#kernelDb.runInTransaction(() => {
      const persisted = this.#threads.saveThreadSnapshot(input.thread);
      const binding = input.thread.identity.binding;
      if (input.record.status === "completed") {
        const plain = input.ftsText ?? extractPlainTurnText(input.record, binding.provider);
        this.#ftsUsage.indexCommittedTurn({
          threadId,
          binding,
          turnId: input.record.turnId,
          userText: plain.userText,
          assistantText: plain.assistantText,
          createdAt: input.record.at,
          archived: persisted.archivedAt !== null,
        });
      }
      for (const u of input.usageEntries ?? []) {
        this.#ftsUsage.recordUsageIdempotent({
          threadId,
          turnId: input.record.turnId,
          stepEpoch: u.stepEpoch,
          provider: binding.provider,
          model: binding.model,
          usage: u.usage,
          estimatedCostUsd: u.estimatedCostUsd,
          createdAt: input.record.at,
        });
      }
      if (input.edges && input.edges.length > 0) {
        this.#graphFriction.recordEntityEdges(input.edges);
      }
      if (input.friction) {
        this.#graphFriction.recordFrictionEvent(input.friction);
      }
      return persisted;
    });
    await this.#journal.removeInflight(threadId);
    return saved;
  }

  saveThreadSnapshot(thread: Thread, extras?: SnapshotExtras): PersistedThreadRecord {
    return this.#kernelDb.runInTransaction(() => {
      const saved = this.#threads.saveThreadSnapshot(thread);
      const binding = thread.identity.binding;
      for (const u of extras?.usageEntries ?? []) {
        this.#ftsUsage.recordUsageIdempotent(
          omitUndefined({
            threadId: thread.identity.threadId,
            turnId: u.turnId,
            stepEpoch: u.stepEpoch,
            provider: binding.provider,
            model: binding.model,
            usage: u.usage,
            estimatedCostUsd: u.estimatedCostUsd,
            createdAt: u.createdAt,
          }),
        );
      }
      if (extras?.friction) {
        this.#graphFriction.recordFrictionEvent(extras.friction);
      }
      return saved;
    });
  }

  getThread(threadId: string): PersistedThreadRecord | undefined {
    return this.#threads.getThread(threadId);
  }

  getOwnedChildThread(parentThreadId: string, childThreadId: string): OwnedChildThreadRecord | undefined {
    return this.#threads.getOwnedChildThread(parentThreadId, childThreadId);
  }

  listThreads(filter?: ListThreadsFilter): PersistedThreadRecord[] {
    return this.#threads.listThreads(filter);
  }

  readThreadJournal(threadId: string): Promise<RunSession> {
    return this.#journal.readSession(threadId);
  }

  listActiveWatches(watcherThreadId?: string): ThreadWatchRecord[] {
    return this.#threads.listActiveWatches(watcherThreadId);
  }

  /**
   * Startup cross-medium crash-window calibration:
   * - If SQLite recorded `Running(T)` or `Suspended(T)` and `turns.jsonl` already committed `T`,
   *   atomically rolls SQLite forward (advancing `CommittedBase` via `T.frame` iff `T.status === "completed"`,
   *   indexing FTS/edges, idempotently backfilling `T.stepUsages`, retiring `thread_watches`, and unlinking stale `inflight.json`).
   * - Never undoes `Rewind` on `Idle` rows (witnessed strictly by active `Running`/`Suspended` `turnId`).
   * - Reconciles uncommitted `inflight.json` into `suspended` / `attachable` / `unrecoverable` dispositions.
   */
  async reconcileOnStartup(options: ReconcileStartupOptions = {}): Promise<ReconciledThreadEntry[]> {
    const rows = this.#threads.listThreads({ includeArchived: true });
    const entries: ReconciledThreadEntry[] = [];
    const pushEntry = (
      record: PersistedThreadRecord,
      inflight: InflightTurnSnapshot | null,
      inflightDisposition: ReconciledThreadEntry["inflightDisposition"],
      rolledForwardTurnId: string | null,
      watch: ThreadWatchRecord | null,
    ): void => {
      entries.push({
        record,
        inflight,
        inflightDisposition,
        rolledForwardTurnId,
        watch,
        hydratedThread: hydrateThreadFromPersistence(record, inflight),
      });
    };

    for (const row of rows) {
      let session: RunSession;
      try {
        session = await this.#journal.readSession(row.threadId);
      } catch (error) {
        if (error instanceof SessionStateError && error.code === "not_found") {
          await this.#journal.ensureCreated(row.threadId, row.binding, row.createdAt);
          session = await this.#journal.readSession(row.threadId);
        } else {
          throw error;
        }
      }

      const rawInflightMeta = await this.#journal.peekRawInflightRecoveryMeta(row.threadId);
      const mergedRawInflightRefs =
        row.authorizedRefs === null
          ? null
          : new Set<EntityRef>([
              ...row.authorizedRefs,
              ...(rawInflightMeta.authorizedRefs ?? []),
            ]);
      const rawRefsExpanded =
        row.authorizedRefs !== null &&
        mergedRawInflightRefs !== null &&
        mergedRawInflightRefs.size !== row.authorizedRefs.size;

      const activeTurnId =
        CellState.$is("Running")(row.state) || CellState.$is("Suspended")(row.state) ? row.state.turnId : null;

      if (activeTurnId !== null) {
        const committed = session.records.find(
          (r): r is TurnCommittedRecord => r.kind === "turn.committed" && r.turnId === activeTurnId,
        );
        if (committed) {
          const resolvedTurns = resolveTurns(session.records);
          const nextBase =
            committed.status === "completed"
              ? CommittedBase.Branched({
                  headTurnId: committed.turnId,
                  turnCount: turnPathFromTurns(resolvedTurns, committed.turnId).length,
                  frame: CommittedFrame.SealedFrame({ ...committed.frame }),
                })
              : row.base;
          const maxBookedEpoch = (committed.stepUsages ?? []).reduce((m, s) => Math.max(m, s.stepEpoch), 0);
          const rolledRecord: PersistedThreadRecord = {
            ...row,
            authorizedRefs: mergedRawInflightRefs,
            base: nextBase,
            state: CellState.Idle({ turnCount: committedBaseCoords(nextBase).turnCount }),
            nextStepEpoch: Math.max(row.nextStepEpoch, maxBookedEpoch + 1, rawInflightMeta.stepEpoch + 1),
            updatedAt: committed.at.localeCompare(row.updatedAt) >= 0 ? committed.at : row.updatedAt,
          };

          const saved = this.#kernelDb.runInTransaction(() => {
            const persisted = this.#threads.saveReconciledRecord(rolledRecord, null);
            if (committed.status === "completed") {
              const plain = extractPlainTurnText(committed, row.binding.provider);
              this.#ftsUsage.indexCommittedTurn({
                threadId: row.threadId,
                binding: row.binding,
                turnId: committed.turnId,
                userText: plain.userText,
                assistantText: plain.assistantText,
                createdAt: committed.at,
                archived: persisted.archivedAt !== null,
              });
              const turnRef = `turn:${row.threadId}/${committed.turnId}` as EntityRef;
              const cited = extractInlineEntityRefs(`${plain.userText}\n${plain.assistantText}`);
              if (cited.length > 0) {
                this.#graphFriction.recordEntityEdges(cited.map((toRef) => ({ fromRef: turnRef, relation: "cites" as const, toRef })));
              }
            }
            for (const su of committed.stepUsages ?? []) {
              this.#ftsUsage.recordUsageIdempotent({
                threadId: row.threadId,
                turnId: committed.turnId,
                stepEpoch: su.stepEpoch,
                provider: row.binding.provider,
                model: row.binding.model,
                usage: su.usage,
                estimatedCostUsd: options.estimateCostUsd ? options.estimateCostUsd(row.binding, su.usage) : 0,
                createdAt: committed.at,
              });
            }
            return persisted;
          });
          if (rawInflightMeta.existsOnDisk) {
            await this.#journal.removeInflight(row.threadId);
          }
          pushEntry(saved, null, null, committed.turnId, null);
          continue;
        }
      }

      // No roll-forward matched; inspect inflight checkpoint consistency
      const inflight = session.inflight ?? null;
      if (CellState.$is("Archived")(row.state)) {
        const watches = this.#threads.listActiveWatches(row.threadId);
        const bumpedArchivedEpoch = Math.max(row.nextStepEpoch, rawInflightMeta.stepEpoch + 1);
        const synced =
          watches.length > 0 || bumpedArchivedEpoch !== row.nextStepEpoch || rawRefsExpanded
            ? this.#threads.saveReconciledRecord(
                { ...row, authorizedRefs: mergedRawInflightRefs, nextStepEpoch: bumpedArchivedEpoch },
                null,
              )
            : row;
        if (rawInflightMeta.existsOnDisk) {
          await this.#journal.removeInflight(row.threadId);
        }
        pushEntry(synced, null, null, null, null);
        continue;
      }

      if (inflight === null) {
        const watches = this.#threads.listActiveWatches(row.threadId);
        const bumpedIdleEpoch = Math.max(row.nextStepEpoch, rawInflightMeta.stepEpoch + 1);
        const needsReset =
          activeTurnId !== null || watches.length > 0 || bumpedIdleEpoch !== row.nextStepEpoch || rawRefsExpanded;
        const syncedIdle = needsReset
          ? this.#threads.saveReconciledRecord(
              {
                ...row,
                authorizedRefs: mergedRawInflightRefs,
                state: CellState.Idle({ turnCount: committedBaseCoords(row.base).turnCount }),
                nextStepEpoch: bumpedIdleEpoch,
                updatedAt: activeTurnId !== null ? this.#now().toISOString() : row.updatedAt,
              },
              null,
            )
          : row;
        if (rawInflightMeta.existsOnDisk) {
          await this.#journal.removeInflight(row.threadId);
        }
        pushEntry(syncedIdle, null, null, null, null);
        continue;
      }

      const mergedInflightRefs =
        row.authorizedRefs === null
          ? null
          : new Set<EntityRef>([
              ...row.authorizedRefs,
              ...(inflight.authorizedRefs ?? []),
            ]);

      if (inflight.pendingDeferredCall !== undefined) {
        const def = inflight.pendingDeferredCall;
        const identityCheck = validateSuspendReasonForIdentity(
          {
            threadId: row.threadId,
            parentThreadId: row.parentThreadId,
            sourceTurnRef: row.sourceTurnRef,
            binding: row.binding,
            objective: row.objective,
            maxToolRounds: row.maxToolRounds,
            capabilities: row.capabilities,
            createdAt: row.createdAt,
          },
          def.reason,
        );
        if (!identityCheck) {
          const reset = this.#threads.saveReconciledRecord(
            {
              ...row,
              authorizedRefs: mergedInflightRefs,
              state: CellState.Idle({ turnCount: committedBaseCoords(row.base).turnCount }),
              nextStepEpoch: Math.max(row.nextStepEpoch, inflight.stepEpoch + 1),
              updatedAt: this.#now().toISOString(),
            },
            null,
          );
          await this.#journal.removeInflight(row.threadId);
          pushEntry(reset, null, null, null, null);
          continue;
        }
        const isWatch = SuspendReason.$is("AwaitingThreads")(def.reason);
        const watchEpoch = isWatch ? (def.watchEpoch ?? row.nextWatchEpoch) : null;
        const watchSpec: WatchMaterializationSpec | null =
          SuspendReason.$is("AwaitingThreads")(def.reason) && watchEpoch !== null
            ? { callId: def.callId, gate: def.reason.gate, deadlineAt: def.deadlineAt ?? null, watchEpoch }
            : null;
        const synced = this.#threads.saveReconciledRecord(
          {
            ...row,
            authorizedRefs: mergedInflightRefs,
            state: CellState.Suspended(
              omitUndefined({ turnId: inflight.turnId, pendingCallId: def.callId, reason: def.reason, deadlineAt: def.deadlineAt }),
            ),
            nextStepEpoch: Math.max(row.nextStepEpoch, inflight.stepEpoch + 1),
            nextWatchEpoch: watchEpoch !== null ? Math.max(row.nextWatchEpoch, watchEpoch + 1) : row.nextWatchEpoch,
            updatedAt: inflight.updatedAt.localeCompare(row.updatedAt) > 0 ? inflight.updatedAt : row.updatedAt,
          },
          watchSpec,
        );
        const watch = this.#threads.listActiveWatches(row.threadId)[0] ?? null;
        pushEntry(synced, inflight, "suspended", null, watch);
        continue;
      }

      const disposition = classifyInflightTurn(inflight) ?? "unrecoverable";
      const bumpedEpoch = Math.max(row.nextStepEpoch, inflight.stepEpoch + 1);
      if (disposition === "unrecoverable") {
        const reset = this.#threads.saveReconciledRecord(
          {
            ...row,
            authorizedRefs: mergedInflightRefs,
            state: CellState.Idle({ turnCount: committedBaseCoords(row.base).turnCount }),
            nextStepEpoch: bumpedEpoch,
            updatedAt: this.#now().toISOString(),
          },
          null,
        );
        await this.#journal.removeInflight(row.threadId);
        pushEntry(reset, null, "unrecoverable", null, null);
        continue;
      }

      const runningState = CellState.Running({
        turnId: inflight.turnId,
        stepIndex: inflight.interactionIndex,
        wchan: inflight.wchan,
        retired: inflight.retired,
      });
      const synced = this.#threads.saveReconciledRecord(
        {
          ...row,
          authorizedRefs: mergedInflightRefs,
          state: runningState,
          nextStepEpoch: bumpedEpoch,
          updatedAt: inflight.updatedAt.localeCompare(row.updatedAt) > 0 ? inflight.updatedAt : row.updatedAt,
        },
        null,
      );
      pushEntry(synced, inflight, "attachable", null, null);
    }

    return entries;
  }

  // --- Working Board Revision Ring (`board_state` + `board_revisions`) ---
  readBoardRevisionState(): BoardSqlRevisionState | undefined {
    return this.#board.readBoardRevisionState();
  }
  writeBoardRevisionState(state: BoardSqlRevisionState, expectedPriorRevision?: number): void {
    this.#board.writeBoardRevisionState(state, expectedPriorRevision);
  }
  createBoardRevisionBackend() {
    return this.#board.createBoardRevisionBackend();
  }
  getCurrentBoardRevision(): number {
    return this.#board.getCurrentBoardRevision();
  }

  // --- Full-Text Turn Index & Idempotent Usage Ledger (`turns_fts` + `usage_ledger`) ---
  indexCommittedTurn(input: IndexCommittedTurnInput): void {
    this.#ftsUsage.indexCommittedTurn(input);
  }
  searchTurns(query: string, filter?: TurnSearchFilter): ThreadSearchHit[] {
    return this.#ftsUsage.searchTurns(query, filter);
  }
  recordUsageIdempotent(input: RecordUsageInput): boolean {
    return this.#ftsUsage.recordUsageIdempotent(input).inserted;
  }
  getDailySubagentCostUsd(dayUtc?: string): number {
    return this.#ftsUsage.getDailySubagentCostUsd(dayUtc);
  }
  summarizeUsageByThread(dayUtc?: string): ThreadUsageRowDto[] {
    return this.#ftsUsage.summarizeUsageByThread(dayUtc);
  }

  // --- Entity Graph & Human Friction Events (`entity_edges` + `friction_events`) ---
  recordEntityEdges(
    edges: ReadonlyArray<{ fromRef: EntityRef; relation: EntityEdgeRelation; toRef: EntityRef }>,
    now?: Date,
  ): void {
    this.#graphFriction.recordEntityEdges(edges, now);
  }
  getOneHopRelatedRefs(ref: EntityRef, limit?: number): EntityRef[] {
    return this.#graphFriction.getOneHopRelatedRefs(ref, limit);
  }
  recordFrictionEvent(input: {
    actorId?: string;
    createdAt?: string;
    detail: JsonObject;
    kind: FrictionEventKind;
    targetRef?: EntityRef;
  }): FrictionEventRecord {
    return this.#graphFriction.recordFrictionEvent(input);
  }
  countUnconsumedFrictionEvents(): number {
    return this.#graphFriction.countUnconsumedFrictionEvents();
  }
  listUnconsumedFrictionEvents(limit?: number): FrictionEventRecord[] {
    return this.#graphFriction.listUnconsumedFrictionEvents(limit);
  }
  markFrictionEventsConsumed(dreamId: string, eventIds: readonly number[]): number {
    return this.#graphFriction.markFrictionEventsConsumed(dreamId, eventIds);
  }

  // --- Kernel Metadata KV (`kv_meta`) ---
  getKvMeta(key: string): string | undefined {
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db.prepare("SELECT value FROM kv_meta WHERE key = ?").get(key) as { value?: string } | undefined;
    return row?.value;
  }
  setKvMeta(key: string, value: string): void {
    const db = this.#kernelDb.writable();
    db.prepare(
      `INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, value, this.#now().toISOString());
  }
}
