import {
  escapeFtsPhrase,
  escapeLikeSubstring,
  omitUndefined,
  type BackendProvider,
  type SessionBinding,
  type ThreadSearchHit,
  type ThreadUsageRowDto,
  type TokenUsage,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  SessionStateError,
  toSessionBinding,
  type UsageLedgerEntry,
} from "../state-types.js";

export interface IndexCommittedTurnInput {
  readonly archived?: boolean;
  readonly assistantText: string;
  readonly binding: SessionBinding;
  readonly createdAt: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userText: string;
}

export interface RecordUsageInput {
  readonly createdAt?: string;
  readonly estimatedCostUsd: number;
  readonly model: string;
  readonly provider: BackendProvider;
  readonly stepEpoch?: number | null;
  readonly threadId: string;
  readonly turnId?: string;
  readonly usage: TokenUsage;
}

export class FtsUsageRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  indexCommittedTurn(input: IndexCommittedTurnInput): void {
    const db = this.#kernelDb.writable();
    if (!input.userText && !input.assistantText) return;
    this.#kernelDb.runInTransaction(() => {
      const existing = db
        .prepare("SELECT rowid FROM turns_fts_meta WHERE thread_id = ? AND turn_id = ?")
        .get(input.threadId, input.turnId) as { rowid: number } | undefined;
      if (existing) {
        db.prepare("DELETE FROM turns_fts WHERE rowid = ?").run(existing.rowid);
        db.prepare("DELETE FROM turns_fts_meta WHERE rowid = ?").run(existing.rowid);
      }
      const res = db
        .prepare(
          `INSERT INTO turns_fts_meta (
             thread_id, provider, api, model, turn_id,
             user_text, assistant_text, created_at, archived
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.threadId,
          input.binding.provider,
          input.binding.api,
          input.binding.model,
          input.turnId,
          input.userText,
          input.assistantText,
          input.createdAt,
          input.archived ? 1 : 0,
        );
      db.prepare("INSERT INTO turns_fts (rowid, user_text, assistant_text) VALUES (?, ?, ?)").run(
        Number(res.lastInsertRowid),
        input.userText,
        input.assistantText,
      );
    });
  }

  searchTurns(query: string, filter?: TurnSearchFilter): ThreadSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const db = this.#kernelDb.openReadable();
    if (!db) return [];

    const limit = Math.max(1, Math.min(filter?.limit ?? 20, 100));
    const includeArchived = filter?.includeArchived ?? false;
    const targetThreadId = filter?.threadId ?? null;

    type SearchRow = {
      api: string;
      archived: number;
      assistant_text: string;
      created_at: string;
      model: string;
      provider: string;
      thread_id: string;
      turn_id: string;
      user_text: string;
    };
    const mapRow = (r: SearchRow): ThreadSearchHit => ({
      threadId: r.thread_id,
      turnId: r.turn_id,
      userText: r.user_text,
      assistantText: r.assistant_text,
      binding: toSessionBinding(r.provider, r.api, r.model),
      archived: r.archived === 1,
      updatedAt: r.created_at,
    });

    if ([...trimmed].length < 3) {
      const needle = escapeLikeSubstring(trimmed);
      const rows = db
        .prepare(
          `SELECT thread_id, provider, api, model, turn_id, user_text, assistant_text, created_at, archived
           FROM turns_fts_meta
           WHERE (? = 1 OR archived = 0)
             AND (? IS NULL OR thread_id = ?)
             AND (user_text LIKE ? ESCAPE '\\' OR assistant_text LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(includeArchived ? 1 : 0, targetThreadId, targetThreadId, needle, needle, limit) as SearchRow[];
      return rows.map(mapRow);
    }

    const ftsRows = db
      .prepare(
        `SELECT m.thread_id, m.provider, m.api, m.model, m.turn_id,
                m.user_text, m.assistant_text, m.created_at, m.archived
         FROM turns_fts
         JOIN turns_fts_meta m ON m.rowid = turns_fts.rowid
         WHERE turns_fts MATCH ?
           AND (? = 1 OR m.archived = 0)
           AND (? IS NULL OR m.thread_id = ?)
         ORDER BY bm25(turns_fts), m.created_at DESC
         LIMIT ?`,
      )
      .all(escapeFtsPhrase(trimmed), includeArchived ? 1 : 0, targetThreadId, targetThreadId, limit) as SearchRow[];
    return ftsRows.map(mapRow);
  }

  /**
   * Idempotent billing insertion keyed by `(thread_id, turn_id, step_epoch)` when both
   * `turnId` and `stepEpoch` are present; returns `true` iff a new ledger row was inserted.
   */
  recordUsageIdempotent(input: RecordUsageInput): { readonly entry: UsageLedgerEntry | null; readonly inserted: boolean } {
    const hasTurn = input.turnId !== undefined && input.turnId.length > 0;
    const hasEpoch = input.stepEpoch !== undefined && input.stepEpoch !== null;
    if (
      hasTurn !== hasEpoch ||
      (hasEpoch && (!Number.isSafeInteger(input.stepEpoch) || input.stepEpoch! < 1))
    ) {
      throw new SessionStateError(
        "recordUsageIdempotent requires turnId and positive integer stepEpoch together (or both omitted for stateless AuxStep)",
        "invalid_input",
      );
    }
    const db = this.#kernelDb.writable();
    const createdAt = input.createdAt ?? this.#now().toISOString();
    const dayUtc = createdAt.slice(0, 10);
    const stepEpoch = input.stepEpoch ?? null;
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO usage_ledger (
           day_utc, thread_id, turn_id, step_epoch, provider, model,
           input_tokens, cached_input_tokens, reasoning_tokens,
           visible_output_tokens, tool_use_tokens, total_tokens,
           estimated_cost_usd, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        dayUtc,
        input.threadId,
        input.turnId ?? null,
        stepEpoch,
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
    if (Number(res.changes) !== 1) {
      return { inserted: false, entry: null };
    }
    return {
      inserted: true,
      entry: omitUndefined({
        ledgerId: Number(res.lastInsertRowid),
        dayUtc,
        threadId: input.threadId,
        turnId: input.turnId,
        stepEpoch: stepEpoch ?? undefined,
        provider: input.provider,
        model: input.model,
        usage: input.usage,
        estimatedCostUsd: input.estimatedCostUsd,
        createdAt,
      }),
    };
  }

  getDailySubagentCostUsd(dayUtc = this.#now().toISOString().slice(0, 10)): number {
    const db = this.#kernelDb.openReadable();
    if (!db) return 0;
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(u.estimated_cost_usd), 0) AS total_usd
         FROM usage_ledger u
         JOIN threads t ON t.thread_id = u.thread_id
         WHERE u.day_utc = ? AND t.parent_thread_id IS NOT NULL`,
      )
      .get(dayUtc) as { total_usd: number };
    return Number(row.total_usd);
  }

  summarizeUsageByThread(dayUtc?: string): ThreadUsageRowDto[] {
    const db = this.#kernelDb.openReadable();
    if (!db) return [];
    const baseSelect = `
      SELECT
        u.thread_id,
        t.parent_thread_id,
        u.provider,
        u.model,
        COUNT(*) AS call_count,
        SUM(u.input_tokens) AS input_tokens,
        SUM(u.cached_input_tokens) AS cached_input_tokens,
        SUM(u.reasoning_tokens) AS reasoning_tokens,
        SUM(u.visible_output_tokens) AS visible_output_tokens,
        SUM(u.tool_use_tokens) AS tool_use_tokens,
        SUM(u.total_tokens) AS total_tokens,
        SUM(u.estimated_cost_usd) AS estimated_cost_usd
      FROM usage_ledger u
      LEFT JOIN threads t ON t.thread_id = u.thread_id
    `;
    const rows = (
      dayUtc
        ? db.prepare(`${baseSelect} WHERE u.day_utc = ? GROUP BY u.thread_id, u.provider, u.model ORDER BY u.thread_id ASC`).all(dayUtc)
        : db.prepare(`${baseSelect} GROUP BY u.thread_id, u.provider, u.model ORDER BY u.thread_id ASC`).all()
    ) as Array<{
      cached_input_tokens: number;
      call_count: number;
      estimated_cost_usd: number;
      input_tokens: number;
      model: string;
      parent_thread_id: string | null;
      provider: BackendProvider;
      reasoning_tokens: number;
      thread_id: string;
      tool_use_tokens: number;
      total_tokens: number;
      visible_output_tokens: number;
    }>;

    return rows.map((r) => ({
      threadId: r.thread_id,
      parentThreadId: r.parent_thread_id ?? null,
      provider: r.provider,
      model: r.model,
      callCount: Number(r.call_count),
      estimatedCostUsd: Number(r.estimated_cost_usd),
      totals: {
        inputTokens: Number(r.input_tokens),
        cachedInputTokens: Number(r.cached_input_tokens),
        reasoningTokens: Number(r.reasoning_tokens),
        visibleOutputTokens: Number(r.visible_output_tokens),
        toolUseTokens: Number(r.tool_use_tokens),
        totalTokens: Number(r.total_tokens),
      },
    }));
  }
}
