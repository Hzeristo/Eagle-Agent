import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  extractPlainTurnText,
  JOURNAL_SCHEMA_VERSION,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type RunConfigurationSnapshot,
  type SessionBinding,
  type SessionCreatedRecord,
  type SessionMetadata,
  type SessionSearchHit,
  type SessionTitledRecord,
  type SessionTitleSource,
  type StoredSessionSnapshot,
  type TokenUsage,
  type TurnCheckpoint,
  type TurnCommittedRecord,
  type TurnLineage,
  type TurnOutputCommit,
  type TurnRunStore,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import { SessionStateError } from "./state-types.js";
import { appendAndSync, assertSafeId, isErrorCode } from "./fs-atomic.js";
import { JournalTurnEngine } from "./journal-turn-engine.js";
import {
  initialMetadata,
  overlayInflightMetadata,
  rebuildSealedMetadata,
} from "./metadata.js";
import { parseInflight, parseJournal } from "./parse-journal.js";
import type { StateStore } from "./state-store.js";

export interface RunJournalLocation {
  readonly archived: boolean;
  readonly botId?: string;
  readonly directory: string;
  readonly kind: "epoch" | "job" | "ephemeral";
  readonly runId: string;
}

export interface RunTurnCommittedHookEvent {
  readonly assistantText: string;
  readonly botId?: string;
  readonly foldedThroughTurnId?: string | null;
  readonly kind: "epoch" | "job";
  readonly model: string;
  readonly provider: BackendProvider;
  readonly record: TurnCommittedRecord;
  readonly runId: string;
  readonly turnCount: number;
  readonly userText: string;
}

export interface RunJournalStoreOptions {
  readonly now?: () => Date;
  readonly onTurnCommitted?: (event: RunTurnCommittedHookEvent) => void;
  readonly stateStore: StateStore;
}

/**
 * Schema v4 `TurnRunStore` over `bots/<botId>/epochs/<epochId>/turns.jsonl`,
 * `jobs/<jobId>/turns.jsonl`, and ephemeral scratch runs (`DreamRunner`).
 */
export class RunJournalStore implements TurnRunStore {
  readonly rootDirectory: string;
  readonly #stateStore: StateStore;
  readonly #now: () => Date;
  readonly #onTurnCommitted:
    | ((event: RunTurnCommittedHookEvent) => void)
    | undefined;
  readonly #ephemeralRuns = new Map<string, string>();
  readonly #engine: JournalTurnEngine<RunJournalLocation>;

  constructor(options: RunJournalStoreOptions) {
    this.rootDirectory = options.stateStore.rootDirectory;
    this.#stateStore = options.stateStore;
    this.#now = options.now ?? (() => new Date());
    this.#onTurnCommitted = options.onTurnCommitted;

    this.#engine = new JournalTurnEngine<RunJournalLocation>({
      now: this.#now,
      loadUnlocked: async (runId) => {
        const loaded = await this.#loadRunReadOnly(runId);
        return {
          archived: loaded.location.archived,
          context: loaded.location,
          inflightPath: path.join(loaded.location.directory, "inflight.json"),
          journalPath: path.join(loaded.location.directory, "turns.jsonl"),
          snapshot: loaded.snapshot,
        };
      },
      resolvePathsFromContext: (_runId, location) => ({
        archived: location.archived,
        inflightPath: path.join(location.directory, "inflight.json"),
        journalPath: path.join(location.directory, "turns.jsonl"),
      }),
      onTurnBegun: ({ context, inflight }) => {
        this.#syncActiveTurnPointer(context, inflight.turnId);
      },
      onTurnSealed: ({ id, context, committed, metadata, turnCount }) => {
        if (context.kind === "ephemeral") return;
        const { userText, assistantText } = extractPlainTurnText(
          committed,
          metadata.binding.provider,
        );
        this.#syncSealedTurnState(
          context,
          metadata.binding,
          committed,
          turnCount,
          userText,
          assistantText,
        );
        this.#onTurnCommitted?.({
          runId: id,
          kind: context.kind,
          ...(context.botId ? { botId: context.botId } : {}),
          provider: metadata.binding.provider,
          model: metadata.binding.model,
          record: committed,
          turnCount,
          ...(committed.configuration.foldedThroughTurnId !== undefined
            ? {
                foldedThroughTurnId:
                  committed.configuration.foldedThroughTurnId,
              }
            : {}),
          userText,
          assistantText,
        });
      },
    });
  }

  epochDirectory(botId: string, epochId: string): string {
    assertSafeId(botId);
    assertSafeId(epochId);
    return path.join(this.rootDirectory, "bots", botId, "epochs", epochId);
  }

  jobDirectory(jobId: string): string {
    assertSafeId(jobId);
    return path.join(this.rootDirectory, "jobs", jobId);
  }

  journalPath(runId: string): string {
    return path.join(this.resolveLocation(runId).directory, "turns.jsonl");
  }

  inflightPath(runId: string): string {
    return path.join(this.resolveLocation(runId).directory, "inflight.json");
  }

  registerEphemeralRun(runId: string, directory: string): () => void {
    assertSafeId(runId);
    const resolved = path.resolve(directory);
    this.#ephemeralRuns.set(runId, resolved);
    return () => {
      this.#ephemeralRuns.delete(runId);
      this.#engine.evictActive(runId);
    };
  }

  getActiveInflightUsages(
    runId: string,
  ): readonly (TokenUsage | null)[] | undefined {
    return this.#engine.getActiveInflightUsages(runId);
  }

  resolveLocation(runId: string): RunJournalLocation {
    assertSafeId(runId);
    const ephemeralDir = this.#ephemeralRuns.get(runId);
    if (ephemeralDir !== undefined) {
      return {
        runId,
        kind: "ephemeral",
        archived: false,
        directory: ephemeralDir,
      };
    }
    const epoch = this.#stateStore.getEpoch(runId);
    if (epoch) {
      assertSafeId(epoch.botId);
      assertSafeId(epoch.epochId);
      return {
        runId,
        kind: "epoch",
        botId: epoch.botId,
        archived: epoch.status === "archived",
        directory: path.join(
          this.rootDirectory,
          "bots",
          epoch.botId,
          "epochs",
          epoch.epochId,
        ),
      };
    }
    const job = this.#stateStore.getJob(runId);
    if (job) {
      assertSafeId(job.jobId);
      return {
        runId,
        kind: "job",
        archived: false,
        directory: path.join(this.rootDirectory, "jobs", job.jobId),
      };
    }
    throw Object.assign(new Error(`ENOENT: unknown v4 run '${runId}'`), {
      code: "ENOENT",
    });
  }

  async searchTurns(
    query: string,
    filter?: TurnSearchFilter,
  ): Promise<SessionSearchHit[]> {
    return this.#stateStore.searchTurns(query, filter);
  }

  async createRunJournal(
    runId: string,
    binding: SessionBinding,
    nowOrOptions?: Date | { directory?: string; now?: Date },
  ): Promise<SessionMetadata> {
    return this.#engine.withLock(runId, async () => {
      const explicitDir =
        nowOrOptions && !(nowOrOptions instanceof Date)
          ? nowOrOptions.directory
          : undefined;
      const now =
        nowOrOptions instanceof Date
          ? nowOrOptions
          : (nowOrOptions?.now ?? this.#now());
      const directory = explicitDir ?? this.resolveLocation(runId).directory;
      await mkdir(directory, { recursive: true });
      const journalPath = path.join(directory, "turns.jsonl");
      try {
        await stat(journalPath);
        throw new SessionStateError(
          `Run journal '${runId}' already exists`,
          "conflict",
        );
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }

      const created: SessionCreatedRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: runId,
        binding,
        at: now.toISOString(),
      };
      await appendAndSync(journalPath, created);
      return initialMetadata(runId, created);
    });
  }

  async getMetadata(runId: string): Promise<SessionMetadata> {
    await this.#engine.waitForPendingLock(runId);
    const active = this.#engine.getActiveEntry(runId);
    if (active) {
      return overlayInflightMetadata(active.baseMetadata, active.snapshot);
    }
    const loaded = await this.#loadRunReadOnly(runId);
    return loaded.snapshot.metadata;
  }

  async readJournal(runId: string): Promise<JournalRecord[]> {
    await this.#engine.waitForPendingLock(runId);
    const loc = this.resolveLocation(runId);
    const raw = await readFile(path.join(loc.directory, "turns.jsonl"), "utf8");
    return parseJournal(raw, runId);
  }

  async inspectRun(runId: string): Promise<StoredSessionSnapshot> {
    await this.#engine.waitForPendingLock(runId);
    const loaded = await this.#loadRunReadOnly(runId);
    return loaded.snapshot;
  }

  async beginTurn(
    runId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#engine.beginTurn(
      runId,
      turnId,
      items,
      configuration,
      lineage,
      now,
    );
  }

  async checkpointTurn(
    runId: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#engine.checkpointTurn(runId, turnId, checkpoint, now);
  }

  async flushTurn(
    runId: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined> {
    return this.#engine.flushTurn(runId, turnId);
  }

  async beginInteraction(
    runId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    return this.#engine.beginInteraction(
      runId,
      turnId,
      interactionIndex,
      prefix,
      configuration,
    );
  }

  async recordToolResult(
    runId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#engine.recordToolResult(
      runId,
      turnId,
      interactionIndex,
      callId,
      item,
      now,
    );
  }

  async recordTurnOutput(
    runId: string,
    turnId: string,
    output: TurnOutputCommit,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#engine.recordTurnOutput(runId, turnId, output, now);
  }

  async stopTurn(
    runId: string,
    turnId: string,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#engine.stopTurn(
      runId,
      turnId,
      async () => (await this.#loadRunReadOnly(runId)).snapshot.metadata,
      now,
    );
  }

  async abortTurnIfActive(
    runId: string,
    turnId: string,
    error: JsonObject,
    now = this.#now(),
  ): Promise<SessionMetadata | undefined> {
    return this.#engine.abortTurnIfActive(runId, turnId, error, now);
  }

  async failTurnIfActive(
    runId: string,
    turnId: string,
    error: JsonObject,
    now = this.#now(),
  ): Promise<SessionMetadata | undefined> {
    return this.#engine.failTurnIfActive(runId, turnId, error, now);
  }

  async setTurnDigest(
    runId: string,
    turnId: string,
    digest: string,
    options?: { now?: Date; usage?: TokenUsage },
  ): Promise<boolean> {
    return this.#engine.setTurnDigest(runId, turnId, digest, options);
  }

  async setRunTitle(
    runId: string,
    title: string,
    source: SessionTitleSource,
    options?: {
      now?: Date;
      onlyIfNotUserTitled?: boolean;
      usage?: TokenUsage;
    },
  ): Promise<SessionMetadata> {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new SessionStateError(
        "Run title must not be empty",
        "invalid_input",
      );
    }
    return this.#engine.withLock(runId, async () => {
      const loaded = await this.#loadRunReadOnly(runId);
      if (
        options?.onlyIfNotUserTitled === true &&
        loaded.snapshot.metadata.titleSource === "user"
      ) {
        return loaded.snapshot.metadata;
      }
      const record: SessionTitledRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.titled",
        sessionId: runId,
        at: (options?.now ?? this.#now()).toISOString(),
        title: cleanTitle,
        source,
        ...(options?.usage === undefined ? {} : { usage: options.usage }),
      };
      await appendAndSync(
        path.join(loaded.location.directory, "turns.jsonl"),
        record,
      );
      const reloaded = await this.#loadRunReadOnly(runId);
      return reloaded.snapshot.metadata;
    });
  }

  async #loadRunReadOnly(runId: string): Promise<{
    location: RunJournalLocation;
    snapshot: StoredSessionSnapshot;
  }> {
    const location = this.resolveLocation(runId);
    const journalPath = path.join(location.directory, "turns.jsonl");
    const inflightPath = path.join(location.directory, "inflight.json");
    const rawJournal = await readFile(journalPath, "utf8");
    const records = parseJournal(rawJournal, runId);
    const baseMetadata = rebuildSealedMetadata(runId, records);

    const active = this.#engine.getActiveEntry(runId);
    let inflight: InflightTurnSnapshot | undefined;
    if (active) {
      active.baseMetadata = baseMetadata;
      inflight = active.snapshot;
    } else {
      const committedIds = new Set<string>();
      for (const r of records) {
        if (r.kind === "turn.committed") committedIds.add(r.turnId);
      }
      try {
        const rawInflight = await readFile(inflightPath, "utf8");
        inflight = parseInflight(
          rawInflight,
          runId,
          baseMetadata.binding.provider,
          committedIds,
        );
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }
    }

    const metadata = inflight
      ? overlayInflightMetadata(baseMetadata, inflight)
      : baseMetadata;

    return {
      location,
      snapshot: {
        metadata,
        records,
        ...(inflight ? { inflight } : {}),
        archived: location.archived,
      },
    };
  }

  #syncActiveTurnPointer(location: RunJournalLocation, turnId: string): void {
    if (!this.#stateStore.isOpen || location.kind === "ephemeral") return;
    if (location.kind === "epoch") {
      this.#stateStore.updateEpoch(location.runId, { activeTurnId: turnId });
    } else {
      this.#stateStore.updateJob(location.runId, { activeTurnId: turnId });
    }
  }

  #syncSealedTurnState(
    location: RunJournalLocation,
    binding: SessionBinding,
    committed: TurnCommittedRecord,
    turnCount: number,
    userText: string,
    assistantText: string,
  ): void {
    if (!this.#stateStore.isOpen || location.kind === "ephemeral") return;
    if (location.kind === "epoch") {
      this.#stateStore.updateEpoch(location.runId, {
        activeTurnId: null,
        turnCount,
        ...(committed.configuration.foldedThroughTurnId !== undefined
          ? { foldedThroughTurnId: committed.configuration.foldedThroughTurnId }
          : {}),
        updatedAt: committed.at,
      });
      if (location.botId) {
        this.#stateStore.recordEpochTurn(
          location.botId,
          committed.turnId,
          location.runId,
          committed.at,
        );
      }
    } else {
      this.#stateStore.updateJob(location.runId, {
        activeTurnId: null,
        turnCount,
        ...(committed.configuration.foldedThroughTurnId !== undefined
          ? { foldedThroughTurnId: committed.configuration.foldedThroughTurnId }
          : {}),
        updatedAt: committed.at,
      });
    }

    if (committed.status === "completed") {
      this.#stateStore.indexCommittedTurn({
        ownerKind: location.kind,
        ownerId: location.runId,
        ...(location.botId ? { botId: location.botId } : {}),
        binding,
        turnId: committed.turnId,
        userText,
        assistantText,
        createdAt: committed.at,
        archived: location.archived,
      });
    }
  }
}
