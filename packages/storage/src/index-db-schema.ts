import type { DatabaseSync } from "node:sqlite";
import {
  JOURNAL_SCHEMA_VERSION,
  type RunStatus,
  type SessionBinding,
  type SessionForkMetadata,
  type SessionTitleSource,
} from "@mas-chat/protocol";
import type { IndexedTurnText, SessionIndexEntry } from "./metadata.js";

export interface RawSessionDbRow {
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

export interface RawSearchDbRow {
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

export function toV3Binding(
  provider: string,
  api: string,
  model: string,
): SessionBinding {
  if (provider === "openai" && api === "responses") {
    return { provider: "openai", api: "responses", model };
  }
  return { provider: "gemini", api: "interactions", model };
}

export function dbRowToSessionEntry(row: RawSessionDbRow): SessionIndexEntry {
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
      binding: toV3Binding(row.provider, row.api, row.model),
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

export function ensureSessionIndexSchema(db: DatabaseSync): void {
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

export function upsertSessionRow(
  db: DatabaseSync,
  entry: SessionIndexEntry,
): void {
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

export function insertSessionTurnFts(
  db: DatabaseSync,
  turn: IndexedTurnText,
): void {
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
