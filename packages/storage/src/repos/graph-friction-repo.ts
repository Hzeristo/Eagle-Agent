import type { EntityRef, JsonObject } from "@mas-chat/protocol";
import { SessionStateError } from "../errors.js";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  storageBoundaryDecoders,
  type EntityEdgeRelation,
  type FrictionEventKind,
  type FrictionEventRecord,
} from "../state-types.js";

export class GraphFrictionRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  recordEntityEdges(
    edges: ReadonlyArray<{
      fromRef: EntityRef;
      relation: EntityEdgeRelation;
      toRef: EntityRef;
    }>,
    now = this.#now(),
  ): void {
    if (edges.length === 0) return;
    const db = this.#kernelDb.writable();
    const nowIso = now.toISOString();
    this.#kernelDb.runInTransaction(() => {
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO entity_edges (from_ref, relation, to_ref, created_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const edge of edges) {
        if (edge.fromRef !== edge.toRef) {
          stmt.run(edge.fromRef, edge.relation, edge.toRef, nowIso);
        }
      }
    });
  }

  getOneHopRelatedRefs(ref: EntityRef, limit = 16): EntityRef[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const safeLimit = storageBoundaryDecoders.reqSafeInt(limit, "limit", {
      min: 1,
      max: 256,
    });
    const outgoing = db
      .prepare(
        "SELECT to_ref AS neighbor FROM entity_edges WHERE from_ref = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(ref, safeLimit) as Array<{ neighbor: string }>;
    const incoming = db
      .prepare(
        "SELECT from_ref AS neighbor FROM entity_edges WHERE to_ref = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(ref, safeLimit) as Array<{ neighbor: string }>;

    const unique = new Set<EntityRef>();
    for (const row of [...outgoing, ...incoming]) {
      unique.add(row.neighbor as EntityRef);
      if (unique.size >= safeLimit) break;
    }
    return [...unique];
  }

  recordFrictionEvent(input: {
    actorId?: string;
    createdAt?: string;
    detail: JsonObject;
    kind: FrictionEventKind;
    targetRef?: EntityRef;
  }): FrictionEventRecord {
    const db = this.#kernelDb.writable();
    const nowIso = input.createdAt ?? this.#now().toISOString();
    const res = db
      .prepare(
        `INSERT INTO friction_events (kind, actor_id, target_ref, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.kind,
        input.actorId ?? null,
        input.targetRef ?? null,
        JSON.stringify(input.detail),
        nowIso,
      );
    return {
      eventId: Number(res.lastInsertRowid),
      kind: input.kind,
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.targetRef ? { targetRef: input.targetRef } : {}),
      detail: input.detail,
      createdAt: nowIso,
    };
  }

  countUnconsumedFrictionEvents(): number {
    const db = this.#kernelDb.openReadable();
    if (!db) return 0;
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM friction_events
         WHERE consumed_by_dream_id IS NULL`,
      )
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listUnconsumedFrictionEvents(limit = 200): FrictionEventRecord[] {
    const safeLimit = storageBoundaryDecoders.reqSafeInt(limit, "limit", {
      min: 1,
      max: 1_000,
    });
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const rows = db
      .prepare(
        `SELECT * FROM friction_events
         WHERE consumed_by_dream_id IS NULL
         ORDER BY event_id ASC
         LIMIT ?`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      eventId: Number(row.event_id),
      kind: row.kind as FrictionEventKind,
      ...(typeof row.actor_id === "string" ? { actorId: row.actor_id } : {}),
      ...(typeof row.target_ref === "string"
        ? { targetRef: row.target_ref as EntityRef }
        : {}),
      detail: JSON.parse(row.detail_json as string) as JsonObject,
      createdAt: row.created_at as string,
    }));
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
    let rawDreamId: unknown;
    let rawEventIds: unknown;
    if (typeof first === "string") {
      rawDreamId = first;
      rawEventIds = second;
    } else if (Array.isArray(first)) {
      rawDreamId = second;
      rawEventIds = first;
    } else {
      throw new SessionStateError(
        "markFrictionEventsConsumed requires (dreamId, eventIds)",
        "invalid_input",
      );
    }

    const dreamId = storageBoundaryDecoders.reqNonEmptyString(
      rawDreamId,
      "dreamId",
    );
    if (!Array.isArray(rawEventIds)) {
      throw new SessionStateError(
        "eventIds must be an array of positive integer event IDs",
        "invalid_input",
      );
    }
    const validatedIds: number[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < rawEventIds.length; i += 1) {
      const id = storageBoundaryDecoders.reqSafeInt(
        rawEventIds[i],
        `eventIds[${i}]`,
        { min: 1 },
      );
      if (!seen.has(id)) {
        seen.add(id);
        validatedIds.push(id);
      }
    }

    if (validatedIds.length === 0) return 0;
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const stmt = db.prepare(
        `UPDATE friction_events
         SET consumed_by_dream_id = ?
         WHERE event_id = ? AND consumed_by_dream_id IS NULL`,
      );
      let consumedCount = 0;
      for (const id of validatedIds) {
        consumedCount += Number(stmt.run(dreamId, id).changes);
      }
      return consumedCount;
    });
  }

  getRecallHitCounts(): ReadonlyMap<EntityRef, number> {
    const db = this.#kernelDb.openReadable();
    if (!db) return new Map();
    const rows = db
      .prepare(
        `SELECT target_ref, COUNT(*) AS hit_count
         FROM friction_events
         WHERE kind = 'recall_hit' AND target_ref IS NOT NULL
         GROUP BY target_ref`,
      )
      .all() as Array<{ hit_count: number; target_ref: string }>;
    return new Map(
      rows.map((r) => [r.target_ref as EntityRef, Number(r.hit_count)]),
    );
  }
}
