import {
  escapeFtsPhrase,
  escapeLikeSubstring,
  type BackendProvider,
  type SessionBinding,
  type SessionSearchHit,
  type TokenUsage,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  storageBoundaryDecoders,
  toSessionBinding,
  type UsageLedgerEntry,
  type UsageLedgerRole,
  type UsageRoleRollup,
} from "../state-types.js";

export interface IndexCommittedTurnInput {
  archived?: boolean;
  assistantText: string;
  binding: SessionBinding;
  botId?: string;
  createdAt: string;
  ownerId: string;
  ownerKind: "epoch" | "job";
  turnId: string;
  userText: string;
}

export interface RecordUsageInput {
  createdAt?: string;
  estimatedCostUsd: number;
  model: string;
  ownerId: string;
  provider: BackendProvider;
  role: UsageLedgerRole;
  turnId?: string;
  usage: TokenUsage;
}

export class FtsUsageRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  recordEpochTurn(
    botId: string,
    turnId: string,
    epochId: string,
    createdAt = this.#now().toISOString(),
  ): void {
    const db = this.#kernelDb.writable();
    db.prepare(
      `INSERT INTO epoch_turns (bot_id, turn_id, epoch_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bot_id, turn_id) DO UPDATE SET
         epoch_id = excluded.epoch_id,
         created_at = excluded.created_at`,
    ).run(botId, turnId, epochId, createdAt);
  }

  findEpochIdForTurn(botId: string, turnId: string): string | undefined {
    const cleanBotId = storageBoundaryDecoders.reqNonEmptyString(
      botId,
      "botId",
    );
    const cleanTurnId = storageBoundaryDecoders.reqNonEmptyString(
      turnId,
      "turnId",
    );
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;

    const direct = db
      .prepare(
        "SELECT epoch_id FROM epoch_turns WHERE bot_id = ? AND turn_id = ?",
      )
      .get(cleanBotId, cleanTurnId) as { epoch_id: string } | undefined;
    if (direct) return direct.epoch_id;

    const ftsFallback = db
      .prepare(
        `SELECT owner_id FROM turns_fts_meta
         WHERE owner_kind = 'epoch' AND bot_id = ? AND turn_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(cleanBotId, cleanTurnId) as { owner_id: string } | undefined;
    return ftsFallback?.owner_id;
  }

  indexCommittedTurn(input: IndexCommittedTurnInput): void {
    const db = this.#kernelDb.writable();
    this.#kernelDb.runInTransaction(() => {
      if (input.ownerKind === "epoch" && input.botId) {
        this.recordEpochTurn(
          input.botId,
          input.turnId,
          input.ownerId,
          input.createdAt,
        );
      }
      if (!input.userText && !input.assistantText) return;

      const existing = db
        .prepare(
          "SELECT rowid FROM turns_fts_meta WHERE owner_kind = ? AND owner_id = ? AND turn_id = ?",
        )
        .get(input.ownerKind, input.ownerId, input.turnId) as
        | { rowid: number }
        | undefined;
      if (existing) {
        db.prepare("DELETE FROM turns_fts WHERE rowid = ?").run(existing.rowid);
        db.prepare("DELETE FROM turns_fts_meta WHERE rowid = ?").run(
          existing.rowid,
        );
      }

      const res = db
        .prepare(
          `INSERT INTO turns_fts_meta (
             owner_kind, owner_id, bot_id, provider, api, model,
             turn_id, user_text, assistant_text, created_at, archived
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.ownerKind,
          input.ownerId,
          input.botId ?? null,
          input.binding.provider,
          input.binding.api,
          input.binding.model,
          input.turnId,
          input.userText,
          input.assistantText,
          input.createdAt,
          input.archived ? 1 : 0,
        );
      db.prepare(
        "INSERT INTO turns_fts (rowid, user_text, assistant_text) VALUES (?, ?, ?)",
      ).run(Number(res.lastInsertRowid), input.userText, input.assistantText);
    });
  }

  searchTurns(query: string, filter?: TurnSearchFilter): SessionSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const db = this.#kernelDb.openReadable();
    if (!db) return [];

    const limit = Math.max(1, Math.min(filter?.limit ?? 20, 100));
    const includeArchived = filter?.includeArchived ?? false;
    const targetOwnerId = filter?.sessionId;

    type SearchRow = {
      api: string;
      archived: number;
      assistant_text: string;
      bot_id: string | null;
      created_at: string;
      model: string;
      owner_id: string;
      provider: string;
      turn_id: string;
      user_text: string;
    };

    if ([...trimmed].length < 3) {
      const needle = escapeLikeSubstring(trimmed);
      const rows = db
        .prepare(
          `SELECT owner_id, bot_id, provider, api, model, turn_id, user_text, assistant_text, created_at, archived
           FROM turns_fts_meta
           WHERE (? = 1 OR archived = 0)
             AND (? IS NULL OR owner_id = ? OR bot_id = ?)
             AND (user_text LIKE ? ESCAPE '\\' OR assistant_text LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(
          includeArchived ? 1 : 0,
          targetOwnerId ?? null,
          targetOwnerId ?? null,
          targetOwnerId ?? null,
          needle,
          needle,
          limit,
        ) as SearchRow[];

      return rows.map((r) => ({
        sessionId: r.bot_id ?? r.owner_id,
        turnId: r.turn_id,
        userText: r.user_text,
        assistantText: r.assistant_text,
        binding: toSessionBinding(r.provider, r.api, r.model),
        archived: r.archived === 1,
        updatedAt: r.created_at,
      }));
    }

    const ftsRows = db
      .prepare(
        `SELECT
           m.owner_id, m.bot_id, m.provider, m.api, m.model,
           m.turn_id, m.user_text, m.assistant_text, m.created_at, m.archived
         FROM turns_fts
         JOIN turns_fts_meta m ON m.rowid = turns_fts.rowid
         WHERE turns_fts MATCH ?
           AND (? = 1 OR m.archived = 0)
           AND (? IS NULL OR m.owner_id = ? OR m.bot_id = ?)
         ORDER BY bm25(turns_fts), m.created_at DESC
         LIMIT ?`,
      )
      .all(
        escapeFtsPhrase(trimmed),
        includeArchived ? 1 : 0,
        targetOwnerId ?? null,
        targetOwnerId ?? null,
        targetOwnerId ?? null,
        limit,
      ) as SearchRow[];

    return ftsRows.map((r) => ({
      sessionId: r.bot_id ?? r.owner_id,
      turnId: r.turn_id,
      userText: r.user_text,
      assistantText: r.assistant_text,
      binding: toSessionBinding(r.provider, r.api, r.model),
      archived: r.archived === 1,
      updatedAt: r.created_at,
    }));
  }

  recordUsage(input: RecordUsageInput): UsageLedgerEntry {
    const db = this.#kernelDb.writable();
    const createdAt = input.createdAt ?? this.#now().toISOString();
    const dayUtc = createdAt.slice(0, 10);
    const res = db
      .prepare(
        `INSERT INTO usage_ledger (
           day_utc, role, owner_id, turn_id, provider, model,
           input_tokens, cached_input_tokens, reasoning_tokens,
           visible_output_tokens, tool_use_tokens, total_tokens,
           estimated_cost_usd, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        dayUtc,
        input.role,
        input.ownerId,
        input.turnId ?? null,
        input.provider,
        input.model,
        input.usage.inputTokens,
        input.usage.cachedInputTokens,
        input.usage.reasoningTokens,
        input.usage.visibleOutputTokens,
        input.usage.toolUseTokens,
        input.usage.totalTokens,
        input.estimatedCostUsd,
        createdAt,
      );
    return {
      ledgerId: Number(res.lastInsertRowid),
      dayUtc,
      role: input.role,
      ownerId: input.ownerId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      provider: input.provider,
      model: input.model,
      usage: input.usage,
      estimatedCostUsd: input.estimatedCostUsd,
      createdAt,
    };
  }

  getDailyBackgroundCostUsd(
    dayUtc = this.#now().toISOString().slice(0, 10),
  ): number {
    const db = this.#kernelDb.openReadable();
    if (!db) return 0;
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total_usd
         FROM usage_ledger
         WHERE day_utc = ? AND role IN ('worker', 'handover')`,
      )
      .get(dayUtc) as { total_usd: number };
    return Number(row.total_usd);
  }

  summarizeUsageByRole(dayUtc?: string): UsageRoleRollup[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const baseSelect = `
      SELECT
        role,
        COUNT(*) AS call_count,
        SUM(input_tokens) AS input_tokens,
        SUM(cached_input_tokens) AS cached_input_tokens,
        SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(visible_output_tokens) AS visible_output_tokens,
        SUM(tool_use_tokens) AS tool_use_tokens,
        SUM(total_tokens) AS total_tokens,
        SUM(estimated_cost_usd) AS estimated_cost_usd
      FROM usage_ledger
    `;
    const rows = (
      dayUtc
        ? db
            .prepare(`${baseSelect} WHERE day_utc = ? GROUP BY role ORDER BY role ASC`)
            .all(dayUtc)
        : db.prepare(`${baseSelect} GROUP BY role ORDER BY role ASC`).all()
    ) as Array<{
      cached_input_tokens: number;
      call_count: number;
      estimated_cost_usd: number;
      input_tokens: number;
      reasoning_tokens: number;
      role: UsageLedgerRole;
      tool_use_tokens: number;
      total_tokens: number;
      visible_output_tokens: number;
    }>;

    return rows.map((r) => ({
      role: r.role,
      callCount: Number(r.call_count),
      inputTokens: Number(r.input_tokens),
      cachedInputTokens: Number(r.cached_input_tokens),
      reasoningTokens: Number(r.reasoning_tokens),
      visibleOutputTokens: Number(r.visible_output_tokens),
      toolUseTokens: Number(r.tool_use_tokens),
      totalTokens: Number(r.total_tokens),
      estimatedCostUsd: Number(r.estimated_cost_usd),
    }));
  }
}
