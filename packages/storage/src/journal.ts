import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";

import {
  isJsonObject,
  JOURNAL_SCHEMA_VERSION,
  type HistoricalJournalRecord,
  type InteractionInputRecord,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type ResponseEventRecord,
  type RunConfigurationSnapshot,
  type RunSession,
  type RunStatus,
  type SessionBinding,
  type SessionCreatedRecord,
  type SessionForkMetadata,
  type SessionMetadata,
  type SessionTitledRecord,
  type SessionTitleSource,
  type StoredSessionSnapshot,
  type TerminalStatus,
  type ToolResultRecord,
  type TurnAbortedRecord,
  type TurnFailedRecord,
  type TurnInputRecord,
  type TurnLineage,
  type TurnOutputRecord,
} from "@mas-chat/protocol";

import { InvalidSessionIdError, SessionStateError } from "./errors.js";
import { parseJournal } from "./parse-journal.js";

export { parseJournal } from "./parse-journal.js";
export type { HistoricalJournalRecord, StoredSessionSnapshot };

export interface StorageEventCheckpoint {
  diagnostic?: JsonObject;
  interactionIndex?: number;
  providerEventId?: string;
  reducedItems?: NativeItem[];
  rejected?: true;
  sequenceNumber?: number;
  status: RunStatus;
}

export interface TurnOutputCommit {
  interactionIndex?: number;
  items: NativeItem[];
  now?: Date;
  response?: JsonObject;
  responseId?: string;
  status: TerminalStatus;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeId(id: string): void {
  if (!SAFE_ID.test(id)) {
    throw new InvalidSessionIdError(id);
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return isJsonObject(error) && error.code === code;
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

function initialMetadata(
  sessionId: string,
  created: SessionCreatedRecord,
): SessionMetadata {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    binding: created.binding,
    lastEventIndex: -1,
    sessionId,
    status: "idle",
    lastSequenceNumber: -1,
    createdAt: created.at,
    updatedAt: created.at,
    ...(created.fork === undefined ? {} : { fork: created.fork }),
  };
}

function applyRecordToMetadata(
  metadata: SessionMetadata,
  record: JournalRecord,
): SessionMetadata {
  switch (record.kind) {
    case "session.created":
      return metadata;
    case "session.titled":
      return {
        ...metadata,
        title: record.title,
        titleSource: record.source,
      };
    case "turn.input": {
      const {
        responseId: _previousResponseId,
        interactionIndex: _previousInteraction,
        ...stable
      } = metadata;
      return {
        ...stable,
        activeTurnId: record.turnId,
        lastSequenceNumber: -1,
        lastEventIndex: -1,
        status: "queued",
        updatedAt: record.at,
      };
    }
    case "interaction.input": {
      const { responseId: _oldResponseId, ...stable } = metadata;
      return {
        ...stable,
        interactionIndex: record.interactionIndex,
        lastSequenceNumber: -1,
        lastEventIndex: record.eventIndex,
        status: "queued",
        updatedAt: record.at,
      };
    }
    case "tool.result":
      return {
        ...metadata,
        lastEventIndex: record.eventIndex,
        updatedAt: record.at,
      };
    case "response.event":
      return {
        ...metadata,
        activeTurnId: record.turnId,
        lastSequenceNumber:
          record.sequenceNumber === undefined
            ? metadata.lastSequenceNumber
            : Math.max(metadata.lastSequenceNumber, record.sequenceNumber),
        ...(record.responseId ? { responseId: record.responseId } : {}),
        status: record.status,
        lastEventIndex: record.eventIndex,
        updatedAt: record.at,
      };
    case "turn.output": {
      const { activeTurnId: _finishedTurnId, ...withoutActiveTurn } = metadata;
      return {
        ...withoutActiveTurn,
        ...(record.responseId ? { responseId: record.responseId } : {}),
        status: record.status,
        updatedAt: record.at,
      };
    }
    case "turn.aborted": {
      const {
        activeTurnId: _abortedTurnId,
        responseId: _responseId,
        ...stable
      } = metadata;
      return {
        ...stable,
        lastSequenceNumber: -1,
        status: "failed",
        updatedAt: record.at,
      };
    }
    case "turn.failed": {
      const { activeTurnId: _failedTurnId, ...withoutFailedTurn } = metadata;
      return {
        ...withoutFailedTurn,
        ...(record.responseId === undefined
          ? {}
          : { responseId: record.responseId }),
        status: "failed",
        updatedAt: record.at,
      };
    }
  }
}

function rebuildMetadata(
  sessionId: string,
  records: JournalRecord[],
): SessionMetadata {
  const created = records[0] as SessionCreatedRecord;
  let metadata = initialMetadata(sessionId, created);
  for (let index = 1; index < records.length; index += 1) {
    metadata = applyRecordToMetadata(metadata, records[index]!);
  }
  return {
    ...metadata,
    updatedAt:
      metadata.updatedAt.localeCompare(created.at) < 0
        ? created.at
        : metadata.updatedAt,
  };
}

export class SessionStore {
  readonly rootDirectory: string;
  readonly sessionsDirectory: string;
  readonly archivedDirectory: string;
  #formatReady: Promise<void> | undefined;
  readonly #locks = new Map<string, Promise<void>>();
  // The data-directory lease gives this store sole ownership. Disk data enters
  // once; subsequent writes extend the trusted snapshot after the journal fsync.
  readonly #sessions = new Map<string, RunSession>();
  readonly #archivedIds = new Set<string>();

  constructor(rootDirectory: string) {
    this.rootDirectory = path.resolve(rootDirectory);
    this.sessionsDirectory = path.join(this.rootDirectory, "sessions");
    this.archivedDirectory = path.join(this.rootDirectory, "archive");
  }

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

    const record: SessionCreatedRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "session.created",
      binding,
      sessionId,
      at,
    };
    const metadata = initialMetadata(sessionId, record);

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
      const current = await this.readMetadataUnlocked(sessionId);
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

  async setSessionTitle(
    sessionId: string,
    title: string,
    source: SessionTitleSource = "user",
    options: { now?: Date; onlyIfNotUserTitled?: boolean } = {},
  ): Promise<SessionMetadata> {
    const clean = title.replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 120) {
      throw new SessionStateError("Session title must be 1 to 120 characters");
    }
    return this.withLock(sessionId, async () => {
      const current = await this.readMetadataUnlocked(sessionId);
      if (options.onlyIfNotUserTitled && current.titleSource === "user") {
        return current;
      }
      if (current.title === clean && current.titleSource === source) {
        return current;
      }
      const record: SessionTitledRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.titled",
        sessionId,
        at: (options.now ?? new Date()).toISOString(),
        title: clean,
        source,
      };
      return this.appendRecord(sessionId, current, record);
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
      const current = await this.readMetadataUnlocked(sessionId);
      if (current.activeTurnId !== undefined) {
        throw new SessionStateError(
          `Session ${sessionId} already has active turn ${current.activeTurnId}`,
        );
      }
      const record: TurnInputRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.input",
        sessionId,
        turnId,
        at: now.toISOString(),
        items,
        configuration,
        ...(lineage === undefined ? {} : { lineage }),
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  async beginInteraction(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    outputOffset: number,
    items: NativeItem[],
    configuration: RunConfigurationSnapshot,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.readMetadataUnlocked(sessionId);
      if (
        current.activeTurnId !== turnId ||
        interactionIndex !== (current.interactionIndex ?? 0) + 1
      ) {
        throw new SessionStateError("Interaction continuation lost turn ownership");
      }
      const record: InteractionInputRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "interaction.input",
        sessionId,
        turnId,
        at: new Date().toISOString(),
        interactionIndex,
        outputOffset,
        items,
        configuration,
        eventIndex: current.lastEventIndex + 1,
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  async recordToolResult(
    sessionId: string,
    turnId: string,
    interactionIndex: number,
    callId: string,
    item: NativeItem,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const snapshot = await this.readSessionUnlocked(sessionId);
      const current = snapshot.metadata;
      if (
        current.activeTurnId !== turnId ||
        (current.interactionIndex ?? 0) !== interactionIndex
      ) {
        throw new SessionStateError("Tool result lost turn ownership");
      }
      if (
        snapshot.records.some(
          (record) =>
            record.kind === "tool.result" &&
            record.turnId === turnId &&
            record.interactionIndex === interactionIndex &&
            record.callId === callId,
        )
      ) {
        return current;
      }
      const record: ToolResultRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "tool.result",
        sessionId,
        turnId,
        interactionIndex,
        callId,
        item,
        at: new Date().toISOString(),
        eventIndex: current.lastEventIndex + 1,
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  async recordEvent(
    sessionId: string,
    turnId: string,
    responseId: string | undefined,
    event: JsonObject,
    checkpoint: StorageEventCheckpoint,
    now = new Date(),
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.readMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }
      if (
        checkpoint.interactionIndex !== undefined &&
        checkpoint.interactionIndex !== (current.interactionIndex ?? 0)
      ) {
        throw new SessionStateError("Provider event lost interaction ownership");
      }
      const record: ResponseEventRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "response.event",
        sessionId,
        turnId,
        ...(responseId === undefined ? {} : { responseId }),
        ...(checkpoint.sequenceNumber === undefined
          ? {}
          : { sequenceNumber: checkpoint.sequenceNumber }),
        event,
        eventIndex: current.lastEventIndex + 1,
        status: checkpoint.status,
        ...(checkpoint.diagnostic ? { diagnostic: checkpoint.diagnostic } : {}),
        ...(checkpoint.interactionIndex === undefined
          ? {}
          : { interactionIndex: checkpoint.interactionIndex }),
        ...(checkpoint.reducedItems
          ? { reducedItems: checkpoint.reducedItems }
          : {}),
        ...(checkpoint.rejected ? { rejected: true as const } : {}),
        ...(checkpoint.providerEventId === undefined
          ? {}
          : { providerEventId: checkpoint.providerEventId }),
        at: now.toISOString(),
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  async recordTurnOutput(
    sessionId: string,
    turnId: string,
    output: TurnOutputCommit,
  ): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.readMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) {
        throw new SessionStateError(
          `Turn ${turnId} is not active for session ${sessionId}`,
        );
      }
      if (
        output.interactionIndex !== undefined &&
        output.interactionIndex !== (current.interactionIndex ?? 0)
      ) {
        throw new SessionStateError("Output commit lost interaction ownership");
      }
      const record: TurnOutputRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.output",
        sessionId,
        turnId,
        ...(output.responseId === undefined
          ? {}
          : { responseId: output.responseId }),
        status: output.status,
        items: output.items,
        ...(output.response === undefined ? {} : { response: output.response }),
        at: (output.now ?? new Date()).toISOString(),
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  async stopTurn(sessionId: string, turnId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const current = await this.readMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) return current;
      const record: TurnOutputRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.output",
        sessionId,
        turnId,
        at: new Date().toISOString(),
        status: "cancelled",
        items: [],
        response: { localStop: true },
        ...(current.responseId ? { responseId: current.responseId } : {}),
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  async abortTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(sessionId, async () => {
      const current = await this.readMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) return undefined;
      if (current.responseId !== undefined) {
        throw new SessionStateError(
          `Cannot abort ${turnId} after response ${current.responseId} was created`,
        );
      }
      const record: TurnAbortedRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.aborted",
        sessionId,
        turnId,
        error,
        at: now.toISOString(),
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  async failTurnIfActive(
    sessionId: string,
    turnId: string,
    error: JsonObject,
    now = new Date(),
  ): Promise<SessionMetadata | undefined> {
    return this.withLock(sessionId, async () => {
      const current = await this.readMetadataUnlocked(sessionId);
      if (current.activeTurnId !== turnId) return undefined;
      const record: TurnFailedRecord = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.failed",
        sessionId,
        turnId,
        error,
        at: now.toISOString(),
        ...(current.responseId === undefined
          ? {}
          : { responseId: current.responseId }),
      };
      return this.appendRecord(sessionId, current, record);
    });
  }

  /** Pure metadata read from the trusted in-memory/journal snapshot; never writes disk. */
  async getMetadata(sessionId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, () => this.readMetadataUnlocked(sessionId));
  }

  /** Explicitly repairs metadata.json from the durable journal when out of sync. */
  async repairMetadata(sessionId: string): Promise<SessionMetadata> {
    return this.withLock(sessionId, async () => {
      const metadata = await this.readMetadataUnlocked(sessionId);
      // metadata.json is a disposable view, never another source of session data.
      let persisted: string | undefined;
      try {
        persisted = await readFile(this.metadataPath(sessionId), "utf8");
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }
      if (persisted !== `${JSON.stringify(metadata, null, 2)}\n`) {
        await writeJsonAtomically(this.metadataPath(sessionId), metadata);
      }
      return metadata;
    });
  }

  async readJournal(sessionId: string): Promise<JournalRecord[]> {
    return this.withLock(sessionId, async () =>
      (await this.readSessionUnlocked(sessionId)).records,
    );
  }

  async inspectSession(sessionId: string): Promise<StoredSessionSnapshot> {
    return this.withLock(sessionId, async () => {
      const session = await this.readSessionUnlocked(sessionId);
      return { ...session, archived: this.#archivedIds.has(sessionId) };
    });
  }

  async listSessions(): Promise<SessionMetadata[]> {
    return (await this.listSessionSnapshots()).map(
      (snapshot) => snapshot.metadata,
    );
  }

  async listSessionSnapshots(): Promise<StoredSessionSnapshot[]> {
    await this.ensureFormat();
    const readDir = async (directory: string, archived: boolean) => {
      try {
        return (await readdir(directory, { withFileTypes: true })).map(
          (entry) => ({ entry, archived }),
        );
      } catch (error) {
        if (isErrorCode(error, "ENOENT")) return [];
        throw error;
      }
    };
    const entries = [
      ...(await readDir(this.sessionsDirectory, false)),
      ...(await readDir(this.archivedDirectory, true)),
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

  private async readMetadataUnlocked(sessionId: string): Promise<SessionMetadata> {
    return (await this.readSessionUnlocked(sessionId)).metadata;
  }

  private async readSessionUnlocked(sessionId: string): Promise<RunSession> {
    const cached = this.#sessions.get(sessionId);
    if (cached) return cached;
    assertSafeId(sessionId);
    await this.ensureFormat();
    const text = await this.readJournalFile(sessionId);
    const records = parseJournal(text, sessionId);
    const session = { metadata: rebuildMetadata(sessionId, records), records };
    this.#sessions.set(sessionId, session);
    return session;
  }

  private async readJournalFile(sessionId: string): Promise<string> {
    if (this.#archivedIds.has(sessionId)) {
      return readFile(this.journalPath(sessionId), "utf8");
    }
    try {
      return await readFile(
        path.join(this.sessionsDirectory, sessionId, "events.jsonl"),
        "utf8",
      );
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
    const text = await readFile(
      path.join(this.archivedDirectory, sessionId, "events.jsonl"),
      "utf8",
    );
    this.#archivedIds.add(sessionId);
    return text;
  }

  private async appendRecord(
    sessionId: string,
    current: SessionMetadata,
    record: JournalRecord,
  ): Promise<SessionMetadata> {
    const metadata = applyRecordToMetadata(current, record);
    await appendAndSync(this.journalPath(sessionId), record);
    const { records } = this.#sessions.get(sessionId)!;
    // New arrays preserve earlier request snapshots while the journal advances.
    this.#sessions.set(sessionId, { metadata, records: [...records, record] });
    await writeJsonAtomically(this.metadataPath(sessionId), metadata);
    return metadata;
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
      if (format.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
        throw new SessionStateError(
          "Unsupported data format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        );
      }
      return;
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
    for (const directory of [this.sessionsDirectory, this.archivedDirectory]) {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isErrorCode(error, "ENOENT")) continue;
        throw error;
      }
      if (entries.some((entry) => entry.isDirectory())) {
        throw new SessionStateError(
          "Unmarked data directory; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        );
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
      if (!isErrorCode(error, "EEXIST")) throw error;
      const format = JSON.parse(await readFile(marker, "utf8")) as {
        schemaVersion?: number;
      };
      if (format.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
        throw new SessionStateError("Unsupported data format");
      }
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
