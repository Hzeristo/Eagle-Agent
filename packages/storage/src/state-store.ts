import path from "node:path";
import type {
  EntityRef,
  JsonObject,
  SessionSearchHit,
  TurnSearchFilter,
} from "@mas-chat/protocol";
import { BoardRepo } from "./repos/board-repo.js";
import {
  BotsEpochsRepo,
  type ArchiveEpochPatch,
  type CreateEpochInput,
  type UpdateEpochPatch,
  type UpsertBotInput,
} from "./repos/bots-epochs-repo.js";
import {
  FtsUsageRepo,
  type IndexCommittedTurnInput,
  type RecordUsageInput,
} from "./repos/fts-usage-repo.js";
import { GraphFrictionRepo } from "./repos/graph-friction-repo.js";
import { JobsRepo, type CreateJobInput } from "./repos/jobs-repo.js";
import { SignalsSubscriptionsRepo } from "./repos/signals-subscriptions-repo.js";
import {
  ensureV4DataDirectoryFormat,
  SqliteKernelDb,
} from "./sqlite-kernel-db.js";
import type {
  BoardSqlRevisionState,
  BotRecord,
  BotSeatStatus,
  EntityEdgeRelation,
  EpochRecord,
  ExportJobsFilter,
  FrictionEventKind,
  FrictionEventRecord,
  ListJobsOptions,
  SettleRunningJobPatch,
  SignalRecord,
  SignalStatus,
  SignalTargetKind,
  SubscriberKind,
  SubscriptionRecord,
  TerminalDeliverableDisposition,
  UpdateJobMetadataPatch,
  UsageLedgerEntry,
  UsageRoleRollup,
  WorkerJobRecord,
} from "./state-types.js";

export {
  ensureV4DataDirectoryFormat,
  inspectDataDirectoryVersion,
} from "./sqlite-kernel-db.js";
export * from "./state-types.js";

/**
 * Single-writer microsecond SQLite kernel facade (`state.sqlite`, Schema v4).
 * Enforces strict CQS on reads, reentrant `SAVEPOINT` transactions, and explicit CAS state transitions.
 */
export class StateStore {
  static readonly #openStores = new Set<StateStore>();

  static closeAll(): void {
    for (const store of StateStore.#openStores) {
      store.close();
    }
  }

  readonly rootDirectory: string;
  readonly dbPath: string;
  readonly #now: () => Date;
  readonly #kernelDb: SqliteKernelDb;
  readonly #board: BoardRepo;
  readonly #ftsUsage: FtsUsageRepo;
  readonly #botsEpochs: BotsEpochsRepo;
  readonly #jobs: JobsRepo;
  readonly #signalsSubs: SignalsSubscriptionsRepo;
  readonly #graphFriction: GraphFrictionRepo;
  #initialized = false;

  constructor(dataDirectory: string, options?: { now?: () => Date }) {
    this.rootDirectory = path.resolve(dataDirectory);
    this.dbPath = path.join(this.rootDirectory, "state.sqlite");
    this.#now = options?.now ?? (() => new Date());
    this.#kernelDb = new SqliteKernelDb(this.dbPath, {
      onOpen: () => {
        StateStore.#openStores.add(this);
      },
    });
    this.#board = new BoardRepo(this.#kernelDb, this.#now);
    this.#ftsUsage = new FtsUsageRepo(this.#kernelDb, this.#now);
    this.#botsEpochs = new BotsEpochsRepo(this.#kernelDb, this.#now);
    this.#jobs = new JobsRepo(this.#kernelDb, this.#now);
    this.#signalsSubs = new SignalsSubscriptionsRepo(this.#kernelDb, this.#now);
    this.#graphFriction = new GraphFrictionRepo(this.#kernelDb, this.#now);
  }

  get isOpen(): boolean {
    return this.#kernelDb.isOpen;
  }

  async initialize(): Promise<void> {
    if (this.#initialized && this.#kernelDb.isOpen) return;
    await ensureV4DataDirectoryFormat(this.rootDirectory);
    this.#kernelDb.openAndEnsureSchema();
    this.#initialized = true;
  }

  openForV3Migration(): void {
    this.#kernelDb.openAndEnsureSchema();
    this.#initialized = true;
  }

  runInTransaction<T>(fn: () => T): T {
    return this.#kernelDb.runInTransaction(fn);
  }

  // Board State & CAS Revision Ring
  readBoardRevisionState(): BoardSqlRevisionState | undefined {
    return this.#board.readBoardRevisionState();
  }

  writeBoardRevisionState(
    state: BoardSqlRevisionState,
    expectedPriorRevision?: number,
  ): void {
    this.#board.writeBoardRevisionState(state, expectedPriorRevision);
  }

  createBoardRevisionBackend(): ReturnType<
    BoardRepo["createBoardRevisionBackend"]
  > {
    return this.#board.createBoardRevisionBackend();
  }

  getCurrentBoardRevision(): number {
    return this.#board.getCurrentBoardRevision();
  }

  // Bots & Rolling Epochs
  upsertBot(input: UpsertBotInput): BotRecord {
    return this.#botsEpochs.upsertBot(input);
  }

  updateBotState(
    botId: string,
    patch: {
      activeEpochId?: string | null;
      status?: BotSeatStatus;
      updatedAt?: string;
    },
  ): BotRecord {
    return this.#botsEpochs.updateBotState(botId, patch);
  }

  getBot(botId: string): BotRecord | undefined {
    return this.#botsEpochs.getBot(botId);
  }

  listBots(): BotRecord[] {
    return this.#botsEpochs.listBots();
  }

  createEpoch(input: CreateEpochInput): EpochRecord {
    return this.#botsEpochs.createEpoch(input);
  }

  updateEpoch(epochId: string, patch: UpdateEpochPatch): EpochRecord {
    return this.#botsEpochs.updateEpoch(epochId, patch);
  }

  archiveActiveEpoch(epochId: string, patch?: ArchiveEpochPatch): EpochRecord {
    return this.#botsEpochs.archiveActiveEpoch(epochId, patch);
  }

  sealActiveEpoch(
    epochId: string,
    patch?: Omit<ArchiveEpochPatch, "archivedAt">,
  ): EpochRecord {
    return this.#botsEpochs.sealActiveEpoch(epochId, patch);
  }

  getEpoch(epochId: string): EpochRecord | undefined {
    return this.#botsEpochs.getEpoch(epochId);
  }

  listEpochs(botId?: string): EpochRecord[] {
    return this.#botsEpochs.listEpochs(botId);
  }

  // Background Worker Jobs & CAS State Transitions
  createJob(input: CreateJobInput): WorkerJobRecord {
    return this.#jobs.createJob(input);
  }

  updateJob(jobId: string, patch: UpdateJobMetadataPatch): WorkerJobRecord {
    return this.#jobs.updateJob(jobId, patch);
  }

  transitionJobQueuedToRunning(
    jobId: string,
    patch?: Parameters<JobsRepo["transitionJobQueuedToRunning"]>[1],
  ): WorkerJobRecord {
    return this.#jobs.transitionJobQueuedToRunning(jobId, patch);
  }

  cancelActiveJob(
    jobId: string,
    patch?: Parameters<JobsRepo["cancelActiveJob"]>[1],
  ): { job: WorkerJobRecord; priorStatus: "queued" | "running" } {
    return this.#jobs.cancelActiveJob(jobId, patch);
  }

  settleRunningJob(
    jobId: string,
    patch: SettleRunningJobPatch,
  ): WorkerJobRecord | undefined {
    return this.#jobs.settleRunningJob(jobId, patch);
  }

  recordTerminalJobDisposition(
    jobId: string,
    disposition: TerminalDeliverableDisposition,
  ): { changed: boolean; job: WorkerJobRecord } {
    return this.#jobs.recordTerminalJobDisposition(jobId, disposition);
  }

  getJob(jobId: string): WorkerJobRecord | undefined {
    return this.#jobs.getJob(jobId);
  }

  listJobs(options: ListJobsOptions): WorkerJobRecord[] {
    return this.#jobs.listJobs(options);
  }

  listAllJobsForExport(filter?: ExportJobsFilter): WorkerJobRecord[] {
    return this.#jobs.listAllJobsForExport(filter);
  }

  // Signals & Subscriptions
  enqueueSignal(
    input: Parameters<SignalsSubscriptionsRepo["enqueueSignal"]>[0],
  ): SignalRecord {
    return this.#signalsSubs.enqueueSignal(input);
  }

  getSignalCountsForTarget(
    targetKind: SignalTargetKind,
    targetId: string,
  ): { pending: number; staged: number } {
    return this.#signalsSubs.getSignalCountsForTarget(targetKind, targetId);
  }

  getBotSignalCounts(): Record<string, { pending: number; staged: number }> {
    return this.#signalsSubs.getBotSignalCounts();
  }

  listSignals(filter: {
    status?: SignalStatus;
    targetId?: string;
    targetKind?: SignalTargetKind;
  }): SignalRecord[] {
    return this.#signalsSubs.listSignals(filter);
  }

  drainPendingSignals(
    targetKind: SignalTargetKind,
    targetId: string,
    now?: Date,
  ): SignalRecord[] {
    return this.#signalsSubs.drainPendingSignals(targetKind, targetId, now);
  }

  requeueSignalsToPending(signalIds: readonly number[]): void {
    this.#signalsSubs.requeueSignalsToPending(signalIds);
  }

  promoteStagedSignal(signalId: number): SignalRecord {
    return this.#signalsSubs.promoteStagedSignal(signalId);
  }

  addSubscriptions(
    subscriberKind: SubscriberKind,
    subscriberId: string,
    scopeKeys: readonly string[],
  ): void {
    this.#signalsSubs.addSubscriptions(subscriberKind, subscriberId, scopeKeys);
  }

  removeSubscriptionsForSubscriber(
    subscriberKind: SubscriberKind,
    subscriberId: string,
  ): number {
    return this.#signalsSubs.removeSubscriptionsForSubscriber(
      subscriberKind,
      subscriberId,
    );
  }

  sweepOrphanedJobSubscriptions(): number {
    return this.#signalsSubs.sweepOrphanedJobSubscriptions();
  }

  listSubscribersForScope(scopeKey: string): SubscriptionRecord[] {
    return this.#signalsSubs.listSubscribersForScope(scopeKey);
  }

  // Entity Graph & Friction Telemetry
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
  ): number;
  markFrictionEventsConsumed(
    eventIds: readonly number[],
    dreamId: string,
  ): number;
  markFrictionEventsConsumed(
    first: string | readonly number[],
    second: readonly number[] | string,
  ): number {
    if (typeof first === "string") {
      return this.#graphFriction.markFrictionEventsConsumed(
        first,
        second as readonly number[],
      );
    }
    return this.#graphFriction.markFrictionEventsConsumed(
      first,
      second as string,
    );
  }

  getRecallHitCounts(): ReadonlyMap<EntityRef, number> {
    return this.#graphFriction.getRecallHitCounts();
  }

  // Turn Lookup, FTS5 Search, & 3D Usage Ledger
  recordEpochTurn(
    botId: string,
    turnId: string,
    epochId: string,
    createdAt?: string,
  ): void {
    this.#ftsUsage.recordEpochTurn(botId, turnId, epochId, createdAt);
  }

  findEpochIdForTurn(botId: string, turnId: string): string | undefined {
    return this.#ftsUsage.findEpochIdForTurn(botId, turnId);
  }

  indexCommittedTurn(input: IndexCommittedTurnInput): void {
    this.#ftsUsage.indexCommittedTurn(input);
  }

  searchTurns(query: string, filter?: TurnSearchFilter): SessionSearchHit[] {
    return this.#ftsUsage.searchTurns(query, filter);
  }

  recordUsage(input: RecordUsageInput): UsageLedgerEntry {
    return this.#ftsUsage.recordUsage(input);
  }

  getDailyBackgroundCostUsd(dayUtc?: string): number {
    return this.#ftsUsage.getDailyBackgroundCostUsd(dayUtc);
  }

  summarizeUsageByRole(dayUtc?: string): UsageRoleRollup[] {
    return this.#ftsUsage.summarizeUsageByRole(dayUtc);
  }

  close(): void {
    this.#kernelDb.close();
    this.#initialized = false;
    StateStore.#openStores.delete(this);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
