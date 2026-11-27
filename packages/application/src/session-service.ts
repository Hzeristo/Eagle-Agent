import { randomUUID } from "node:crypto";

import {
  buildTurnDigestPromptSlice,
  classifyActiveTurn,
  extractPlainTurnText,
  inspectSessionContext,
  JOURNAL_SCHEMA_VERSION,
  normalizeSessionTitle,
  resolveTurns,
  RunInterruptedError,
  sanitizeGeneratedDigest,
  sanitizeGeneratedTitle,
  shouldPrewarmTurnDigest,
  toErrorRecord,
  turnPathFromTurns,
  type BackendProvider,
  type BackendRunPolicy as RunPolicy,
  type HistoricalJournalRecord,
  type InspectSessionContextOptions,
  type InterruptOutcome,
  type InterruptRequest,
  type LiveTurnState,
  type NormalizedEvent,
  type ResolvedTurn,
  type RunBackend,
  type SessionBinding,
  type SessionContextInspection,
  type SessionMetadata,
  type SessionQueryFilter,
  type SessionSearchHit,
  type SessionSummary,
  type SidecarGeneratedText,
  type SteerReceipt,
  type StoredSessionSnapshot,
  type TurnDigestPromptSlice,
  type TurnExecution,
  type TurnSearchFilter,
} from "@mas-chat/protocol";

import { SessionCommandConflictError } from "./errors.js";
import { RunRegistry } from "./run-registry.js";
import type { SessionRepository } from "./session-repository.js";

export interface SessionSnapshot extends StoredSessionSnapshot {
  locallyActive: boolean;
}

export interface SessionListedItem extends SessionSummary {
  locallyActive: boolean;
}

export interface ContinueOptions {
  parentTurnId?: string | null;
}

export interface ForkedSessionRun {
  events: AsyncIterable<NormalizedEvent>;
  sessionId: string;
}

export interface SessionTitleContext {
  assistantText: string;
  provider: BackendProvider;
  userText: string;
}

export interface SessionTurnDigestContext extends TurnDigestPromptSlice {
  provider: BackendProvider;
}

export type SidecarResultValue = string | SidecarGeneratedText | undefined;

export interface SessionAutoTitler {
  extractTurnText?(
    turn: ResolvedTurn,
    provider: BackendProvider,
  ): { assistantText: string; userText: string };
  generateTitle(
    context: SessionTitleContext,
    signal?: AbortSignal,
  ): Promise<SidecarResultValue>;
  generateTurnDigest?(
    context: SessionTurnDigestContext,
    signal?: AbortSignal,
  ): Promise<SidecarResultValue>;
}

export type RunPolicySource = RunPolicy | (() => RunPolicy);

export class SessionService {
  readonly #autoTitler: SessionAutoTitler | undefined;
  readonly #pendingSidecars = new Set<Promise<void>>();
  readonly #resolveBackend: (binding: SessionBinding) => RunBackend;
  readonly #ids: () => string;
  readonly #registry: RunRegistry;
  readonly #runPolicy: RunPolicySource;
  readonly #store: SessionRepository;

  constructor(
    store: SessionRepository,
    resolveBackend: (binding: SessionBinding) => RunBackend,
    runPolicy: RunPolicySource,
    registry = new RunRegistry(),
    ids: () => string = () => randomUUID(),
    autoTitler?: SessionAutoTitler,
  ) {
    this.#store = store;
    this.#resolveBackend = resolveBackend;
    this.#runPolicy = runPolicy;
    this.#registry = registry;
    this.#ids = ids;
    this.#autoTitler = autoTitler;
  }

  #resolveRunPolicy(): RunPolicy {
    return typeof this.#runPolicy === "function"
      ? this.#runPolicy()
      : this.#runPolicy;
  }

  async createSession(binding: SessionBinding): Promise<string> {
    const sessionId = this.#ids();
    await this.#store.createSession(sessionId, binding);
    return sessionId;
  }

  async inspectSession(sessionId: string): Promise<SessionSnapshot> {
    const snapshot = await this.#store.inspectSession(sessionId);
    return {
      ...snapshot,
      locallyActive: this.#registry.has(sessionId),
    };
  }

  async inspectContext(
    sessionId: string,
    options: Omit<InspectSessionContextOptions, "inflight"> = {},
  ): Promise<SessionContextInspection> {
    const snapshot = await this.#store.inspectSession(sessionId);
    const policy = this.#resolveRunPolicy();
    return inspectSessionContext(snapshot.records, snapshot.metadata.binding, {
      ...policy,
      ...options,
      ...(snapshot.inflight === undefined
        ? {}
        : { inflight: snapshot.inflight }),
    });
  }

  async listSessions(): Promise<SessionListedItem[]> {
    return this.querySessions({ includeArchived: true });
  }

  async querySessions(
    filter: SessionQueryFilter = {},
  ): Promise<SessionListedItem[]> {
    const summaries = this.#store.querySessions
      ? await this.#store.querySessions(filter)
      : (await this.#store.listSessionSummaries()).filter((summary) => {
          if (filter.includeArchived === false && summary.archived) return false;
          if (filter.provider && summary.binding.provider !== filter.provider) {
            return false;
          }
          if (filter.status && summary.status !== filter.status) return false;
          if (
            filter.updatedAfter &&
            summary.updatedAt.localeCompare(filter.updatedAfter) <= 0
          ) {
            return false;
          }
          return true;
        });
    const limited =
      filter.limit !== undefined ? summaries.slice(0, filter.limit) : summaries;
    return limited.map((summary) => ({
      ...summary,
      locallyActive: this.#registry.has(summary.sessionId),
    }));
  }

  async searchTurns(
    query: string,
    filter?: TurnSearchFilter,
  ): Promise<SessionSearchHit[]> {
    if (this.#store.searchTurns) {
      return this.#store.searchTurns(query, filter);
    }
    if (this.#store.searchSessions) {
      return this.#store.searchSessions(query, filter);
    }
    return [];
  }

  async searchSessions(
    query: string,
    options?: TurnSearchFilter,
  ): Promise<SessionSearchHit[]> {
    return this.searchTurns(query, options);
  }

  async archiveSession(sessionId: string): Promise<SessionMetadata> {
    if (this.#registry.has(sessionId)) {
      throw new SessionCommandConflictError(
        `Session ${sessionId} is still running and cannot be archived`,
      );
    }
    return this.#store.archiveSession(sessionId);
  }

  async renameSession(
    sessionId: string,
    title: string,
  ): Promise<SessionMetadata> {
    const clean = normalizeSessionTitle(title);
    if (!clean) {
      throw new SessionCommandConflictError(
        "Session title must be 1 to 120 characters",
      );
    }
    return this.#store.setSessionTitle(sessionId, clean, "user");
  }

  async reconcileInterruptedSessions(): Promise<void> {
    for (const summary of await this.#store.listSessionSummaries()) {
      if (
        summary.activeTurnId === undefined ||
        this.#registry.has(summary.sessionId)
      ) {
        continue;
      }
      const snapshot = await this.#store.inspectSession(summary.sessionId);
      const activeTurnId = snapshot.metadata.activeTurnId;
      if (activeTurnId === undefined) continue;
      const turns = resolveTurns(snapshot.records, snapshot.inflight);
      const disposition = classifyActiveTurn(snapshot.metadata, turns);
      if (disposition === "attachable") {
        continue;
      }
      const active = turns.find((turn) => turn.turnId === activeTurnId)!;
      await this.#store.failTurnIfActive(summary.sessionId, activeTurnId, {
        name: active.configuration.background
          ? "ResponseIdUnavailable"
          : "ForegroundRunOwnerLost",
        message: active.configuration.background
          ? "The interrupted background response has no persisted response ID"
          : "The foreground response lost its owning service process",
      });
    }
  }

  async continueSession(
    sessionId: string,
    prompt: string,
    options: ContinueOptions = {},
  ): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#ownedStream(sessionId, async (signal) => {
      let snapshot = await this.#store.inspectSession(sessionId);
      const turns = resolveTurns(snapshot.records, snapshot.inflight);
      if (
        options.parentTurnId != null &&
        !turns.some((turn) => turn.turnId === options.parentTurnId)
      ) {
        throw new SessionCommandConflictError(
          `Unknown turn ${options.parentTurnId}`,
        );
      }
      if (snapshot.metadata.activeTurnId !== undefined) {
        if (options.parentTurnId !== snapshot.metadata.activeTurnId) {
          throw new SessionCommandConflictError(
            `Session ${sessionId} has a different active turn than the selected parent`,
          );
        }
        await this.#supersedeActiveTurn(
          snapshot,
          turns,
          snapshot.metadata.activeTurnId,
          "continuation",
        );
        snapshot = await this.#store.inspectSession(sessionId);
      }
      const backend = this.#resolveBackend(snapshot.metadata.binding);
      return backend.start(backend.promptInput(prompt), {
        session: snapshot,
        ...this.#resolveRunPolicy(),
        signal,
        ...(options.parentTurnId === undefined
          ? {}
          : { parentTurnId: options.parentTurnId }),
      });
    });
  }

  async retryTurn(
    sessionId: string,
    sourceTurnId: string,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#branchTurn(sessionId, sourceTurnId, "retry");
  }

  async editTurn(
    sessionId: string,
    sourceTurnId: string,
    prompt: string,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#branchTurn(sessionId, sourceTurnId, "edit", prompt);
  }

  async forkTurn(
    sourceSessionId: string,
    sourceTurnId: string,
    prompt: string,
  ): Promise<ForkedSessionRun> {
    const sourceHandle = this.#registry.claim(sourceSessionId);
    let sessionId: string;
    let binding: SessionBinding;
    let forkedSnapshot: StoredSessionSnapshot;
    try {
      const snapshot = await this.#store.inspectSession(sourceSessionId);
      if (snapshot.metadata.activeTurnId !== undefined) {
        throw new SessionCommandConflictError(
          `Session ${sourceSessionId} has an active turn and cannot fork`,
        );
      }
      const turns = resolveTurns(snapshot.records);
      const source = turns.find((turn) => turn.turnId === sourceTurnId);
      if (source === undefined) {
        throw new SessionCommandConflictError(`Unknown turn ${sourceTurnId}`);
      }
      if (source.status !== "completed") {
        throw new SessionCommandConflictError(
          `Turn ${sourceTurnId} is not completed and cannot fork`,
        );
      }

      const pathTurnIds = new Set(
        turnPathFromTurns(turns, sourceTurnId).map((turn) => turn.turnId),
      );
      const history = snapshot.records.filter(
        (record): record is HistoricalJournalRecord =>
          (record.kind === "turn.committed" || record.kind === "turn.digest") &&
          pathTurnIds.has(record.turnId),
      );
      sessionId = this.#ids();
      binding = snapshot.metadata.binding;
      const forkMeta = { sourceSessionId, sourceTurnId };
      const metadata = await this.#store.createSessionFromHistory(
        sessionId,
        history,
        forkMeta,
        binding,
      );
      forkedSnapshot = {
        metadata,
        archived: false,
        records: [
          {
            schemaVersion: JOURNAL_SCHEMA_VERSION,
            kind: "session.created",
            binding,
            sessionId,
            at: metadata.createdAt,
            fork: forkMeta,
          },
          ...history.map((record) => ({ ...record, sessionId })),
        ],
      };
    } finally {
      sourceHandle.release();
    }
    const backend = this.#resolveBackend(binding!);
    const events = await this.#ownedStream(sessionId, async (signal) =>
      backend.start(backend.promptInput(prompt), {
        ...this.#resolveRunPolicy(),
        session: forkedSnapshot,
        signal,
        parentTurnId: sourceTurnId,
      }),
    );
    return { sessionId, events };
  }

  async attach(sessionId: string): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#ownedStream(sessionId, async (signal, bindExecution) => {
      const snapshot = await this.#store.inspectSession(sessionId);
      const activeTurnId = snapshot.metadata.activeTurnId;
      const backend = this.#resolveBackend(snapshot.metadata.binding);
      if (!backend.attach) {
        throw new SessionCommandConflictError(
          "This backend does not support attach",
        );
      }
      let execution: TurnExecution;
      try {
        execution = backend.attach(snapshot, signal);
      } catch (error) {
        await this.#recordAttachFailure(sessionId, activeTurnId, error);
        throw error;
      }
      bindExecution(execution);
      return this.#wrapAttachStream(sessionId, activeTurnId, execution);
    });
  }

  cancel(sessionId: string): Promise<NormalizedEvent> {
    return this.#stopActiveTurn(sessionId);
  }

  inspectLiveTurn(sessionId: string): LiveTurnState | undefined {
    return this.#registry.execution(sessionId)?.inspectState();
  }

  async steerSession(sessionId: string, prompt: string): Promise<SteerReceipt> {
    const execution = this.#registry.execution(sessionId);
    if (!execution) {
      throw new SessionCommandConflictError(
        `Session ${sessionId} has no locally active turn to steer`,
      );
    }
    const snapshot = await this.#store.inspectSession(sessionId);
    const backend = this.#resolveBackend(snapshot.metadata.binding);
    return execution.steer(backend.promptInput(prompt));
  }

  async interruptSession(
    sessionId: string,
    request: InterruptRequest,
  ): Promise<InterruptOutcome> {
    const execution = this.#registry.execution(sessionId);
    if (!execution) {
      throw new SessionCommandConflictError(
        `Session ${sessionId} has no locally active turn to interrupt`,
      );
    }
    return execution.interrupt(request);
  }

  async #branchTurn(
    sessionId: string,
    sourceTurnId: string,
    kind: "edit" | "retry",
    editedPrompt?: string,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#ownedStream(sessionId, async (signal) => {
      let snapshot = await this.#store.inspectSession(sessionId);
      const turns = resolveTurns(snapshot.records, snapshot.inflight);
      const source = turns.find((turn) => turn.turnId === sourceTurnId);
      if (source === undefined) {
        throw new SessionCommandConflictError(`Unknown turn ${sourceTurnId}`);
      }
      if (snapshot.metadata.activeTurnId !== undefined) {
        if (snapshot.metadata.activeTurnId !== sourceTurnId) {
          throw new SessionCommandConflictError(
            `Session ${sessionId} has a different active turn`,
          );
        }
        await this.#supersedeActiveTurn(
          snapshot,
          turns,
          snapshot.metadata.activeTurnId,
          kind,
        );
        snapshot = await this.#store.inspectSession(sessionId);
      }

      const backend = this.#resolveBackend(snapshot.metadata.binding);
      const input =
        editedPrompt === undefined
          ? source.inputItems
          : backend.promptInput(editedPrompt);
      return backend.start(input, {
        session: snapshot,
        ...this.#resolveRunPolicy(),
        signal,
        parentTurnId: source.parentTurnId,
        fork: { kind, sourceTurnId },
      });
    });
  }

  async *#wrapAttachStream(
    sessionId: string,
    activeTurnId: string | undefined,
    execution: TurnExecution,
  ): AsyncGenerator<NormalizedEvent> {
    try {
      yield* execution;
    } catch (error) {
      await this.#recordAttachFailure(sessionId, activeTurnId, error);
      throw error;
    }
  }

  async #recordAttachFailure(
    sessionId: string,
    activeTurnId: string | undefined,
    error: unknown,
  ): Promise<void> {
    if (error instanceof RunInterruptedError) return;
    if (activeTurnId !== undefined) {
      await this.#store.failTurnIfActive(sessionId, activeTurnId, {
        name: "RemoteResponseError",
        message: "The remote response cannot be attached",
        cause: toErrorRecord(error),
      });
    }
  }

  async #stopActiveTurn(sessionId: string): Promise<NormalizedEvent> {
    const snapshot = await this.#store.inspectSession(sessionId);
    const activeTurnId = snapshot.metadata.activeTurnId;
    if (activeTurnId === undefined) {
      if (this.#registry.has(sessionId)) {
        this.#registry.abort(sessionId);
        return {
          kind: "terminal",
          sourceType: "local.abort",
          eventIndex: snapshot.metadata.lastEventIndex,
          status: "cancelled",
        };
      }
      throw new SessionCommandConflictError(
        `Session ${sessionId} has no active turn to stop`,
      );
    }

    try {
      const terminal = await this.#resolveBackend(
        snapshot.metadata.binding,
      ).cancel(snapshot);
      this.#registry.abort(sessionId);
      return terminal;
    } catch (error) {
      if (error instanceof RunInterruptedError) throw error;
      await this.#store.failTurnIfActive(sessionId, activeTurnId, {
        name: "TurnStoppedByUser",
        message: "The active response was stopped by the user",
        cause: toErrorRecord(error),
      });
      this.#registry.abort(sessionId);
      return {
        kind: "terminal",
        sourceType: "user.stop",
        eventIndex: snapshot.metadata.lastEventIndex,
        status: "failed",
      };
    }
  }

  async #supersedeActiveTurn(
    snapshot: StoredSessionSnapshot,
    turns: readonly ResolvedTurn[],
    activeTurnId: string,
    reason: "continuation" | "edit" | "retry",
  ): Promise<void> {
    const disposition = classifyActiveTurn(snapshot.metadata, turns);
    if (disposition === "attachable") {
      await this.#resolveBackend(snapshot.metadata.binding).cancel(snapshot);
      return;
    }
    await this.#store.failTurnIfActive(snapshot.metadata.sessionId, activeTurnId, {
      name: "TurnSuperseded",
      message: `The unfinished response was superseded by user ${reason}`,
    });
  }

  async #ownedStream(
    sessionId: string,
    create: (
      signal: AbortSignal,
      bindExecution: (execution: TurnExecution) => void,
    ) =>
      | AsyncIterable<NormalizedEvent>
      | TurnExecution
      | Promise<AsyncIterable<NormalizedEvent> | TurnExecution>,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    const handle = this.#registry.claim(sessionId);
    try {
      const events = await create(handle.signal, handle.bindExecution);
      if ("inspectState" in events && typeof events.inspectState === "function") {
        handle.bindExecution(events);
      }
      return this.#releaseAfter(sessionId, events, handle.release);
    } catch (error) {
      handle.release();
      throw error;
    }
  }

  async *#releaseAfter(
    sessionId: string,
    events: AsyncIterable<NormalizedEvent>,
    release: () => void,
  ): AsyncGenerator<NormalizedEvent> {
    let completed = false;
    try {
      for await (const event of events) {
        if (event.kind === "terminal" && event.status === "completed") {
          completed = true;
        }
        yield event;
      }
    } finally {
      release();
      if (completed) {
        if (this.#autoTitler) {
          this.#trackSidecar(this.#maybeAutoTitleSession(sessionId));
        }
        if (this.#autoTitler?.generateTurnDigest && this.#store.setTurnDigest) {
          this.#trackSidecar(this.#maybePrewarmTurnDigest(sessionId));
        }
      }
    }
  }

  #trackSidecar(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      this.#pendingSidecars.delete(tracked);
    });
    this.#pendingSidecars.add(tracked);
  }

  /** Wait for any in-flight background title or archival digest sidecars to settle. */
  async flushSidecars(): Promise<void> {
    while (this.#pendingSidecars.size > 0) {
      await Promise.allSettled([...this.#pendingSidecars]);
    }
  }

  async #maybeAutoTitleSession(sessionId: string): Promise<void> {
    const autoTitler = this.#autoTitler;
    if (!autoTitler) return;
    try {
      const snapshot = await this.#store.inspectSession(sessionId);
      if (
        snapshot.archived ||
        snapshot.metadata.title !== undefined ||
        snapshot.metadata.titleSource === "user"
      ) {
        return;
      }
      const turns = resolveTurns(snapshot.records);
      const targetTurn = snapshot.metadata.fork
        ? turns.findLast(
            (turn) =>
              turn.status === "completed" &&
              turn.parentTurnId === snapshot.metadata.fork!.sourceTurnId,
          ) ?? turns.findLast((turn) => turn.status === "completed")
        : turns.findLast((turn) => turn.status === "completed");
      if (!targetTurn) return;

      const provider = snapshot.metadata.binding.provider;
      const extractText = autoTitler.extractTurnText ?? extractPlainTurnText;
      const { userText, assistantText } = extractText(targetTurn, provider);
      if (!userText.trim() || !assistantText.trim()) return;

      const generated = await autoTitler.generateTitle({
        provider,
        userText,
        assistantText,
      });
      const clean =
        typeof generated === "string"
          ? sanitizeGeneratedTitle(generated)
          : generated?.text;
      const usage =
        typeof generated === "object" && generated !== null
          ? generated.usage
          : undefined;
      if (!clean) return;

      await this.#store.setSessionTitle(sessionId, clean, "auto", {
        onlyIfNotUserTitled: true,
        ...(usage === undefined ? {} : { usage }),
      });
    } catch {
      // Sidecar title summarization is best-effort and must never fail or disrupt the session.
    }
  }

  async #maybePrewarmTurnDigest(sessionId: string): Promise<void> {
    const generateDigest = this.#autoTitler?.generateTurnDigest?.bind(
      this.#autoTitler,
    );
    const setTurnDigest = this.#store.setTurnDigest?.bind(this.#store);
    if (!generateDigest || !setTurnDigest) return;

    try {
      const snapshot = await this.#store.inspectSession(sessionId);
      if (snapshot.archived) return;
      const provider = snapshot.metadata.binding.provider;
      const policy = this.#resolveRunPolicy();
      if (policy.foldTriggerChars === null) return;

      const turns = resolveTurns(snapshot.records);
      const targetTurn = turns.findLast((turn) => turn.status === "completed");
      if (!targetTurn || !shouldPrewarmTurnDigest(targetTurn, provider)) {
        return;
      }

      const slice = buildTurnDigestPromptSlice(targetTurn, provider);
      const generated = await generateDigest({ provider, ...slice });
      const clean =
        typeof generated === "string"
          ? sanitizeGeneratedDigest(generated)
          : generated?.text;
      const usage =
        typeof generated === "object" && generated !== null
          ? generated.usage
          : undefined;
      if (!clean) return;

      await setTurnDigest(sessionId, targetTurn.turnId, clean, {
        ...(usage === undefined ? {} : { usage }),
      });
    } catch {
      // Sidecar archival digest prewarm is best-effort and never blocks or fails the session.
    }
  }
}
