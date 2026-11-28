import {
  isJsonObject,
  type EntityRef,
  type JsonObject,
  type TokenUsage,
} from "@mas-chat/protocol";
import { SessionStateError } from "../errors.js";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  storageBoundaryDecoders,
  toSessionBinding,
  WORKER_JOB_STATUSES,
  type DeliverableDisposition,
  type ExportJobsFilter,
  type JobBrief,
  type ListJobsOptions,
  type TriggerDeliveryPolicy,
  type WorkerJobRecord,
  type WorkerJobStatus,
  type WorkerVisibility,
} from "../state-types.js";

export function mapJobRow(row: Record<string, unknown>): WorkerJobRecord {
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

export function queryBoundedJobs(
  kernelDb: SqliteKernelDb,
  options: ListJobsOptions,
): WorkerJobRecord[] {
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

  const db = kernelDb.openReadable();
  if (!db) return [];

  const clauses: string[] = [];
  const params: Array<number | string> = [];
  if (status !== undefined) {
    clauses.push("status = ?");
    params.push(status);
  } else if (statuses !== undefined) {
    clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    params.push(...statuses);
  }
  if (ownerBotId !== undefined) {
    clauses.push("owner_bot_id = ?");
    params.push(ownerBotId);
  }
  if (groupId !== undefined) {
    clauses.push("group_id = ?");
    params.push(groupId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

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

export function queryAllJobsForExport(
  kernelDb: SqliteKernelDb,
  filter?: ExportJobsFilter,
): WorkerJobRecord[] {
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
  const db = kernelDb.openReadable();
  if (!db) return [];
  const clauses: string[] = [];
  const params: string[] = [];
  if (status) {
    clauses.push("status = ?");
    params.push(status);
  }
  if (ownerBotId) {
    clauses.push("owner_bot_id = ?");
    params.push(ownerBotId);
  }
  if (groupId) {
    clauses.push("group_id = ?");
    params.push(groupId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at ASC, rowid ASC`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(mapJobRow);
}
