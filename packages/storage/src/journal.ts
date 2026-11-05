import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";

import {
  JOURNAL_SCHEMA_VERSION,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type ResponseEventRecord,
  type RunConfigurationSnapshot,
  type RunSession,
  type SessionCreatedRecord,
  type SessionForkMetadata,
  type SessionMetadata,
  type SessionBinding,
  type EventCheckpoint,
  type TerminalStatus,
  type TurnLineage,
  type TurnAbortedRecord,
  type TurnFailedRecord,
  type TurnInputRecord,
  type TurnOutputRecord,
  type InteractionInputRecord,
  type ToolResultRecord,
} from "@mas-chat/protocol";

import {
  InvalidSessionIdError,
  SessionStateError,
} from "./errors.js";

import { parseJournal } from "./parse-journal.js";
export { parseJournal } from "./parse-journal.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) {
    throw new InvalidSessionIdError(id);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return isObject(error) && error.code === "ENOENT";
}

async function appendAndSync(
  filePath: string,
  record: JournalRecord,
): Promise<void> {
  const file = await open(filePath, "a");
  try {
    await file.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

async function writeJsonAtomically(
  filePath: string,
  value: SessionMetadata,
): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(temporaryPath, "wx");
  try {
    await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporaryPath, filePath);
}


function rebuildMetadata(
  sessionId: string,
  records: JournalRecord[],
): SessionMetadata {
  const created = records[0] as SessionCreatedRecord;
  const createdAt = created.at;

  let metadata: SessionMetadata = {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    binding: created.binding,
    lastEventIndex: -1,
    sessionId,
    status: "idle",
    lastSequenceNumber: -1,
    createdAt,
    updatedAt: createdAt,
    ...(created.fork === undefined ? {} : { fork: created.fork }),
  };

  for (const record of records) {
    switch (record.kind) {
      case "session.created":
        break;
      case "turn.input":
        const { responseId: _previousResponseId, interactionIndex: _previousInteraction, ...withoutResponseId } =
          metadata;
        metadata = {
          ...withoutResponseId,
          activeTurnId: record.turnId,
          lastSequenceNumber: -1,
          lastEventIndex: -1,
          status: "queued",
          updatedAt: record.at,
        };
        break;
      case "interaction.input": {
        const { responseId: _oldResponseId, ...stable } = metadata;
        metadata = { ...stable, interactionIndex: record.interactionIndex,
          lastEventIndex: record.eventIndex, status: "queued", updatedAt: record.at };
        break;
      }
      case "tool.result":
        metadata = { ...metadata, lastEventIndex: record.eventIndex, updatedAt: record.at };
        break;
      case "response.event":
        metadata = {
          ...metadata,
          activeTurnId: record.turnId,
          lastSequenceNumber: record.unsequenced
            ? metadata.lastSequenceNumber
            : Math.max(metadata.lastSequenceNumber, record.sequenceNumber),
          ...(record.responseId ? { responseId: record.responseId } : {}),
          status: record.status,
          lastEventIndex: record.eventIndex,
          updatedAt: record.at,
        };
        break;
      case "turn.output":
        const { activeTurnId: _finishedTurnId, ...withoutActiveTurn } =
          metadata;
        metadata = {
          ...withoutActiveTurn,
          ...(record.responseId ? { responseId: record.responseId } : {}),
          status: record.status,
          updatedAt: record.at,
        };
        break;
      case "turn.aborted":
        const {
          activeTurnId: _abortedTurnId,
          responseId: _responseId,
          ...stable
        } = metadata;
        metadata = {
          ...stable,
          lastSequenceNumber: -1,
          status: "failed",
          updatedAt: record.at,
        };
        break;
      case "turn.failed":
        const { activeTurnId: _failedTurnId, ...withoutFailedTurn } = metadata;
        metadata = {
          ...withoutFailedTurn,
          ...(record.responseId === undefined
            ? {}
            : { responseId: record.responseId }),
          status: "failed",
          updatedAt: record.at,
        };
        break;
    }
  }

  return {
    ...metadata,
    updatedAt: metadata.updatedAt.localeCompare(createdAt) < 0
      ? createdAt : metadata.updatedAt,
  };
}

export interface StoredSessionSnapshot extends RunSession {
  archived: boolean;
}

export type HistoricalJournalRecord = Exclude<
  JournalRecord,
  { kind: "session.created" }
>;

export class SessionStore {
  readonly rootDirectory: string;
  readonly sessionsDirectory: string;
  #formatReady: Promise<void> | undefined;
  readonly #locks = new Map<string, Promise<void>>();
  // The data-directory lease gives this store sole ownership. Disk data enters
  // once; subsequent writes extend the trusted snapshot after the journal fsync.
  readonly #sessions = new Map<string, RunSession>();

  constructor(rootDirectory: string) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.sessionsDirectory = path.join(this.rootDirectory, "sessions");
    this.archivedDirectory = path.join(this.rootDirectory, "archive");
  }

  readonly archivedDirectory: string;
  readonly #archivedIds = new Set<string>();

  async createSession(
    sessionId: string,
    binding: SessionBinding,
    now = new Date(),
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);
    await this.ensureFormat();
    const at = now.toISOString();
    const directory = this.sessionDirectory(sessionId);
    await mkdir(this.sessionsDirectory, { recursive: true });
    await mkdir(directory);

    const metadata: SessionMetadata = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId,
      status: "idle",
      binding,
      lastEventIndex: -1,
      lastSequenceNumber: -1,
      createdAt: at,
      updatedAt: at,
    };
    const record: JournalRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "session.created",
      binding,
      sessionId,
      at,
    };

    await appendAndSync(this.journalPath(sessionId), record);
    this.#sessions.set(sessionId, { metadata, records: [record] });
    await writeJsonAtomically(this.metadataPath(sessionId), metadata);
    return metadata;
  }

  async createSessionFromHistory(
    sessionId: string,
    history: HistoricalJournalRecord[],
    fork: SessionForkMetadata,
    binding: SessionBinding,
    now = new Date(),
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);
    await this.ensureFormat();
    const at = now.toISOString();
    const records: JournalRecord[] = [
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        binding,
        sessionId,
        at,
        fork,
      },
      ...history.map((record) => ({ ...record, sessionId })),
    ];
    const metadata = rebuildMetadata(sessionId, records);
    const directory = this.sessionDirectory(sessionId);
    await mkdir(this.sessionsDirectory, { recursive: true });
    await mkdir(directory);
    const journal = await open(this.journalPath(sessionId), "wx");
    try {
      await journal.writeFile(
        records.map((record) => JSON.stringify(record)).join("\n") + "\n",
        "utf8",
      );
      await journal.sync();
    } finally {
      await journal.close();
    }
    this.#sessions.set(sessionId, { metadata, records });
    await writeJsonAtomically(this.metadataPath(sessionId), metadata);
    return metadata;
  }

  async archiveSession(sessionId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (this.#archivedIds.has(sessionId)) return current;
      if (current.activeTurnId !== undefined) {
        throw new SessionStateError(
          `Session ${sessionId} is still running and cannot be archived`,
        );
      }
      const source = this.sessionDirectory(sessionId);
      const target = this.archivedSessionDirectory(sessionId);
      await mkdir(this.archivedDirectory, { recursive: true });
      await rename(source, target);
      this.#archivedIds.add(sessionId);
      return current;
    });
  }

  async beginTurn(
    sessionId: string,
    turnId: string,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
    lineage?: TurnLineage,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== undefined) {
        throw new SessionStateError(
          `Session ${sessionId} already has active turn ${current.activeTurnId}`,
        );
      }

      const at = now.toISOString();
      const record: TurnInputRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.input",
        sessionId,
        turnId,
        at,
        items,
        configuration,
        ...(lineage === undefined ? {} : { lineage }),
      };
      const { responseId: _previousResponseId, interactionIndex: _previousInteraction, ...withoutResponseId } = current;
      const metadata: SessionMetadata = {
        ...withoutResponseId,
        activeTurnId: turnId,
        lastSequenceNumber: -1,
        lastEventIndex: -1,
        status: "queued",
        updatedAt: at,
      };

      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async beginInteraction(
    sessionId: string, turnId: string, interactionIndex: number,
    outputOffset: number, items: NativeItem[], configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId || interactionIndex !== (current.interactionIndex ?? 0) + 1)
        throw new SessionStateError("Interaction continuation lost turn ownership");
      const at = new Date().toISOString();
      const eventIndex = current.lastEventIndex + 1;
      const record: InteractionInputRecord = { schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "interaction.input", sessionId, turnId, at, interactionIndex,
        outputOffset, items, configuration, eventIndex };
      const { responseId: _oldResponseId, ...stable } = current;
      const metadata: SessionMetadata = { ...stable, interactionIndex,
        lastEventIndex: eventIndex, status: "queued", updatedAt: at };
      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async recordToolResult(
    sessionId: string, turnId: string, interactionIndex: number, callId: string, item: NativeItem,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const snapshot = await this.readSessionUnlocked(sessionId);
      const current = snapshot.metadata;
      if (current.activeTurnId !== turnId || (current.interactionIndex ?? 0) !== interactionIndex)
        throw new SessionStateError("Tool result lost turn ownership");
      if (snapshot.records.some((record) => record.kind === "tool.result" &&
        record.turnId === turnId && record.interactionIndex === interactionIndex && record.callId === callId))
        return current;
      const at = new Date().toISOString();
      const eventIndex = current.lastEventIndex + 1;
      const record: ToolResultRecord = { schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "tool.result", sessionId, turnId, interactionIndex, callId, item, at, eventIndex };
      const metadata = { ...current, lastEventIndex: eventIndex, updatedAt: at };
      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async recordEvent(
    sessionId: string,
    turnId: string,
    responseId: string | undefined,
    event: JsonObject,
    checkpoint: EventCheckpoint,
    now = new Date(),
  ): Promise<SessionMetadata> {
    const rawSequenceNumber = checkpoint.sequenceNumber;
    const unsequenced = rawSequenceNumber === undefined;

    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }
      if (checkpoint.interactionIndex !== undefined && checkpoint.interactionIndex !== (current.interactionIndex ?? 0))
        throw new SessionStateError("Provider event lost interaction ownership");
      const sequence = unsequenced
        ? Math.max(current.lastSequenceNumber, 0)
        : (rawSequenceNumber as number);
      const at = now.toISOString();
      const eventIndex = current.lastEventIndex + 1;
      const record: ResponseEventRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "response.event",
        sessionId,
        turnId,
        ...(responseId === undefined ? {} : { responseId }),
        sequenceNumber: sequence,
        event,
        eventIndex,
        status: checkpoint.status,
        ...(checkpoint.diagnostic ? { diagnostic: checkpoint.diagnostic } : {}),
        ...(checkpoint.interactionIndex === undefined ? {} : { interactionIndex: checkpoint.interactionIndex }),
        ...(checkpoint.reducedItems ? { reducedItems: checkpoint.reducedItems } : {}),
        ...(checkpoint.rejected ? { rejected: true as const } : {}),
        ...(checkpoint.providerEventId === undefined
          ? {}
          : { providerEventId: checkpoint.providerEventId }),
        at,
        ...(unsequenced ? { unsequenced: true } : {}),
      };
      const metadata: SessionMetadata = {
        ...current,
        ...(responseId === undefined ? {} : { responseId }),
        lastSequenceNumber: unsequenced ? current.lastSequenceNumber : sequence,
        status: checkpoint.status,
        lastEventIndex: eventIndex,
        updatedAt: at,
      };

      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async recordTurnOutput(
    sessionId: string,
    turnId: string,
    responseId: string | undefined,
    status: TerminalStatus,
    items: NativeItem[],
    response?: JsonObject,
    now = new Date(),
    interactionIndex?: number,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }
      if (interactionIndex !== undefined && interactionIndex !== (current.interactionIndex ?? 0))
        throw new SessionStateError("Output commit lost interaction ownership");
      const at = now.toISOString();
      const record: TurnOutputRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.output",
        sessionId,
        turnId,
        ...(responseId === undefined ? {} : { responseId }),
        status,
        items,
        at,
      };
      if (response !== undefined) {
        record.response = response;
      }
      const { activeTurnId: _finishedTurnId, ...withoutActiveTurn } = current;
      const metadata: SessionMetadata = {
        ...withoutActiveTurn,
        status,
        ...(responseId === undefined ? {} : { responseId }),
        updatedAt: at,
      };

      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) return current;
      const at = new Date().toISOString();
      const record: TurnOutputRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.output",
        sessionId,
        turnId,
        at,
        status: "cancelled",
        items: [],
        response: { localStop: true },
        ...(current.responseId ? { responseId: current.responseId } : {}),
      };
      const { activeTurnId: _finished, ...rest } = current;
      const metadata: SessionMetadata = {
        ...rest,
        status: "cancelled",
        updatedAt: at,
      };
      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async abortTurn(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }
      if (current.responseId !== undefined) {
        throw new SessionStateError(
          `Cannot abort ${turnId} after response ${current.responseId} was created`,
        );
      }

      const at = now.toISOString();
      const record: TurnAbortedRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.aborted",
        sessionId,
        turnId,
        error,
        at,
      };
      const {
        activeTurnId: _abortedTurnId,
        responseId: _responseId,
        ...stable
      } = current;
      const metadata: SessionMetadata = {
        ...stable,
        lastSequenceNumber: -1,
        status: "failed",
        updatedAt: at,
      };

      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async failTurn(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }

      const at = now.toISOString();
      const record: TurnFailedRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.failed",
        sessionId,
        turnId,
        error,
        at,
      };
      if (current.responseId !== undefined) {
        record.responseId = current.responseId;
      }
      const { activeTurnId: _failedTurnId, ...withoutActiveTurn } = current;
      const metadata: SessionMetadata = {
        ...withoutActiveTurn,
        status: "failed",
        updatedAt: at,
      };

      await this.appendRecord(sessionId, record, metadata);
      return metadata;
    });
  }

  async loadMetadata(sessionId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const metadata = await this.loadMetadataUnlocked(sessionId);
      // metadata.json is a disposable view, never another source of session data.
      let persisted: string | undefined;
      try {
        persisted = await readFile(this.metadataPath(sessionId), "utf8");
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
      if (persisted !== `${JSON.stringify(metadata, null, 2)}\n`)
        await writeJsonAtomically(this.metadataPath(sessionId), metadata);
      return metadata;
    });
  }

  async readJournal(sessionId: string): Promise<JournalRecord[]> {
    return this.withLock(sessionId, () => this.readJournalUnlocked(sessionId));
  }

  async inspectSession(sessionId: string): Promise<StoredSessionSnapshot> {
    return this.withLock(sessionId, async () => {
      const session = await this.readSessionUnlocked(sessionId);
      return { ...session, archived: this.#archivedIds.has(sessionId) };
    });
  }

  /**
   * Lists locally persisted sessions without exposing journal contents. The
   * caller can load a specific journal when it needs a conversation view.
   */
  async listSessions(): Promise<SessionMetadata[]> {
    return (await this.listSessionSnapshots()).map(
      (snapshot) => snapshot.metadata,
    );
  }

  async listSessionSnapshots(): Promise<StoredSessionSnapshot[]> {
    await this.ensureFormat();
    await mkdir(this.sessionsDirectory, { recursive: true });
    await mkdir(this.archivedDirectory, { recursive: true });
    const entries = [
      ...(await readdir(this.sessionsDirectory, { withFileTypes: true })).map(
        (entry) => ({ entry, archived: false }),
      ),
      ...(await readdir(this.archivedDirectory, { withFileTypes: true })).map(
        (entry) => ({ entry, archived: true }),
      ),
    ];
    const sessions: StoredSessionSnapshot[] = [];
    for (const { entry, archived } of entries) {
      if (!entry.isDirectory()) continue;
      if (archived) this.#archivedIds.add(entry.name);
      try {
        sessions.push(await this.inspectSession(entry.name));
      } catch (error) {
        if (!(error instanceof InvalidSessionIdError)) throw error;
      }
    }
    return sessions.sort((left, right) =>
      right.metadata.updatedAt.localeCompare(left.metadata.updatedAt),
    );
  }

  sessionDirectory(sessionId: string): string {
    return path.join(
      this.#archivedIds.has(sessionId)
        ? this.archivedDirectory
        : this.sessionsDirectory,
      sessionId,
    );
  }

  archivedSessionDirectory(sessionId: string): string {
    return path.join(this.archivedDirectory, sessionId);
  }

  journalPath(sessionId: string): string {
    return path.join(this.sessionDirectory(sessionId), "events.jsonl");
  }

  metadataPath(sessionId: string): string {
    return path.join(this.sessionDirectory(sessionId), "metadata.json");
  }

  private async loadMetadataUnlocked(sessionId: string): Promise<SessionMetadata> {
    return (await this.readSessionUnlocked(sessionId)).metadata;
  }

  private async readJournalUnlocked(sessionId: string): Promise<JournalRecord[]> {
    return (await this.readSessionUnlocked(sessionId)).records;
  }

  private async readSessionUnlocked(sessionId: string): Promise<RunSession> {
    const cached = this.#sessions.get(sessionId);
    if (cached) return cached;
    assertSafeId(sessionId);
    await this.ensureFormat();
    await this.locateSession(sessionId);
    const text = await readFile(this.journalPath(sessionId), "utf8");
    const records = parseJournal(text, sessionId);
    const session = { metadata: rebuildMetadata(sessionId, records), records };
    this.#sessions.set(sessionId, session);
    return session;
  }

  private async appendRecord(
    sessionId: string,
    record: JournalRecord,
    metadata: SessionMetadata,
  ): Promise<void> {
    await appendAndSync(this.journalPath(sessionId), record);
    const { records } = this.#sessions.get(sessionId)!;
    // New arrays preserve earlier request snapshots while the journal advances.
    this.#sessions.set(sessionId, { metadata, records: [...records, record] });
    await writeJsonAtomically(this.metadataPath(sessionId), metadata);
  }

  private async locateSession(sessionId: string): Promise<void> {
    if (this.#archivedIds.has(sessionId)) return;
    try {
      await readFile(
        path.join(this.sessionsDirectory, sessionId, "events.jsonl"),
      );
      return;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    try {
      await readFile(
        path.join(this.archivedDirectory, sessionId, "events.jsonl"),
      );
      this.#archivedIds.add(sessionId);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async ensureFormat(): Promise<void> {
    this.#formatReady ??= this.#checkFormat();
    return this.#formatReady;
  }

  async #checkFormat(): Promise<void> {
    const marker = path.join(this.rootDirectory, "format.json");
    try {
      const format = JSON.parse(await readFile(marker, "utf8")) as {
        schemaVersion?: number;
      };
      if (format.schemaVersion !== JOURNAL_SCHEMA_VERSION)
        throw new SessionStateError(
          "Unsupported data format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        );
      return;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    for (const directory of [this.sessionsDirectory, this.archivedDirectory]) {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isNotFound(error)) continue;
        throw error;
      }
      if (entries.some((entry) => entry.isDirectory()))
        throw new SessionStateError(
          "Unmarked data directory; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        );
    }
    await mkdir(this.rootDirectory, { recursive: true });
    try {
      const file = await open(marker, "wx");
      try {
        await file.writeFile(
          JSON.stringify({ schemaVersion: JOURNAL_SCHEMA_VERSION }) + "\n",
        );
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!isObject(error) || error.code !== "EEXIST") throw error;
      const format = JSON.parse(await readFile(marker, "utf8")) as {
        schemaVersion?: number;
      };
      if (format.schemaVersion !== JOURNAL_SCHEMA_VERSION)
        throw new SessionStateError("Unsupported data format");
    }
  }

  async withLock<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#locks.get(sessionId) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#locks.set(sessionId, tail);
    await previous;

    try {
      return await operation();
    } finally {
      release?.();
      if (this.#locks.get(sessionId) === tail) {
        this.#locks.delete(sessionId);
      }
    }
  }
}
