import path from "node:path";
import type {
  CellState,
  EntityRef,
  JsonObject,
  ThreadGateSpec,
  ThreadSearchHit,
  ThreadUsageRowDto,
  TurnSearchFilter,
} from "@mas-chat/protocol";
import { BoardRepo } from "./repos/board-repo.js";
import {
  FtsUsageRepo,
  type IndexCommittedTurnInput,
  type RecordUsageInput,
} from "./repos/fts-usage-repo.js";
import { GraphFrictionRepo } from "./repos/graph-friction-repo.js";
import {
  ThreadsRepo,
  type CommitTurnHeadInput,
  type CreateThreadInput,
  type ListThreadsFilter,
  type TransitionCellStateOptions,
} from "./repos/threads-repo.js";
import {
  ensureV5DataDirectoryFormat,
  inspectDataDirectoryVersion,
  SqliteKernelDb,
} from "./sqlite-kernel-db.js";
import type {
  BoardSqlRevisionState,
  EntityEdgeRelation,
  FrictionEventKind,
  FrictionEventRecord,
  OwnedChildThreadRecord,
  ThreadRecord,
  ThreadWatchRecord,
  UsageLedgerEntry,
} from "./state-types.js";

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
  type SessionStateErrorCode,
  type ThreadRecord,
  type ThreadWatchRecord,
  type UsageLedgerEntry,
} from "./state-types.js";
export type {
  CommitTurnHeadInput,
  CreateThreadInput,
  IndexCommittedTurnInput,
  ListThreadsFilter,
  RecordUsageInput,
  TransitionCellStateOptions,
};

/**
 * Single-writer Schema v5 SQLite kernel store (`<MAS_CHAT_DATA_DIR>/state.sqlite`).
 * Sole custodian in the workspace is `@mas-chat/daemon-core`; zero `onXxx` observer callbacks.
 */
export class StateStore {
  readonly rootDirectory: string;
  readonly dbPath: string;
  readonly #now: () => Date;
  readonly #kernelDb: SqliteKernelDb;
  readonly #threads: ThreadsRepo;
  readonly #board: BoardRepo;
  readonly #ftsUsage: FtsUsageRepo;
  readonly #graphFriction: GraphFrictionRepo;

  constructor(rootDirectory: string, options?: { now?: () => Date }) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.dbPath = path.join(this.rootDirectory, "state.sqlite");
    this.#now = options?.now ?? (() => new Date());
    this.#kernelDb = new SqliteKernelDb(this.dbPath);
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

  // --- Unified Threads & Watches (`threads` + `thread_watches`) ---
  createThread(input: CreateThreadInput): ThreadRecord {
    return this.#threads.createThread(input);
  }
  getThread(threadId: string): ThreadRecord | undefined {
    return this.#threads.getThread(threadId);
  }
  getOwnedChildThread(
    parentThreadId: string,
    childThreadId: string,
  ): OwnedChildThreadRecord | undefined {
    return this.#threads.getOwnedChildThread(parentThreadId, childThreadId);
  }
  listThreads(filter?: ListThreadsFilter): ThreadRecord[] {
    return this.#threads.listThreads(filter);
  }
  commitTurnHead(threadId: string, input: CommitTurnHeadInput): ThreadRecord {
    return this.#threads.commitTurnHead(threadId, input);
  }
  transitionCellState(
    threadId: string,
    state: CellState,
    options?: TransitionCellStateOptions,
  ): ThreadRecord {
    return this.#threads.transitionCellState(threadId, state, options);
  }
  rewindHead(
    threadId: string,
    toTurnId: string,
    resetContextStart: boolean,
  ): ThreadRecord {
    return this.#threads.rewindHead(threadId, toTurnId, resetContextStart);
  }
  resetFrameForRollover(threadId: string): ThreadRecord {
    return this.#threads.resetFrameForRollover(threadId);
  }
  sealFrozenFrame(
    threadId: string,
    frozenInstructions: string,
    seenBoardRev: number,
  ): ThreadRecord {
    return this.#threads.sealFrozenFrame(
      threadId,
      frozenInstructions,
      seenBoardRev,
    );
  }
  setUserTitle(threadId: string, title: string): ThreadRecord {
    return this.#threads.setUserTitle(threadId, title);
  }
  trySetAutoTitle(threadId: string, title: string): ThreadRecord | undefined {
    return this.#threads.trySetAutoTitle(threadId, title);
  }
  createWatch(input: {
    readonly callId: string;
    readonly deadlineAt?: string;
    readonly gate: ThreadGateSpec;
    readonly watchId: string;
    readonly watcherThreadId: string;
  }): ThreadWatchRecord {
    return this.#threads.createWatch(input);
  }
  listActiveWatches(watcherThreadId?: string): ThreadWatchRecord[] {
    return this.#threads.listActiveWatches(watcherThreadId);
  }
  deleteWatch(watchId: string): boolean {
    return this.#threads.deleteWatch(watchId);
  }
  deleteWatchesForWatcher(watcherThreadId: string): number {
    return this.#threads.deleteWatchesForWatcher(watcherThreadId);
  }

  // --- Working Board Revision Ring (`board_state` + `board_revisions`) ---
  readBoardRevisionState(): BoardSqlRevisionState | undefined {
    return this.#board.readBoardRevisionState();
  }
  writeBoardRevisionState(
    state: BoardSqlRevisionState,
    expectedPriorRevision?: number,
  ): void {
    this.#board.writeBoardRevisionState(state, expectedPriorRevision);
  }
  createBoardRevisionBackend() {
    return this.#board.createBoardRevisionBackend();
  }
  getCurrentBoardRevision(): number {
    return this.#board.getCurrentBoardRevision();
  }

  // --- Full-Text Turn Index & Usage Ledger (`turns_fts` + `usage_ledger`) ---
  indexCommittedTurn(input: IndexCommittedTurnInput): void {
    this.#ftsUsage.indexCommittedTurn(input);
  }
  searchTurns(query: string, filter?: TurnSearchFilter): ThreadSearchHit[] {
    return this.#ftsUsage.searchTurns(query, filter);
  }
  recordUsage(input: RecordUsageInput): UsageLedgerEntry {
    return this.#ftsUsage.recordUsage(input);
  }
  getDailySubagentCostUsd(dayUtc?: string): number {
    return this.#ftsUsage.getDailySubagentCostUsd(dayUtc);
  }
  summarizeUsageByThread(dayUtc?: string): ThreadUsageRowDto[] {
    return this.#ftsUsage.summarizeUsageByThread(dayUtc);
  }

  // --- Entity Graph & Human Friction Events (`entity_edges` + `friction_events`) ---
  recordEntityEdges(
    edges: ReadonlyArray<{
      fromRef: EntityRef;
      relation: EntityEdgeRelation;
      toRef: EntityRef;
    }>,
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
  markFrictionEventsConsumed(
    dreamId: string,
    eventIds: readonly number[],
  ): number {
    return this.#graphFriction.markFrictionEventsConsumed(dreamId, eventIds);
  }

  // --- Kernel Metadata KV (`kv_meta`) ---
  getKvMeta(key: string): string | undefined {
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT value FROM kv_meta WHERE key = ?")
      .get(key) as { value?: string } | undefined;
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
