import { Match, Option, Schema } from "effect";
import {
  assertSafeId,
  CellStateSchema,
  CommittedBase,
  CommittedFrame,
  committedBaseCoords,
  EntityRefSchema,
  omitUndefined,
  projectStaticMountPolicy,
  projectThreadCellState,
  SuspendReason,
  ThreadGateSpecSchema,
  ThreadMountPolicySchema,
  threadCommittedBase,
  threadTitleColumns,
  threadTitleStateFromColumns,
  TrajectoryState,
  type CellState,
  type EntityRef,
  type Thread,
  type ThreadCapabilities,
  type ThreadGateSpec,
  type ThreadTitleSource,
  type ThreadTitleState,
} from "@mas-chat/protocol";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  SessionStateError,
  storageBoundaryDecoders,
  toSessionBinding,
  type OwnedChildThreadRecord,
  type PersistedThreadRecord,
  type ThreadWatchRecord,
} from "../state-types.js";

const EntityRefArraySchema = Schema.Array(EntityRefSchema);

function decodeJsonColumn<A>(schema: Schema.Decoder<A>, raw: unknown, label: string): A {
  if (typeof raw !== "string") {
    throw new SessionStateError(`Invalid persisted ${label}`, "corrupt_state");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new SessionStateError(
      `Corrupt JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`,
      "corrupt_state",
    );
  }
  const decoded = Schema.decodeUnknownOption(schema)(parsed);
  if (Option.isNone(decoded)) {
    throw new SessionStateError(`Schema mismatch in persisted ${label}`, "corrupt_state");
  }
  return decoded.value;
}

function decodeBase(row: Record<string, unknown>): CommittedBase {
  const headTurnId = typeof row.head_turn_id === "string" ? row.head_turn_id : null;
  const rolloverArmedRaw = Number(row.rollover_armed ?? 0);
  if (rolloverArmedRaw !== 0 && rolloverArmedRaw !== 1) {
    throw new SessionStateError("Invalid persisted threads.rollover_armed flag", "corrupt_state");
  }
  const rolloverArmed = rolloverArmedRaw === 1;
  const startTurnId = typeof row.context_start_turn_id === "string" ? row.context_start_turn_id : null;
  const frozenInstructions = typeof row.frozen_instructions === "string" ? row.frozen_instructions : null;
  const foldedThroughTurnId = typeof row.folded_through_turn_id === "string" ? row.folded_through_turn_id : null;
  const turnCount = Number(row.turn_count);
  const seenBoardRev = Number(row.seen_board_rev);

  if (!Number.isInteger(turnCount) || turnCount < 0 || !Number.isInteger(seenBoardRev) || seenBoardRev < 0) {
    throw new SessionStateError("Invalid persisted threads.turn_count or seen_board_rev", "corrupt_state");
  }

  if (headTurnId === null) {
    if (
      turnCount !== 0 ||
      rolloverArmed ||
      startTurnId !== null ||
      frozenInstructions !== null ||
      foldedThroughTurnId !== null ||
      seenBoardRev !== 0
    ) {
      throw new SessionStateError(
        "Corrupt Genesis row in threads table: non-empty frame or turn_count on null head_turn_id",
        "corrupt_state",
      );
    }
    return CommittedBase.Genesis();
  }

  assertSafeId(headTurnId);
  if (turnCount < 1) {
    throw new SessionStateError(
      `Corrupt Branched row '${String(row.thread_id)}': turn_count must be >= 1 when head_turn_id is set`,
      "corrupt_state",
    );
  }

  if (rolloverArmed) {
    if (startTurnId !== null || frozenInstructions !== null || foldedThroughTurnId !== null) {
      throw new SessionStateError(
        `Corrupt RolloverArmed row '${String(row.thread_id)}': unexpected residual SealedFrame columns`,
        "corrupt_state",
      );
    }
    return CommittedBase.Branched({
      headTurnId,
      turnCount,
      frame: CommittedFrame.RolloverArmed(),
    });
  }

  if (startTurnId === null || frozenInstructions === null) {
    throw new SessionStateError(
      `Corrupt Branched SealedFrame in threads table for '${String(row.thread_id)}': missing context_start_turn_id or frozen_instructions`,
      "corrupt_state",
    );
  }
  assertSafeId(startTurnId);
  if (foldedThroughTurnId !== null) {
    assertSafeId(foldedThroughTurnId);
  }
  return CommittedBase.Branched({
    headTurnId,
    turnCount,
    frame: CommittedFrame.SealedFrame({
      startTurnId,
      frozenInstructions,
      foldedThroughTurnId,
      seenBoardRev,
    }),
  });
}

function mapThreadRow(row: Record<string, unknown>): PersistedThreadRecord {
  const mountPolicy = decodeJsonColumn(ThreadMountPolicySchema, row.mount_policy_json, "threads.mount_policy_json");
  const capabilities: ThreadCapabilities = {
    mountPersonalMemory: mountPolicy.mountPersonalMemory,
    mountWorkingBoardWrite: mountPolicy.mountWorkingBoardWrite,
    mountSubagentControl: mountPolicy.mountSubagentControl,
    mountSandboxArtifact: mountPolicy.mountSandboxArtifact === true,
    mountApprovalGate: mountPolicy.mountApprovalGate === true,
    rubricRefs: mountPolicy.rubricRefs ? [...mountPolicy.rubricRefs] : [],
  };
  // Single source of truth: dynamic authorizedRefs lives exclusively in `authorized_refs_json`.
  const authorizedRefs: ReadonlySet<EntityRef> | null = capabilities.mountPersonalMemory
    ? null
    : new Set<EntityRef>(decodeJsonColumn(EntityRefArraySchema, row.authorized_refs_json, "threads.authorized_refs_json"));

  const title = typeof row.title === "string" ? row.title : null;
  const titleSource: ThreadTitleSource | null =
    row.title_source === "user" || row.title_source === "auto" ? row.title_source : null;

  return {
    threadId: row.thread_id as string,
    parentThreadId: typeof row.parent_thread_id === "string" ? row.parent_thread_id : null,
    sourceTurnRef: typeof row.source_turn_ref === "string" ? (row.source_turn_ref as EntityRef) : null,
    titleState: threadTitleStateFromColumns(title, titleSource),
    objective: typeof row.objective === "string" ? row.objective : null,
    binding: toSessionBinding(row.provider as string, row.api as string, row.model as string),
    state: decodeJsonColumn(CellStateSchema, row.state_json, "threads.state_json"),
    maxToolRounds: Number(row.max_tool_rounds),
    capabilities,
    authorizedRefs,
    base: decodeBase(row),
    nextStepEpoch: Math.max(1, Number(row.next_step_epoch ?? 1)),
    nextWatchEpoch: Math.max(1, Number(row.next_watch_epoch ?? 1)),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    archivedAt: typeof row.archived_at === "string" ? row.archived_at : null,
  };
}

function mapWatchRow(row: Record<string, unknown>): ThreadWatchRecord {
  return omitUndefined({
    watchId: row.watch_id as string,
    watcherThreadId: row.watcher_thread_id as string,
    callId: row.call_id as string,
    gate: decodeJsonColumn(ThreadGateSpecSchema, row.gate_json, "thread_watches.gate_json"),
    deadlineAt: typeof row.deadline_at === "string" ? row.deadline_at : undefined,
    watchEpoch: Number(row.watch_epoch ?? 0),
    createdAt: row.created_at as string,
  });
}

export interface ListThreadsFilter {
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly parentThreadId?: string | null;
}

export interface WatchMaterializationSpec {
  readonly callId: string;
  readonly deadlineAt: string | null;
  readonly gate: ThreadGateSpec;
  readonly watchEpoch: number;
}

function extractWatchFromThread(thread: Thread): WatchMaterializationSpec | null {
  return Match.value(thread.trajectory).pipe(
    Match.tagsExhaustive({
      Idle: () => null,
      Running: () => null,
      Archived: () => null,
      Suspended: ({ gate }) =>
        SuspendReason.$is("AwaitingThreads")(gate.reason) && gate.watchEpoch !== null
          ? { callId: gate.pendingCallId, gate: gate.reason.gate, deadlineAt: gate.deadlineAt, watchEpoch: gate.watchEpoch }
          : null,
    }),
  );
}

interface SnapshotPersistRow {
  readonly archivedAt: string | null;
  readonly authorizedRefs: ReadonlySet<EntityRef> | null;
  readonly base: CommittedBase;
  readonly nextStepEpoch: number;
  readonly nextWatchEpoch: number;
  readonly state: CellState;
  readonly threadId: string;
  readonly titleState: ThreadTitleState;
  readonly updatedAt: string;
}

export class ThreadsRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  insertThread(thread: Thread): PersistedThreadRecord {
    const id = thread.identity;
    assertSafeId(id.threadId);
    if (id.parentThreadId !== null) assertSafeId(id.parentThreadId);
    const maxToolRounds = storageBoundaryDecoders.reqSafeInt(id.maxToolRounds, "maxToolRounds", { min: 1, max: 128 });
    const db = this.#kernelDb.writable();

    if (id.parentThreadId !== null && !this.getThread(id.parentThreadId)) {
      throw new SessionStateError(`Parent thread '${id.parentThreadId}' does not exist`, "not_found");
    }

    const baseCoords = committedBaseCoords(threadCommittedBase(thread));
    const { title, titleSource } = threadTitleColumns(thread.titleState);
    const archivedAt = TrajectoryState.$is("Archived")(thread.trajectory) ? thread.trajectory.archivedAt : null;

    try {
      db.prepare(
        `INSERT INTO threads (
           thread_id, parent_thread_id, source_turn_ref, title, title_source, objective,
           provider, api, model, state_json, max_tool_rounds,
           head_turn_id, context_start_turn_id, folded_through_turn_id,
           frozen_instructions, seen_board_rev, rollover_armed,
           authorized_refs_json, next_step_epoch, next_watch_epoch,
           mount_policy_json, turn_count, created_at, updated_at, archived_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id.threadId,
        id.parentThreadId,
        id.sourceTurnRef,
        title,
        titleSource,
        id.objective,
        id.binding.provider,
        id.binding.api,
        id.binding.model,
        JSON.stringify(projectThreadCellState(thread)),
        maxToolRounds,
        baseCoords.headTurnId,
        baseCoords.sealed?.startTurnId ?? null,
        baseCoords.sealed?.foldedThroughTurnId ?? null,
        baseCoords.sealed?.frozenInstructions ?? null,
        baseCoords.sealed?.seenBoardRev ?? 0,
        baseCoords.rolloverArmed ? 1 : 0,
        thread.authorizedRefs === null ? null : JSON.stringify([...thread.authorizedRefs].sort()),
        thread.nextStepEpoch,
        thread.nextWatchEpoch,
        JSON.stringify(projectStaticMountPolicy(id.capabilities)),
        baseCoords.turnCount,
        id.createdAt,
        thread.updatedAt,
        archivedAt,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE|PRIMARY KEY/i.test(error.message)) {
        throw new SessionStateError(`Thread '${id.threadId}' already exists`, "conflict");
      }
      throw error;
    }
    return this.getThread(id.threadId)!;
  }

  /**
   * Atomically persists the mutable snapshot of `Thread` (never touching immutable `mount_policy_json`)
   * and synchronizes `thread_watches` in the same SQLite transaction.
   */
  saveThreadSnapshot(thread: Thread): PersistedThreadRecord {
    const archivedAt = TrajectoryState.$is("Archived")(thread.trajectory) ? thread.trajectory.archivedAt : null;
    return this.#persistSnapshotInTx(
      {
        threadId: thread.identity.threadId,
        titleState: thread.titleState,
        state: projectThreadCellState(thread),
        base: threadCommittedBase(thread),
        authorizedRefs: thread.authorizedRefs,
        nextStepEpoch: thread.nextStepEpoch,
        nextWatchEpoch: thread.nextWatchEpoch,
        updatedAt: thread.updatedAt,
        archivedAt,
      },
      extractWatchFromThread(thread),
    );
  }

  /** Internal transaction helper for startup roll-forward calibration. */
  saveReconciledRecord(record: PersistedThreadRecord, watch: WatchMaterializationSpec | null): PersistedThreadRecord {
    return this.#persistSnapshotInTx(record, watch);
  }

  #persistSnapshotInTx(row: SnapshotPersistRow, watch: WatchMaterializationSpec | null): PersistedThreadRecord {
    assertSafeId(row.threadId);
    const coords = committedBaseCoords(row.base);
    const { title, titleSource } = threadTitleColumns(row.titleState);
    return this.#kernelDb.runInTransaction(() => {
      const db = this.#kernelDb.writable();
      const res = db
        .prepare(
          `UPDATE threads
              SET title = ?, title_source = ?, state_json = ?,
                  head_turn_id = ?, context_start_turn_id = ?, folded_through_turn_id = ?,
                  frozen_instructions = ?, seen_board_rev = ?, rollover_armed = ?,
                  authorized_refs_json = ?, next_step_epoch = ?, next_watch_epoch = ?,
                  turn_count = ?, updated_at = ?, archived_at = ?
            WHERE thread_id = ?`,
        )
        .run(
          title,
          titleSource,
          JSON.stringify(row.state),
          coords.headTurnId,
          coords.sealed?.startTurnId ?? null,
          coords.sealed?.foldedThroughTurnId ?? null,
          coords.sealed?.frozenInstructions ?? null,
          coords.sealed?.seenBoardRev ?? 0,
          coords.rolloverArmed ? 1 : 0,
          row.authorizedRefs === null ? null : JSON.stringify([...row.authorizedRefs].sort()),
          row.nextStepEpoch,
          row.nextWatchEpoch,
          coords.turnCount,
          row.updatedAt,
          row.archivedAt,
          row.threadId,
        );
      if (Number(res.changes) !== 1) {
        throw new SessionStateError(`Thread '${row.threadId}' not found`, "not_found");
      }
      db.prepare("UPDATE turns_fts_meta SET archived = ? WHERE thread_id = ?").run(
        row.archivedAt !== null ? 1 : 0,
        row.threadId,
      );
      db.prepare("DELETE FROM thread_watches WHERE watcher_thread_id = ?").run(row.threadId);
      if (watch !== null) {
        db.prepare(
          `INSERT INTO thread_watches (watch_id, watcher_thread_id, call_id, gate_json, deadline_at, watch_epoch, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `watch_${row.threadId}_${watch.watchEpoch}`,
          row.threadId,
          watch.callId,
          JSON.stringify(watch.gate),
          watch.deadlineAt,
          watch.watchEpoch,
          this.#now().toISOString(),
        );
      }
      return this.getThread(row.threadId)!;
    });
  }

  getThread(threadId: string): PersistedThreadRecord | undefined {
    assertSafeId(threadId);
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as Record<string, unknown> | undefined;
    return row ? mapThreadRow(row) : undefined;
  }

  getOwnedChildThread(parentThreadId: string, childThreadId: string): OwnedChildThreadRecord | undefined {
    assertSafeId(parentThreadId);
    assertSafeId(childThreadId);
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM threads WHERE thread_id = ? AND parent_thread_id = ?")
      .get(childThreadId, parentThreadId) as Record<string, unknown> | undefined;
    return row ? (mapThreadRow(row) as OwnedChildThreadRecord) : undefined;
  }

  listThreads(filter: ListThreadsFilter = {}): PersistedThreadRecord[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.parentThreadId === null) {
      clauses.push("parent_thread_id IS NULL");
    } else if (typeof filter.parentThreadId === "string") {
      assertSafeId(filter.parentThreadId);
      clauses.push("parent_thread_id = ?");
      params.push(filter.parentThreadId);
    }
    if (filter.includeArchived === false) {
      clauses.push("archived_at IS NULL");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql =
      filter.limit !== undefined
        ? ` LIMIT ${storageBoundaryDecoders.reqSafeInt(filter.limit, "limit", { min: 1, max: 500 })}`
        : "";
    const rows = db
      .prepare(`SELECT * FROM threads ${where} ORDER BY created_at ASC, thread_id ASC${limitSql}`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapThreadRow);
  }

  listActiveWatches(watcherThreadId?: string): ThreadWatchRecord[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const rows = (
      watcherThreadId !== undefined
        ? (assertSafeId(watcherThreadId),
          db.prepare("SELECT * FROM thread_watches WHERE watcher_thread_id = ? ORDER BY created_at ASC").all(watcherThreadId))
        : db.prepare("SELECT * FROM thread_watches ORDER BY created_at ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map(mapWatchRow);
  }
}
