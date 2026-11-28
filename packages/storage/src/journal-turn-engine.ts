import type {
  InflightTurnSnapshot,
  JsonObject,
  NativeItem,
  RunConfigurationSnapshot,
  SessionMetadata,
  TokenUsage,
  TurnCheckpoint,
  TurnLineage,
  TurnOutputCommit,
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import { writeJsonAtomically } from "./fs-atomic.js";
import {
  appendValidatedTurnDigest,
  applyTurnCheckpoint,
  buildInitialInflightTurn,
  countCommittedTurns,
  KeyedAsyncLock,
  type ActiveJournalTurn,
  type JournalTurnEngineAdapter,
  type LoadedJournalRun,
} from "./journal-turn-sealer.js";
import {
  commitJournalTurnOutput,
  sealAbortedJournalTurn,
  sealFailedJournalTurn,
  sealStoppedJournalTurn,
} from "./journal-turn-terminal.js";
import { overlayInflightMetadata, rebuildSealedMetadata } from "./metadata.js";

export type {
  ActiveJournalTurn,
  JournalTurnEngineAdapter,
  LoadedJournalRun,
} from "./journal-turn-sealer.js";

/**
 * Shared single-key serialized `TurnRunStore` state & persistence engine used by both
 * Schema v3 `SessionStore` and Schema v4 `RunJournalStore`.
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
      return commitJournalTurnOutput(
        this.#adapter,
        this.#active,
        id,
        turnId,
        entry,
        output,
        now,
      );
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
      return sealStoppedJournalTurn(
        this.#adapter,
        this.#active,
        id,
        turnId,
        entry,
        now,
      );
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
      return sealAbortedJournalTurn(
        this.#adapter,
        this.#active,
        id,
        turnId,
        entry,
        error,
        now,
      );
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
      return sealFailedJournalTurn(
        this.#adapter,
        this.#active,
        id,
        turnId,
        entry,
        error,
        now,
      );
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
      appendValidatedTurnDigest(
        this.#adapter,
        this.#active.get(id),
        id,
        turnId,
        clean,
        options.now ?? this.#now(),
        options.usage,
      ),
    );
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
