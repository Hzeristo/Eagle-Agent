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
  type RunStatus,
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
} from "@mas-chat/protocol";

import {
  InvalidSessionIdError,
  JournalCorruptionError,
  SessionStateError,
} from "./errors.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) {
    throw new InvalidSessionIdError(id);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTerminalStatus(status: RunStatus): status is TerminalStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "incomplete" ||
    status === "cancelled"
  );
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

export function parseJournal(text: string): JournalRecord[] {
  const hasCompleteLastLine = text.length === 0 || text.endsWith("\n");
  const lines = text.split("\n");
  const records: JournalRecord[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line.trim() === "") {
      continue;
    }

    try {
      const record = JSON.parse(line) as JournalRecord;
      if (record.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
        throw new SessionStateError(
          "Unsupported journal format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        );
      }
      if (record.kind === "session.created") {
        const binding = record.binding;
        if (
          !binding ||
          typeof binding.model !== "string" ||
          !binding.model.trim() ||
          !(
            (binding.provider === "openai" && binding.api === "responses") ||
            (binding.provider === "gemini" && binding.api === "interactions")
          )
        ) {
          throw new SessionStateError("Invalid persisted session binding");
        }
      }
      records.push(record);
    } catch (error) {
      if (error instanceof SessionStateError) throw error;
      const isTrailingPartialLine =
        index === lines.length - 1 && !hasCompleteLastLine;
      if (isTrailingPartialLine) {
        break;
      }
      throw new JournalCorruptionError(index + 1, error);
    }
  }

  return records;
}

function rebuildMetadata(
  sessionId: string,
  records: JournalRecord[],
  fallback?: SessionMetadata,
): SessionMetadata {
  const created = records.find((record) => record.kind === "session.created");
  const createdAt = fallback?.createdAt ?? created?.at;
  if (createdAt === undefined) {
    throw new SessionStateError(`Session ${sessionId} has no creation record`);
  }

  let metadata: SessionMetadata = {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    binding: created!.binding,
    lastEventIndex: -1,
    sessionId,
    status: "idle",
    lastSequenceNumber: -1,
    createdAt,
    updatedAt: createdAt,
    ...(created?.fork === undefined ? {} : { fork: created.fork }),
  };

  for (const record of records) {
    if (record.sessionId !== sessionId) {
      throw new SessionStateError(
        `Journal for ${sessionId} contains record for ${record.sessionId}`,
      );
    }

    switch (record.kind) {
      case "session.created":
        break;
      case "turn.input":
        const { responseId: _previousResponseId, ...withoutResponseId } =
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

  return metadata;
}

export interface RecordResponseEventResult {
  duplicate: boolean;
  metadata: SessionMetadata;
}

export interface StoredSessionSnapshot {
  archived: boolean;
  metadata: SessionMetadata;
  records: JournalRecord[];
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
    const rebuilt = rebuildMetadata(sessionId, records);
    const metadata: SessionMetadata = {
      ...rebuilt,
      createdAt: at,
      updatedAt:
        rebuilt.updatedAt.localeCompare(at) < 0 ? at : rebuilt.updatedAt,
    };
    if (metadata.activeTurnId !== undefined) {
      throw new SessionStateError(
        "Fork history must not contain an active turn",
      );
    }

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
    await writeJsonAtomically(this.metadataPath(sessionId), metadata);
    return metadata;
  }

  async archiveSession(sessionId: string): Promise<SessionMetadata> {
    assertSafeId(sessionId);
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
    assertSafeId(sessionId);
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
      const { responseId: _previousResponseId, ...withoutResponseId } = current;
      const metadata: SessionMetadata = {
        ...withoutResponseId,
        activeTurnId: turnId,
        lastSequenceNumber: -1,
        lastEventIndex: -1,
        status: "queued",
        updatedAt: at,
      };

      await appendAndSync(this.journalPath(sessionId), record);
      await writeJsonAtomically(this.metadataPath(sessionId), metadata);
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
  ): Promise<RecordResponseEventResult> {
    assertSafeId(sessionId);
    const rawSequenceNumber = checkpoint.sequenceNumber;
    const unsequenced = rawSequenceNumber === undefined;

    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }
      if (
        current.responseId !== undefined &&
        responseId !== undefined &&
        current.responseId !== responseId
      ) {
        throw new SessionStateError(
          `Response ${responseId} does not match active response ${current.responseId}`,
        );
      }

      const sequence = unsequenced
        ? Math.max(current.lastSequenceNumber, 0)
        : (rawSequenceNumber as number);
      if (!unsequenced && sequence <= current.lastSequenceNumber) {
        return { duplicate: true, metadata: current };
      }

      if (checkpoint.providerEventId !== undefined) {
        const records = await this.readJournalUnlocked(sessionId);
        if (
          records.some(
            (record) =>
              record.kind === "response.event" &&
              record.turnId === turnId &&
              record.providerEventId === checkpoint.providerEventId,
          )
        ) {
          return { duplicate: true, metadata: current };
        }
      }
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

      await appendAndSync(this.journalPath(sessionId), record);
      await writeJsonAtomically(this.metadataPath(sessionId), metadata);
      return { duplicate: false, metadata };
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
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);

    return this.withLock(sessionId, async () => {
      const current = await this.loadMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }
      if (
        current.responseId !== undefined &&
        responseId !== undefined &&
        current.responseId !== responseId
      ) {
        throw new SessionStateError(
          `Response ${responseId} does not match active response ${String(current.responseId)}`,
        );
      }
      const confirmedCancellation =
        status === "cancelled" &&
        (current.status === "queued" || current.status === "in_progress");
      if (
        !confirmedCancellation &&
        (!isTerminalStatus(current.status) || current.status !== status)
      ) {
        throw new SessionStateError(
          `Cannot finalize ${turnId} as ${status} from state ${current.status}`,
        );
      }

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

      await appendAndSync(this.journalPath(sessionId), record);
      await writeJsonAtomically(this.metadataPath(sessionId), metadata);
      return metadata;
    });
  }

  async stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata> {
    assertSafeId(sessionId);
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
      await appendAndSync(this.journalPath(sessionId), record);
      await writeJsonAtomically(this.metadataPath(sessionId), metadata);
      return metadata;
    });
  }

  async abortTurn(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);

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

      await appendAndSync(this.journalPath(sessionId), record);
      await writeJsonAtomically(this.metadataPath(sessionId), metadata);
      return metadata;
    });
  }

  async failTurn(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata> {
    assertSafeId(sessionId);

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

      await appendAndSync(this.journalPath(sessionId), record);
      await writeJsonAtomically(this.metadataPath(sessionId), metadata);
      return metadata;
    });
  }

  async loadMetadata(sessionId: string): Promise<SessionMetadata> {
    assertSafeId(sessionId);
    return this.withLock(sessionId, () => this.loadMetadataUnlocked(sessionId));
  }

  async readJournal(sessionId: string): Promise<JournalRecord[]> {
    assertSafeId(sessionId);
    return this.withLock(sessionId, () => this.readJournalUnlocked(sessionId));
  }

  async inspectSession(sessionId: string): Promise<StoredSessionSnapshot> {
    assertSafeId(sessionId);
    return this.withLock(sessionId, async () => {
      const records = await this.readJournalUnlocked(sessionId);
      return {
        archived: this.#archivedIds.has(sessionId),
        metadata: rebuildMetadata(sessionId, records),
        records,
      };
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
      if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) {
        continue;
      }
      if (archived) this.#archivedIds.add(entry.name);
      sessions.push(await this.inspectSession(entry.name));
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

  async loadMetadataUnlocked(sessionId: string): Promise<SessionMetadata> {
    await this.locateSession(sessionId);
    let persisted: SessionMetadata | undefined;
    try {
      persisted = JSON.parse(
        await readFile(this.metadataPath(sessionId), "utf8"),
      ) as SessionMetadata;
    } catch (error) {
      if (!isNotFound(error) && !(error instanceof SyntaxError)) {
        throw error;
      }
    }

    const records = await this.readJournalUnlocked(sessionId);
    const rebuilt = rebuildMetadata(sessionId, records, persisted);
    if (JSON.stringify(persisted) !== JSON.stringify(rebuilt)) {
      await writeJsonAtomically(this.metadataPath(sessionId), rebuilt);
    }
    return rebuilt;
  }

  async readJournalUnlocked(sessionId: string): Promise<JournalRecord[]> {
    await this.ensureFormat();
    await this.locateSession(sessionId);
    const text = await readFile(this.journalPath(sessionId), "utf8");
    return parseJournal(text);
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
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const text = await readFile(
          path.join(directory, entry.name, "events.jsonl"),
          "utf8",
        );
        parseJournal(text);
      }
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
