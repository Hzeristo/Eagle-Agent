import { randomUUID } from "node:crypto";

import type {
  BackendRunPolicy as RunPolicy,
  RunBackend,
  SessionBinding,
} from "@mas-chat/protocol";
import type {
  JournalRecord,
  JsonObject,
  NormalizedEvent,
  SessionMetadata,
} from "@mas-chat/protocol";
import { buildTurnPath, resolveTurns, RunInterruptedError } from "@mas-chat/protocol";
import {
  SessionStore,
  type HistoricalJournalRecord,
  type StoredSessionSnapshot,
} from "@mas-chat/storage";

import { SessionCommandConflictError } from "./errors.js";
import { RunRegistry } from "./run-registry.js";

export interface SessionSnapshot extends StoredSessionSnapshot {
  locallyActive: boolean;
}

export interface ContinueOptions {
  parentTurnId?: string | null;
}

export interface ForkedSessionRun {
  events: AsyncIterable<NormalizedEvent>;
  sessionId: string;
}

function errorRecord(error: unknown): JsonObject {
  if (!(error instanceof Error)) {
    return { name: "UnknownError", message: String(error) };
  }
  const details = error as Error & { status?: unknown; code?: unknown };
  return {
    name: error.name,
    message: error.message,
    ...(typeof details.status === "number" ? { status: details.status } : {}),
    ...(typeof details.code === "string" ? { code: details.code } : {}),
  };
}

export class SessionService {
  readonly #resolveBackend: (binding: SessionBinding) => RunBackend;
  readonly #ids: () => string;
  readonly #registry: RunRegistry;
  readonly #runPolicy: RunPolicy;
  readonly #store: SessionStore;

  constructor(
    store: SessionStore,
    resolveBackend: (binding: SessionBinding) => RunBackend,
    runPolicy: RunPolicy,
    registry = new RunRegistry(),
    ids: () => string = () => randomUUID(),
  ) {
    this.#store = store;
    this.#resolveBackend = resolveBackend;
    this.#runPolicy = runPolicy;
    this.#registry = registry;
    this.#ids = ids;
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

  async listSessions(): Promise<SessionSnapshot[]> {
    const snapshots = await this.#store.listSessionSnapshots();
    return snapshots.map((snapshot) => ({
      ...snapshot,
      locallyActive: this.#registry.has(snapshot.metadata.sessionId),
    }));
  }

  async archiveSession(sessionId: string): Promise<SessionMetadata> {
    if (this.#registry.has(sessionId))
      throw new SessionCommandConflictError(
        `Session ${sessionId} is still running and cannot be archived`,
      );
    return this.#store.archiveSession(sessionId);
  }

  async reconcileInterruptedSessions(): Promise<void> {
    for (const snapshot of await this.#store.listSessionSnapshots()) {
      const activeTurnId = snapshot.metadata.activeTurnId;
      if (
        activeTurnId === undefined ||
        this.#registry.has(snapshot.metadata.sessionId)
      ) {
        continue;
      }
      const active = resolveTurns(snapshot.records).find(
        (turn) => turn.input.turnId === activeTurnId,
      )!;
      if (
        active.input.configuration.background &&
        snapshot.metadata.responseId !== undefined
      ) {
        continue;
      }
      await this.#store.failTurn(snapshot.metadata.sessionId, activeTurnId, {
        name: active.input.configuration.background
          ? "ResponseIdUnavailable"
          : "ForegroundRunOwnerLost",
        message: active.input.configuration.background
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
      if (
        options.parentTurnId != null &&
        !snapshot.records.some(
          (record) =>
            record.kind === "turn.input" && record.turnId === options.parentTurnId,
        )
      ) {
        throw new SessionCommandConflictError(`Unknown turn ${options.parentTurnId}`);
      }
      if (snapshot.metadata.activeTurnId !== undefined) {
        if (options.parentTurnId !== snapshot.metadata.activeTurnId) {
          throw new SessionCommandConflictError(
            `Session ${sessionId} has a different active turn than the selected parent`,
          );
        }
        await this.#supersedeActiveTurn(
          snapshot, snapshot.metadata.activeTurnId, "continuation",
        );
        snapshot = await this.#store.inspectSession(sessionId);
      }
      const backend = this.#resolveBackend(snapshot.metadata.binding);
      return backend.start(backend.promptInput(prompt), {
        session: snapshot,
        ...this.#runPolicy,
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
    try {
      const snapshot = await this.#store.inspectSession(sourceSessionId);
      if (snapshot.metadata.activeTurnId !== undefined) {
        throw new SessionCommandConflictError(
          `Session ${sourceSessionId} has an active turn and cannot fork`,
        );
      }
      const source = resolveTurns(snapshot.records).find(
        (turn) => turn.input.turnId === sourceTurnId,
      );
      if (source === undefined) {
        throw new SessionCommandConflictError(`Unknown turn ${sourceTurnId}`);
      }
      if (source.status !== "completed") {
        throw new SessionCommandConflictError(
          `Turn ${sourceTurnId} is not completed and cannot fork`,
        );
      }

      const pathTurnIds = new Set(
        buildTurnPath(snapshot.records, sourceTurnId).map(
          (turn) => turn.input.turnId,
        ),
      );
      const history = snapshot.records.filter(
        (record): record is HistoricalJournalRecord =>
          record.kind !== "session.created" && pathTurnIds.has(record.turnId),
      );
      sessionId = this.#ids();
      binding = snapshot.metadata.binding;
      await this.#store.createSessionFromHistory(
        sessionId,
        history,
        {
          sourceSessionId,
          sourceTurnId,
        },
        binding,
      );
    } finally {
      sourceHandle.release();
    }
    const backend = this.#resolveBackend(binding!);
    const events = await this.#ownedStream(sessionId, async (signal) =>
      backend.start(backend.promptInput(prompt), {
        ...this.#runPolicy,
        session: await this.#store.inspectSession(sessionId),
        signal,
        parentTurnId: sourceTurnId,
      }),
    );
    return { sessionId, events };
  }

  async attach(sessionId: string): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#ownedStream(sessionId, (signal) =>
      this.#attachWithFailureHandling(sessionId, signal),
    );
  }

  cancel(sessionId: string): Promise<NormalizedEvent> {
    return this.#stopActiveTurn(sessionId);
  }

  async #branchTurn(
    sessionId: string,
    sourceTurnId: string,
    kind: "edit" | "retry",
    editedPrompt?: string,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#ownedStream(sessionId, async (signal) => {
      let snapshot = await this.#store.inspectSession(sessionId);
      const source = resolveTurns(snapshot.records).find(
        (turn) => turn.input.turnId === sourceTurnId,
      );
      if (source === undefined) {
        throw new SessionCommandConflictError(`Unknown turn ${sourceTurnId}`);
      }
      if (snapshot.metadata.activeTurnId !== undefined) {
        if (snapshot.metadata.activeTurnId !== sourceTurnId) {
          throw new SessionCommandConflictError(
            `Session ${sessionId} has a different active turn`,
          );
        }
        await this.#supersedeActiveTurn(snapshot, snapshot.metadata.activeTurnId, kind);
        snapshot = await this.#store.inspectSession(sessionId);
      }

      const backend = this.#resolveBackend(snapshot.metadata.binding);
      const input =
        editedPrompt === undefined
          ? source.input.items
          : backend.promptInput(editedPrompt);
      return backend.start(input, {
        session: snapshot,
        ...this.#runPolicy,
        signal,
        parentTurnId: source.parentTurnId,
        fork: { kind, sourceTurnId },
      });
    });
  }

  async *#attachWithFailureHandling(
    sessionId: string,
    signal: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    const snapshot = await this.#store.inspectSession(sessionId);
    try {
      const backend = this.#resolveBackend(snapshot.metadata.binding);
      if (!backend.attach)
        throw new SessionCommandConflictError(
          "This backend does not support attach",
        );
      yield* backend.attach(snapshot, signal);
    } catch (error) {
      if (error instanceof RunInterruptedError) throw error;
      const activeTurnId = (await this.#store.loadMetadata(sessionId)).activeTurnId;
      if (activeTurnId !== undefined) {
        await this.#store.failTurn(sessionId, activeTurnId, {
          name: "RemoteResponseError",
          message: "The remote response cannot be attached",
          cause: errorRecord(error),
        });
      }
      throw error;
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
          sequenceNumber: snapshot.metadata.lastEventIndex,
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
      await this.#failStoppedTurn(snapshot, activeTurnId, error);
      this.#registry.abort(sessionId);
      return {
        kind: "terminal",
        sourceType: "user.stop",
        sequenceNumber: snapshot.metadata.lastSequenceNumber,
        status: "failed",
      };
    }
  }

  async #failStoppedTurn(
    snapshot: StoredSessionSnapshot,
    activeTurnId: string,
    cause?: unknown,
  ): Promise<void> {
    const current = await this.#store.loadMetadata(snapshot.metadata.sessionId);
    if (current.activeTurnId !== activeTurnId) {
      return;
    }
    await this.#store.failTurn(snapshot.metadata.sessionId, activeTurnId, {
      name: "TurnStoppedByUser",
      message: "The active response was stopped by the user",
      ...(cause === undefined ? {} : { cause: errorRecord(cause) }),
    });
  }

  async #supersedeActiveTurn(
    snapshot: StoredSessionSnapshot,
    activeTurnId: string,
    reason: "continuation" | "edit" | "retry",
  ): Promise<void> {
    const active = resolveTurns(snapshot.records).find(
      (turn) => turn.input.turnId === activeTurnId,
    )!;
    if (
      active.input.configuration.background &&
      snapshot.metadata.responseId !== undefined
    ) {
      await this.#resolveBackend(snapshot.metadata.binding).cancel(
        snapshot,
      );
      return;
    }
    await this.#store.failTurn(snapshot.metadata.sessionId, activeTurnId, {
      name: "TurnSuperseded",
      message: `The unfinished response was superseded by user ${reason}`,
    });
  }

  async #ownedStream(
    sessionId: string,
    create: (
      signal: AbortSignal,
    ) =>
      | AsyncIterable<NormalizedEvent>
      | Promise<AsyncIterable<NormalizedEvent>>,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    const handle = this.#registry.claim(sessionId);
    try {
      const events = await create(handle.signal);
      return this.#releaseAfter(events, handle.release);
    } catch (error) {
      handle.release();
      throw error;
    }
  }

  async *#releaseAfter(
    events: AsyncIterable<NormalizedEvent>,
    release: () => void,
  ): AsyncGenerator<NormalizedEvent> {
    try {
      yield* events;
    } finally {
      release();
    }
  }
}
