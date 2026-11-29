import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isErrnoCode, JOURNAL_SCHEMA_VERSION } from "@mas-chat/protocol";
import { SessionStateError } from "./state-types.js";
import {
  SCHEMA_VERSION_V4,
  type DataDirectoryFormatState,
} from "./state-types.js";

/**
 * Pure CQS format inspector: never creates directories or writes `format.json`.
 * Rejects unmarked non-empty directories to protect unrelated user data.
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
    if (parsed.schemaVersion === JOURNAL_SCHEMA_VERSION) return 3;
    if (parsed.schemaVersion === SCHEMA_VERSION_V4) return 4;
    throw new SessionStateError(
      `Unsupported data directory schemaVersion ${JSON.stringify(parsed.schemaVersion)} in ${marker}`,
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
      "Unmarked non-empty data directory; choose a fresh MAS_CHAT_DATA_DIR or migrate explicitly",
      "migration_required",
    );
  }
  return "empty";
}

/**
 * Explicit write-side initializer for Schema v4 data directories.
 * Never silently upgrades a Schema v3 directory without `migrateV3ToV4`.
 */
export async function ensureV4DataDirectoryFormat(
  rootDirectory: string,
): Promise<void> {
  const state = await inspectDataDirectoryVersion(rootDirectory);
  if (state === 4) return;
  if (state === 3) {
    throw new SessionStateError(
      "Data directory uses Schema v3; run migrateV3ToV4 explicitly before starting the v4 kernel",
      "migration_required",
    );
  }

  await mkdir(rootDirectory, { recursive: true });
  const marker = path.join(rootDirectory, "format.json");
  try {
    const handle = await open(marker, "wx", 0o600);
    try {
      await handle.writeFile(
        `${JSON.stringify({ schemaVersion: SCHEMA_VERSION_V4 })}\n`,
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!isErrnoCode(error, "EEXIST")) throw error;
    const rechecked = await inspectDataDirectoryVersion(rootDirectory);
    if (rechecked !== 4) {
      throw new SessionStateError(
        `Concurrent format initialization mismatch (${String(rechecked)})`,
        "conflict",
      );
    }
  }
}

const V4_SCHEMA_DDL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS bots (
    bot_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    model TEXT NOT NULL,
    worker_provider TEXT,
    worker_api TEXT,
    worker_model TEXT,
    max_tool_rounds INTEGER NOT NULL,
    active_epoch_id TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS epochs (
    epoch_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL,
    frozen_instructions TEXT,
    initial_board_rev INTEGER NOT NULL DEFAULT 0,
    seen_board_rev INTEGER NOT NULL DEFAULT 0,
    active_turn_id TEXT,
    turn_count INTEGER NOT NULL DEFAULT 0,
    folded_through_turn_id TEXT,
    rollover_reason TEXT,
    previous_epoch_id TEXT,
    carryover_json TEXT,
    summary TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_epochs_bot_seq ON epochs(bot_id, seq DESC);

  CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    owner_bot_id TEXT,
    source_turn_ref TEXT,
    group_id TEXT,
    visibility TEXT NOT NULL DEFAULT 'standard',
    delivery_policy TEXT NOT NULL DEFAULT 'notify',
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL,
    brief_json TEXT NOT NULL,
    seen_board_rev INTEGER NOT NULL DEFAULT 0,
    active_turn_id TEXT,
    turn_count INTEGER NOT NULL DEFAULT 0,
    folded_through_turn_id TEXT,
    blocked_reason TEXT,
    deliverable_ref TEXT,
    deliverable_summary TEXT,
    deliverable_spilled_chars INTEGER NOT NULL DEFAULT 0,
    usage_json TEXT,
    error_json TEXT,
    disposition TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    started_at TEXT,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs(owner_bot_id, created_at DESC);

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

  CREATE TABLE IF NOT EXISTS signals (
    signal_id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    delivery_policy TEXT NOT NULL,
    dedupe_key TEXT,
    payload_json TEXT NOT NULL,
    ref TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    consumed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_signals_target_status
    ON signals(target_kind, target_id, status, signal_id ASC);

  CREATE TABLE IF NOT EXISTS subscriptions (
    subscriber_kind TEXT NOT NULL,
    subscriber_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (subscriber_kind, subscriber_id, scope_key)
  );
  CREATE INDEX IF NOT EXISTS idx_subscriptions_scope
    ON subscriptions(scope_key);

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

  CREATE TABLE IF NOT EXISTS epoch_turns (
    bot_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    epoch_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, turn_id)
  );

  CREATE TABLE IF NOT EXISTS turns_fts_meta (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    bot_id TEXT,
    provider TEXT NOT NULL,
    api TEXT NOT NULL,
    model TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    user_text TEXT NOT NULL,
    assistant_text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    UNIQUE(owner_kind, owner_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS idx_turns_fts_meta_bot_turn
    ON turns_fts_meta(owner_kind, bot_id, turn_id);

  CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
    user_text,
    assistant_text,
    tokenize = 'trigram'
  );

  CREATE TABLE IF NOT EXISTS usage_ledger (
    ledger_id INTEGER PRIMARY KEY AUTOINCREMENT,
    day_utc TEXT NOT NULL,
    role TEXT NOT NULL,
    owner_id TEXT NOT NULL,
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
  CREATE INDEX IF NOT EXISTS idx_usage_day_role
    ON usage_ledger(day_utc, role);
`;

function ensureColumnIfMissing(
  db: DatabaseSync,
  table: string,
  column: string,
  definitionSql: string,
): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql}`);
  }
}

/**
 * Reentrant SQLite WAL kernel connection (`state.sqlite`) supporting `SAVEPOINT` nesting (`P1-9`).
 */
export class SqliteKernelDb {
  readonly dbPath: string;
  #db: DatabaseSync | undefined;
  #txDepth = 0;
  readonly #onOpen: (() => void) | undefined;

  constructor(dbPath: string, options?: { onOpen?: () => void }) {
    this.dbPath = dbPath;
    this.#onOpen = options?.onOpen;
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
    return this.openAndEnsureSchema();
  }

  writable(): DatabaseSync {
    if (!this.#db) {
      throw new SessionStateError(
        "StateStore.initialize() must be called before executing write commands",
        "conflict",
      );
    }
    return this.#db;
  }

  openAndEnsureSchema(): DatabaseSync {
    if (this.#db) return this.#db;
    const db = new DatabaseSync(this.dbPath);
    db.exec(V4_SCHEMA_DDL);
    ensureColumnIfMissing(db, "epochs", "summary", "TEXT");
    ensureColumnIfMissing(
      db,
      "jobs",
      "turn_count",
      "INTEGER NOT NULL DEFAULT 0",
    );
    ensureColumnIfMissing(db, "jobs", "folded_through_turn_id", "TEXT");
    ensureColumnIfMissing(db, "jobs", "deliverable_ref", "TEXT");
    ensureColumnIfMissing(db, "jobs", "usage_json", "TEXT");
    ensureColumnIfMissing(db, "jobs", "error_json", "TEXT");
    this.#db = db;
    this.#onOpen?.();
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
      this.#txDepth = 0;
    }
  }
}
