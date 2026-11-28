import { DatabaseSync } from "node:sqlite";
import {
  escapeFtsPhrase,
  escapeLikeSubstring,
  type SessionQueryFilter,
  type SessionSearchHit,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import {
  dbRowToSessionEntry,
  ensureSessionIndexSchema,
  insertSessionTurnFts,
  toV3Binding,
  upsertSessionRow,
  type RawSearchDbRow,
  type RawSessionDbRow,
} from "./index-db-schema.js";
import type { IndexedTurnText, SessionIndexEntry } from "./metadata.js";

/** Disposable, rebuildable SQLite WAL metadata & FTS5 trigram index (Schema v3). */
export class SessionIndexDb {
  readonly #dbPath: string;
  #db: DatabaseSync | undefined;

  constructor(dbPath: string) {
    this.#dbPath = dbPath;
  }

  get isOpen(): boolean {
    return this.#db !== undefined;
  }

  close(): void {
    if (!this.#db) return;
    try {
      this.#db.close();
    } finally {
      this.#db = undefined;
    }
  }

  #open(): DatabaseSync {
    if (this.#db) return this.#db;
    const db = new DatabaseSync(this.#dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    ensureSessionIndexSchema(db);
    this.#db = db;
    return db;
  }

  getSession(sessionId: string): SessionIndexEntry | undefined {
    const row = this.#open()
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as RawSessionDbRow | undefined;
    return row ? dbRowToSessionEntry(row) : undefined;
  }

  queryEntries(filter: SessionQueryFilter = {}): SessionIndexEntry[] {
    const clauses: string[] = [];
    const params: Array<number | string> = [];

    if (filter.includeArchived === false) {
      clauses.push("archived = 0");
    }
    if (filter.provider !== undefined) {
      clauses.push("provider = ?");
      params.push(filter.provider);
    }
    if (filter.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.updatedAfter !== undefined) {
      clauses.push("updated_at > ?");
      params.push(filter.updatedAfter);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql =
      filter.limit !== undefined && filter.limit > 0 ? "LIMIT ?" : "";
    if (limitSql) {
      params.push(Math.min(filter.limit!, 1_000));
    }

    const rows = this.#open()
      .prepare(
        `SELECT * FROM sessions ${whereSql} ORDER BY updated_at DESC, session_id ASC ${limitSql}`,
      )
      .all(...params) as unknown as RawSessionDbRow[];
    return rows.map(dbRowToSessionEntry);
  }

  upsertSession(entry: SessionIndexEntry, newTurn?: IndexedTurnText): void {
    const db = this.#open();
    db.exec("BEGIN IMMEDIATE");
    try {
      upsertSessionRow(db, entry);
      if (newTurn) {
        insertSessionTurnFts(db, newTurn);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  replaceSession(
    entry: SessionIndexEntry,
    turns: readonly IndexedTurnText[],
  ): void {
    const db = this.#open();
    db.exec("BEGIN IMMEDIATE");
    try {
      const sid = entry.metadata.sessionId;
      db.prepare("DELETE FROM turns_indexed WHERE session_id = ?").run(sid);
      db.prepare("DELETE FROM turns_fts WHERE session_id = ?").run(sid);
      upsertSessionRow(db, entry);
      for (const turn of turns) {
        insertSessionTurnFts(db, turn);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  deleteSessions(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    const db = this.#open();
    db.exec("BEGIN IMMEDIATE");
    try {
      const delSession = db.prepare(
        "DELETE FROM sessions WHERE session_id = ?",
      );
      const delIndexed = db.prepare(
        "DELETE FROM turns_indexed WHERE session_id = ?",
      );
      const delFts = db.prepare("DELETE FROM turns_fts WHERE session_id = ?");
      for (const id of sessionIds) {
        delSession.run(id);
        delIndexed.run(id);
        delFts.run(id);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  rebuildAll(
    entries: ReadonlyArray<{
      entry: SessionIndexEntry;
      turns: readonly IndexedTurnText[];
    }>,
  ): void {
    const db = this.#open();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        DELETE FROM turns_fts;
        DELETE FROM turns_indexed;
        DELETE FROM sessions;
      `);
      for (const item of entries) {
        upsertSessionRow(db, item.entry);
        for (const turn of item.turns) {
          insertSessionTurnFts(db, turn);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  searchTurns(
    query: string,
    options: TurnSearchFilter = {},
  ): SessionSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));

    const extraClauses: string[] = [];
    const filterParams: Array<number | string> = [];
    if (!options.includeArchived) {
      extraClauses.push("s.archived = 0");
    }
    if (options.sessionId !== undefined) {
      extraClauses.push("f.session_id = ?");
      filterParams.push(options.sessionId);
    }
    const extraWhere =
      extraClauses.length > 0 ? `AND ${extraClauses.join(" AND ")}` : "";

    const db = this.#open();
    const charCount = [...trimmed].length;
    const selectCols = `
      f.session_id, f.turn_id, f.user_text, f.assistant_text,
      s.archived, s.provider, s.api, s.model, s.title, s.updated_at
    `;

    const rows: RawSearchDbRow[] =
      charCount >= 3
        ? (db
            .prepare(
              `SELECT ${selectCols}
               FROM turns_fts f
               JOIN sessions s ON s.session_id = f.session_id
               WHERE turns_fts MATCH ? ${extraWhere}
               ORDER BY s.updated_at DESC
               LIMIT ?`,
            )
            .all(
              escapeFtsPhrase(trimmed),
              ...filterParams,
              limit,
            ) as unknown as RawSearchDbRow[])
        : (db
            .prepare(
              `SELECT ${selectCols}
               FROM turns_fts f
               JOIN sessions s ON s.session_id = f.session_id
               WHERE (f.user_text LIKE ? ESCAPE '\\' OR f.assistant_text LIKE ? ESCAPE '\\')
                 ${extraWhere}
               ORDER BY s.updated_at DESC
               LIMIT ?`,
            )
            .all(
              escapeLikeSubstring(trimmed),
              escapeLikeSubstring(trimmed),
              ...filterParams,
              limit,
            ) as unknown as RawSearchDbRow[]);

    return rows.map((row) => ({
      sessionId: row.session_id,
      turnId: row.turn_id,
      userText: row.user_text,
      assistantText: row.assistant_text,
      archived: row.archived === 1,
      binding: toV3Binding(row.provider, row.api, row.model),
      ...(row.title === null ? {} : { title: row.title }),
      updatedAt: row.updated_at,
    }));
  }
}
