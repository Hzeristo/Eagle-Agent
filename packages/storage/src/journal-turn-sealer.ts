import { rm } from "node:fs/promises";
import {
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  summarizeTurnUsage,
  turnPathFromTurns,
  type InflightTurnSnapshot,
  type JournalRecord,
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
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import { appendAndSync, assertSafeId } from "./fs-atomic.js";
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

export function countCommittedTurns(records: readonly JournalRecord[]): number {
  let count = 0;
  for (const record of records) {
    if (record.kind === "turn.committed") count += 1;
  }
  return count;
}

export class KeyedAsyncLock {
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

export function buildInitialInflightTurn(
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

export function applyTurnCheckpoint(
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

export async function sealActiveJournalTurn<TContext>(
  adapter: JournalTurnEngineAdapter<TContext>,
  activeMap: Map<string, ActiveJournalTurn<TContext>>,
  id: string,
  entry: ActiveJournalTurn<TContext>,
  committed: TurnCommittedRecord,
  finalSlotUsage?: TokenUsage,
): Promise<SessionMetadata> {
  const { journalPath, inflightPath } = adapter.resolvePathsFromContext(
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
  const finalRecord: TurnCommittedRecord =
    turnUsage === undefined ? committed : { ...committed, usage: turnUsage };

  const { mtimeMs, size } = await appendAndSync(journalPath, finalRecord);
  await rm(inflightPath, { force: true });
  activeMap.delete(id);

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
  adapter.onTurnSealed({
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

export async function appendValidatedTurnDigest<TContext>(
  adapter: JournalTurnEngineAdapter<TContext>,
  active: ActiveJournalTurn<TContext> | undefined,
  id: string,
  turnId: string,
  cleanDigest: string,
  at: Date,
  usage?: TokenUsage,
): Promise<boolean> {
  const loaded = await adapter.loadUnlocked(id);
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
  adapter.onDigestAppended?.({
    id,
    active,
    loaded,
    journalMtimeMs: mtimeMs,
    journalSize: size,
    turns,
  });
  return true;
}
