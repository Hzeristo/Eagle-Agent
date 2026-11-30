import {
  isJsonObject,
  type EntityRef,
  type JsonObject,
  type SessionBinding,
  type TokenUsage,
} from "@mas-chat/protocol";
import { assertSafeId } from "../fs-atomic.js";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  SessionStateError,
  storageBoundaryDecoders,
  TERMINAL_DELIVERABLE_DISPOSITIONS,
  toSessionBinding,
  WORKER_JOB_STATUSES,
  type DeliverableDisposition,
  type ExportJobsFilter,
  type JobBrief,
  type ListJobsOptions,
  type SettleRunningJobPatch,
  type TerminalDeliverableDisposition,
  type TriggerDeliveryPolicy,
  type UpdateJobMetadataPatch,
  type WorkerJobRecord,
  type WorkerJobStatus,
  type WorkerVisibility,
} from "../state-types.js";

export interface CreateJobInput {
  binding: SessionBinding;
  brief: JobBrief;
  createdAt?: string;
  deliveryPolicy?: TriggerDeliveryPolicy;
  groupId?: string;
  jobId: string;
  ownerBotId?: string;
  seenBoardRev: number;
  sourceTurnRef?: EntityRef;
  visibility?: WorkerVisibility;
}

const TERMINAL_JOB_STATUSES = [
  "blocked",
  "completed",
  "incomplete",
  "failed",
  "cancelled",
] as const;

function serializeOptionalJson(
  next: unknown,
  current: unknown,
): string | null {
  if (next === undefined) {
    return current !== undefined ? JSON.stringify(current) : null;
  }
  return next === null ? null : JSON.stringify(next);
}

function mapJobRow(row: Record<string, unknown>): WorkerJobRecord {
  const blocked =
    typeof row.blocked_reason === "string" ? row.blocked_reason : undefined;
  return {
    jobId: row.job_id as string,
    ...(typeof row.owner_bot_id === "string"
      ? { ownerBotId: row.owner_bot_id }
      : {}),
    ...(typeof row.source_turn_ref === "string"
      ? { sourceTurnRef: row.source_turn_ref as EntityRef }
      : {}),
    ...(typeof row.group_id === "string" ? { groupId: row.group_id } : {}),
    visibility: row.visibility as WorkerVisibility,
    deliveryPolicy: row.delivery_policy as TriggerDeliveryPolicy,
    binding: toSessionBinding(
      row.provider as string,
      row.api as string,
      row.model as string,
    ),
    status: row.status as WorkerJobStatus,
    brief: JSON.parse(row.brief_json as string) as JobBrief,
    seenBoardRev: Number(row.seen_board_rev),
    ...(typeof row.active_turn_id === "string"
      ? { activeTurnId: row.active_turn_id }
      : {}),
    turnCount: Number(row.turn_count ?? 0),
    ...(typeof row.folded_through_turn_id === "string"
      ? { foldedThroughTurnId: row.folded_through_turn_id }
      : {}),
    ...(blocked !== undefined
      ? { blockedReason: blocked, blockerQuestion: blocked }
      : {}),
    ...(typeof row.deliverable_ref === "string"
      ? { deliverableRef: row.deliverable_ref }
      : {}),
    ...(typeof row.deliverable_summary === "string"
      ? { deliverableSummary: row.deliverable_summary }
      : {}),
    deliverableSpilledChars: Number(row.deliverable_spilled_chars),
    ...(typeof row.usage_json === "string"
      ? { usage: JSON.parse(row.usage_json) as TokenUsage }
      : {}),
    ...(typeof row.error_json === "string"
      ? { error: JSON.parse(row.error_json) as JsonObject }
      : {}),
    disposition: row.disposition as DeliverableDisposition,
    createdAt: row.created_at as string,
    ...(typeof row.started_at === "string"
      ? { startedAt: row.started_at }
      : {}),
    updatedAt: row.updated_at as string,
    ...(typeof row.completed_at === "string"
      ? { completedAt: row.completed_at }
      : {}),
  };
}

function buildJobWhereSql(filter: {
  groupId?: string | undefined;
  ownerBotId?: string | undefined;
  status?: WorkerJobStatus | undefined;
  statuses?: readonly WorkerJobStatus[] | undefined;
}): { params: Array<number | string>; where: string } {
  const clauses: string[] = [];
  const params: Array<number | string> = [];
  if (filter.status !== undefined) {
    clauses.push("status = ?");
    params.push(filter.status);
  } else if (filter.statuses !== undefined) {
    clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
    params.push(...filter.statuses);
  }
  if (filter.ownerBotId !== undefined) {
    clauses.push("owner_bot_id = ?");
    params.push(filter.ownerBotId);
  }
  if (filter.groupId !== undefined) {
    clauses.push("group_id = ?");
    params.push(filter.groupId);
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

export class JobsRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  createJob(input: CreateJobInput): WorkerJobRecord {
    assertSafeId(input.jobId);
    const db = this.#kernelDb.writable();
    const nowIso = input.createdAt ?? this.#now().toISOString();
    if (this.getJob(input.jobId)) {
      throw new SessionStateError(
        `Job '${input.jobId}' already exists`,
        "conflict",
      );
    }
    db.prepare(
      `INSERT INTO jobs (
         job_id, owner_bot_id, source_turn_ref, group_id,
         visibility, delivery_policy, provider, api, model,
         status, brief_json, seen_board_rev, turn_count, disposition,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 0, 'pending', ?, ?)`,
    ).run(
      input.jobId,
      input.ownerBotId ?? null,
      input.sourceTurnRef ?? null,
      input.groupId ?? null,
      input.visibility ?? "standard",
      input.deliveryPolicy ?? "notify",
      input.binding.provider,
      input.binding.api,
      input.binding.model,
      JSON.stringify(input.brief),
      input.seenBoardRev,
      nowIso,
      nowIso,
    );
    return this.getJob(input.jobId)!;
  }

  updateJob(jobId: string, patch: UpdateJobMetadataPatch): WorkerJobRecord {
    const rawPatch = patch as Record<string, unknown>;
    if ("status" in rawPatch || "disposition" in rawPatch) {
      throw new SessionStateError(
        "Job status and disposition transitions must use dedicated CAS methods instead of updateJob",
        "invalid_input",
      );
    }
    const db = this.#kernelDb.writable();
    const cur = this.getJob(jobId);
    if (!cur) {
      throw new SessionStateError(`Unknown job '${jobId}'`, "not_found");
    }

    const nowIso = patch.updatedAt ?? this.#now().toISOString();
    const resolvedBlockedPatch =
      patch.blockedReason !== undefined
        ? patch.blockedReason
        : patch.blockerQuestion;

    db.prepare(
      `UPDATE jobs SET
         seen_board_rev = ?, active_turn_id = ?, turn_count = ?,
         folded_through_turn_id = ?, blocked_reason = ?, deliverable_ref = ?,
         deliverable_summary = ?, deliverable_spilled_chars = ?, usage_json = ?,
         updated_at = ?
       WHERE job_id = ?`,
    ).run(
      patch.seenBoardRev ?? cur.seenBoardRev,
      patch.activeTurnId === undefined
        ? (cur.activeTurnId ?? null)
        : patch.activeTurnId,
      patch.turnCount ?? cur.turnCount,
      patch.foldedThroughTurnId === undefined
        ? (cur.foldedThroughTurnId ?? null)
        : patch.foldedThroughTurnId,
      resolvedBlockedPatch === undefined
        ? (cur.blockedReason ?? null)
        : resolvedBlockedPatch,
      patch.deliverableRef === undefined
        ? (cur.deliverableRef ?? null)
        : patch.deliverableRef,
      patch.deliverableSummary === undefined
        ? (cur.deliverableSummary ?? null)
        : patch.deliverableSummary,
      patch.deliverableSpilledChars ?? cur.deliverableSpilledChars,
      serializeOptionalJson(patch.usage, cur.usage),
      nowIso,
      jobId,
    );

    return this.getJob(jobId)!;
  }

  transitionJobQueuedToRunning(
    jobId: string,
    patch?: {
      activeTurnId?: string | null;
      startedAt?: string;
      updatedAt?: string;
    },
  ): WorkerJobRecord {
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const cur = this.getJob(jobId);
      if (!cur) {
        throw new SessionStateError(`Unknown job '${jobId}'`, "not_found");
      }
      const startedAt = patch?.startedAt ?? this.#now().toISOString();
      const updatedAt = patch?.updatedAt ?? startedAt;
      const nextActive =
        patch?.activeTurnId === undefined
          ? (cur.activeTurnId ?? null)
          : patch.activeTurnId;

      const res = db
        .prepare(
          `UPDATE jobs SET
             status = 'running', started_at = ?, active_turn_id = ?, updated_at = ?
           WHERE job_id = ? AND status = 'queued'`,
        )
        .run(startedAt, nextActive, updatedAt, jobId);
      if (Number(res.changes) !== 1) {
        throw new SessionStateError(
          `Job '${jobId}' cannot transition queued -> running from status '${cur.status}'`,
          "conflict",
        );
      }
      return this.getJob(jobId)!;
    });
  }

  cancelActiveJob(
    jobId: string,
    patch?: {
      blockedReason?: string | null;
      completedAt?: string;
      error?: JsonObject | null;
      updatedAt?: string;
    },
  ): { job: WorkerJobRecord; priorStatus: "queued" | "running" } {
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const cur = this.getJob(jobId);
      if (!cur) {
        throw new SessionStateError(`Unknown job '${jobId}'`, "not_found");
      }
      if (cur.status !== "queued" && cur.status !== "running") {
        throw new SessionStateError(
          `Job '${jobId}' cannot be cancelled from terminal status '${cur.status}'`,
          "conflict",
        );
      }
      const priorStatus = cur.status;
      const completedAt = patch?.completedAt ?? this.#now().toISOString();
      const updatedAt = patch?.updatedAt ?? completedAt;
      const nextBlocked =
        patch?.blockedReason === undefined
          ? (cur.blockedReason ?? null)
          : patch.blockedReason;

      const res = db
        .prepare(
          `UPDATE jobs SET
             status = 'cancelled', active_turn_id = NULL, blocked_reason = ?,
             error_json = ?, completed_at = ?, updated_at = ?
           WHERE job_id = ? AND status IN ('queued', 'running')`,
        )
        .run(
          nextBlocked,
          serializeOptionalJson(patch?.error, cur.error),
          completedAt,
          updatedAt,
          jobId,
        );
      if (Number(res.changes) !== 1) {
        throw new SessionStateError(
          `Job '${jobId}' state changed concurrently during cancellation`,
          "conflict",
        );
      }
      return { job: this.getJob(jobId)!, priorStatus };
    });
  }

  settleRunningJob(
    jobId: string,
    patch: SettleRunningJobPatch,
  ): WorkerJobRecord | undefined {
    storageBoundaryDecoders.reqEnum(
      patch.status,
      "status",
      TERMINAL_JOB_STATUSES,
    );
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const cur = this.getJob(jobId);
      if (!cur) {
        throw new SessionStateError(`Unknown job '${jobId}'`, "not_found");
      }
      if (cur.status !== "running") {
        return undefined;
      }

      const completedAt = patch.completedAt ?? this.#now().toISOString();
      const updatedAt = patch.updatedAt ?? completedAt;
      const resolvedBlocked =
        patch.blockedReason !== undefined
          ? patch.blockedReason
          : patch.blockerQuestion;

      const res = db
        .prepare(
          `UPDATE jobs SET
             status = ?, active_turn_id = NULL, turn_count = ?,
             blocked_reason = ?, deliverable_ref = ?, deliverable_summary = ?,
             deliverable_spilled_chars = ?, usage_json = ?, error_json = ?,
             completed_at = ?, updated_at = ?
           WHERE job_id = ? AND status = 'running'`,
        )
        .run(
          patch.status,
          patch.turnCount ?? cur.turnCount,
          resolvedBlocked === undefined
            ? (cur.blockedReason ?? null)
            : resolvedBlocked,
          patch.deliverableRef === undefined
            ? (cur.deliverableRef ?? null)
            : patch.deliverableRef,
          patch.deliverableSummary === undefined
            ? (cur.deliverableSummary ?? null)
            : patch.deliverableSummary,
          patch.deliverableSpilledChars ?? cur.deliverableSpilledChars,
          serializeOptionalJson(patch.usage, cur.usage),
          serializeOptionalJson(patch.error, cur.error),
          completedAt,
          updatedAt,
          jobId,
        );
      if (Number(res.changes) !== 1) {
        return undefined;
      }
      return this.getJob(jobId)!;
    });
  }

  recordTerminalJobDisposition(
    jobId: string,
    disposition: TerminalDeliverableDisposition,
  ): { changed: boolean; job: WorkerJobRecord } {
    storageBoundaryDecoders.reqEnum(
      disposition,
      "disposition",
      TERMINAL_DELIVERABLE_DISPOSITIONS,
    );
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const cur = this.getJob(jobId);
      if (!cur) {
        throw new SessionStateError(`Unknown job '${jobId}'`, "not_found");
      }
      if (
        cur.status !== "completed" &&
        cur.status !== "blocked" &&
        cur.status !== "incomplete"
      ) {
        throw new SessionStateError(
          `Job '${jobId}' has status '${cur.status}' and cannot record a deliverable disposition`,
          "conflict",
        );
      }
      if (cur.disposition === disposition) {
        return { job: cur, changed: false };
      }

      const nowIso = this.#now().toISOString();
      const res = db
        .prepare(
          `UPDATE jobs SET disposition = ?, updated_at = ?
           WHERE job_id = ? AND status IN ('completed', 'blocked', 'incomplete')`,
        )
        .run(disposition, nowIso, jobId);
      if (Number(res.changes) !== 1) {
        throw new SessionStateError(
          `Job '${jobId}' cannot record disposition from current status`,
          "conflict",
        );
      }
      return { job: this.getJob(jobId)!, changed: true };
    });
  }

  getJob(jobId: string): WorkerJobRecord | undefined {
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM jobs WHERE job_id = ?")
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : undefined;
  }

  listJobs(options: ListJobsOptions): WorkerJobRecord[] {
    if (!isJsonObject(options as unknown)) {
      throw new SessionStateError(
        "listJobs requires an options object with bounded 'limit' (1..500)",
        "invalid_input",
      );
    }
    const limit = storageBoundaryDecoders.reqSafeInt(options.limit, "limit", {
      min: 1,
      max: 500,
    });
    const status = storageBoundaryDecoders.optEnum(
      options.status,
      "status",
      WORKER_JOB_STATUSES,
    );
    const ownerBotId = storageBoundaryDecoders.optNonEmptyString(
      options.ownerBotId,
      "ownerBotId",
    );
    const groupId = storageBoundaryDecoders.optNonEmptyString(
      options.groupId,
      "groupId",
    );
    storageBoundaryDecoders.exclusiveMode(
      {
        status: status !== undefined,
        statuses: options.statuses !== undefined,
      },
      { allowNone: true, label: "listJobs" },
    );

    let statuses: WorkerJobStatus[] | undefined;
    if (options.statuses !== undefined) {
      const rawStatuses = storageBoundaryDecoders.reqStringArray(
        options.statuses,
        "statuses",
        { maxItems: WORKER_JOB_STATUSES.length },
      );
      statuses = rawStatuses.map((item, idx) =>
        storageBoundaryDecoders.reqEnum(
          item,
          `statuses[${idx}]`,
          WORKER_JOB_STATUSES,
        ),
      );
      if (statuses.length === 0) return [];
    }

    const db = this.#kernelDb.openReadable();
    if (!db) return [];

    const { where, params } = buildJobWhereSql({
      status,
      statuses,
      ownerBotId,
      groupId,
    });
    const fifoQueuedOnly =
      status === "queued" ||
      (statuses !== undefined &&
        statuses.length === 1 &&
        statuses[0] === "queued");
    const sql = fifoQueuedOnly
      ? `SELECT * FROM jobs ${where} ORDER BY created_at ASC, rowid ASC LIMIT ?`
      : `SELECT * FROM (
           SELECT *, rowid AS _rid FROM jobs ${where}
           ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) ORDER BY created_at ASC, _rid ASC`;
    const rows = db.prepare(sql).all(...params, limit) as Array<
      Record<string, unknown>
    >;
    return rows.map(mapJobRow);
  }

  listAllJobsForExport(filter?: ExportJobsFilter): WorkerJobRecord[] {
    const status = storageBoundaryDecoders.optEnum(
      filter?.status,
      "status",
      WORKER_JOB_STATUSES,
    );
    const ownerBotId = storageBoundaryDecoders.optNonEmptyString(
      filter?.ownerBotId,
      "ownerBotId",
    );
    const groupId = storageBoundaryDecoders.optNonEmptyString(
      filter?.groupId,
      "groupId",
    );
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const { where, params } = buildJobWhereSql({
      status,
      ownerBotId,
      groupId,
    });
    const rows = db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapJobRow);
  }
}
