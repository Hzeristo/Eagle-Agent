import type { EntityRef, JsonObject } from "@mas-chat/protocol";
import { SessionStateError } from "../state-types.js";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import type {
  SignalKind,
  SignalRecord,
  SignalSource,
  SignalStatus,
  SignalTargetKind,
  SubscriberKind,
  SubscriptionRecord,
  TriggerDeliveryPolicy,
} from "../state-types.js";

function mapSignalRow(row: Record<string, unknown>): SignalRecord {
  return {
    signalId: Number(row.signal_id),
    source: row.source as SignalSource,
    kind: row.kind as SignalKind,
    targetKind: row.target_kind as SignalTargetKind,
    targetId: row.target_id as string,
    deliveryPolicy: row.delivery_policy as TriggerDeliveryPolicy,
    ...(typeof row.dedupe_key === "string"
      ? { dedupeKey: row.dedupe_key }
      : {}),
    payload: JSON.parse(row.payload_json as string) as JsonObject,
    ...(typeof row.ref === "string" ? { ref: row.ref as EntityRef } : {}),
    status: row.status as SignalStatus,
    createdAt: row.created_at as string,
    ...(typeof row.consumed_at === "string"
      ? { consumedAt: row.consumed_at }
      : {}),
  };
}

export class SignalsSubscriptionsRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  enqueueSignal(input: {
    createdAt?: string;
    dedupeKey?: string;
    deliveryPolicy: TriggerDeliveryPolicy;
    kind: SignalKind;
    payload: JsonObject;
    ref?: EntityRef;
    source: SignalSource;
    targetId: string;
    targetKind: SignalTargetKind;
  }): SignalRecord {
    const db = this.#kernelDb.writable();
    const nowIso = input.createdAt ?? this.#now().toISOString();
    const status: SignalStatus =
      input.deliveryPolicy === "stage_silent" ? "staged" : "pending";

    return this.#kernelDb.runInTransaction(() => {
      if (input.dedupeKey) {
        const existing = db
          .prepare(
            `SELECT signal_id FROM signals
             WHERE target_kind = ? AND target_id = ? AND status = ? AND dedupe_key = ?
             LIMIT 1`,
          )
          .get(
            input.targetKind,
            input.targetId,
            status,
            input.dedupeKey,
          ) as { signal_id: number } | undefined;

        if (existing) {
          db.prepare(
            `UPDATE signals
             SET payload_json = ?, ref = ?, created_at = ?
             WHERE signal_id = ?`,
          ).run(
            JSON.stringify(input.payload),
            input.ref ?? null,
            nowIso,
            existing.signal_id,
          );
          const updated = db
            .prepare("SELECT * FROM signals WHERE signal_id = ?")
            .get(existing.signal_id) as Record<string, unknown>;
          return mapSignalRow(updated);
        }
      }

      const res = db
        .prepare(
          `INSERT INTO signals (
             source, kind, target_kind, target_id, delivery_policy,
             dedupe_key, payload_json, ref, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.source,
          input.kind,
          input.targetKind,
          input.targetId,
          input.deliveryPolicy,
          input.dedupeKey ?? null,
          JSON.stringify(input.payload),
          input.ref ?? null,
          status,
          nowIso,
        );
      const inserted = db
        .prepare("SELECT * FROM signals WHERE signal_id = ?")
        .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
      return mapSignalRow(inserted);
    });
  }

  getSignalCountsForTarget(
    targetKind: SignalTargetKind,
    targetId: string,
  ): { pending: number; staged: number } {
    const db = this.#kernelDb.openReadable();
    if (!db) return { pending: 0, staged: 0 };
    const rows = db
      .prepare(
        `SELECT status, COUNT(*) AS cnt
         FROM signals
         WHERE target_kind = ? AND target_id = ? AND status IN ('pending', 'staged')
         GROUP BY status`,
      )
      .all(targetKind, targetId) as Array<{ cnt: number; status: string }>;
    let pending = 0;
    let staged = 0;
    for (const row of rows) {
      if (row.status === "pending") pending = Number(row.cnt);
      else if (row.status === "staged") staged = Number(row.cnt);
    }
    return { pending, staged };
  }

  getBotSignalCounts(): Record<string, { pending: number; staged: number }> {
    const db = this.#kernelDb.openReadable();
    if (!db) return {};
    const rows = db
      .prepare(
        `SELECT target_id, status, COUNT(*) AS cnt
         FROM signals
         WHERE target_kind = 'bot' AND status IN ('pending', 'staged')
         GROUP BY target_id, status`,
      )
      .all() as Array<{ cnt: number; status: string; target_id: string }>;
    const out: Record<string, { pending: number; staged: number }> = {};
    for (const row of rows) {
      const entry = out[row.target_id] ?? { pending: 0, staged: 0 };
      if (row.status === "pending") entry.pending = Number(row.cnt);
      else if (row.status === "staged") entry.staged = Number(row.cnt);
      out[row.target_id] = entry;
    }
    return out;
  }

  listSignals(filter: {
    status?: SignalStatus;
    targetId?: string;
    targetKind?: SignalTargetKind;
  }): SignalRecord[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.targetKind) {
      clauses.push("target_kind = ?");
      params.push(filter.targetKind);
    }
    if (filter.targetId) {
      clauses.push("target_id = ?");
      params.push(filter.targetId);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM signals ${where} ORDER BY signal_id ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapSignalRow);
  }

  drainPendingSignals(
    targetKind: SignalTargetKind,
    targetId: string,
    now = this.#now(),
  ): SignalRecord[] {
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const rows = db
        .prepare(
          `SELECT * FROM signals
           WHERE target_kind = ? AND target_id = ? AND status = 'pending'
           ORDER BY signal_id ASC`,
        )
        .all(targetKind, targetId) as Array<Record<string, unknown>>;
      if (rows.length === 0) return [];
      const nowIso = now.toISOString();
      const mark = db.prepare(
        "UPDATE signals SET status = 'consumed', consumed_at = ? WHERE signal_id = ? AND status = 'pending'",
      );
      for (const row of rows) {
        mark.run(nowIso, Number(row.signal_id));
      }
      return rows.map((row) => ({
        ...mapSignalRow(row),
        status: "consumed" as const,
        consumedAt: nowIso,
      }));
    });
  }

  requeueSignalsToPending(signalIds: readonly number[]): void {
    if (signalIds.length === 0) return;
    const db = this.#kernelDb.writable();
    this.#kernelDb.runInTransaction(() => {
      const stmt = db.prepare(
        "UPDATE signals SET status = 'pending', consumed_at = NULL WHERE signal_id = ? AND status = 'consumed'",
      );
      for (const id of signalIds) {
        stmt.run(id);
      }
    });
  }

  promoteStagedSignal(signalId: number): SignalRecord {
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const row = db
        .prepare("SELECT * FROM signals WHERE signal_id = ?")
        .get(signalId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new SessionStateError(
          `Unknown signal '${signalId}'`,
          "not_found",
        );
      }
      const existing = mapSignalRow(row);
      if (existing.status !== "staged") {
        throw new SessionStateError(
          `Signal '${signalId}' cannot be promoted from status '${existing.status}' (expected 'staged')`,
          "conflict",
        );
      }
      const res = db
        .prepare(
          "UPDATE signals SET status = 'pending', delivery_policy = 'notify' WHERE signal_id = ? AND status = 'staged'",
        )
        .run(signalId);
      if (Number(res.changes) !== 1) {
        throw new SessionStateError(
          `Signal '${signalId}' state changed concurrently during promotion`,
          "conflict",
        );
      }
      return {
        ...existing,
        status: "pending",
        deliveryPolicy: "notify",
      };
    });
  }

  addSubscriptions(
    subscriberKind: SubscriberKind,
    subscriberId: string,
    scopeKeys: readonly string[],
  ): void {
    if (scopeKeys.length === 0) return;
    const db = this.#kernelDb.writable();
    const nowIso = this.#now().toISOString();
    this.#kernelDb.runInTransaction(() => {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO subscriptions (subscriber_kind, subscriber_id, scope_key, created_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const key of scopeKeys) {
        const trimmed = key.trim();
        if (trimmed) {
          stmt.run(subscriberKind, subscriberId, trimmed, nowIso);
        }
      }
    });
  }

  removeSubscriptionsForSubscriber(
    subscriberKind: SubscriberKind,
    subscriberId: string,
  ): number {
    const db = this.#kernelDb.writable();
    const res = db
      .prepare(
        "DELETE FROM subscriptions WHERE subscriber_kind = ? AND subscriber_id = ?",
      )
      .run(subscriberKind, subscriberId);
    return Number(res.changes);
  }

  sweepOrphanedJobSubscriptions(): number {
    const db = this.#kernelDb.writable();
    const res = db
      .prepare(
        `DELETE FROM subscriptions
         WHERE subscriber_kind = 'job'
           AND NOT EXISTS (
             SELECT 1 FROM jobs
             WHERE jobs.job_id = subscriptions.subscriber_id
               AND jobs.status IN ('queued', 'running')
           )`,
      )
      .run();
    return Number(res.changes);
  }

  listSubscribersForScope(scopeKey: string): SubscriptionRecord[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const rows = db
      .prepare(
        "SELECT subscriber_kind, subscriber_id, scope_key, created_at FROM subscriptions WHERE scope_key = ? ORDER BY created_at ASC",
      )
      .all(scopeKey) as Array<{
      created_at: string;
      scope_key: string;
      subscriber_id: string;
      subscriber_kind: SubscriberKind;
    }>;
    return rows.map((r) => ({
      subscriberKind: r.subscriber_kind,
      subscriberId: r.subscriber_id,
      scopeKey: r.scope_key,
      createdAt: r.created_at,
    }));
  }
}
