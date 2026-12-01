import { Effect } from "effect";
import {
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  runTurnChannel,
  summarizeTurnUsage,
  TurnChannelMode,
  TurnProgressUpdate,
  type InflightTurnSnapshot,
  type JournalRecord,
  type JsonObject,
  type LocalToolHost,
  type NativeItem,
  type NormalizedEvent,
  type ProviderAdapter,
  type RunConfigurationSnapshot,
  type RunSession,
  type SessionBinding,
  type SessionMetadata,
  type TerminalNormalizedEvent,
  type TokenUsage,
  type TurnChannelController,
  type TurnChannelResult,
  type TurnCheckpoint,
  type TurnCommittedRecord,
  type TurnJournalPort,
  type TurnLineage,
  type TurnOutputCommit,
} from "@mas-chat/protocol";

function setUsageSlot(
  current: readonly (TokenUsage | null)[] | undefined,
  index: number,
  usage: TokenUsage,
): (TokenUsage | null)[] {
  const next = current ? [...current] : [];
  while (next.length <= index) next.push(null);
  next[index] = usage;
  return next;
}

function partialInflightItems(current: InflightTurnSnapshot): NativeItem[] {
  return [
    ...current.prefix,
    ...current.reducedItems,
    ...current.toolResults.map((entry) => entry.item),
  ];
}

/**
 * Zero-`@mas-chat/storage` in-memory `TurnJournalPort` test harness for Gemini `ProviderAdapter` unit suites.
 */
export class MemoryTurnJournal implements TurnJournalPort {
  readonly #records = new Map<string, JournalRecord[]>();
  readonly #inflight = new Map<string, InflightTurnSnapshot>();
  readonly #dirty = new Map<string, boolean>();
  readonly #flushedSnapshots = new Map<string, InflightTurnSnapshot>();
  readonly #baseMeta = new Map<string, SessionMetadata>();
  flushWrites = 0;

  createThread(
    threadId: string,
    binding: SessionBinding = {
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-argon",
    },
  ): void {
    const now = "2026-01-01T00:00:00.000Z";
    this.#records.set(threadId, [
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: threadId,
        at: now,
        binding,
      },
    ]);
    this.#baseMeta.set(threadId, {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId: threadId,
      createdAt: now,
      updatedAt: now,
      binding,
      status: "idle",
      lastEventIndex: -1,
      lastSequenceNumber: -1,
    });
  }

  readJournal(threadId: string): JournalRecord[] {
    return structuredClone(this.#records.get(threadId) ?? []);
  }

  hasInflightFile(threadId: string): boolean {
    return this.#flushedSnapshots.has(threadId);
  }

  rawFlushedInflightJson(threadId: string): string {
    return JSON.stringify(this.#flushedSnapshots.get(threadId) ?? null);
  }

  inspectFlushedSession(threadId: string): RunSession {
    const records = this.readJournal(threadId);
    const flushed = structuredClone(this.#flushedSnapshots.get(threadId));
    const base = structuredClone(this.#baseMeta.get(threadId)!);
    const metadata: SessionMetadata = flushed
      ? {
          ...base,
          activeTurnId: flushed.turnId,
          status: flushed.status,
          lastEventIndex: flushed.eventIndex,
          lastSequenceNumber: flushed.lastSequenceNumber,
          interactionIndex: flushed.interactionIndex,
          ...(flushed.responseId !== undefined
            ? { responseId: flushed.responseId }
            : {}),
          ...(flushed.providerEventId !== undefined
            ? { providerEventId: flushed.providerEventId }
            : {}),
          updatedAt: flushed.updatedAt,
        }
      : base;
    return {
      metadata,
      records,
      ...(flushed ? { inflight: flushed } : {}),
    };
  }

  inspectSession(threadId: string): RunSession {
    const records = this.readJournal(threadId);
    const live = structuredClone(this.#inflight.get(threadId));
    return {
      metadata: this.#computeMetadata(threadId),
      records,
      ...(live ? { inflight: live } : {}),
    };
  }

  #computeMetadata(threadId: string): SessionMetadata {
    const base = structuredClone(this.#baseMeta.get(threadId)!);
    const live = this.#inflight.get(threadId);
    if (!live) return base;
    return {
      ...base,
      activeTurnId: live.turnId,
      status: live.status,
      lastEventIndex: live.eventIndex,
      lastSequenceNumber: live.lastSequenceNumber,
      interactionIndex: live.interactionIndex,
      ...(live.responseId !== undefined ? { responseId: live.responseId } : {}),
      ...(live.providerEventId !== undefined
        ? { providerEventId: live.providerEventId }
        : {}),
      updatedAt: live.updatedAt,
    };
  }

  async getMetadata(threadId: string): Promise<SessionMetadata> {
    return this.#computeMetadata(threadId);
  }

  async beginTurn(
    threadId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
  ): Promise<SessionMetadata> {
    const records = this.#records.get(threadId) ?? [];
    const now = new Date().toISOString();
    const snap: InflightTurnSnapshot = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId: threadId,
      turnId,
      startedAt: now,
      updatedAt: now,
      lineage: lineage ?? {
        parentTurnId: latestCompletedTurnIdFromTurns(resolveTurns(records)),
      },
      configuration: structuredClone(configuration),
      inputItems: structuredClone(items),
      interactionIndex: 0,
      status: "queued",
      eventIndex: -1,
      lastSequenceNumber: -1,
      prefix: [],
      reducedItems: [],
      toolResults: [],
    };
    this.#inflight.set(threadId, snap);
    this.#flushedSnapshots.set(threadId, structuredClone(snap));
    this.#dirty.set(threadId, false);
    this.flushWrites += 1;
    return this.#computeMetadata(threadId);
  }

  async checkpointTurn(
    threadId: string,
    turnId: string,
    checkpoint: TurnCheckpoint,
  ): Promise<SessionMetadata> {
    const current = this.#requireActive(threadId, turnId);
    if (
      checkpoint.interactionIndex !== undefined &&
      checkpoint.interactionIndex !== current.interactionIndex
    ) {
      throw Object.assign(
        new Error("Provider event lost interaction ownership"),
        { code: "turn_ownership_lost" },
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
    const nextDeferred =
      checkpoint.pendingDeferredCall === null
        ? undefined
        : (checkpoint.pendingDeferredCall ?? current.pendingDeferredCall);

    const { pendingDeferredCall: _oldDef, ...restCurrent } = current;
    const updated: InflightTurnSnapshot = {
      ...restCurrent,
      status: checkpoint.status === "idle" ? current.status : checkpoint.status,
      eventIndex: current.eventIndex + 1,
      lastSequenceNumber: nextSequence,
      ...(nextResponseId !== undefined ? { responseId: nextResponseId } : {}),
      ...(nextProviderEventId !== undefined
        ? { providerEventId: nextProviderEventId }
        : {}),
      ...(nextInteractionUsages !== undefined
        ? { interactionUsages: nextInteractionUsages }
        : {}),
      ...(checkpoint.reducedItems !== undefined
        ? { reducedItems: structuredClone(checkpoint.reducedItems) }
        : {}),
      ...(checkpoint.providerState !== undefined
        ? { providerState: structuredClone(checkpoint.providerState) }
        : {}),
      ...(checkpoint.diagnostic !== undefined
        ? { diagnostic: structuredClone(checkpoint.diagnostic) }
        : {}),
      ...(nextDeferred !== undefined
        ? { pendingDeferredCall: structuredClone(nextDeferred) }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    this.#inflight.set(threadId, updated);
    if (acquiredResponseId || checkpoint.flush === true) {
      this.#flushedSnapshots.set(threadId, structuredClone(updated));
      this.#dirty.set(threadId, false);
      this.flushWrites += 1;
    } else {
      this.#dirty.set(threadId, true);
    }
    return this.#computeMetadata(threadId);
  }

  async flushTurn(
    threadId: string,
    turnId: string,
  ): Promise<SessionMetadata | undefined> {
    const current = this.#inflight.get(threadId);
    if (!current || current.turnId !== turnId) return undefined;
    if (this.#dirty.get(threadId)) {
      this.#flushedSnapshots.set(threadId, structuredClone(current));
      this.#dirty.set(threadId, false);
      this.flushWrites += 1;
    }
    return this.#computeMetadata(threadId);
  }

  async beginInteraction(
    threadId: string,
    turnId: string,
    interactionIndex: number,
    prefix: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    const current = this.#requireActive(threadId, turnId);
    if (interactionIndex !== current.interactionIndex + 1) {
      throw Object.assign(
        new Error("Interaction continuation lost turn ownership"),
        { code: "turn_ownership_lost" },
      );
    }
    const {
      responseId: _r,
      providerEventId: _p,
      providerState: _s,
      diagnostic: _d,
      pendingDeferredCall: _def,
      ...stable
    } = current;
    const next: InflightTurnSnapshot = {
      ...stable,
      interactionIndex,
      configuration: structuredClone(configuration),
      prefix: structuredClone(prefix),
      reducedItems: [],
      toolResults: [],
      lastSequenceNumber: -1,
      eventIndex: current.eventIndex + 1,
      status: "queued",
      updatedAt: new Date().toISOString(),
    };
    this.#inflight.set(threadId, next);
    this.#flushedSnapshots.set(threadId, structuredClone(next));
    this.#dirty.set(threadId, false);
    this.flushWrites += 1;
    return this.#computeMetadata(threadId);
  }

  async recordToolResult(
    threadId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata> {
    const current = this.#requireActive(threadId, turnId);
    if (current.interactionIndex !== interactionIndex) {
      throw Object.assign(new Error("Tool result lost turn ownership"), {
        code: "turn_ownership_lost",
      });
    }
    if (current.toolResults.some((existing) => existing.callId === callId)) {
      return this.#computeMetadata(threadId);
    }
    const next: InflightTurnSnapshot = {
      ...current,
      eventIndex: current.eventIndex + 1,
      toolResults: [
        ...current.toolResults,
        { callId, item: structuredClone(item) },
      ],
      updatedAt: new Date().toISOString(),
    };
    this.#inflight.set(threadId, next);
    this.#flushedSnapshots.set(threadId, structuredClone(next));
    this.#dirty.set(threadId, false);
    this.flushWrites += 1;
    return this.#computeMetadata(threadId);
  }

  async recordTurnOutput(
    threadId: string,
    turnId: string,
    output: TurnOutputCommit,
  ): Promise<SessionMetadata> {
    const current = this.#requireActive(threadId, turnId);
    if (
      output.interactionIndex !== undefined &&
      output.interactionIndex !== current.interactionIndex
    ) {
      throw Object.assign(
        new Error("Output commit lost interaction ownership"),
        { code: "turn_ownership_lost" },
      );
    }
    const slots =
      output.usage !== undefined
        ? setUsageSlot(
            current.interactionUsages,
            current.interactionIndex,
            output.usage,
          )
        : current.interactionUsages;
    const totalUsage = slots ? summarizeTurnUsage(slots) : undefined;
    const committed: TurnCommittedRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: threadId,
      turnId,
      startedAt: current.startedAt,
      at: new Date().toISOString(),
      status: output.status,
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      outputItems: structuredClone(output.items),
      ...(output.responseId ?? current.responseId
        ? { responseId: (output.responseId ?? current.responseId)! }
        : {}),
      ...(output.response !== undefined
        ? { response: structuredClone(output.response) }
        : {}),
      ...(current.diagnostic !== undefined
        ? { error: structuredClone(current.diagnostic) }
        : {}),
      ...(totalUsage !== undefined ? { usage: totalUsage } : {}),
    };
    return this.#seal(threadId, current, committed);
  }

  async stopTurn(threadId: string, turnId: string): Promise<SessionMetadata> {
    const current = this.#inflight.get(threadId);
    if (!current || current.turnId !== turnId) {
      return this.#computeMetadata(threadId);
    }
    const totalUsage = current.interactionUsages
      ? summarizeTurnUsage(current.interactionUsages)
      : undefined;
    const committed: TurnCommittedRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: threadId,
      turnId,
      startedAt: current.startedAt,
      at: new Date().toISOString(),
      status: "cancelled",
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      outputItems: partialInflightItems(current),
      response: { localStop: true },
      ...(current.responseId !== undefined
        ? { responseId: current.responseId }
        : {}),
      ...(totalUsage !== undefined ? { usage: totalUsage } : {}),
    };
    return this.#seal(threadId, current, committed);
  }

  async abortTurnIfActive(
    threadId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined> {
    const current = this.#inflight.get(threadId);
    if (!current || current.turnId !== turnId) return undefined;
    const committed: TurnCommittedRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: threadId,
      turnId,
      startedAt: current.startedAt,
      at: new Date().toISOString(),
      status: "failed",
      aborted: true,
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      outputItems: [],
      error: structuredClone(error),
    };
    return this.#seal(threadId, current, committed);
  }

  async failTurnIfActive(
    threadId: string,
    turnId: string,
    error: JsonObject,
  ): Promise<SessionMetadata | undefined> {
    const current = this.#inflight.get(threadId);
    if (!current || current.turnId !== turnId) return undefined;
    const totalUsage = current.interactionUsages
      ? summarizeTurnUsage(current.interactionUsages)
      : undefined;
    const committed: TurnCommittedRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: threadId,
      turnId,
      startedAt: current.startedAt,
      at: new Date().toISOString(),
      status: "failed",
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      outputItems: partialInflightItems(current),
      error: structuredClone(error),
      ...(current.responseId !== undefined
        ? { responseId: current.responseId }
        : {}),
      ...(totalUsage !== undefined ? { usage: totalUsage } : {}),
    };
    return this.#seal(threadId, current, committed);
  }

  #requireActive(threadId: string, turnId: string): InflightTurnSnapshot {
    const current = this.#inflight.get(threadId);
    if (!current || current.turnId !== turnId) {
      throw Object.assign(new Error(`Turn '${turnId}' is not active`), {
        code: "turn_ownership_lost",
      });
    }
    return current;
  }

  #seal(
    threadId: string,
    current: InflightTurnSnapshot,
    committed: TurnCommittedRecord,
  ): SessionMetadata {
    const records = this.#records.get(threadId) ?? [];
    records.push(committed);
    this.#records.set(threadId, records);
    this.#inflight.delete(threadId);
    this.#flushedSnapshots.delete(threadId);
    this.#dirty.delete(threadId);
    const base = this.#baseMeta.get(threadId)!;
    const nextMeta: SessionMetadata = {
      ...base,
      status: committed.status,
      lastEventIndex: current.eventIndex + 1,
      lastSequenceNumber: current.lastSequenceNumber,
      ...(committed.responseId !== undefined
        ? { responseId: committed.responseId }
        : {}),
      ...(current.providerEventId !== undefined
        ? { providerEventId: current.providerEventId }
        : {}),
      updatedAt: committed.at,
    };
    delete (nextMeta as { activeTurnId?: string }).activeTurnId;
    this.#baseMeta.set(threadId, nextMeta);
    return structuredClone(nextMeta);
  }
}

export async function runGeminiAdapterTurn(options: {
  adapter: ProviderAdapter;
  callerSignal?: AbortSignal;
  contextStartTurnId?: string | null;
  controller?: TurnChannelController;
  developerPrompt?: string | null;
  foldTriggerChars?: number | null;
  inputItems: readonly NativeItem[];
  journal: MemoryTurnJournal;
  maxToolRounds?: number;
  nextTurnId?: () => string;
  onEvent?: (event: NormalizedEvent) => Promise<void> | void;
  threadId: string;
  toolHost?: LocalToolHost | null;
  turnId: string;
}): Promise<{ events: NormalizedEvent[]; result: TurnChannelResult }> {
  const events: NormalizedEvent[] = [];
  const snap = options.journal.inspectSession(options.threadId);
  const turns = resolveTurns(snap.records);
  const result = await Effect.runPromise(
    Effect.scoped(
      runTurnChannel({
        threadId: options.threadId,
        adapter: options.adapter,
        journal: options.journal,
        ...(options.controller ? { controller: options.controller } : {}),
        ...(options.callerSignal ? { callerSignal: options.callerSignal } : {}),
        mode: TurnChannelMode.Start({
          turnId: options.turnId,
          turns,
          inputItems: options.inputItems,
          ...(options.contextStartTurnId !== undefined
            ? { contextStartTurnId: options.contextStartTurnId }
            : {}),
          ...(options.developerPrompt !== undefined
            ? { developerPrompt: options.developerPrompt }
            : {}),
          ...(options.foldTriggerChars !== undefined
            ? { foldTriggerChars: options.foldTriggerChars }
            : {}),
          ...(options.maxToolRounds !== undefined
            ? { maxToolRounds: options.maxToolRounds }
            : {}),
          ...(options.nextTurnId ? { nextTurnId: options.nextTurnId } : {}),
          ...(options.toolHost !== undefined
            ? { toolHost: options.toolHost }
            : {}),
        }),
        onProgress: (update) =>
          TurnProgressUpdate.$match(update, {
            State: () => Effect.void,
            Delta: () => Effect.void,
            Event: ({ event }) =>
              Effect.promise(async () => {
                events.push(event);
                await options.onEvent?.(event);
              }),
          }),
      }),
    ),
  );
  return { events, result };
}

export async function resumeGeminiAdapterTurn(options: {
  adapter: ProviderAdapter;
  controller?: TurnChannelController;
  journal: MemoryTurnJournal;
  maxToolRounds?: number;
  resolvedCall?: { readonly callId: string; readonly output: JsonObject };
  session?: RunSession;
  threadId: string;
  toolHost?: LocalToolHost | null;
}): Promise<{ events: NormalizedEvent[]; result: TurnChannelResult }> {
  const events: NormalizedEvent[] = [];
  const session =
    options.session ?? options.journal.inspectFlushedSession(options.threadId);
  const result = await Effect.runPromise(
    Effect.scoped(
      runTurnChannel({
        threadId: options.threadId,
        adapter: options.adapter,
        journal: options.journal,
        ...(options.controller ? { controller: options.controller } : {}),
        mode: TurnChannelMode.Resume({
          session,
          ...(options.maxToolRounds !== undefined
            ? { maxToolRounds: options.maxToolRounds }
            : {}),
          ...(options.resolvedCall
            ? { resolvedCall: options.resolvedCall }
            : {}),
          ...(options.toolHost !== undefined
            ? { toolHost: options.toolHost }
            : {}),
        }),
        onProgress: (update) =>
          TurnProgressUpdate.$match(update, {
            State: () => Effect.void,
            Delta: () => Effect.void,
            Event: ({ event }) =>
              Effect.sync(() => {
                events.push(event);
              }),
          }),
      }),
    ),
  );
  return { events, result };
}

export async function cancelOrphanedGeminiInflight(options: {
  adapter: ProviderAdapter;
  journal: MemoryTurnJournal;
  session?: RunSession;
  threadId: string;
  toolHost?: LocalToolHost | null;
}): Promise<TerminalNormalizedEvent> {
  const session =
    options.session ?? options.journal.inspectFlushedSession(options.threadId);
  const { inflight, metadata, records } = session;
  if (!inflight || !metadata.activeTurnId) {
    throw new Error(`Thread '${options.threadId}' has no active turn`);
  }
  if (!metadata.responseId || !inflight.configuration.background) {
    const meta = await options.journal.stopTurn(
      options.threadId,
      metadata.activeTurnId,
    );
    return {
      kind: "terminal",
      sourceType: "local.abort",
      ...(metadata.responseId !== undefined
        ? { responseId: metadata.responseId }
        : {}),
      eventIndex: meta.lastEventIndex,
      status: "cancelled",
    };
  }

  const restored = options.adapter.restoreStepFromInflight({
    threadId: options.threadId,
    turns: resolveTurns(records),
    inflight,
    ...(options.toolHost?.specs ? { toolSpecs: options.toolHost.specs } : {}),
  });

  const cancelRes = await Effect.runPromise(
    options.adapter.cancelStep({
      threadId: options.threadId,
      turnId: inflight.turnId,
      background: restored.background,
      interactionIndex: inflight.interactionIndex,
      configuration: restored.configuration,
      baseInput: restored.baseInput,
      prefix: inflight.prefix,
      responseId: metadata.responseId,
      ...(restored.providerEventId !== undefined
        ? { providerEventId: restored.providerEventId }
        : {}),
      ...(restored.providerState !== undefined
        ? { providerState: restored.providerState }
        : {}),
    }),
  );

  if (cancelRes.diagnostic) {
    await options.journal.checkpointTurn(options.threadId, inflight.turnId, {
      status: cancelRes.status,
      interactionIndex: inflight.interactionIndex,
      responseId: metadata.responseId,
      diagnostic: cancelRes.diagnostic,
      flush: true,
    });
  }

  const persisted = await options.journal.recordTurnOutput(
    options.threadId,
    inflight.turnId,
    {
      responseId: metadata.responseId,
      status: cancelRes.status,
      items: [
        ...inflight.prefix,
        ...(cancelRes.items ?? restored.reducedItems),
        ...inflight.toolResults.map((entry) => entry.item),
      ],
      ...(cancelRes.response !== undefined
        ? { response: cancelRes.response }
        : {}),
      ...(cancelRes.usage !== undefined ? { usage: cancelRes.usage } : {}),
      interactionIndex: inflight.interactionIndex,
    },
  );
  return {
    kind: "terminal",
    sourceType: "interaction.cancel",
    responseId: metadata.responseId,
    eventIndex: persisted.lastEventIndex,
    status: cancelRes.status,
  };
}
