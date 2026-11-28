import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isErrnoCode,
  JOURNAL_SCHEMA_VERSION,
  type BackendProvider,
  type EntityRef,
  type JsonObject,
  type SessionBinding,
  type SessionSearchHit,
  type TokenUsage,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import { assertSafeId } from "./fs-atomic.js";

export const SCHEMA_VERSION_V4 = 4 as const;
const MAX_BOARD_REVISION_RING = 32;

export type DataDirectoryFormatState = "empty" | 3 | 4;

/**
 * Pure CQS format inspector: never creates directories or writes `format.json`.
 * Rejects unmarked non-empty directories to protect unrelated user data.
 */
export async function inspectDataDirectoryVersion(
  rootDirectory: string,
): Promise<DataDirectoryFormatState> {
  const marker = path.join(rootDirectory, "format.json");
  try {
    const parsed = JSON.parse(await readFile(marker, "utf8")) as {
      schemaVersion?: unknown;
    };
    if (parsed.schemaVersion === JOURNAL_SCHEMA_VERSION) return 3;
    if (parsed.schemaVersion === SCHEMA_VERSION_V4) return 4;
    throw new SessionStateError(
      `Unsupported data directory schemaVersion ${JSON.stringify(parsed.schemaVersion)} in ${marker}`,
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
      );
    }
  }
}

export type BotSeatStatus = "idle" | "running" | "failed";

export interface BotRecord {
  readonly activeEpochId?: string;
  readonly binding: SessionBinding;
  readonly botId: string;
  readonly createdAt: string;
  readonly displayName: string;
  readonly maxToolRounds: number;
  readonly status: BotSeatStatus;
  readonly updatedAt: string;
  readonly workerBinding?: SessionBinding;
}

export type EpochStatus = "active" | "rolled_over" | "archived";
export type EpochRolloverReason =
  | "idle"
  | "ceiling"
  | "manual"
  | "migrated_v3";

export interface EpochCarryoverTurn {
  readonly assistantText: string;
  readonly turnId: string;
  readonly userText: string;
}

export interface EpochRecord {
  readonly activeTurnId?: string;
  readonly binding: SessionBinding;
  readonly botId: string;
  readonly carryover: readonly EpochCarryoverTurn[];
  readonly closedAt?: string;
  readonly createdAt: string;
  readonly epochId: string;
  readonly foldedThroughTurnId?: string;
  readonly frozenInstructions?: string;
  readonly initialBoardRev: number;
  readonly previousEpochId?: string;
  readonly rolloverReason?: EpochRolloverReason;
  readonly seenBoardRev: number;
  readonly seq: number;
  readonly status: EpochStatus;
  readonly turnCount: number;
  readonly updatedAt: string;
}

export type WorkerJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "blocked"
  | "incomplete"
  | "cancelled"
  | "failed";

export type TriggerDeliveryPolicy = "notify" | "stage_silent";
export type WorkerVisibility = "standard" | "isolated";
export type DeliverableDisposition =
  | "pending"
  | "adopted"
  | "archived"
  | "dismissed";

export interface JobBrief {
  readonly allowedCapabilities?: readonly string[];
  readonly maxToolRounds?: number;
  readonly objective: string;
  readonly refs: readonly EntityRef[];
  readonly rubricRefs?: readonly EntityRef[];
  readonly scopeKeys?: readonly string[];
  readonly uncachedTokenBudget?: number;
}

export interface JobRecord {
  readonly activeTurnId?: string;
  readonly binding: SessionBinding;
  readonly blockedReason?: string;
  readonly brief: JobBrief;
  readonly completedAt?: string;
  readonly createdAt: string;
  readonly deliverableSpilledChars: number;
  readonly deliverableSummary?: string;
  readonly deliveryPolicy: TriggerDeliveryPolicy;
  readonly disposition: DeliverableDisposition;
  readonly groupId?: string;
  readonly jobId: string;
  readonly ownerBotId?: string;
  readonly seenBoardRev: number;
  readonly sourceTurnRef?: EntityRef;
  readonly startedAt?: string;
  readonly status: WorkerJobStatus;
  readonly updatedAt: string;
  readonly visibility: WorkerVisibility;
}

export type SignalSource =
  | "user"
  | "worker"
  | "board"
  | "system"
  | `sensor:${string}`;

export type SignalKind =
  | "user_message"
  | "worker_deliverable"
  | "worker_blocked"
  | "board_changed"
  | "scope_event"
  | "sensor_event";

export type SignalTargetKind = "bot" | "job" | "scope";
export type SignalStatus = "pending" | "consumed" | "staged";

export interface SignalRecord {
  readonly consumedAt?: string;
  readonly createdAt: string;
  readonly dedupeKey?: string;
  readonly deliveryPolicy: TriggerDeliveryPolicy;
  readonly kind: SignalKind;
  readonly payload: JsonObject;
  readonly ref?: EntityRef;
  readonly signalId: number;
  readonly source: SignalSource;
  readonly status: SignalStatus;
  readonly targetId: string;
  readonly targetKind: SignalTargetKind;
}

export type SubscriberKind = "bot" | "job";

export interface SubscriptionRecord {
  readonly createdAt: string;
  readonly scopeKey: string;
  readonly subscriberId: string;
  readonly subscriberKind: SubscriberKind;
}

export type EntityEdgeRelation =
  | "spawned_by"
  | "cites"
  | "uses_rubric"
  | "delivers_to"
  | "supersedes"
  | "archives"
  | "related_to";

export interface EntityEdgeRecord {
  readonly createdAt: string;
  readonly fromRef: EntityRef;
  readonly relation: EntityEdgeRelation;
  readonly toRef: EntityRef;
}

export type FrictionEventKind =
  | "turn_coalesced"
  | "step_preempted"
  | "board_user_override"
  | "deliverable_disposition"
  | "recall_hit";

export interface FrictionEventRecord {
  readonly actorId?: string;
  readonly createdAt: string;
  readonly detail: JsonObject;
  readonly eventId: number;
  readonly kind: FrictionEventKind;
  readonly targetRef?: EntityRef;
}

export type UsageLedgerRole =
  | "bot"
  | "worker"
  | "handover"
  | "dream"
  | "sidecar";

export interface UsageLedgerEntry {
  readonly createdAt: string;
  readonly dayUtc: string;
  readonly estimatedCostUsd: number;
  readonly ledgerId: number;
  readonly model: string;
  readonly ownerId: string;
  readonly provider: BackendProvider;
  readonly role: UsageLedgerRole;
  readonly turnId?: string;
  readonly usage: TokenUsage;
}

export interface UsageRoleRollup {
  readonly cachedInputTokens: number;
  readonly callCount: number;
  readonly estimatedCostUsd: number;
  readonly inputTokens: number;
  readonly reasoningTokens: number;
  readonly role: UsageLedgerRole;
  readonly toolUseTokens: number;
  readonly totalTokens: number;
  readonly visibleOutputTokens: number;
}

export interface BoardSqlRevisionEntry {
  readonly author?: string;
  readonly content: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface BoardSqlRevisionState {
  readonly currentRevision: number;
  readonly history: readonly BoardSqlRevisionEntry[];
}

function toBinding(
  provider: string,
  api: string,
  model: string,
): SessionBinding {
  if (provider === "openai") {
    return { provider: "openai", api: "responses", model };
  }
  return { provider: "gemini", api: "interactions", model };
}

function escapeFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function buildSubstringNeedle(query: string): string {
  const escaped = query.replace(/[\\%_]/g, "\\$&");
  return `%${escaped}%`;
}

function mapBotRow(row: Record<string, unknown>): BotRecord {
  const binding = toBinding(
    row.provider as string,
    row.api as string,
    row.model as string,
  );
  const workerBinding =
    typeof row.worker_provider === "string" &&
    typeof row.worker_api === "string" &&
    typeof row.worker_model === "string"
      ? toBinding(row.worker_provider, row.worker_api, row.worker_model)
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
    binding: toBinding(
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
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    ...(typeof row.closed_at === "string" ? { closedAt: row.closed_at } : {}),
  };
}

function mapJobRow(row: Record<string, unknown>): JobRecord {
  return {
    jobId: row.job_id as string,
    ...(typeof row.owner_bot_id === "string"
      ? { ownerBotId: row.owner_bot_id }
      : {}),
    ...(typeof row.source_turn_ref === "string"
      ? { sourceTurnRef: row.source_turn_ref as EntityRef }
      : {}),
    ...(typeof row.group_id === "string" ? { groupId: row.group_id } : {}),
    visibility: row.visibility as WorkerVisibility,
    deliveryPolicy: row.delivery_policy as TriggerDeliveryPolicy,
    binding: toBinding(
      row.provider as string,
      row.api as string,
      row.model as string,
    ),
    status: row.status as WorkerJobStatus,
    brief: JSON.parse(row.brief_json as string) as JobBrief,
    seenBoardRev: Number(row.seen_board_rev),
    ...(typeof row.active_turn_id === "string"
      ? { activeTurnId: row.active_turn_id }
      : {}),
    ...(typeof row.blocked_reason === "string"
      ? { blockedReason: row.blocked_reason }
      : {}),
    ...(typeof row.deliverable_summary === "string"
      ? { deliverableSummary: row.deliverable_summary }
      : {}),
    deliverableSpilledChars: Number(row.deliverable_spilled_chars),
    disposition: row.disposition as DeliverableDisposition,
    createdAt: row.created_at as string,
    ...(typeof row.started_at === "string"
      ? { startedAt: row.started_at }
      : {}),
    updatedAt: row.updated_at as string,
    ...(typeof row.completed_at === "string"
      ? { completedAt: row.completed_at }
      : {}),
  };
}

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

/**
 * Single-writer microsecond SQLite kernel (`state.sqlite`, Schema v4).
 * Strictly enforces CQS: read queries never create directories, `format.json`, or `state.sqlite`.
 */
export class StateStore {
  static readonly #openStores = new Set<StateStore>();

  static closeAll(): void {
    for (const store of StateStore.#openStores) {
      store.close();
    }
  }

  readonly rootDirectory: string;
  readonly dbPath: string;
  readonly #now: () => Date;
  #db: DatabaseSync | undefined;
  #initialized = false;

  constructor(dataDirectory: string, options?: { now?: () => Date }) {
    this.rootDirectory = path.resolve(dataDirectory);
    this.dbPath = path.join(this.rootDirectory, "state.sqlite");
    this.#now = options?.now ?? (() => new Date());
  }

  get isOpen(): boolean {
    return this.#db !== undefined;
  }

  async initialize(): Promise<void> {
    if (this.#initialized && this.#db) return;
    await ensureV4DataDirectoryFormat(this.rootDirectory);
    this.#openAndEnsureSchema();
    this.#initialized = true;
  }

  #openReadableDb(): DatabaseSync | undefined {
    if (this.#db) return this.#db;
    if (!existsSync(this.dbPath)) return undefined;
    return this.#openAndEnsureSchema();
  }

  #writableDb(): DatabaseSync {
    if (!this.#db) {
      throw new SessionStateError(
        "StateStore.initialize() must be called before executing write commands",
      );
    }
    return this.#db;
  }

  #openAndEnsureSchema(): DatabaseSync {
    if (this.#db) return this.#db;
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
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
        blocked_reason TEXT,
        deliverable_summary TEXT,
        deliverable_spilled_chars INTEGER NOT NULL DEFAULT 0,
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
    `);
    this.#db = db;
    StateStore.#openStores.add(this);
    return db;
  }

  runInTransaction<T>(fn: () => T): T {
    const db = this.#writableDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already aborted.
      }
      throw error;
    }
  }

  // =========================================================================
  // Board State & Revision Ring (`board_state` + `board_revisions`)
  // =========================================================================

  readBoardRevisionState(): BoardSqlRevisionState | undefined {
    const db = this.#openReadableDb();
    if (!db) return undefined;
    const head = db
      .prepare(
        "SELECT current_revision FROM board_state WHERE singleton = 1",
      )
      .get() as { current_revision: number } | undefined;
    if (!head) return undefined;

    const rows = db
      .prepare(
        "SELECT revision, content, author, updated_at FROM board_revisions ORDER BY revision ASC",
      )
      .all() as Array<{
      author: string | null;
      content: string;
      revision: number;
      updated_at: string;
    }>;

    return {
      currentRevision: Number(head.current_revision),
      history: rows.map((r) => ({
        revision: Number(r.revision),
        content: r.content,
        updatedAt: r.updated_at,
        ...(r.author ? { author: r.author } : {}),
      })),
    };
  }

  writeBoardRevisionState(state: BoardSqlRevisionState): void {
    const db = this.#writableDb();
    const bounded = state.history.slice(-MAX_BOARD_REVISION_RING);
    const latest = bounded.at(-1);
    const nowIso = latest?.updatedAt ?? this.#now().toISOString();
    const headContent = latest?.content ?? "";

    this.runInTransaction(() => {
      db.prepare(
        `INSERT INTO board_state (singleton, current_revision, content, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET
           current_revision = excluded.current_revision,
           content = excluded.content,
           updated_at = excluded.updated_at`,
      ).run(state.currentRevision, headContent, nowIso);

      const upsertRev = db.prepare(
        `INSERT INTO board_revisions (revision, content, author, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(revision) DO UPDATE SET
           content = excluded.content,
           author = excluded.author,
           updated_at = excluded.updated_at`,
      );
      for (const entry of bounded) {
        upsertRev.run(
          entry.revision,
          entry.content,
          entry.author ?? null,
          entry.updatedAt,
        );
      }

      if (bounded.length > 0) {
        const minRev = bounded[0]!.revision;
        db.prepare("DELETE FROM board_revisions WHERE revision < ?").run(minRev);
      }
    });
  }

  createBoardRevisionBackend(): {
    readState(): BoardSqlRevisionState | undefined;
    writeState(state: BoardSqlRevisionState): void;
  } {
    return {
      readState: () => this.readBoardRevisionState(),
      writeState: (state) => this.writeBoardRevisionState(state),
    };
  }

  getCurrentBoardRevision(): number {
    return this.readBoardRevisionState()?.currentRevision ?? 0;
  }

  // =========================================================================
  // Bots & Rolling Epochs (`bots` + `epochs`)
  // =========================================================================

  upsertBot(input: {
    activeEpochId?: string;
    binding: SessionBinding;
    botId: string;
    createdAt?: string;
    displayName: string;
    maxToolRounds: number;
    status?: BotSeatStatus;
    updatedAt?: string;
    workerBinding?: SessionBinding;
  }): BotRecord {
    assertSafeId(input.botId);
    const db = this.#writableDb();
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
    const db = this.#writableDb();
    const current = this.getBot(botId);
    if (!current) {
      throw new SessionStateError(`Unknown bot '${botId}'`);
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
    const { activeEpochId: _prevEpoch, ...rest } = current;
    return {
      ...rest,
      ...(nextActive !== null ? { activeEpochId: nextActive } : {}),
      status: nextStatus,
      updatedAt: nowIso,
    };
  }

  getBot(botId: string): BotRecord | undefined {
    const db = this.#openReadableDb();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM bots WHERE bot_id = ?")
      .get(botId) as Record<string, unknown> | undefined;
    return row ? mapBotRow(row) : undefined;
  }

  listBots(): BotRecord[] {
    const db = this.#openReadableDb();
    if (!db) return [];
    const rows = db
      .prepare("SELECT * FROM bots ORDER BY created_at ASC, bot_id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapBotRow);
  }

  createEpoch(input: {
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
    turnCount?: number;
    updatedAt?: string;
  }): EpochRecord {
    assertSafeId(input.epochId);
    const db = this.#writableDb();
    const nowIso = input.createdAt ?? this.#now().toISOString();
    const updatedIso = input.updatedAt ?? nowIso;

    return this.runInTransaction(() => {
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
           rollover_reason, previous_epoch_id, carryover_json,
           created_at, updated_at, closed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        nowIso,
        updatedIso,
        input.closedAt ?? null,
      );

      if (input.setAsActive !== false && status === "active") {
        db.prepare(
          "UPDATE bots SET active_epoch_id = ?, updated_at = ? WHERE bot_id = ?",
        ).run(input.epochId, updatedIso, input.botId);
      }

      return {
        epochId: input.epochId,
        botId: input.botId,
        seq,
        binding: input.binding,
        status,
        ...(input.frozenInstructions !== undefined
          ? { frozenInstructions: input.frozenInstructions }
          : {}),
        initialBoardRev: input.initialBoardRev,
        seenBoardRev,
        turnCount,
        ...(input.foldedThroughTurnId !== undefined
          ? { foldedThroughTurnId: input.foldedThroughTurnId }
          : {}),
        ...(input.rolloverReason !== undefined
          ? { rolloverReason: input.rolloverReason }
          : {}),
        ...(input.previousEpochId !== undefined
          ? { previousEpochId: input.previousEpochId }
          : {}),
        carryover,
        createdAt: nowIso,
        updatedAt: updatedIso,
        ...(input.closedAt !== undefined ? { closedAt: input.closedAt } : {}),
      };
    });
  }

  updateEpoch(
    epochId: string,
    patch: {
      activeTurnId?: string | null;
      closedAt?: string | null;
      foldedThroughTurnId?: string | null;
      frozenInstructions?: string;
      rolloverReason?: EpochRolloverReason;
      seenBoardRev?: number;
      status?: EpochStatus;
      turnCount?: number;
      updatedAt?: string;
    },
  ): EpochRecord {
    const db = this.#writableDb();
    const cur = this.getEpoch(epochId);
    if (!cur) {
      throw new SessionStateError(`Unknown epoch '${epochId}'`);
    }
    if (
      patch.frozenInstructions !== undefined &&
      cur.frozenInstructions !== undefined &&
      cur.frozenInstructions !== patch.frozenInstructions
    ) {
      throw new SessionStateError(
        `Epoch '${epochId}' top-level instructions are frozen and cannot be mutated mid-epoch`,
      );
    }

    const nowIso = patch.updatedAt ?? this.#now().toISOString();
    const nextStatus = patch.status ?? cur.status;
    const nextFrozen = patch.frozenInstructions ?? cur.frozenInstructions;
    const nextSeenBoardRev = patch.seenBoardRev ?? cur.seenBoardRev;
    const nextActiveTurnId =
      patch.activeTurnId === undefined
        ? (cur.activeTurnId ?? null)
        : patch.activeTurnId;
    const nextTurnCount = patch.turnCount ?? cur.turnCount;
    const nextFoldedThrough =
      patch.foldedThroughTurnId === undefined
        ? (cur.foldedThroughTurnId ?? null)
        : patch.foldedThroughTurnId;
    const nextRolloverReason = patch.rolloverReason ?? cur.rolloverReason;
    const nextClosedAt =
      patch.closedAt === undefined ? (cur.closedAt ?? null) : patch.closedAt;

    db.prepare(
      `UPDATE epochs SET
         status = ?,
         frozen_instructions = ?,
         seen_board_rev = ?,
         active_turn_id = ?,
         turn_count = ?,
         folded_through_turn_id = ?,
         rollover_reason = ?,
         updated_at = ?,
         closed_at = ?
       WHERE epoch_id = ?`,
    ).run(
      nextStatus,
      nextFrozen ?? null,
      nextSeenBoardRev,
      nextActiveTurnId,
      nextTurnCount,
      nextFoldedThrough,
      nextRolloverReason ?? null,
      nowIso,
      nextClosedAt,
      epochId,
    );

    const {
      activeTurnId: _oldActive,
      closedAt: _oldClosed,
      foldedThroughTurnId: _oldFolded,
      frozenInstructions: _oldFrozen,
      rolloverReason: _oldReason,
      ...base
    } = cur;
    return {
      ...base,
      status: nextStatus,
      ...(nextFrozen !== undefined ? { frozenInstructions: nextFrozen } : {}),
      seenBoardRev: nextSeenBoardRev,
      ...(nextActiveTurnId !== null ? { activeTurnId: nextActiveTurnId } : {}),
      turnCount: nextTurnCount,
      ...(nextFoldedThrough !== null
        ? { foldedThroughTurnId: nextFoldedThrough }
        : {}),
      ...(nextRolloverReason !== undefined
        ? { rolloverReason: nextRolloverReason }
        : {}),
      updatedAt: nowIso,
      ...(nextClosedAt !== null ? { closedAt: nextClosedAt } : {}),
    };
  }

  getEpoch(epochId: string): EpochRecord | undefined {
    const db = this.#openReadableDb();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM epochs WHERE epoch_id = ?")
      .get(epochId) as Record<string, unknown> | undefined;
    return row ? mapEpochRow(row) : undefined;
  }

  listEpochs(botId?: string): EpochRecord[] {
    const db = this.#openReadableDb();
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

  // =========================================================================
  // Background Worker Jobs (`jobs`)
  // =========================================================================

  createJob(input: {
    binding: SessionBinding;
    brief: JobBrief;
    createdAt?: string;
    deliveryPolicy?: TriggerDeliveryPolicy;
    groupId?: string;
    jobId: string;
    ownerBotId?: string;
    seenBoardRev: number;
    sourceTurnRef?: EntityRef;
    visibility?: WorkerVisibility;
  }): JobRecord {
    assertSafeId(input.jobId);
    const db = this.#writableDb();
    const nowIso = input.createdAt ?? this.#now().toISOString();
    const visibility = input.visibility ?? "standard";
    const deliveryPolicy = input.deliveryPolicy ?? "notify";
    db.prepare(
      `INSERT INTO jobs (
         job_id, owner_bot_id, source_turn_ref, group_id,
         visibility, delivery_policy, provider, api, model,
         status, brief_json, seen_board_rev, disposition,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, 'pending', ?, ?)`,
    ).run(
      input.jobId,
      input.ownerBotId ?? null,
      input.sourceTurnRef ?? null,
      input.groupId ?? null,
      visibility,
      deliveryPolicy,
      input.binding.provider,
      input.binding.api,
      input.binding.model,
      JSON.stringify(input.brief),
      input.seenBoardRev,
      nowIso,
      nowIso,
    );
    return {
      jobId: input.jobId,
      ...(input.ownerBotId !== undefined ? { ownerBotId: input.ownerBotId } : {}),
      ...(input.sourceTurnRef !== undefined
        ? { sourceTurnRef: input.sourceTurnRef }
        : {}),
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      visibility,
      deliveryPolicy,
      binding: input.binding,
      status: "queued",
      brief: input.brief,
      seenBoardRev: input.seenBoardRev,
      deliverableSpilledChars: 0,
      disposition: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  updateJob(
    jobId: string,
    patch: {
      activeTurnId?: string | null;
      blockedReason?: string | null;
      completedAt?: string | null;
      deliverableSpilledChars?: number;
      deliverableSummary?: string | null;
      disposition?: DeliverableDisposition;
      seenBoardRev?: number;
      startedAt?: string | null;
      status?: WorkerJobStatus;
      updatedAt?: string;
    },
  ): JobRecord {
    const db = this.#writableDb();
    const cur = this.getJob(jobId);
    if (!cur) {
      throw new SessionStateError(`Unknown job '${jobId}'`);
    }
    const nowIso = patch.updatedAt ?? this.#now().toISOString();
    const nextStatus = patch.status ?? cur.status;
    const nextSeenBoardRev = patch.seenBoardRev ?? cur.seenBoardRev;
    const nextActiveTurnId =
      patch.activeTurnId === undefined
        ? (cur.activeTurnId ?? null)
        : patch.activeTurnId;
    const nextBlockedReason =
      patch.blockedReason === undefined
        ? (cur.blockedReason ?? null)
        : patch.blockedReason;
    const nextSummary =
      patch.deliverableSummary === undefined
        ? (cur.deliverableSummary ?? null)
        : patch.deliverableSummary;
    const nextSpilledChars =
      patch.deliverableSpilledChars ?? cur.deliverableSpilledChars;
    const nextDisposition = patch.disposition ?? cur.disposition;
    const nextStartedAt =
      patch.startedAt === undefined
        ? (cur.startedAt ?? null)
        : patch.startedAt;
    const nextCompletedAt =
      patch.completedAt === undefined
        ? (cur.completedAt ?? null)
        : patch.completedAt;

    db.prepare(
      `UPDATE jobs SET
         status = ?,
         seen_board_rev = ?,
         active_turn_id = ?,
         blocked_reason = ?,
         deliverable_summary = ?,
         deliverable_spilled_chars = ?,
         disposition = ?,
         started_at = ?,
         updated_at = ?,
         completed_at = ?
       WHERE job_id = ?`,
    ).run(
      nextStatus,
      nextSeenBoardRev,
      nextActiveTurnId,
      nextBlockedReason,
      nextSummary,
      nextSpilledChars,
      nextDisposition,
      nextStartedAt,
      nowIso,
      nextCompletedAt,
      jobId,
    );

    const {
      activeTurnId: _oldActive,
      blockedReason: _oldBlocked,
      completedAt: _oldCompleted,
      deliverableSummary: _oldSummary,
      startedAt: _oldStarted,
      ...base
    } = cur;
    return {
      ...base,
      status: nextStatus,
      seenBoardRev: nextSeenBoardRev,
      ...(nextActiveTurnId !== null ? { activeTurnId: nextActiveTurnId } : {}),
      ...(nextBlockedReason !== null
        ? { blockedReason: nextBlockedReason }
        : {}),
      ...(nextSummary !== null ? { deliverableSummary: nextSummary } : {}),
      deliverableSpilledChars: nextSpilledChars,
      disposition: nextDisposition,
      ...(nextStartedAt !== null ? { startedAt: nextStartedAt } : {}),
      updatedAt: nowIso,
      ...(nextCompletedAt !== null ? { completedAt: nextCompletedAt } : {}),
    };
  }

  getJob(jobId: string): JobRecord | undefined {
    const db = this.#openReadableDb();
    if (!db) return undefined;
    const row = db
      .prepare("SELECT * FROM jobs WHERE job_id = ?")
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? mapJobRow(row) : undefined;
  }

  listJobs(filter?: {
    groupId?: string;
    ownerBotId?: string;
    status?: WorkerJobStatus;
  }): JobRecord[] {
    const db = this.#openReadableDb();
    if (!db) return [];
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.ownerBotId) {
      clauses.push("owner_bot_id = ?");
      params.push(filter.ownerBotId);
    }
    if (filter?.groupId) {
      clauses.push("group_id = ?");
      params.push(filter.groupId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapJobRow);
  }

  // =========================================================================
  // Persistent Signals / Trigger Bus (`signals`) & Subscriptions (`subscriptions`)
  // =========================================================================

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
    const db = this.#writableDb();
    const nowIso = input.createdAt ?? this.#now().toISOString();
    const status: SignalStatus =
      input.deliveryPolicy === "stage_silent" ? "staged" : "pending";

    return this.runInTransaction(() => {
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

  listSignals(filter: {
    status?: SignalStatus;
    targetId?: string;
    targetKind?: SignalTargetKind;
  }): SignalRecord[] {
    const db = this.#openReadableDb();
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
    const db = this.#writableDb();
    return this.runInTransaction(() => {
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
        "UPDATE signals SET status = 'consumed', consumed_at = ? WHERE signal_id = ?",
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
    const db = this.#writableDb();
    this.runInTransaction(() => {
      const stmt = db.prepare(
        "UPDATE signals SET status = 'pending', consumed_at = NULL WHERE signal_id = ? AND status = 'consumed'",
      );
      for (const id of signalIds) {
        stmt.run(id);
      }
    });
  }

  promoteStagedSignal(signalId: number): SignalRecord {
    const db = this.#writableDb();
    const row = db
      .prepare("SELECT * FROM signals WHERE signal_id = ?")
      .get(signalId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new SessionStateError(`Unknown signal '${signalId}'`);
    }
    const existing = mapSignalRow(row);
    if (existing.status !== "staged") {
      throw new SessionStateError(
        `Signal '${signalId}' cannot be promoted from status '${existing.status}' (expected 'staged')`,
      );
    }
    db.prepare(
      "UPDATE signals SET status = 'pending', delivery_policy = 'notify' WHERE signal_id = ? AND status = 'staged'",
    ).run(signalId);
    return {
      ...existing,
      status: "pending",
      deliveryPolicy: "notify",
    };
  }

  addSubscriptions(
    subscriberKind: SubscriberKind,
    subscriberId: string,
    scopeKeys: readonly string[],
  ): void {
    if (scopeKeys.length === 0) return;
    const db = this.#writableDb();
    const nowIso = this.#now().toISOString();
    this.runInTransaction(() => {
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

  removeSubscriber(subscriberKind: SubscriberKind, subscriberId: string): void {
    const db = this.#writableDb();
    db.prepare(
      "DELETE FROM subscriptions WHERE subscriber_kind = ? AND subscriber_id = ?",
    ).run(subscriberKind, subscriberId);
  }

  listSubscribersForScope(scopeKey: string): SubscriptionRecord[] {
    const db = this.#openReadableDb();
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

  // =========================================================================
  // Entity Graph (`entity_edges`) & Friction Telemetry (`friction_events`)
  // =========================================================================

  recordEntityEdges(
    edges: ReadonlyArray<{
      fromRef: EntityRef;
      relation: EntityEdgeRelation;
      toRef: EntityRef;
    }>,
    now = this.#now(),
  ): void {
    if (edges.length === 0) return;
    const db = this.#writableDb();
    const nowIso = now.toISOString();
    this.runInTransaction(() => {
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
    const db = this.#openReadableDb();
    if (!db) return [];
    const outgoing = db
      .prepare(
        "SELECT to_ref AS neighbor FROM entity_edges WHERE from_ref = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(ref, limit) as Array<{ neighbor: string }>;
    const incoming = db
      .prepare(
        "SELECT from_ref AS neighbor FROM entity_edges WHERE to_ref = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(ref, limit) as Array<{ neighbor: string }>;

    const unique = new Set<EntityRef>();
    for (const row of [...outgoing, ...incoming]) {
      unique.add(row.neighbor as EntityRef);
      if (unique.size >= limit) break;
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
    const db = this.#writableDb();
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

  listUnconsumedFrictionEvents(limit = 200): FrictionEventRecord[] {
    const db = this.#openReadableDb();
    if (!db) return [];
    const rows = db
      .prepare(
        `SELECT * FROM friction_events
         WHERE consumed_by_dream_id IS NULL
         ORDER BY event_id ASC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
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
    eventIds: readonly number[],
    dreamId: string,
  ): void {
    if (eventIds.length === 0) return;
    const db = this.#writableDb();
    this.runInTransaction(() => {
      const stmt = db.prepare(
        "UPDATE friction_events SET consumed_by_dream_id = ? WHERE event_id = ?",
      );
      for (const id of eventIds) {
        stmt.run(dreamId, id);
      }
    });
  }

  getRecallHitCounts(): ReadonlyMap<EntityRef, number> {
    const db = this.#openReadableDb();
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

  // =========================================================================
  // Full-Text Turn Search (`turns_fts` + `turns_fts_meta`)
  // =========================================================================

  indexCommittedTurn(input: {
    archived?: boolean;
    assistantText: string;
    binding: SessionBinding;
    botId?: string;
    createdAt: string;
    ownerId: string;
    ownerKind: "epoch" | "job";
    turnId: string;
    userText: string;
  }): void {
    if (!input.userText && !input.assistantText) return;
    const db = this.#writableDb();
    this.runInTransaction(() => {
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
    const db = this.#openReadableDb();
    if (!db) return [];

    const limit = Math.max(1, Math.min(filter?.limit ?? 20, 100));
    const includeArchived = filter?.includeArchived ?? false;
    const targetOwnerId = filter?.sessionId;

    if ([...trimmed].length < 3) {
      const needle = buildSubstringNeedle(trimmed);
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
        ) as Array<{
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
      }>;

      return rows.map((r) => ({
        sessionId: r.bot_id ?? r.owner_id,
        turnId: r.turn_id,
        userText: r.user_text,
        assistantText: r.assistant_text,
        binding: toBinding(r.provider, r.api, r.model),
        archived: r.archived === 1,
        updatedAt: r.created_at,
      }));
    }

    const ftsRows = db
      .prepare(
        `SELECT
           m.owner_id,
           m.bot_id,
           m.provider,
           m.api,
           m.model,
           m.turn_id,
           m.user_text,
           m.assistant_text,
           m.created_at,
           m.archived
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
      ) as Array<{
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
    }>;

    return ftsRows.map((r) => ({
      sessionId: r.bot_id ?? r.owner_id,
      turnId: r.turn_id,
      userText: r.user_text,
      assistantText: r.assistant_text,
      binding: toBinding(r.provider, r.api, r.model),
      archived: r.archived === 1,
      updatedAt: r.created_at,
    }));
  }

  // =========================================================================
  // 3D Cost & Token Accounting (`usage_ledger`)
  // =========================================================================

  recordUsage(input: {
    createdAt?: string;
    estimatedCostUsd: number;
    model: string;
    ownerId: string;
    provider: BackendProvider;
    role: UsageLedgerRole;
    turnId?: string;
    usage: TokenUsage;
  }): UsageLedgerEntry {
    const db = this.#writableDb();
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
    const db = this.#openReadableDb();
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
    const db = this.#openReadableDb();
    if (!db) return [];
    const rows = (
      dayUtc
        ? db
            .prepare(
              `SELECT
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
               WHERE day_utc = ?
               GROUP BY role
               ORDER BY role ASC`,
            )
            .all(dayUtc)
        : db
            .prepare(
              `SELECT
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
               GROUP BY role
               ORDER BY role ASC`,
            )
            .all()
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

  close(): void {
    if (!this.#db) return;
    try {
      this.#db.close();
    } catch {
      // Ignore double-close.
    }
    this.#db = undefined;
    StateStore.#openStores.delete(this);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
