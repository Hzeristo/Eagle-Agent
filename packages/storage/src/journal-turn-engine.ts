import { rm } from "node:fs/promises";
import {
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  stripRedundantResponseItems,
  summarizeTurnUsage,
  turnPathFromTurns,
  type InflightTurnSnapshot,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type ResolvedTurn,
  type RunConfigurationSnapshot,
  type SessionMetadata,
  type StoredSessionSnapshot,
  type TokenUsage,
  type TurnCheckpoint,
  type TurnCommittedRecord,
  type TurnDigestRecord,
  type TurnLineage,
  type TurnOutputCommit,
} from "@mas-chat/protocol";
import { SessionStateError } from "./state-types.js";
import {
  appendAndSync,
  assertSafeId,
  writeJsonAtomically,
} from "./fs-atomic.js";
import { overlayInflightMetadata, rebuildSealedMetadata } from "./metadata.js";
import { isValidRunConfig } from "./parse-journal.js";

export interface ActiveJournalTurn<TContext> {
  baseMetadata: SessionMetadata;
  committedTurnCount: number;
  context: TContext;
  dirty: boolean;
  snapshot: InflightTurnSnapshot;
}

export interface LoadedJournalRun<TContext> {
  readonly archived: boolean;
  readonly context: TContext;
  readonly inflightPath: string;
  readonly journalPath: string;
  readonly snapshot: StoredSessionSnapshot;
}

export interface JournalTurnEngineAdapter<TContext> {
  readonly loadUnlocked: (id: string) => Promise<LoadedJournalRun<TContext>>;
  readonly now?: () => Date;
  readonly onDigestAppended?: (event: {
    active: ActiveJournalTurn<TContext> | undefined;
    id: string;
    journalMtimeMs: number;
    journalSize: number;
    loaded: LoadedJournalRun<TContext>;
    turns: readonly ResolvedTurn[];
  }) => void;
  readonly onInflightFlushed?: (event: {
    context: TContext;
    id: string;
    inflight: InflightTurnSnapshot;
    metadata: SessionMetadata;
  }) => void;
  readonly onTurnBegun?: (event: {
    context: TContext;
    id: string;
    inflight: InflightTurnSnapshot;
    metadata: SessionMetadata;
    records: readonly JournalRecord[];
  }) => void;
  readonly onTurnSealed: (event: {
    committed: TurnCommittedRecord;
    context: TContext;
    id: string;
    journalMtimeMs: number;
    journalSize: number;
    metadata: SessionMetadata;
    turnCount: number;
  }) => void;
  readonly resolvePathsFromContext: (
    id: string,
    context: TContext,
  ) => {
    archived: boolean;
    inflightPath: string;
    journalPath: string;
  };
}

function countCommittedTurns(records: readonly JournalRecord[]): number {
  let count = 0;
  for (const record of records) {
    if (record.kind === "turn.committed") count += 1;
  }
  return count;
}

class KeyedAsyncLock {
  readonly #locks = new Map<string, Promise<void>>();

  async waitForPending(id: string): Promise<void> {
    assertSafeId(id);
    const pending = this.#locks.get(id);
    if (pending) await pending;
  }

  async withLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    assertSafeId(id);
    const previous = this.#locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => gate);
    this.#locks.set(id, chain);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.#locks.get(id) === chain) {
        this.#locks.delete(id);
      }
    }
  }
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
  const resolvedLineage: TurnLineage = lineage ?? {
    parentTurnId: latestCompletedTurnIdFromTurns(turns),
  };
  const startedAt = now.toISOString();
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: id,
    turnId,
    startedAt,
    updatedAt: startedAt,
    lineage: resolvedLineage,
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

  let nextInteractionUsages = current.interactionUsages;
  if (checkpoint.usage !== undefined) {
    const slots = [...(current.interactionUsages ?? [])];
    while (slots.length < current.interactionIndex) {
      slots.push(null);
    }
    slots[current.interactionIndex] = checkpoint.usage;
    nextInteractionUsages = slots;
  }

  const updated: InflightTurnSnapshot = {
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
  };

  return { acquiredResponseId, updated };
}

/**
 * Shared single-key serialized `TurnRunStore` state & persistence engine backing
 * Schema v4 `RunJournalStore`.
 */
export class JournalTurnEngine<TContext> {
  readonly #adapter: JournalTurnEngineAdapter<TContext>;
  readonly #locks = new KeyedAsyncLock();
  readonly #active = new Map<string, ActiveJournalTurn<TContext>>();

  constructor(adapter: JournalTurnEngineAdapter<TContext>) {
    this.#adapter = adapter;
  }

  #now(): Date {
    return this.#adapter.now ? this.#adapter.now() : new Date();
  }

  getActiveEntry(id: string): ActiveJournalTurn<TContext> | undefined {
    return this.#active.get(id);
  }

  getActiveInflightUsages(
    id: string,
  ): readonly (TokenUsage | null)[] | undefined {
    return this.#active.get(id)?.snapshot.interactionUsages;
  }

  evictActive(id: string): void {
    this.#active.delete(id);
  }

  async waitForPendingLock(id: string): Promise<void> {
    return this.#locks.waitForPending(id);
  }

  async withLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.#locks.withLock(id, work);
  }

  async beginTurn(
    id: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.withLock(id, async () => {
      const loaded = await this.#adapter.loadUnlocked(id);
      const { snapshot } = loaded;
      const inflight = buildInitialInflightTurn(
        id,
        turnId,
        snapshot,
        items,
        configuration,
        lineage,
        now,
      );
      await writeJsonAtomically(loaded.inflightPath, inflight);
      this.#active.set(id, {
        baseMetadata: snapshot.metadata,
        committedTurnCount: countCommittedTurns(snapshot.records),
        context: loaded.context,
        dirty: false,
        snapshot: inflight,
      });

      const metadata = overlayInflightMetadata(snapshot.metadata, inflight);
      this.#adapter.onTurnBegun?.({
        id,
        context: loaded.context,
        inflight,
        metadata,
        records: snapshot.records,
      });
      return metadata;
    });
  }

  async checkpointTurn(
    id: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.withLock(id, async () => {
      const entry = await this.#requireActiveTurn(id, turnId);
      const { acquiredResponseId, updated } = applyTurnCheckpoint(
        entry.snapshot,
        checkpoint,
        now,
      );
      entry.snapshot = updated;
      const metadata = overlayInflightMetadata(entry.baseMetadata, updated);

      if (acquiredResponseId || checkpoint.flush === true) {
        const { inflightPath } = this.#adapter.resolvePathsFromContext(
          id,
          entry.context,
        );
        await writeJsonAtomically(inflightPath, updated);
        entry.dirty = false;
        this.#adapter.onInflightFlushed?.({
          id,
          context: entry.context,
          inflight: updated,
          metadata,
        });
      } else {
        entry.dirty = true;
      }

      return metadata;
    });
  }

  async flushTurn(
    id: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(id, async () => {
      const entry = this.#active.get(id);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      const metadata = overlayInflightMetadata(
        entry.baseMetadata,
        entry.snapshot,
      );
      if (entry.dirty) {
        const { inflightPath } = this.#adapter.resolvePathsFromContext(
          id,
          entry.context,
        );
        await writeJsonAtomically(inflightPath, entry.snapshot);
        entry.dirty = false;
        this.#adapter.onInflightFlushed?.({
          id,
          context: entry.context,
          inflight: entry.snapshot,
          metadata,
        });
      }
      return metadata;
    });
  }

  async beginInteraction(
    id: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.withLock(id, async () => {
      const entry = await this.#requireActiveTurn(id, turnId);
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
      const updated: InflightTurnSnapshot = {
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
      entry.snapshot = updated;
      entry.dirty = false;
      const { inflightPath } = this.#adapter.resolvePathsFromContext(
        id,
        entry.context,
      );
      await writeJsonAtomically(inflightPath, updated);
      const metadata = overlayInflightMetadata(entry.baseMetadata, updated);
      this.#adapter.onInflightFlushed?.({
        id,
        context: entry.context,
        inflight: updated,
        metadata,
      });
      return metadata;
    });
  }

  async recordToolResult(
    id: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.withLock(id, async () => {
      const entry = await this.#requireActiveTurn(id, turnId);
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
      const updated: InflightTurnSnapshot = {
        ...current,
        eventIndex: current.eventIndex + 1,
        toolResults: [...current.toolResults, { callId, item }],
        updatedAt: now.toISOString(),
      };
      entry.snapshot = updated;
      entry.dirty = false;
      const { inflightPath } = this.#adapter.resolvePathsFromContext(
        id,
        entry.context,
      );
      await writeJsonAtomically(inflightPath, updated);
      return overlayInflightMetadata(entry.baseMetadata, updated);
    });
  }

  async recordTurnOutput(
    id: string,
    turnId: string,
    output: TurnOutputCommit,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.withLock(id, async () => {
      const entry = await this.#requireActiveTurn(id, turnId);
      return this.#commitTurnOutput(id, turnId, entry, output, now);
    });
  }

  async stopTurn(
    id: string,
    turnId: string,
    getFallbackMetadata: () => Promise<SessionMetadata>,
    now = this.#now(),
  ): Promise<SessionMetadata> {
    return this.withLock(id, async () => {
      const entry = await this.#findActiveTurn(id);
      if (!entry || entry.snapshot.turnId !== turnId) {
        return getFallbackMetadata();
      }
      return this.#sealStoppedTurn(id, turnId, entry, now);
    });
  }

  async abortTurnIfActive(
    id: string,
    turnId: string,
    error: JsonObject,
    now = this.#now(),
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(id, async () => {
      const entry = await this.#findActiveTurn(id);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      return this.#sealAbortedTurn(id, turnId, entry, error, now);
    });
  }

  async failTurnIfActive(
    id: string,
    turnId: string,
    error: JsonObject,
    now = this.#now(),
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(id, async () => {
      const entry = await this.#findActiveTurn(id);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      return this.#sealFailedTurn(id, turnId, entry, error, now);
    });
  }

  async setTurnDigest(
    id: string,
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
    return this.withLock(id, () =>
      this.#appendValidatedDigest(
        id,
        turnId,
        clean,
        options.now ?? this.#now(),
        options.usage,
      ),
    );
  }

  async #commitTurnOutput(
    id: string,
    turnId: string,
    entry: ActiveJournalTurn<TContext>,
    output: TurnOutputCommit,
    now: Date,
  ): Promise<SessionMetadata> {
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
    const responseId = output.responseId ?? current.responseId;
    const slimResponse = stripRedundantResponseItems(output.response);
    return this.#sealActiveTurn(
      id,
      entry,
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: id,
        turnId,
        startedAt: current.startedAt,
        at: (output.now ?? now).toISOString(),
        lineage: current.lineage,
        configuration: current.configuration,
        inputItems: current.inputItems,
        status: output.status,
        outputItems: output.items,
        ...(responseId === undefined ? {} : { responseId }),
        ...(slimResponse === undefined ? {} : { response: slimResponse }),
        ...(current.diagnostic === undefined
          ? {}
          : { error: current.diagnostic }),
      },
      output.usage,
    );
  }

  async #sealStoppedTurn(
    id: string,
    turnId: string,
    entry: ActiveJournalTurn<TContext>,
    now: Date,
  ): Promise<SessionMetadata> {
    const current = entry.snapshot;
    const partialItems = [
      ...current.prefix,
      ...current.reducedItems,
      ...current.toolResults.map((tool) => tool.item),
    ];
    return this.#sealActiveTurn(id, entry, {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: id,
      turnId,
      startedAt: current.startedAt,
      at: now.toISOString(),
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      status: "cancelled",
      outputItems: partialItems,
      response: { localStop: true },
      ...(current.responseId === undefined
        ? {}
        : { responseId: current.responseId }),
    });
  }

  async #sealAbortedTurn(
    id: string,
    turnId: string,
    entry: ActiveJournalTurn<TContext>,
    error: JsonObject,
    now: Date,
  ): Promise<SessionMetadata> {
    const current = entry.snapshot;
    if (current.responseId !== undefined) {
      throw new SessionStateError(
        `Cannot abort ${turnId} after response ${current.responseId} was created`,
        "conflict",
      );
    }
    return this.#sealActiveTurn(id, entry, {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: id,
      turnId,
      startedAt: current.startedAt,
      at: now.toISOString(),
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      status: "failed",
      outputItems: [],
      error,
      aborted: true,
    });
  }

  async #sealFailedTurn(
    id: string,
    turnId: string,
    entry: ActiveJournalTurn<TContext>,
    error: JsonObject,
    now: Date,
  ): Promise<SessionMetadata> {
    const current = entry.snapshot;
    const partialItems = [
      ...current.prefix,
      ...current.reducedItems,
      ...current.toolResults.map((tool) => tool.item),
    ];
    return this.#sealActiveTurn(id, entry, {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: id,
      turnId,
      startedAt: current.startedAt,
      at: now.toISOString(),
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      status: "failed",
      outputItems: partialItems,
      error,
      ...(current.responseId === undefined
        ? {}
        : { responseId: current.responseId }),
    });
  }

  async #sealActiveTurn(
    id: string,
    entry: ActiveJournalTurn<TContext>,
    committed: TurnCommittedRecord,
    finalSlotUsage?: TokenUsage,
  ): Promise<SessionMetadata> {
    const { journalPath, inflightPath } = this.#adapter.resolvePathsFromContext(
      id,
      entry.context,
    );

    let slots = entry.snapshot.interactionUsages;
    if (finalSlotUsage !== undefined) {
      const nextSlots = [...(slots ?? [])];
      while (nextSlots.length < entry.snapshot.interactionIndex) {
        nextSlots.push(null);
      }
      nextSlots[entry.snapshot.interactionIndex] = finalSlotUsage;
      slots = nextSlots;
    }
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

    const { mtimeMs, size } = await appendAndSync(journalPath, finalRecord);
    await rm(inflightPath, { force: true });
    this.#active.delete(id);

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
    this.#adapter.onTurnSealed({
      id,
      context: entry.context,
      committed: finalRecord,
      metadata: nextMeta,
      turnCount,
      journalMtimeMs: mtimeMs,
      journalSize: size,
    });

    return nextMeta;
  }

  async #appendValidatedDigest(
    id: string,
    turnId: string,
    cleanDigest: string,
    at: Date,
    usage?: TokenUsage,
  ): Promise<boolean> {
    const loaded = await this.#adapter.loadUnlocked(id);
    if (loaded.archived) return false;

    const turns = resolveTurns(loaded.snapshot.records, loaded.snapshot.inflight);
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
      if (typeof watermarkId === "string") {
        const foldedPath = turnPathFromTurns(turns, watermarkId);
        if (foldedPath.some((entry) => entry.turnId === turnId)) {
          return false;
        }
      }
    }

    const record: TurnDigestRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.digest",
      sessionId: id,
      turnId,
      at: at.toISOString(),
      digest: cleanDigest,
      ...(usage === undefined ? {} : { usage }),
    };
    const { mtimeMs, size } = await appendAndSync(loaded.journalPath, record);
    this.#adapter.onDigestAppended?.({
      id,
      active: this.#active.get(id),
      loaded,
      journalMtimeMs: mtimeMs,
      journalSize: size,
      turns,
    });
    return true;
  }

  async #requireActiveTurn(
    id: string,
    turnId: string,
  ): Promise<ActiveJournalTurn<TContext>> {
    const entry = await this.#findActiveTurn(id);
    if (!entry || entry.snapshot.turnId !== turnId) {
      throw new SessionStateError(
        `Turn ${turnId} is not active for session ${id}`,
        "turn_ownership_lost",
      );
    }
    return entry;
  }

  async #findActiveTurn(
    id: string,
  ): Promise<ActiveJournalTurn<TContext> | undefined> {
    const inMemory = this.#active.get(id);
    if (inMemory) return inMemory;
    const loaded = await this.#adapter.loadUnlocked(id);
    if (!loaded.snapshot.inflight) return undefined;
    const entry: ActiveJournalTurn<TContext> = {
      baseMetadata: rebuildSealedMetadata(id, loaded.snapshot.records),
      committedTurnCount: countCommittedTurns(loaded.snapshot.records),
      context: loaded.context,
      dirty: false,
      snapshot: loaded.snapshot.inflight,
    };
    this.#active.set(id, entry);
    return entry;
  }
}
