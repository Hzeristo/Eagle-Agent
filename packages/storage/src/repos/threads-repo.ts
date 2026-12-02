import { Option, Schema } from "effect";
import {
  assertSafeId,
  CellState,
  CellStateSchema,
  omitUndefined,
  ThreadGateSpecSchema,
  ThreadMountPolicySchema,
  type EntityRef,
  type SessionBinding,
  type ThreadGateSpec,
  type ThreadMountPolicy,
  type ThreadTitleSource,
} from "@mas-chat/protocol";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  SessionStateError,
  storageBoundaryDecoders,
  toSessionBinding,
  type OwnedChildThreadRecord,
  type ThreadRecord,
  type ThreadWatchRecord,
} from "../state-types.js";

function decodeJsonColumn<A>(
  schema: Schema.Decoder<A>,
  raw: unknown,
  label: string,
): A {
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
    throw new SessionStateError(
      `Schema mismatch in persisted ${label}`,
      "corrupt_state",
    );
  }
  return decoded.value;
}

function mapThreadRow(row: Record<string, unknown>): ThreadRecord {
  return omitUndefined({
    threadId: row.thread_id as string,
    parentThreadId:
      typeof row.parent_thread_id === "string" ? row.parent_thread_id : null,
    sourceTurnRef:
      typeof row.source_turn_ref === "string"
        ? (row.source_turn_ref as EntityRef)
        : undefined,
    title: typeof row.title === "string" ? row.title : undefined,
    titleSource:
      row.title_source === "user" || row.title_source === "auto"
        ? (row.title_source as ThreadTitleSource)
        : undefined,
    objective: typeof row.objective === "string" ? row.objective : undefined,
    binding: toSessionBinding(
      row.provider as string,
      row.api as string,
      row.model as string,
    ),
    state: decodeJsonColumn(CellStateSchema, row.state_json, "threads.state_json"),
    maxToolRounds: Number(row.max_tool_rounds),
    headTurnId: typeof row.head_turn_id === "string" ? row.head_turn_id : null,
    contextStartTurnId:
      typeof row.context_start_turn_id === "string"
        ? row.context_start_turn_id
        : null,
    foldedThroughTurnId:
      typeof row.folded_through_turn_id === "string"
        ? row.folded_through_turn_id
        : null,
    frozenInstructions:
      typeof row.frozen_instructions === "string"
        ? row.frozen_instructions
        : null,
    seenBoardRev: Number(row.seen_board_rev ?? 0),
    mountPolicy: decodeJsonColumn(
      ThreadMountPolicySchema,
      row.mount_policy_json,
      "threads.mount_policy_json",
    ),
    turnCount: Number(row.turn_count ?? 0),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    archivedAt:
      typeof row.archived_at === "string" ? row.archived_at : undefined,
  });
}

function mapWatchRow(row: Record<string, unknown>): ThreadWatchRecord {
  return omitUndefined({
    watchId: row.watch_id as string,
    watcherThreadId: row.watcher_thread_id as string,
    callId: row.call_id as string,
    gate: decodeJsonColumn(
      ThreadGateSpecSchema,
      row.gate_json,
      "thread_watches.gate_json",
    ),
    deadlineAt:
      typeof row.deadline_at === "string" ? row.deadline_at : undefined,
    createdAt: row.created_at as string,
  });
}

export interface CreateThreadInput {
  readonly binding: SessionBinding;
  readonly frozenInstructions: string | null;
  readonly maxToolRounds?: number;
  readonly mountPolicy: ThreadMountPolicy;
  readonly objective?: string;
  readonly parentThreadId: string | null;
  readonly seenBoardRev?: number;
  readonly sourceTurnRef?: EntityRef;
  readonly state?: CellState;
  readonly threadId: string;
  readonly title?: string;
}

export interface CommitTurnHeadInput {
  readonly contextStartTurnId: string | null;
  readonly foldedThroughTurnId: string | null;
  readonly headTurnId: string;
  readonly seenBoardRev?: number;
  readonly turnCount: number;
  readonly updatedAt: string;
}

export interface TransitionCellStateOptions {
  readonly archivedAt?: string | null;
  readonly expectedUpdatedAt?: string;
}

export interface ListThreadsFilter {
  readonly includeArchived?: boolean;
  readonly limit?: number;
  readonly parentThreadId?: string | null;
}

export class ThreadsRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  createThread(input: CreateThreadInput): ThreadRecord {
    assertSafeId(input.threadId);
    const parentThreadId = input.parentThreadId;
    if (parentThreadId !== null) assertSafeId(parentThreadId);
    const maxToolRounds = storageBoundaryDecoders.reqSafeInt(
      input.maxToolRounds ?? (parentThreadId === null ? 6 : 24),
      "maxToolRounds",
      { min: 1, max: 128 },
    );
    const seenBoardRev = storageBoundaryDecoders.reqSafeInt(
      input.seenBoardRev ?? 0,
      "seenBoardRev",
      { min: 0 },
    );
    const initialTitle =
      input.title !== undefined
        ? storageBoundaryDecoders.reqNonEmptyString(input.title, "title", {
            maxLength: 160,
          })
        : null;
    const initialTitleSource: ThreadTitleSource | null =
      initialTitle !== null ? "user" : null;
    const initialState = input.state ?? CellState.Idle({ turnCount: 0 });
    const nowIso = this.#now().toISOString();
    const db = this.#kernelDb.writable();

    if (parentThreadId !== null && !this.getThread(parentThreadId)) {
      throw new SessionStateError(
        `Parent thread '${parentThreadId}' does not exist`,
        "not_found",
      );
    }

    try {
      db.prepare(
        `INSERT INTO threads (
           thread_id, parent_thread_id, source_turn_ref, title, title_source, objective,
           provider, api, model, state_json, max_tool_rounds,
           head_turn_id, context_start_turn_id, folded_through_turn_id,
           frozen_instructions, seen_board_rev, mount_policy_json,
           turn_count, created_at, updated_at, archived_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, 0, ?, ?, NULL)`,
      ).run(
        input.threadId,
        parentThreadId,
        input.sourceTurnRef ?? null,
        initialTitle,
        initialTitleSource,
        input.objective ?? null,
        input.binding.provider,
        input.binding.api,
        input.binding.model,
        JSON.stringify(initialState),
        maxToolRounds,
        input.frozenInstructions,
        seenBoardRev,
        JSON.stringify(input.mountPolicy),
        nowIso,
        nowIso,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE|PRIMARY KEY/i.test(error.message)) {
        throw new SessionStateError(
          `Thread '${input.threadId}' already exists`,
          "conflict",
        );
      }
      throw error;
    }
    return this.getThread(input.threadId)!;
  }

  getThread(threadId: string): ThreadRecord | undefined {
    assertSafeId(threadId);
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM threads WHERE thread_id = ?")
      .get(threadId) as Record<string, unknown> | undefined;
    return row ? mapThreadRow(row) : undefined;
  }

  getOwnedChildThread(
    parentThreadId: string,
    childThreadId: string,
  ): OwnedChildThreadRecord | undefined {
    assertSafeId(parentThreadId);
    assertSafeId(childThreadId);
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db
      .prepare(
        "SELECT * FROM threads WHERE thread_id = ? AND parent_thread_id = ?",
      )
      .get(childThreadId, parentThreadId) as Record<string, unknown> | undefined;
    return row ? (mapThreadRow(row) as OwnedChildThreadRecord) : undefined;
  }

  listThreads(filter: ListThreadsFilter = {}): ThreadRecord[] {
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
      .prepare(
        `SELECT * FROM threads ${where} ORDER BY created_at ASC, thread_id ASC${limitSql}`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapThreadRow);
  }

  commitTurnHead(threadId: string, input: CommitTurnHeadInput): ThreadRecord {
    assertSafeId(threadId);
    assertSafeId(input.headTurnId);
    if (input.contextStartTurnId !== null) {
      assertSafeId(input.contextStartTurnId);
    }
    if (input.foldedThroughTurnId !== null) {
      assertSafeId(input.foldedThroughTurnId);
    }
    const turnCount = storageBoundaryDecoders.reqSafeInt(
      input.turnCount,
      "turnCount",
      { min: 0 },
    );
    const db = this.#kernelDb.writable();
    if (!this.getThread(threadId)) {
      throw new SessionStateError(`Thread '${threadId}' not found`, "not_found");
    }

    if (input.seenBoardRev !== undefined) {
      const rev = storageBoundaryDecoders.reqSafeInt(
        input.seenBoardRev,
        "seenBoardRev",
        { min: 0 },
      );
      db.prepare(
        `UPDATE threads
            SET head_turn_id = ?, context_start_turn_id = ?, turn_count = ?,
                folded_through_turn_id = ?, seen_board_rev = ?, updated_at = ?
          WHERE thread_id = ?`,
      ).run(
        input.headTurnId,
        input.contextStartTurnId,
        turnCount,
        input.foldedThroughTurnId,
        rev,
        input.updatedAt,
        threadId,
      );
    } else {
      db.prepare(
        `UPDATE threads
            SET head_turn_id = ?, context_start_turn_id = ?, turn_count = ?,
                folded_through_turn_id = ?, updated_at = ?
          WHERE thread_id = ?`,
      ).run(
        input.headTurnId,
        input.contextStartTurnId,
        turnCount,
        input.foldedThroughTurnId,
        input.updatedAt,
        threadId,
      );
    }
    return this.getThread(threadId)!;
  }

  transitionCellState(
    threadId: string,
    state: CellState,
    options?: TransitionCellStateOptions,
  ): ThreadRecord {
    assertSafeId(threadId);
    const db = this.#kernelDb.writable();
    const existing = this.getThread(threadId);
    if (!existing) {
      throw new SessionStateError(`Thread '${threadId}' not found`, "not_found");
    }
    const expectedUpdatedAt = options?.expectedUpdatedAt;
    if (
      expectedUpdatedAt !== undefined &&
      existing.updatedAt !== expectedUpdatedAt
    ) {
      throw new SessionStateError(
        `Thread '${threadId}' was concurrently modified`,
        "conflict",
      );
    }

    const nowIso = this.#now().toISOString();
    const stateJson = JSON.stringify(state);
    const hasArchivedPatch = options?.archivedAt !== undefined;
    const sql = hasArchivedPatch
      ? `UPDATE threads SET state_json = ?, archived_at = ?, updated_at = ? WHERE thread_id = ?${expectedUpdatedAt !== undefined ? " AND updated_at = ?" : ""}`
      : `UPDATE threads SET state_json = ?, updated_at = ? WHERE thread_id = ?${expectedUpdatedAt !== undefined ? " AND updated_at = ?" : ""}`;
    const args: Array<string | null> = hasArchivedPatch
      ? [stateJson, options.archivedAt ?? null, nowIso, threadId]
      : [stateJson, nowIso, threadId];
    if (expectedUpdatedAt !== undefined) {
      args.push(expectedUpdatedAt);
    }
    const res = db.prepare(sql).run(...args);
    if (Number(res.changes) !== 1) {
      throw new SessionStateError(
        `Thread '${threadId}' state transition failed CAS precondition`,
        "conflict",
      );
    }
    return this.getThread(threadId)!;
  }

  rewindHead(
    threadId: string,
    toTurnId: string,
    resetContextStart: boolean,
  ): ThreadRecord {
    assertSafeId(threadId);
    assertSafeId(toTurnId);
    const db = this.#kernelDb.writable();
    if (!this.getThread(threadId)) {
      throw new SessionStateError(`Thread '${threadId}' not found`, "not_found");
    }
    const nowIso = this.#now().toISOString();
    if (resetContextStart) {
      db.prepare(
        `UPDATE threads
            SET head_turn_id = ?, context_start_turn_id = ?, frozen_instructions = NULL, updated_at = ?
          WHERE thread_id = ?`,
      ).run(toTurnId, toTurnId, nowIso, threadId);
    } else {
      db.prepare(
        `UPDATE threads SET head_turn_id = ?, updated_at = ? WHERE thread_id = ?`,
      ).run(toTurnId, nowIso, threadId);
    }
    return this.getThread(threadId)!;
  }

  resetFrameForRollover(threadId: string): ThreadRecord {
    assertSafeId(threadId);
    const db = this.#kernelDb.writable();
    if (!this.getThread(threadId)) {
      throw new SessionStateError(`Thread '${threadId}' not found`, "not_found");
    }
    const nowIso = this.#now().toISOString();
    db.prepare(
      `UPDATE threads
          SET frozen_instructions = NULL, folded_through_turn_id = NULL, updated_at = ?
        WHERE thread_id = ?`,
    ).run(nowIso, threadId);
    return this.getThread(threadId)!;
  }

  sealFrozenFrame(
    threadId: string,
    frozenInstructions: string,
    seenBoardRev: number,
  ): ThreadRecord {
    assertSafeId(threadId);
    const instructions = storageBoundaryDecoders.reqNonEmptyString(
      frozenInstructions,
      "frozenInstructions",
    );
    const rev = storageBoundaryDecoders.reqSafeInt(
      seenBoardRev,
      "seenBoardRev",
      { min: 0 },
    );
    const db = this.#kernelDb.writable();
    if (!this.getThread(threadId)) {
      throw new SessionStateError(`Thread '${threadId}' not found`, "not_found");
    }
    const nowIso = this.#now().toISOString();
    db.prepare(
      `UPDATE threads
          SET frozen_instructions = ?, seen_board_rev = ?, updated_at = ?
        WHERE thread_id = ?`,
    ).run(instructions, rev, nowIso, threadId);
    return this.getThread(threadId)!;
  }

  setUserTitle(threadId: string, title: string): ThreadRecord {
    assertSafeId(threadId);
    const normalized = storageBoundaryDecoders.reqNonEmptyString(
      title.replace(/[\r\n]+/g, " "),
      "title",
      { maxLength: 160 },
    );
    const db = this.#kernelDb.writable();
    if (!this.getThread(threadId)) {
      throw new SessionStateError(`Thread '${threadId}' not found`, "not_found");
    }
    const nowIso = this.#now().toISOString();
    db.prepare(
      `UPDATE threads
          SET title = ?, title_source = 'user', updated_at = ?
        WHERE thread_id = ?`,
    ).run(normalized, nowIso, threadId);
    return this.getThread(threadId)!;
  }

  trySetAutoTitle(threadId: string, title: string): ThreadRecord | undefined {
    assertSafeId(threadId);
    const normalized = title.replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    if (normalized.length === 0) return undefined;
    const db = this.#kernelDb.writable();
    const nowIso = this.#now().toISOString();
    const res = db
      .prepare(
        `UPDATE threads
            SET title = ?, title_source = 'auto', updated_at = ?
          WHERE thread_id = ? AND (title IS NULL OR title_source != 'user')`,
      )
      .run(normalized, nowIso, threadId);
    return Number(res.changes) === 1 ? this.getThread(threadId) : undefined;
  }

  createWatch(input: {
    readonly callId: string;
    readonly deadlineAt?: string;
    readonly gate: ThreadGateSpec;
    readonly watchId: string;
    readonly watcherThreadId: string;
  }): ThreadWatchRecord {
    assertSafeId(input.watchId);
    assertSafeId(input.watcherThreadId);
    const db = this.#kernelDb.writable();
    const createdAt = this.#now().toISOString();
    db.prepare(
      `INSERT INTO thread_watches (watch_id, watcher_thread_id, call_id, gate_json, deadline_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      input.watchId,
      input.watcherThreadId,
      input.callId,
      JSON.stringify(input.gate),
      input.deadlineAt ?? null,
      createdAt,
    );
    return omitUndefined({
      watchId: input.watchId,
      watcherThreadId: input.watcherThreadId,
      callId: input.callId,
      gate: input.gate,
      deadlineAt: input.deadlineAt,
      createdAt,
    });
  }

  listActiveWatches(watcherThreadId?: string): ThreadWatchRecord[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const rows = (
      watcherThreadId !== undefined
        ? (assertSafeId(watcherThreadId),
          db
            .prepare(
              "SELECT * FROM thread_watches WHERE watcher_thread_id = ? ORDER BY created_at ASC",
            )
            .all(watcherThreadId))
        : db
            .prepare("SELECT * FROM thread_watches ORDER BY created_at ASC")
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map(mapWatchRow);
  }

  deleteWatch(watchId: string): boolean {
    assertSafeId(watchId);
    const db = this.#kernelDb.writable();
    return (
      Number(
        db.prepare("DELETE FROM thread_watches WHERE watch_id = ?").run(watchId)
          .changes,
      ) > 0
    );
  }

  deleteWatchesForWatcher(watcherThreadId: string): number {
    assertSafeId(watcherThreadId);
    const db = this.#kernelDb.writable();
    return Number(
      db
        .prepare("DELETE FROM thread_watches WHERE watcher_thread_id = ?")
        .run(watcherThreadId).changes,
    );
  }
}
