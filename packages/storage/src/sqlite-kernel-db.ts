import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isErrnoCode } from "@mas-chat/protocol";
import {
  SCHEMA_VERSION_V5,
  SessionStateError,
  type DataDirectoryFormatState,
} from "./state-types.js";

/**
 * Pure CQS format inspector: never creates directories or writes `format.json`.
 * Rejects unmarked non-empty directories or non-v5 directories to protect unrelated user data.
 */
export async function inspectDataDirectoryVersion(
  rootDirectory: string,
): Promise<DataDirectoryFormatState> {
  const marker = path.join(rootDirectory, "format.json");
  try {
    const raw = await readFile(marker, "utf8");
    let parsed: { schemaVersion?: unknown };
    try {
      parsed = JSON.parse(raw) as { schemaVersion?: unknown };
    } catch (error) {
      throw new SessionStateError(
        `Corrupt format.json in ${marker}: ${error instanceof Error ? error.message : String(error)}`,
        "corrupt_state",
      );
    }
    if (parsed.schemaVersion === SCHEMA_VERSION_V5) return 5;
    throw new SessionStateError(
      `Unsupported data directory schemaVersion ${JSON.stringify(parsed.schemaVersion)} in ${marker} (expected ${SCHEMA_VERSION_V5}; choose a fresh MAS_CHAT_DATA_DIR)`,
      "migration_required",
    );
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }

  let entries;
  try {
    entries = await readdir(rootDirectory, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return "empty";
    throw error;
  }

  const meaningful = entries.filter(
    (entry) =>
      entry.name !== ".DS_Store" &&
      entry.name !== ".owner.lock" &&
      entry.name !== "daemon.lock",
  );
  if (meaningful.length > 0) {
    throw new SessionStateError(
      "Unmarked non-empty data directory; choose a fresh MAS_CHAT_DATA_DIR",
      "migration_required",
    );
  }
  return "empty";
}

/** Explicit write-side initializer for clean Schema v5 data directories (`format.json`). */
export async function ensureV5DataDirectoryFormat(
  rootDirectory: string,
): Promise<void> {
  const state = await inspectDataDirectoryVersion(rootDirectory);
  if (state === 5) return;

  await mkdir(rootDirectory, { recursive: true });
  const marker = path.join(rootDirectory, "format.json");
  try {
    const handle = await open(marker, "wx", 0o600);
    try {
      await handle.writeFile(
        `${JSON.stringify({ schemaVersion: SCHEMA_VERSION_V5 })}\n`,
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!isErrnoCode(error, "EEXIST")) throw error;
    const rechecked = await inspectDataDirectoryVersion(rootDirectory);
    if (rechecked !== 5) {
      throw new SessionStateError(
        `Concurrent format initialization mismatch (${String(rechecked)})`,
        "conflict",
      );
    }
  }
}

const V5_SCHEMA_DDL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS threads (
    thread_id TEXT PRIMARY KEY,
    parent_thread_id TEXT REFERENCES threads(thread_id) ON DELETE SET NULL,
    source_turn_ref TEXT,
    title TEXT,
    title_source TEXT CHECK (title_source IN ('user', 'auto') OR title_source IS NULL),
    objective TEXT,
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    model TEXT NOT NULL,
    state_json TEXT NOT NULL,
    max_tool_rounds INTEGER NOT NULL,
    head_turn_id TEXT,
    context_start_turn_id TEXT,
    folded_through_turn_id TEXT,
    frozen_instructions TEXT,
    seen_board_rev INTEGER NOT NULL DEFAULT 0,
    mount_policy_json TEXT NOT NULL,
    turn_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_threads_parent
    ON threads(parent_thread_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_threads_updated
    ON threads(updated_at DESC);

  CREATE TABLE IF NOT EXISTS thread_watches (
    watch_id TEXT PRIMARY KEY,
    watcher_thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    call_id TEXT NOT NULL,
    gate_json TEXT NOT NULL,
    deadline_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_thread_watches_watcher
    ON thread_watches(watcher_thread_id);

  CREATE TABLE IF NOT EXISTS board_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    current_revision INTEGER NOT NULL,
    content TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS board_revisions (
    revision INTEGER PRIMARY KEY,
    content TEXT NOT NULL,
    author TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS entity_edges (
    from_ref TEXT NOT NULL,
    relation TEXT NOT NULL,
    to_ref TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (from_ref, relation, to_ref)
  );
  CREATE INDEX IF NOT EXISTS idx_entity_edges_to ON entity_edges(to_ref);

  CREATE TABLE IF NOT EXISTS friction_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    actor_id TEXT,
    target_ref TEXT,
    detail_json TEXT NOT NULL,
    consumed_by_dream_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_friction_unconsumed
    ON friction_events(consumed_by_dream_id, event_id ASC);
  CREATE INDEX IF NOT EXISTS idx_friction_kind_target
    ON friction_events(kind, target_ref);

  CREATE TABLE IF NOT EXISTS turns_fts_meta (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    model TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    user_text TEXT NOT NULL,
    assistant_text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    UNIQUE(thread_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS idx_turns_fts_meta_thread
    ON turns_fts_meta(thread_id, created_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
    user_text,
    assistant_text,
    tokenize = 'trigram'
  );

  CREATE TABLE IF NOT EXISTS usage_ledger (
    ledger_id INTEGER PRIMARY KEY AUTOINCREMENT,
    day_utc TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER NOT NULL,
    reasoning_tokens INTEGER NOT NULL,
    visible_output_tokens INTEGER NOT NULL,
    tool_use_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    estimated_cost_usd REAL NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_day_thread
    ON usage_ledger(day_utc, thread_id);

  CREATE TABLE IF NOT EXISTS kv_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/** Reentrant SQLite WAL kernel connection (`state.sqlite`) supporting `SAVEPOINT` nesting. */
export class SqliteKernelDb {
  readonly dbPath: string;
  #db: DatabaseSync | undefined;
  #isReadOnly = false;
  #txDepth = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  get isOpen(): boolean {
    return this.#db !== undefined;
  }

  get txDepth(): number {
    return this.#txDepth;
  }

  openReadable(): DatabaseSync | undefined {
    if (this.#db) return this.#db;
    if (!existsSync(this.dbPath)) return undefined;
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    this.#db = db;
    this.#isReadOnly = true;
    return db;
  }

  writable(): DatabaseSync {
    if (!this.#db || this.#isReadOnly) {
      throw new SessionStateError(
        "StateStore.initialize() must be called before executing write commands",
        "conflict",
      );
    }
    return this.#db;
  }

  openAndEnsureSchema(): DatabaseSync {
    if (this.#db && !this.#isReadOnly) return this.#db;
    if (this.#db && this.#isReadOnly) {
      this.#db.close();
      this.#db = undefined;
      this.#isReadOnly = false;
    }
    const db = new DatabaseSync(this.dbPath);
    db.exec(V5_SCHEMA_DDL);
    const cols = db.prepare("PRAGMA table_info(threads)").all() as Array<{
      name?: unknown;
    }>;
    if (!cols.some((c) => c.name === "title_source")) {
      db.exec(
        "ALTER TABLE threads ADD COLUMN title_source TEXT CHECK (title_source IN ('user', 'auto') OR title_source IS NULL)",
      );
    }
    this.#db = db;
    this.#isReadOnly = false;
    return db;
  }

  runInTransaction<T>(fn: () => T): T {
    const db = this.writable();
    const depth = this.#txDepth;
    if (depth === 0) {
      db.exec("BEGIN IMMEDIATE");
      this.#txDepth = 1;
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error if SQLite already aborted transaction.
        }
        throw error;
      } finally {
        this.#txDepth = 0;
      }
    }

    const savepointName = `sp_${depth}`;
    db.exec(`SAVEPOINT ${savepointName}`);
    this.#txDepth = depth + 1;
    try {
      const out = fn();
      db.exec(`RELEASE SAVEPOINT ${savepointName}`);
      return out;
    } catch (error) {
      try {
        db.exec(
          `ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}`,
        );
      } catch {
        // Ignore savepoint cleanup error if outer transaction already aborted.
      }
      throw error;
    } finally {
      this.#txDepth = depth;
    }
  }

  close(): void {
    if (!this.#db) return;
    try {
      this.#db.close();
    } catch {
      // Ignore double-close.
    } finally {
      this.#db = undefined;
      this.#isReadOnly = false;
      this.#txDepth = 0;
    }
  }
}
