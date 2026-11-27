import { DatabaseSync } from "node:sqlite";
import {
  JOURNAL_SCHEMA_VERSION,
  type RunStatus,
  type SessionBinding,
  type SessionForkMetadata,
  type SessionQueryFilter,
  type SessionSearchHit,
  type SessionTitleSource,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import type { IndexedTurnText, SessionIndexEntry } from "./metadata.js";

interface RawSessionDbRow {
  active_turn_id: string | null;
  api: string;
  archived: number;
  created_at: string;
  fork_json: string | null;
  has_inflight: number;
  interaction_index: number | null;
  journal_mtime_ms: number;
  journal_size: number;
  last_event_index: number;
  last_sequence_number: number;
  model: string;
  preview: string | null;
  provider: string;
  provider_event_id: string | null;
  response_id: string | null;
  session_id: string;
  status: string;
  title: string | null;
  title_source: string | null;
  updated_at: string;
}

interface RawSearchDbRow {
  api: string;
  archived: number;
  assistant_text: string;
  model: string;
  provider: string;
  session_id: string;
  title: string | null;
  turn_id: string;
  updated_at: string;
  user_text: string;
}

const INDEX_VERSION = `${JOURNAL_SCHEMA_VERSION}.1`;

function toBinding(
  provider: string,
  _api: string,
  model: string,
): SessionBinding {
  return provider === "openai"
    ? { provider: "openai", api: "responses", model }
    : { provider: "gemini", api: "interactions", model };
}

function dbRowToEntry(row: RawSessionDbRow): SessionIndexEntry {
  const fork =
    row.fork_json === null
      ? undefined
      : (JSON.parse(row.fork_json) as SessionForkMetadata);
  return {
    archived: row.archived === 1,
    hasInflight: row.has_inflight === 1,
    journalMtimeMs: row.journal_mtime_ms,
    journalSize: row.journal_size,
    ...(row.preview === null ? {} : { preview: row.preview }),
    metadata: {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId: row.session_id,
      binding: toBinding(row.provider, row.api, row.model),
      status: row.status as RunStatus,
      ...(row.active_turn_id === null
        ? {}
        : { activeTurnId: row.active_turn_id }),
      ...(row.interaction_index === null
        ? {}
        : { interactionIndex: row.interaction_index }),
      lastEventIndex: row.last_event_index,
      lastSequenceNumber: row.last_sequence_number,
      ...(row.provider_event_id === null
        ? {}
        : { providerEventId: row.provider_event_id }),
      ...(row.response_id === null ? {} : { responseId: row.response_id }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.title === null ? {} : { title: row.title }),
      ...(row.title_source === null
        ? {}
        : { titleSource: row.title_source as SessionTitleSource }),
      ...(fork === undefined ? {} : { fork }),
    },
  };
}

function escapeFtsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

function escapeLikeSubstring(query: string): string {
  return `%${query.replace(/[\\%_]/g, "\\$&")}%`;
}

/** Disposable, rebuildable SQLite WAL metadata & FTS5 trigram index. */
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
    this.#ensureSchema(db);
    this.#db = db;
    return db;
  }

  #ensureSchema(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const versionRow = db
      .prepare("SELECT value FROM meta WHERE key = 'index_version'")
      .get() as { value?: string } | undefined;
    if (versionRow?.value !== INDEX_VERSION) {
      db.exec(`
        DROP TABLE IF EXISTS turns_fts;
        DROP TABLE IF EXISTS turns_indexed;
        DROP TABLE IF EXISTS sessions;
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        archived INTEGER NOT NULL DEFAULT 0,
        provider TEXT NOT NULL,
        api TEXT NOT NULL,
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        active_turn_id TEXT,
        interaction_index INTEGER,
        last_event_index INTEGER NOT NULL DEFAULT -1,
        last_sequence_number INTEGER NOT NULL DEFAULT -1,
        provider_event_id TEXT,
        response_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        title TEXT,
        title_source TEXT,
        preview TEXT,
        fork_json TEXT,
        journal_mtime_ms INTEGER NOT NULL DEFAULT 0,
        journal_size INTEGER NOT NULL DEFAULT 0,
        has_inflight INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_updated
        ON sessions(archived, updated_at DESC);
      CREATE TABLE IF NOT EXISTS turns_indexed (
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        PRIMARY KEY (session_id, turn_id)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        session_id UNINDEXED,
        turn_id UNINDEXED,
        user_text,
        assistant_text,
        tokenize = 'trigram'
      );
      INSERT INTO meta(key, value) VALUES ('index_version', '${INDEX_VERSION}')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    `);
  }

  getSession(sessionId: string): SessionIndexEntry | undefined {
    const row = this.#open()
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as RawSessionDbRow | undefined;
    return row ? dbRowToEntry(row) : undefined;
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
    return rows.map(dbRowToEntry);
  }

  upsertSession(entry: SessionIndexEntry, newTurn?: IndexedTurnText): void {
    const db = this.#open();
    db.exec("BEGIN IMMEDIATE");
    try {
      this.#upsertSessionStmt(db, entry);
      if (newTurn) {
        this.#insertTurnFts(db, newTurn);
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
      this.#upsertSessionStmt(db, entry);
      for (const turn of turns) {
        this.#insertTurnFts(db, turn);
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
        this.#upsertSessionStmt(db, item.entry);
        for (const turn of item.turns) {
          this.#insertTurnFts(db, turn);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  searchTurns(query: string, options: TurnSearchFilter = {}): SessionSearchHit[] {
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
    let rows: RawSearchDbRow[];

    if (charCount >= 3) {
      rows = db
        .prepare(
          `
          SELECT
            f.session_id,
            f.turn_id,
            f.user_text,
            f.assistant_text,
            s.archived,
            s.provider,
            s.api,
            s.model,
            s.title,
            s.updated_at
          FROM turns_fts f
          JOIN sessions s ON s.session_id = f.session_id
          WHERE turns_fts MATCH ? ${extraWhere}
          ORDER BY s.updated_at DESC
          LIMIT ?
        `,
        )
        .all(
          escapeFtsPhrase(trimmed),
          ...filterParams,
          limit,
        ) as unknown as RawSearchDbRow[];
    } else {
      const pattern = escapeLikeSubstring(trimmed);
      rows = db
        .prepare(
          `
          SELECT
            f.session_id,
            f.turn_id,
            f.user_text,
            f.assistant_text,
            s.archived,
            s.provider,
            s.api,
            s.model,
            s.title,
            s.updated_at
          FROM turns_fts f
          JOIN sessions s ON s.session_id = f.session_id
          WHERE (f.user_text LIKE ? ESCAPE '\\' OR f.assistant_text LIKE ? ESCAPE '\\')
            ${extraWhere}
          ORDER BY s.updated_at DESC
          LIMIT ?
        `,
        )
        .all(
          pattern,
          pattern,
          ...filterParams,
          limit,
        ) as unknown as RawSearchDbRow[];
    }

    return rows.map((row) => ({
      sessionId: row.session_id,
      turnId: row.turn_id,
      userText: row.user_text,
      assistantText: row.assistant_text,
      archived: row.archived === 1,
      binding: toBinding(row.provider, row.api, row.model),
      ...(row.title === null ? {} : { title: row.title }),
      updatedAt: row.updated_at,
    }));
  }

  #upsertSessionStmt(db: DatabaseSync, entry: SessionIndexEntry): void {
    const { metadata } = entry;
    db.prepare(
      `
      INSERT INTO sessions (
        session_id, archived, provider, api, model, status,
        active_turn_id, interaction_index, last_event_index, last_sequence_number,
        provider_event_id, response_id, created_at, updated_at,
        title, title_source, preview, fork_json,
        journal_mtime_ms, journal_size, has_inflight
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?
      )
      ON CONFLICT(session_id) DO UPDATE SET
        archived = excluded.archived,
        provider = excluded.provider,
        api = excluded.api,
        model = excluded.model,
        status = excluded.status,
        active_turn_id = excluded.active_turn_id,
        interaction_index = excluded.interaction_index,
        last_event_index = excluded.last_event_index,
        last_sequence_number = excluded.last_sequence_number,
        provider_event_id = excluded.provider_event_id,
        response_id = excluded.response_id,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        title = excluded.title,
        title_source = excluded.title_source,
        preview = excluded.preview,
        fork_json = excluded.fork_json,
        journal_mtime_ms = excluded.journal_mtime_ms,
        journal_size = excluded.journal_size,
        has_inflight = excluded.has_inflight
    `,
    ).run(
      metadata.sessionId,
      entry.archived ? 1 : 0,
      metadata.binding.provider,
      metadata.binding.api,
      metadata.binding.model,
      metadata.status,
      metadata.activeTurnId ?? null,
      metadata.interactionIndex ?? null,
      metadata.lastEventIndex,
      metadata.lastSequenceNumber,
      metadata.providerEventId ?? null,
      metadata.responseId ?? null,
      metadata.createdAt,
      metadata.updatedAt,
      metadata.title ?? null,
      metadata.titleSource ?? null,
      entry.preview ?? null,
      metadata.fork === undefined ? null : JSON.stringify(metadata.fork),
      entry.journalMtimeMs,
      entry.journalSize,
      entry.hasInflight ? 1 : 0,
    );
  }

  #insertTurnFts(db: DatabaseSync, turn: IndexedTurnText): void {
    if (!turn.userText && !turn.assistantText) return;
    const inserted = db
      .prepare(
        "INSERT OR IGNORE INTO turns_indexed (session_id, turn_id) VALUES (?, ?)",
      )
      .run(turn.sessionId, turn.turnId);
    if (inserted.changes > 0) {
      db.prepare(
        "INSERT INTO turns_fts (session_id, turn_id, user_text, assistant_text) VALUES (?, ?, ?, ?)",
      ).run(turn.sessionId, turn.turnId, turn.userText, turn.assistantText);
    }
  }
}
