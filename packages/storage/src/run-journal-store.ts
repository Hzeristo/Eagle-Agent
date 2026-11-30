import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Effect, Layer, ManagedRuntime, Semaphore } from "effect";
import {
  extractPlainTurnText,
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  stripRedundantResponseItems,
  summarizeTurnUsage,
  tryPromiseEffect,
  turnPathFromTurns,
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
  type TerminalStatus,
  type TokenUsage,
  type TurnCheckpoint,
  type TurnCommittedRecord,
  type TurnDigestRecord,
  type TurnLineage,
  type TurnOutputCommit,
  type TurnRunStore,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import {
  appendAndSync,
  assertSafeId,
  isErrorCode,
  writeJsonAtomically,
} from "./fs-atomic.js";
import {
  initialMetadata,
  overlayInflightMetadata,
  rebuildSealedMetadata,
} from "./metadata.js";
import {
  isValidRunConfig,
  parseInflight,
  parseJournal,
} from "./parse-journal.js";
import type { StateStore } from "./state-store.js";
import { SessionStateError } from "./state-types.js";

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
  readonly runtime?: {
    readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  };
  readonly stateStore: StateStore;
}

interface ActiveRunEntry {
  baseMetadata: SessionMetadata;
  committedTurnCount: number;
  dirty: boolean;
  location: RunJournalLocation;
  snapshot: InflightTurnSnapshot;
}

function countCommittedTurns(records: readonly JournalRecord[]): number {
  let count = 0;
  for (const r of records) if (r.kind === "turn.committed") count += 1;
  return count;
}

function partialInflightItems(current: InflightTurnSnapshot): NativeItem[] {
  return [
    ...current.prefix,
    ...current.reducedItems,
    ...current.toolResults.map((tool) => tool.item),
  ];
}

function setUsageSlot(
  existing: readonly (TokenUsage | null)[] | undefined,
  interactionIndex: number,
  usage: TokenUsage,
): (TokenUsage | null)[] {
  const slots = [...(existing ?? [])];
  while (slots.length < interactionIndex) slots.push(null);
  slots[interactionIndex] = usage;
  return slots;
}

function buildInitialInflightTurn(
  id: string,
  turnId: string,
  snapshot: StoredSessionSnapshot,
  items: NativeItem[],
  configuration: RunConfigurationSnapshot,
  lineage: TurnLineage | undefined,
  now: Date,
): InflightTurnSnapshot {
  if (snapshot.metadata.activeTurnId !== undefined) {
    throw new SessionStateError(
      `Session ${id} already has active turn ${snapshot.metadata.activeTurnId}`,
      "conflict",
    );
  }
  const turns = resolveTurns(snapshot.records);
  const knownTurnIds = new Set(turns.map((turn) => turn.turnId));
  if (
    lineage !== undefined &&
    lineage.parentTurnId !== null &&
    !knownTurnIds.has(lineage.parentTurnId)
  ) {
    throw new SessionStateError(
      `Turn ${turnId} references an unknown parent`,
      "invalid_input",
    );
  }
  if (
    !isValidRunConfig(
      configuration,
      snapshot.metadata.binding.provider,
      knownTurnIds,
    )
  ) {
    throw new SessionStateError(
      "Invalid request configuration for session provider",
      "invalid_input",
    );
  }
  const startedAt = now.toISOString();
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: id,
    turnId,
    startedAt,
    updatedAt: startedAt,
    lineage: lineage ?? { parentTurnId: latestCompletedTurnIdFromTurns(turns) },
    configuration,
    inputItems: items,
    interactionIndex: 0,
    status: "queued",
    eventIndex: -1,
    lastSequenceNumber: -1,
    prefix: [],
    reducedItems: [],
    toolResults: [],
  };
}

function applyTurnCheckpoint(
  current: InflightTurnSnapshot,
  checkpoint: TurnCheckpoint,
  now: Date,
): { acquiredResponseId: boolean; updated: InflightTurnSnapshot } {
  if (
    checkpoint.interactionIndex !== undefined &&
    checkpoint.interactionIndex !== current.interactionIndex
  ) {
    throw new SessionStateError(
      "Provider event lost interaction ownership",
      "turn_ownership_lost",
    );
  }
  const nextResponseId = checkpoint.responseId ?? current.responseId;
  const acquiredResponseId =
    current.responseId === undefined && nextResponseId !== undefined;
  const nextSequence =
    checkpoint.sequenceNumber === undefined
      ? current.lastSequenceNumber
      : Math.max(current.lastSequenceNumber, checkpoint.sequenceNumber);
  const nextProviderEventId =
    checkpoint.providerEventId ?? current.providerEventId;
  const nextInteractionUsages =
    checkpoint.usage !== undefined
      ? setUsageSlot(
          current.interactionUsages,
          current.interactionIndex,
          checkpoint.usage,
        )
      : current.interactionUsages;

  return {
    acquiredResponseId,
    updated: {
      ...current,
      status: checkpoint.status === "idle" ? current.status : checkpoint.status,
      eventIndex: current.eventIndex + 1,
      lastSequenceNumber: nextSequence,
      ...(nextResponseId === undefined ? {} : { responseId: nextResponseId }),
      ...(nextProviderEventId === undefined
        ? {}
        : { providerEventId: nextProviderEventId }),
      ...(nextInteractionUsages === undefined
        ? {}
        : { interactionUsages: nextInteractionUsages }),
      ...(checkpoint.reducedItems === undefined
        ? {}
        : { reducedItems: checkpoint.reducedItems }),
      ...(checkpoint.providerState === undefined
        ? {}
        : { providerState: checkpoint.providerState }),
      ...(checkpoint.diagnostic === undefined
        ? {}
        : { diagnostic: checkpoint.diagnostic }),
      updatedAt: now.toISOString(),
    },
  };
}

/**
 * Schema v4 `TurnRunStore` over `bots/<botId>/epochs/<epochId>/turns.jsonl`,
 * `jobs/<jobId>/turns.jsonl`, and ephemeral scratch runs (`DreamRunner`).
 * Serializes per-run mutations via `effect/Semaphore` with zero idle V8 heap retention.
 */
export class RunJournalStore implements TurnRunStore {
  readonly rootDirectory: string;
  readonly #stateStore: StateStore;
  readonly #now: () => Date;
  readonly #runtime: {
    readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  };
  readonly #onTurnCommitted:
    | ((event: RunTurnCommittedHookEvent) => void)
    | undefined;
  readonly #ephemeralRuns = new Map<string, string>();
  readonly #locks = new Map<
    string,
    { count: number; readonly sem: Semaphore.Semaphore }
  >();
  readonly #active = new Map<string, ActiveRunEntry>();

  constructor(options: RunJournalStoreOptions) {
    this.rootDirectory = options.stateStore.rootDirectory;
    this.#stateStore = options.stateStore;
    this.#now = options.now ?? (() => new Date());
    this.#runtime = options.runtime ?? ManagedRuntime.make(Layer.empty);
    this.#onTurnCommitted = options.onTurnCommitted;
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
    this.#ephemeralRuns.set(runId, path.resolve(directory));
    return () => {
      this.#ephemeralRuns.delete(runId);
      this.#active.delete(runId);
    };
  }

  getActiveInflightUsages(
    runId: string,
  ): readonly (TokenUsage | null)[] | undefined {
    return this.#active.get(runId)?.snapshot.interactionUsages;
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
    return this.#withLock(runId, async () => {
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
      const journalFile = path.join(directory, "turns.jsonl");
      try {
        await stat(journalFile);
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
      await appendAndSync(journalFile, created);
      return initialMetadata(runId, created);
    });
  }

  async getMetadata(runId: string): Promise<SessionMetadata> {
    await this.#waitForPendingLock(runId);
    const active = this.#active.get(runId);
    if (active) {
      return overlayInflightMetadata(active.baseMetadata, active.snapshot);
    }
    return (await this.#loadRunReadOnly(runId)).snapshot.metadata;
  }

  async readJournal(runId: string): Promise<JournalRecord[]> {
    await this.#waitForPendingLock(runId);
    const loc = this.resolveLocation(runId);
    const raw = await readFile(path.join(loc.directory, "turns.jsonl"), "utf8");
    return parseJournal(raw, runId);
  }

  async inspectRun(runId: string): Promise<StoredSessionSnapshot> {
    await this.#waitForPendingLock(runId);
    return (await this.#loadRunReadOnly(runId)).snapshot;
  }

  async beginTurn(
    runId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#withLock(runId, async () => {
      const { location, snapshot } = await this.#loadRunReadOnly(runId);
      const inflight = buildInitialInflightTurn(
        runId,
        turnId,
        snapshot,
        items,
        configuration,
        lineage,
        now,
      );
      await writeJsonAtomically(
        path.join(location.directory, "inflight.json"),
        inflight,
      );
      this.#active.set(runId, {
        baseMetadata: snapshot.metadata,
        committedTurnCount: countCommittedTurns(snapshot.records),
        dirty: false,
        location,
        snapshot: inflight,
      });
      this.#syncActiveTurnPointer(location, inflight.turnId);
      return overlayInflightMetadata(snapshot.metadata, inflight);
    });
  }

  async checkpointTurn(
    runId: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#withLock(runId, async () => {
      const entry = await this.#requireActiveTurn(runId, turnId);
      const { acquiredResponseId, updated } = applyTurnCheckpoint(
        entry.snapshot,
        checkpoint,
        now,
      );
      entry.snapshot = updated;
      if (acquiredResponseId || checkpoint.flush === true) {
        return this.#flushInflightSnapshot(entry);
      }
      entry.dirty = true;
      return overlayInflightMetadata(entry.baseMetadata, updated);
    });
  }

  async flushTurn(
    runId: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined> {
    return this.#withLock(runId, async () => {
      const entry = this.#active.get(runId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      if (entry.dirty) return this.#flushInflightSnapshot(entry);
      return overlayInflightMetadata(entry.baseMetadata, entry.snapshot);
    });
  }

  async beginInteraction(
    runId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#withLock(runId, async () => {
      const entry = await this.#requireActiveTurn(runId, turnId);
      const current = entry.snapshot;
      if (interactionIndex !== current.interactionIndex + 1) {
        throw new SessionStateError(
          "Interaction continuation lost turn ownership",
          "turn_ownership_lost",
        );
      }
      const {
        responseId: _oldResponseId,
        providerEventId: _oldProviderEventId,
        providerState: _oldProviderState,
        diagnostic: _oldDiagnostic,
        ...stable
      } = current;
      entry.snapshot = {
        ...stable,
        interactionIndex,
        configuration,
        prefix,
        reducedItems: [],
        toolResults: [],
        lastSequenceNumber: -1,
        eventIndex: current.eventIndex + 1,
        status: "queued",
        updatedAt: now.toISOString(),
      };
      return this.#flushInflightSnapshot(entry);
    });
  }

  async recordToolResult(
    runId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#withLock(runId, async () => {
      const entry = await this.#requireActiveTurn(runId, turnId);
      const current = entry.snapshot;
      if (current.interactionIndex !== interactionIndex) {
        throw new SessionStateError(
          "Tool result lost turn ownership",
          "turn_ownership_lost",
        );
      }
      if (current.toolResults.some((existing) => existing.callId === callId)) {
        return overlayInflightMetadata(entry.baseMetadata, current);
      }
      entry.snapshot = {
        ...current,
        eventIndex: current.eventIndex + 1,
        toolResults: [...current.toolResults, { callId, item }],
        updatedAt: now.toISOString(),
      };
      return this.#flushInflightSnapshot(entry);
    });
  }

  async recordTurnOutput(
    runId: string,
    turnId: string,
    output: TurnOutputCommit,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#withLock(runId, async () => {
      const entry = await this.#requireActiveTurn(runId, turnId);
      const current = entry.snapshot;
      if (
        output.interactionIndex !== undefined &&
        output.interactionIndex !== current.interactionIndex
      ) {
        throw new SessionStateError(
          "Output commit lost interaction ownership",
          "turn_ownership_lost",
        );
      }
      return this.#sealActiveTurn(
        runId,
        entry,
        this.#buildCommittedRecord(runId, turnId, current, output.now ?? now, {
          status: output.status,
          outputItems: output.items,
          responseId: output.responseId ?? current.responseId,
          response: stripRedundantResponseItems(output.response),
          error: current.diagnostic,
        }),
        output.usage,
      );
    });
  }

  async stopTurn(
    runId: string,
    turnId: string,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.#withLock(runId, async () => {
      const entry = await this.#findActiveTurn(runId);
      if (!entry || entry.snapshot.turnId !== turnId) {
        return (await this.#loadRunReadOnly(runId)).snapshot.metadata;
      }
      const current = entry.snapshot;
      return this.#sealActiveTurn(
        runId,
        entry,
        this.#buildCommittedRecord(runId, turnId, current, now, {
          status: "cancelled",
          outputItems: partialInflightItems(current),
          response: { localStop: true },
          responseId: current.responseId,
        }),
      );
    });
  }

  async abortTurnIfActive(
    runId: string,
    turnId: string,
    error: JsonObject,
    now = this.#now(),
  ): Promise<SessionMetadata | undefined> {
    return this.#withLock(runId, async () => {
      const entry = await this.#findActiveTurn(runId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      if (entry.snapshot.responseId !== undefined) {
        throw new SessionStateError(
          `Cannot abort ${turnId} after response ${entry.snapshot.responseId} was created`,
          "conflict",
        );
      }
      return this.#sealActiveTurn(
        runId,
        entry,
        this.#buildCommittedRecord(runId, turnId, entry.snapshot, now, {
          status: "failed",
          outputItems: [],
          error,
          aborted: true,
        }),
      );
    });
  }

  async failTurnIfActive(
    runId: string,
    turnId: string,
    error: JsonObject,
    now = this.#now(),
  ): Promise<SessionMetadata | undefined> {
    return this.#withLock(runId, async () => {
      const entry = await this.#findActiveTurn(runId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      const current = entry.snapshot;
      return this.#sealActiveTurn(
        runId,
        entry,
        this.#buildCommittedRecord(runId, turnId, current, now, {
          status: "failed",
          outputItems: partialInflightItems(current),
          error,
          responseId: current.responseId,
        }),
      );
    });
  }

  async setTurnDigest(
    runId: string,
    turnId: string,
    digest: string,
    options: { now?: Date; usage?: TokenUsage } = {},
  ): Promise<boolean> {
    const clean = digest.trim();
    if (!clean || clean.length > 4000) {
      throw new SessionStateError(
        "Turn digest must be 1 to 4000 non-empty characters",
        "invalid_input",
      );
    }
    return this.#withLock(runId, async () => {
      const { location, snapshot } = await this.#loadRunReadOnly(runId);
      if (location.archived) return false;
      const turns = resolveTurns(snapshot.records, snapshot.inflight);
      const target = turns.find((turn) => turn.turnId === turnId);
      if (
        !target ||
        target.status !== "completed" ||
        target.digest !== undefined
      ) {
        return false;
      }
      for (const turn of turns) {
        const watermarkId = turn.configuration.foldedThroughTurnId;
        if (
          typeof watermarkId === "string" &&
          turnPathFromTurns(turns, watermarkId).some(
            (e) => e.turnId === turnId,
          )
        ) {
          return false;
        }
      }

      const record: TurnDigestRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.digest",
        sessionId: runId,
        turnId,
        at: (options.now ?? this.#now()).toISOString(),
        digest: clean,
        ...(options.usage === undefined ? {} : { usage: options.usage }),
      };
      await appendAndSync(path.join(location.directory, "turns.jsonl"), record);
      return true;
    });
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
    return this.#withLock(runId, async () => {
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
      return (await this.#loadRunReadOnly(runId)).snapshot.metadata;
    });
  }

  #withLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.#runtime.runPromise(
      Effect.suspend(() => {
        try {
          assertSafeId(id);
        } catch (error) {
          return Effect.fail(error);
        }
        let lock = this.#locks.get(id);
        if (!lock) {
          lock = { count: 0, sem: Semaphore.makeUnsafe(1) };
          this.#locks.set(id, lock);
        }
        lock.count += 1;
        const held = lock;
        return held.sem.withPermits(1)(tryPromiseEffect(work)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              held.count -= 1;
              if (held.count === 0 && this.#locks.get(id) === held) {
                this.#locks.delete(id);
              }
            }),
          ),
        );
      }),
    );
  }

  async #waitForPendingLock(id: string): Promise<void> {
    assertSafeId(id);
    if (!this.#locks.has(id)) return;
    await this.#withLock(id, () => Promise.resolve());
  }

  async #flushInflightSnapshot(entry: ActiveRunEntry): Promise<SessionMetadata> {
    await writeJsonAtomically(
      path.join(entry.location.directory, "inflight.json"),
      entry.snapshot,
    );
    entry.dirty = false;
    return overlayInflightMetadata(entry.baseMetadata, entry.snapshot);
  }

  #buildCommittedRecord(
    runId: string,
    turnId: string,
    current: InflightTurnSnapshot,
    at: Date,
    fields: {
      aborted?: true;
      error?: JsonObject | undefined;
      outputItems: NativeItem[];
      response?: JsonObject | undefined;
      responseId?: string | undefined;
      status: TerminalStatus;
    },
  ): TurnCommittedRecord {
    return {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: runId,
      turnId,
      startedAt: current.startedAt,
      at: at.toISOString(),
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      status: fields.status,
      outputItems: fields.outputItems,
      ...(fields.responseId === undefined
        ? {}
        : { responseId: fields.responseId }),
      ...(fields.response === undefined ? {} : { response: fields.response }),
      ...(fields.error === undefined ? {} : { error: fields.error }),
      ...(fields.aborted ? { aborted: true } : {}),
    };
  }

  async #sealActiveTurn(
    runId: string,
    entry: ActiveRunEntry,
    committed: TurnCommittedRecord,
    finalSlotUsage?: TokenUsage,
  ): Promise<SessionMetadata> {
    const journalFile = path.join(entry.location.directory, "turns.jsonl");
    const inflightFile = path.join(entry.location.directory, "inflight.json");
    const slots =
      finalSlotUsage !== undefined
        ? setUsageSlot(
            entry.snapshot.interactionUsages,
            entry.snapshot.interactionIndex,
            finalSlotUsage,
          )
        : entry.snapshot.interactionUsages;
    const turnUsage =
      committed.usage ?? (slots ? summarizeTurnUsage(slots) : undefined);

    const finalRecord: TurnCommittedRecord = {
      ...committed,
      ...(entry.snapshot.lastSequenceNumber >= 0
        ? { lastSequenceNumber: entry.snapshot.lastSequenceNumber }
        : {}),
      ...(entry.snapshot.eventIndex + 1 >= 0
        ? { lastEventIndex: entry.snapshot.eventIndex + 1 }
        : {}),
      ...(turnUsage === undefined ? {} : { usage: turnUsage }),
    };

    await appendAndSync(journalFile, finalRecord);
    await rm(inflightFile, { force: true });
    this.#active.delete(runId);

    const {
      activeTurnId: _finishedTurnId,
      interactionIndex: _finishedInteraction,
      providerEventId: _finishedEventId,
      responseId: _oldResponseId,
      ...base
    } = entry.baseMetadata;
    const nextMeta: SessionMetadata = {
      ...base,
      ...(finalRecord.responseId === undefined
        ? {}
        : { responseId: finalRecord.responseId }),
      lastEventIndex: entry.snapshot.eventIndex + 1,
      lastSequenceNumber: entry.snapshot.lastSequenceNumber,
      status: finalRecord.status,
      updatedAt:
        finalRecord.at.localeCompare(base.updatedAt) < 0
          ? base.updatedAt
          : finalRecord.at,
    };

    const turnCount = entry.committedTurnCount + 1;
    if (entry.location.kind !== "ephemeral") {
      const { userText, assistantText } = extractPlainTurnText(
        finalRecord,
        nextMeta.binding.provider,
      );
      this.#syncSealedTurnState(
        entry.location,
        nextMeta.binding,
        finalRecord,
        turnCount,
        userText,
        assistantText,
      );
      this.#onTurnCommitted?.({
        runId,
        kind: entry.location.kind,
        ...(entry.location.botId ? { botId: entry.location.botId } : {}),
        provider: nextMeta.binding.provider,
        model: nextMeta.binding.model,
        record: finalRecord,
        turnCount,
        ...(finalRecord.configuration.foldedThroughTurnId !== undefined
          ? {
              foldedThroughTurnId:
                finalRecord.configuration.foldedThroughTurnId,
            }
          : {}),
        userText,
        assistantText,
      });
    }

    return nextMeta;
  }

  async #requireActiveTurn(
    runId: string,
    turnId: string,
  ): Promise<ActiveRunEntry> {
    const entry = await this.#findActiveTurn(runId);
    if (!entry || entry.snapshot.turnId !== turnId) {
      throw new SessionStateError(
        `Turn ${turnId} is not active for session ${runId}`,
        "turn_ownership_lost",
      );
    }
    return entry;
  }

  async #findActiveTurn(runId: string): Promise<ActiveRunEntry | undefined> {
    const inMemory = this.#active.get(runId);
    if (inMemory) return inMemory;
    const loaded = await this.#loadRunReadOnly(runId);
    if (!loaded.snapshot.inflight) return undefined;
    const entry: ActiveRunEntry = {
      baseMetadata: rebuildSealedMetadata(runId, loaded.snapshot.records),
      committedTurnCount: countCommittedTurns(loaded.snapshot.records),
      dirty: false,
      location: loaded.location,
      snapshot: loaded.snapshot.inflight,
    };
    this.#active.set(runId, entry);
    return entry;
  }

  async #loadRunReadOnly(runId: string): Promise<{
    location: RunJournalLocation;
    snapshot: StoredSessionSnapshot;
  }> {
    const location = this.resolveLocation(runId);
    const rawJournal = await readFile(
      path.join(location.directory, "turns.jsonl"),
      "utf8",
    );
    const records = parseJournal(rawJournal, runId);
    const baseMetadata = rebuildSealedMetadata(runId, records);

    const active = this.#active.get(runId);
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
        const rawInflight = await readFile(
          path.join(location.directory, "inflight.json"),
          "utf8",
        );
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
    const patch = {
      activeTurnId: null,
      turnCount,
      ...(committed.configuration.foldedThroughTurnId !== undefined
        ? { foldedThroughTurnId: committed.configuration.foldedThroughTurnId }
        : {}),
      updatedAt: committed.at,
    };
    if (location.kind === "epoch") {
      this.#stateStore.updateEpoch(location.runId, patch);
      if (location.botId) {
        this.#stateStore.recordEpochTurn(
          location.botId,
          committed.turnId,
          location.runId,
          committed.at,
        );
      }
    } else {
      this.#stateStore.updateJob(location.runId, patch);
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
