import type { SessionBinding } from "@mas-chat/protocol";
import { SessionStateError } from "../state-types.js";
import { assertSafeId } from "../fs-atomic.js";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  toSessionBinding,
  type BotRecord,
  type BotSeatStatus,
  type EpochCarryoverTurn,
  type EpochRecord,
  type EpochRolloverReason,
  type EpochStatus,
} from "../state-types.js";

export interface UpsertBotInput {
  activeEpochId?: string;
  binding: SessionBinding;
  botId: string;
  createdAt?: string;
  displayName: string;
  maxToolRounds: number;
  status?: BotSeatStatus;
  updatedAt?: string;
  workerBinding?: SessionBinding;
}

export interface CreateEpochInput {
  binding: SessionBinding;
  botId: string;
  carryover?: readonly EpochCarryoverTurn[];
  closedAt?: string;
  createdAt?: string;
  epochId: string;
  foldedThroughTurnId?: string;
  frozenInstructions?: string;
  initialBoardRev: number;
  previousEpochId?: string;
  rolloverReason?: EpochRolloverReason;
  seenBoardRev?: number;
  seq?: number;
  setAsActive?: boolean;
  status?: EpochStatus;
  summary?: string;
  turnCount?: number;
  updatedAt?: string;
}

export interface UpdateEpochPatch {
  activeTurnId?: string | null;
  closedAt?: string | null;
  foldedThroughTurnId?: string | null;
  frozenInstructions?: string;
  rolloverReason?: EpochRolloverReason;
  seenBoardRev?: number;
  status?: EpochStatus;
  summary?: string | null;
  turnCount?: number;
  updatedAt?: string;
}

export interface ArchiveEpochPatch {
  archivedAt?: string;
  closedAt?: string;
  rolloverReason?: EpochRolloverReason;
  status?: Exclude<EpochStatus, "active">;
  summary?: string | null;
  updatedAt?: string;
}

function mapBotRow(row: Record<string, unknown>): BotRecord {
  const binding = toSessionBinding(
    row.provider as string,
    row.api as string,
    row.model as string,
  );
  const workerBinding =
    typeof row.worker_provider === "string" &&
    typeof row.worker_api === "string" &&
    typeof row.worker_model === "string"
      ? toSessionBinding(row.worker_provider, row.worker_api, row.worker_model)
      : undefined;
  return {
    botId: row.bot_id as string,
    displayName: row.display_name as string,
    binding,
    ...(workerBinding ? { workerBinding } : {}),
    maxToolRounds: Number(row.max_tool_rounds),
    ...(typeof row.active_epoch_id === "string"
      ? { activeEpochId: row.active_epoch_id }
      : {}),
    status: row.status as BotSeatStatus,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function mapEpochRow(row: Record<string, unknown>): EpochRecord {
  const carryover =
    typeof row.carryover_json === "string"
      ? (JSON.parse(row.carryover_json) as EpochCarryoverTurn[])
      : [];
  return {
    epochId: row.epoch_id as string,
    botId: row.bot_id as string,
    seq: Number(row.seq),
    binding: toSessionBinding(
      row.provider as string,
      row.api as string,
      row.model as string,
    ),
    status: row.status as EpochStatus,
    ...(typeof row.frozen_instructions === "string"
      ? { frozenInstructions: row.frozen_instructions }
      : {}),
    initialBoardRev: Number(row.initial_board_rev),
    seenBoardRev: Number(row.seen_board_rev),
    ...(typeof row.active_turn_id === "string"
      ? { activeTurnId: row.active_turn_id }
      : {}),
    turnCount: Number(row.turn_count),
    ...(typeof row.folded_through_turn_id === "string"
      ? { foldedThroughTurnId: row.folded_through_turn_id }
      : {}),
    ...(typeof row.rollover_reason === "string"
      ? { rolloverReason: row.rollover_reason as EpochRolloverReason }
      : {}),
    ...(typeof row.previous_epoch_id === "string"
      ? { previousEpochId: row.previous_epoch_id }
      : {}),
    carryover,
    ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    ...(typeof row.closed_at === "string" ? { closedAt: row.closed_at } : {}),
  };
}

export class BotsEpochsRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  upsertBot(input: UpsertBotInput): BotRecord {
    assertSafeId(input.botId);
    const db = this.#kernelDb.writable();
    const nowIso = input.updatedAt ?? this.#now().toISOString();
    const createdIso = input.createdAt ?? nowIso;
    db.prepare(
      `INSERT INTO bots (
         bot_id, display_name, provider, api, model,
         worker_provider, worker_api, worker_model,
         max_tool_rounds, active_epoch_id, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id) DO UPDATE SET
         display_name = excluded.display_name,
         provider = excluded.provider,
         api = excluded.api,
         model = excluded.model,
         worker_provider = excluded.worker_provider,
         worker_api = excluded.worker_api,
         worker_model = excluded.worker_model,
         max_tool_rounds = excluded.max_tool_rounds,
         active_epoch_id = COALESCE(excluded.active_epoch_id, bots.active_epoch_id),
         status = excluded.status,
         updated_at = excluded.updated_at`,
    ).run(
      input.botId,
      input.displayName,
      input.binding.provider,
      input.binding.api,
      input.binding.model,
      input.workerBinding?.provider ?? null,
      input.workerBinding?.api ?? null,
      input.workerBinding?.model ?? null,
      input.maxToolRounds,
      input.activeEpochId ?? null,
      input.status ?? "idle",
      createdIso,
      nowIso,
    );
    return this.getBot(input.botId)!;
  }

  updateBotState(
    botId: string,
    patch: {
      activeEpochId?: string | null;
      status?: BotSeatStatus;
      updatedAt?: string;
    },
  ): BotRecord {
    const db = this.#kernelDb.writable();
    const current = this.getBot(botId);
    if (!current) {
      throw new SessionStateError(`Unknown bot '${botId}'`, "not_found");
    }
    const nextActive =
      patch.activeEpochId === undefined
        ? (current.activeEpochId ?? null)
        : patch.activeEpochId;
    const nextStatus = patch.status ?? current.status;
    const nowIso = patch.updatedAt ?? this.#now().toISOString();
    db.prepare(
      "UPDATE bots SET active_epoch_id = ?, status = ?, updated_at = ? WHERE bot_id = ?",
    ).run(nextActive, nextStatus, nowIso, botId);
    return this.getBot(botId)!;
  }

  getBot(botId: string): BotRecord | undefined {
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM bots WHERE bot_id = ?")
      .get(botId) as Record<string, unknown> | undefined;
    return row ? mapBotRow(row) : undefined;
  }

  listBots(): BotRecord[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const rows = db
      .prepare("SELECT * FROM bots ORDER BY created_at ASC, bot_id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapBotRow);
  }

  createEpoch(input: CreateEpochInput): EpochRecord {
    assertSafeId(input.epochId);
    const db = this.#kernelDb.writable();
    const nowIso = input.createdAt ?? this.#now().toISOString();
    const updatedIso = input.updatedAt ?? nowIso;

    return this.#kernelDb.runInTransaction(() => {
      const seq =
        input.seq ??
        Number(
          (
            db
              .prepare(
                "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM epochs WHERE bot_id = ?",
              )
              .get(input.botId) as { next_seq: number }
          ).next_seq,
        );
      const status = input.status ?? "active";
      const seenBoardRev = input.seenBoardRev ?? input.initialBoardRev;
      const turnCount = input.turnCount ?? 0;
      const carryover = input.carryover ? [...input.carryover] : [];
      db.prepare(
        `INSERT INTO epochs (
           epoch_id, bot_id, seq, provider, api, model, status,
           frozen_instructions, initial_board_rev, seen_board_rev,
           active_turn_id, turn_count, folded_through_turn_id,
           rollover_reason, previous_epoch_id, carryover_json, summary,
           created_at, updated_at, closed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.epochId,
        input.botId,
        seq,
        input.binding.provider,
        input.binding.api,
        input.binding.model,
        status,
        input.frozenInstructions ?? null,
        input.initialBoardRev,
        seenBoardRev,
        turnCount,
        input.foldedThroughTurnId ?? null,
        input.rolloverReason ?? null,
        input.previousEpochId ?? null,
        carryover.length > 0 ? JSON.stringify(carryover) : null,
        input.summary ?? null,
        nowIso,
        updatedIso,
        input.closedAt ?? null,
      );

      if (input.setAsActive !== false && status === "active") {
        db.prepare(
          "UPDATE bots SET active_epoch_id = ?, updated_at = ? WHERE bot_id = ?",
        ).run(input.epochId, updatedIso, input.botId);
      }

      return this.getEpoch(input.epochId)!;
    });
  }

  updateEpoch(epochId: string, patch: UpdateEpochPatch): EpochRecord {
    const db = this.#kernelDb.writable();
    const cur = this.getEpoch(epochId);
    if (!cur) {
      throw new SessionStateError(`Unknown epoch '${epochId}'`, "not_found");
    }
    if (
      patch.frozenInstructions !== undefined &&
      cur.frozenInstructions !== undefined &&
      cur.frozenInstructions !== patch.frozenInstructions
    ) {
      throw new SessionStateError(
        `Epoch '${epochId}' top-level instructions are frozen and cannot be mutated mid-epoch`,
        "conflict",
      );
    }
    if (patch.status === "active" && cur.status !== "active") {
      throw new SessionStateError(
        `Closed epoch '${epochId}' (status='${cur.status}') cannot regress to 'active'`,
        "conflict",
      );
    }

    const nowIso = patch.updatedAt ?? this.#now().toISOString();
    db.prepare(
      `UPDATE epochs SET
         status = ?, frozen_instructions = ?, seen_board_rev = ?,
         active_turn_id = ?, turn_count = ?, folded_through_turn_id = ?,
         rollover_reason = ?, summary = ?, updated_at = ?, closed_at = ?
       WHERE epoch_id = ?`,
    ).run(
      patch.status ?? cur.status,
      (patch.frozenInstructions ?? cur.frozenInstructions) ?? null,
      patch.seenBoardRev ?? cur.seenBoardRev,
      patch.activeTurnId === undefined
        ? (cur.activeTurnId ?? null)
        : patch.activeTurnId,
      patch.turnCount ?? cur.turnCount,
      patch.foldedThroughTurnId === undefined
        ? (cur.foldedThroughTurnId ?? null)
        : patch.foldedThroughTurnId,
      (patch.rolloverReason ?? cur.rolloverReason) ?? null,
      patch.summary === undefined ? (cur.summary ?? null) : patch.summary,
      nowIso,
      patch.closedAt === undefined ? (cur.closedAt ?? null) : patch.closedAt,
      epochId,
    );

    return this.getEpoch(epochId)!;
  }

  archiveActiveEpoch(epochId: string, patch?: ArchiveEpochPatch): EpochRecord {
    const db = this.#kernelDb.writable();
    return this.#kernelDb.runInTransaction(() => {
      const cur = this.getEpoch(epochId);
      if (!cur) {
        throw new SessionStateError(`Unknown epoch '${epochId}'`, "not_found");
      }
      if (cur.status !== "active") {
        throw new SessionStateError(
          `Epoch '${epochId}' is already '${cur.status}' and cannot be archived again`,
          "conflict",
        );
      }
      const targetStatus = patch?.status ?? "archived";
      const closedAt =
        patch?.archivedAt ?? patch?.closedAt ?? this.#now().toISOString();
      const updatedAt = patch?.updatedAt ?? closedAt;
      const nextSummary =
        patch?.summary === undefined ? (cur.summary ?? null) : patch.summary;
      const nextReason = patch?.rolloverReason ?? cur.rolloverReason ?? null;

      const res = db
        .prepare(
          `UPDATE epochs SET
             status = ?, active_turn_id = NULL, rollover_reason = ?,
             summary = ?, closed_at = ?, updated_at = ?
           WHERE epoch_id = ? AND status = 'active'`,
        )
        .run(targetStatus, nextReason, nextSummary, closedAt, updatedAt, epochId);
      if (Number(res.changes) !== 1) {
        throw new SessionStateError(
          `Epoch '${epochId}' state changed concurrently during archive`,
          "conflict",
        );
      }
      if (targetStatus === "archived") {
        db.prepare(
          "UPDATE turns_fts_meta SET archived = 1 WHERE owner_kind = 'epoch' AND owner_id = ?",
        ).run(epochId);
      }
      return this.getEpoch(epochId)!;
    });
  }

  sealActiveEpoch(
    epochId: string,
    patch?: Omit<ArchiveEpochPatch, "archivedAt">,
  ): EpochRecord {
    return this.archiveActiveEpoch(epochId, {
      ...patch,
      status: patch?.status ?? "rolled_over",
    });
  }

  getEpoch(epochId: string): EpochRecord | undefined {
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM epochs WHERE epoch_id = ?")
      .get(epochId) as Record<string, unknown> | undefined;
    return row ? mapEpochRow(row) : undefined;
  }

  listEpochs(botId?: string): EpochRecord[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const rows = (
      botId
        ? db
            .prepare("SELECT * FROM epochs WHERE bot_id = ? ORDER BY seq ASC")
            .all(botId)
        : db.prepare("SELECT * FROM epochs ORDER BY created_at ASC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map(mapEpochRow);
  }
}
