import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { Effect, Layer, ManagedRuntime, Semaphore } from "effect";
import {
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  omitUndefined,
  resolveTurns,
  stripRedundantResponseItems,
  summarizeTurnUsage,
  tryPromiseEffect,
  type InflightTurnSnapshot,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type RunConfigurationSnapshot,
  type RunSession,
  type SessionBinding,
  type SessionCreatedRecord,
  type SessionMetadata,
  type TerminalStatus,
  type TokenUsage,
  type TurnCheckpoint,
  type TurnCommittedRecord,
  type TurnJournalPort,
  type TurnLineage,
  type TurnOutputCommit,
} from "@mas-chat/protocol";
import {
  appendAndSync,
  assertSafeId,
  isErrorCode,
  writeJsonAtomically,
} from "./fs-atomic.js";
import {
  isValidRunConfig,
  parseInflight,
  parseJournal,
} from "./parse-journal.js";
import { SessionStateError } from "./state-types.js";

export interface RunJournalStoreOptions {
  readonly now?: () => Date;
  readonly rootDirectory: string;
  readonly runtime?: {
    readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  };
}

interface ActiveThreadEntry {
  baseMetadata: SessionMetadata;
  dirty: boolean;
  snapshot: InflightTurnSnapshot;
}

function rebuildSealedMetadata(
  threadId: string,
  records: readonly JournalRecord[],
): SessionMetadata {
  const first = records[0];
  if (!first || first.kind !== "session.created") {
    throw new SessionStateError(
      `Thread '${threadId}' journal is missing creation record`,
      "corrupt_state",
    );
  }
  let updatedAt = first.at;
  let status: SessionMetadata["status"] = "idle";
  let responseId: string | undefined;
  let lastEventIndex = -1;
  let lastSequenceNumber = -1;

  for (const record of records) {
    if (record.kind !== "turn.committed") continue;
    if (record.at.localeCompare(updatedAt) >= 0) updatedAt = record.at;
    status = record.status;
    if (record.responseId !== undefined) responseId = record.responseId;
    if (record.lastEventIndex !== undefined) {
      lastEventIndex = record.lastEventIndex;
    }
    if (record.lastSequenceNumber !== undefined) {
      lastSequenceNumber = record.lastSequenceNumber;
    }
  }

  return omitUndefined({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: threadId,
    binding: first.binding,
    createdAt: first.at,
    updatedAt,
    status,
    lastEventIndex,
    lastSequenceNumber,
    responseId,
  });
}

function overlayInflightMetadata(
  base: SessionMetadata,
  inflight: InflightTurnSnapshot,
): SessionMetadata {
  return omitUndefined({
    ...base,
    activeTurnId: inflight.turnId,
    interactionIndex: inflight.interactionIndex,
    status: inflight.status,
    lastEventIndex: inflight.eventIndex,
    lastSequenceNumber: inflight.lastSequenceNumber,
    responseId: inflight.responseId ?? base.responseId,
    providerEventId: inflight.providerEventId,
    updatedAt:
      inflight.updatedAt.localeCompare(base.updatedAt) < 0
        ? base.updatedAt
        : inflight.updatedAt,
  });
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

/**
 * Pure Schema v5 `TurnJournalPort` over flat `<MAS_CHAT_DATA_DIR>/threads/<threadId>/{turns.jsonl, inflight.json}`.
 * Zero `onXxx` observer callbacks, zero SQLite coupling, zero idle V8 heap retention.
 */
export class RunJournalStore implements TurnJournalPort {
  readonly rootDirectory: string;
  readonly #now: () => Date;
  readonly #runtime: {
    readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  };
  readonly #locks = new Map<
    string,
    { count: number; readonly sem: Semaphore.Semaphore }
  >();
  readonly #active = new Map<string, ActiveThreadEntry>();
  readonly #lastSealed = new Map<string, TurnCommittedRecord>();

  constructor(options: RunJournalStoreOptions) {
    this.rootDirectory = path.resolve(options.rootDirectory);
    this.#now = options.now ?? (() => new Date());
    this.#runtime = options.runtime ?? ManagedRuntime.make(Layer.empty);
  }

  threadDirectory(threadId: string): string {
    assertSafeId(threadId);
    return path.join(this.rootDirectory, "threads", threadId);
  }

  journalPath(threadId: string): string {
    return path.join(this.threadDirectory(threadId), "turns.jsonl");
  }

  inflightPath(threadId: string): string {
    return path.join(this.threadDirectory(threadId), "inflight.json");
  }

  /** Consumes the most recently sealed `TurnCommittedRecord` for `JournalCommitSink` without re-reading disk. */
  takeLastSealedTurn(threadId: string): TurnCommittedRecord | undefined {
    const rec = this.#lastSealed.get(threadId);
    if (rec) this.#lastSealed.delete(threadId);
    return rec;
  }

  getActiveInflightUsages(
    threadId: string,
  ): readonly (TokenUsage | null)[] | undefined {
    return this.#active.get(threadId)?.snapshot.interactionUsages;
  }

  async #withLock<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    assertSafeId(threadId);
    let slot = this.#locks.get(threadId);
    if (!slot) {
      slot = { count: 0, sem: Semaphore.makeUnsafe(1) };
      this.#locks.set(threadId, slot);
    }
    slot.count += 1;
    try {
      return await this.#runtime.runPromise(
        slot.sem.withPermits(1)(tryPromiseEffect(fn)),
      );
    } finally {
      slot.count -= 1;
      if (slot.count === 0) this.#locks.delete(threadId);
    }
  }

  async ensureThreadJournal(
    threadId: string,
    binding: SessionBinding,
  ): Promise<SessionMetadata> {
    return this.#withLock(threadId, async () => {
      const dir = this.threadDirectory(threadId);
      const journalFile = this.journalPath(threadId);
      try {
        const raw = await readFile(journalFile, "utf8");
        const records = parseJournal(raw, threadId);
        return rebuildSealedMetadata(threadId, records);
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }

      await mkdir(dir, { recursive: true });
      const created: SessionCreatedRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: threadId,
        at: this.#now().toISOString(),
        binding,
      };
      await appendAndSync(journalFile, created);
      return rebuildSealedMetadata(threadId, [created]);
    });
  }

  async getSession(threadId: string): Promise<RunSession> {
    assertSafeId(threadId);
    return this.#loadThreadReadOnly(threadId);
  }

  async getMetadata(threadId: string): Promise<SessionMetadata> {
    return (await this.getSession(threadId)).metadata;
  }

  async beginTurn(
    threadId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
  ): Promise<SessionMetadata> {
    assertSafeId(turnId);
    return this.#withLock(threadId, async () => {
      const session = await this.#loadThreadReadOnly(threadId);
      if (session.metadata.activeTurnId !== undefined) {
        throw new SessionStateError(
          `Thread '${threadId}' already has active turn '${session.metadata.activeTurnId}'`,
          "conflict",
        );
      }
      const turns = resolveTurns(session.records);
      const knownTurnIds = new Set(turns.map((t) => t.turnId));
      if (
        lineage !== undefined &&
        lineage.parentTurnId !== null &&
        !knownTurnIds.has(lineage.parentTurnId)
      ) {
        throw new SessionStateError(
          `Turn '${turnId}' references an unknown parent`,
          "invalid_input",
        );
      }
      if (
        !isValidRunConfig(
          configuration,
          session.metadata.binding.provider,
          knownTurnIds,
        )
      ) {
        throw new SessionStateError(
          "Invalid request configuration for thread provider",
          "invalid_input",
        );
      }

      const startedAt = this.#now().toISOString();
      const snapshot: InflightTurnSnapshot = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        sessionId: threadId,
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

      await writeJsonAtomically(this.inflightPath(threadId), snapshot);
      const baseMetadata = rebuildSealedMetadata(threadId, session.records);
      this.#active.set(threadId, { baseMetadata, dirty: false, snapshot });
      return overlayInflightMetadata(baseMetadata, snapshot);
    });
  }

  async checkpointTurn(
    threadId: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
  ): Promise<SessionMetadata> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#requireActiveTurn(threadId, turnId);
      const cur = entry.snapshot;
      if (
        checkpoint.interactionIndex !== undefined &&
        checkpoint.interactionIndex !== cur.interactionIndex
      ) {
        throw new SessionStateError(
          "Provider event lost interaction ownership",
          "turn_ownership_lost",
        );
      }

      const nextResponseId = checkpoint.responseId ?? cur.responseId;
      const acquiredResponseId =
        cur.responseId === undefined && nextResponseId !== undefined;
      const nextSequence =
        checkpoint.sequenceNumber === undefined
          ? cur.lastSequenceNumber
          : Math.max(cur.lastSequenceNumber, checkpoint.sequenceNumber);
      const nextUsages =
        checkpoint.usage !== undefined
          ? setUsageSlot(cur.interactionUsages, cur.interactionIndex, checkpoint.usage)
          : cur.interactionUsages;
      const nextDeferred =
        checkpoint.pendingDeferredCall === null
          ? undefined
          : checkpoint.pendingDeferredCall ?? cur.pendingDeferredCall;

      const { pendingDeferredCall: _prevDef, ...curRest } = cur;
      const updated: InflightTurnSnapshot = omitUndefined({
        ...curRest,
        status: checkpoint.status === "idle" ? cur.status : checkpoint.status,
        eventIndex: cur.eventIndex + 1,
        lastSequenceNumber: nextSequence,
        responseId: nextResponseId,
        providerEventId: checkpoint.providerEventId ?? cur.providerEventId,
        interactionUsages: nextUsages,
        reducedItems: checkpoint.reducedItems ?? cur.reducedItems,
        providerState: checkpoint.providerState ?? cur.providerState,
        diagnostic: checkpoint.diagnostic ?? cur.diagnostic,
        pendingDeferredCall: nextDeferred,
        updatedAt: this.#now().toISOString(),
      });

      entry.snapshot = updated;
      if (
        checkpoint.flush === true ||
        acquiredResponseId ||
        checkpoint.pendingDeferredCall !== undefined
      ) {
        await writeJsonAtomically(this.inflightPath(threadId), updated);
        entry.dirty = false;
      } else {
        entry.dirty = true;
      }
      return overlayInflightMetadata(entry.baseMetadata, updated);
    });
  }

  async flushTurn(
    threadId: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#findActiveTurn(threadId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      if (entry.dirty) {
        await writeJsonAtomically(this.inflightPath(threadId), entry.snapshot);
        entry.dirty = false;
      }
      return overlayInflightMetadata(entry.baseMetadata, entry.snapshot);
    });
  }

  async recordToolResult(
    threadId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#requireActiveTurn(threadId, turnId);
      const cur = entry.snapshot;
      if (cur.interactionIndex !== interactionIndex) {
        throw new SessionStateError(
          "Tool result lost interaction ownership",
          "turn_ownership_lost",
        );
      }
      const nextTools = [
        ...cur.toolResults.filter((t) => t.callId !== callId),
        { callId, item },
      ];
      const updated: InflightTurnSnapshot = {
        ...cur,
        eventIndex: cur.eventIndex + 1,
        toolResults: nextTools,
        updatedAt: this.#now().toISOString(),
      };
      entry.snapshot = updated;
      await writeJsonAtomically(this.inflightPath(threadId), updated);
      entry.dirty = false;
      return overlayInflightMetadata(entry.baseMetadata, updated);
    });
  }

  async beginInteraction(
    threadId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#requireActiveTurn(threadId, turnId);
      const cur = entry.snapshot;
      if (interactionIndex !== cur.interactionIndex + 1) {
        throw new SessionStateError(
          `Expected interaction ${cur.interactionIndex + 1} for turn '${turnId}', got ${interactionIndex}`,
          "turn_ownership_lost",
        );
      }
      const {
        diagnostic: _d,
        pendingDeferredCall: _p,
        providerEventId: _e,
        providerState: _s,
        responseId: _r,
        ...kept
      } = cur;
      const updated: InflightTurnSnapshot = {
        ...kept,
        configuration,
        interactionIndex,
        status: "in_progress",
        eventIndex: cur.eventIndex + 1,
        lastSequenceNumber: -1,
        prefix: [...prefix],
        reducedItems: [],
        toolResults: [],
        updatedAt: this.#now().toISOString(),
      };
      entry.snapshot = updated;
      await writeJsonAtomically(this.inflightPath(threadId), updated);
      entry.dirty = false;
      return overlayInflightMetadata(entry.baseMetadata, updated);
    });
  }

  async recordTurnOutput(
    threadId: string,
    turnId: string,
    output: TurnOutputCommit,
  ): Promise<SessionMetadata> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#requireActiveTurn(threadId, turnId);
      const cur = entry.snapshot;
      if (
        output.interactionIndex !== undefined &&
        output.interactionIndex !== cur.interactionIndex
      ) {
        throw new SessionStateError(
          "Turn output lost interaction ownership",
          "turn_ownership_lost",
        );
      }
      const cleanedResponse =
        output.response !== undefined
          ? stripRedundantResponseItems(output.response)
          : undefined;
      return this.#sealActiveTurn(
        threadId,
        entry,
        {
          status: output.status,
          outputItems: [...output.items],
          responseId: output.responseId ?? cur.responseId,
          response: cleanedResponse,
          error: output.status === "failed" ? cur.diagnostic : undefined,
        },
        output.usage,
      );
    });
  }

  async stopTurn(threadId: string, turnId: string): Promise<SessionMetadata> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#requireActiveTurn(threadId, turnId);
      const cur = entry.snapshot;
      return this.#sealActiveTurn(threadId, entry, {
        status: "cancelled",
        outputItems: partialInflightItems(cur),
        responseId: cur.responseId,
        response: { localStop: true },
        aborted: true,
      });
    });
  }

  async failTurnIfActive(
    threadId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#findActiveTurn(threadId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      const cur = entry.snapshot;
      return this.#sealActiveTurn(threadId, entry, {
        status: "failed",
        outputItems: partialInflightItems(cur),
        responseId: cur.responseId,
        error,
      });
    });
  }

  async abortTurnIfActive(
    threadId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined> {
    return this.#withLock(threadId, async () => {
      const entry = await this.#findActiveTurn(threadId);
      if (!entry || entry.snapshot.turnId !== turnId) return undefined;
      const cur = entry.snapshot;
      return this.#sealActiveTurn(threadId, entry, {
        status: "cancelled",
        outputItems: partialInflightItems(cur),
        responseId: cur.responseId,
        error,
        aborted: true,
      });
    });
  }

  async #sealActiveTurn(
    threadId: string,
    entry: ActiveThreadEntry,
    fields: {
      readonly aborted?: true;
      readonly error?: JsonObject | undefined;
      readonly outputItems: NativeItem[];
      readonly response?: JsonObject | undefined;
      readonly responseId?: string | undefined;
      readonly status: TerminalStatus;
    },
    finalSlotUsage?: TokenUsage,
  ): Promise<SessionMetadata> {
    const cur = entry.snapshot;
    const at = this.#now().toISOString();
    const slots =
      finalSlotUsage !== undefined
        ? setUsageSlot(cur.interactionUsages, cur.interactionIndex, finalSlotUsage)
        : cur.interactionUsages;
    const usage = slots ? summarizeTurnUsage(slots) : undefined;
    const lastEventIndex = cur.eventIndex + 1;

    const record: TurnCommittedRecord = omitUndefined({
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed" as const,
      sessionId: threadId,
      turnId: cur.turnId,
      startedAt: cur.startedAt,
      at,
      lineage: cur.lineage,
      configuration: cur.configuration,
      inputItems: cur.inputItems,
      status: fields.status,
      outputItems: fields.outputItems,
      responseId: fields.responseId,
      response: fields.response,
      error: fields.error,
      aborted: fields.aborted,
      lastSequenceNumber:
        cur.lastSequenceNumber >= 0 ? cur.lastSequenceNumber : undefined,
      lastEventIndex: lastEventIndex >= 0 ? lastEventIndex : undefined,
      usage,
    });

    await appendAndSync(this.journalPath(threadId), record);
    await rm(this.inflightPath(threadId), { force: true });
    this.#active.delete(threadId);
    this.#lastSealed.set(threadId, record);

    const {
      activeTurnId: _a,
      interactionIndex: _i,
      providerEventId: _p,
      responseId: _r,
      ...base
    } = entry.baseMetadata;
    return omitUndefined({
      ...base,
      responseId: record.responseId,
      lastEventIndex,
      lastSequenceNumber: cur.lastSequenceNumber,
      status: record.status,
      updatedAt:
        record.at.localeCompare(base.updatedAt) < 0 ? base.updatedAt : record.at,
    });
  }

  async #requireActiveTurn(
    threadId: string,
    turnId: string,
  ): Promise<ActiveThreadEntry> {
    const entry = await this.#findActiveTurn(threadId);
    if (!entry || entry.snapshot.turnId !== turnId) {
      throw new SessionStateError(
        `Turn '${turnId}' is not active for thread '${threadId}'`,
        "turn_ownership_lost",
      );
    }
    return entry;
  }

  async #findActiveTurn(
    threadId: string,
  ): Promise<ActiveThreadEntry | undefined> {
    const inMemory = this.#active.get(threadId);
    if (inMemory) return inMemory;
    const loaded = await this.#loadThreadReadOnly(threadId);
    if (!loaded.inflight) return undefined;
    const entry: ActiveThreadEntry = {
      baseMetadata: rebuildSealedMetadata(threadId, loaded.records),
      dirty: false,
      snapshot: loaded.inflight,
    };
    this.#active.set(threadId, entry);
    return entry;
  }

  async #loadThreadReadOnly(threadId: string): Promise<RunSession> {
    let rawJournal: string;
    try {
      rawJournal = await readFile(this.journalPath(threadId), "utf8");
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) {
        throw new SessionStateError(
          `Thread '${threadId}' journal does not exist`,
          "not_found",
        );
      }
      throw error;
    }

    const records = parseJournal(rawJournal, threadId);
    const baseMetadata = rebuildSealedMetadata(threadId, records);

    const active = this.#active.get(threadId);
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
        const rawInflight = await readFile(this.inflightPath(threadId), "utf8");
        inflight = parseInflight(
          rawInflight,
          threadId,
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
    return omitUndefined({ metadata, records, inflight });
  }
}
