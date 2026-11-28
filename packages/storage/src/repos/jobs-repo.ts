import type { EntityRef, JsonObject, SessionBinding } from "@mas-chat/protocol";
import { SessionStateError } from "../errors.js";
import { assertSafeId } from "../fs-atomic.js";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  storageBoundaryDecoders,
  TERMINAL_DELIVERABLE_DISPOSITIONS,
  type ExportJobsFilter,
  type JobBrief,
  type ListJobsOptions,
  type SettleRunningJobPatch,
  type TerminalDeliverableDisposition,
  type TriggerDeliveryPolicy,
  type UpdateJobMetadataPatch,
  type WorkerJobRecord,
  type WorkerVisibility,
} from "../state-types.js";
import {
  mapJobRow,
  queryAllJobsForExport,
  queryBoundedJobs,
} from "./jobs-query.js";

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
    return queryBoundedJobs(this.#kernelDb, options);
  }

  listAllJobsForExport(filter?: ExportJobsFilter): WorkerJobRecord[] {
    return queryAllJobsForExport(this.#kernelDb, filter);
  }
}
