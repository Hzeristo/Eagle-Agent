import {
  extractPlainTurnText,
  JOURNAL_SCHEMA_VERSION,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
  type SessionCreatedRecord,
  type SessionMetadata,
  type SessionSummary,
} from "@mas-chat/protocol";

export interface SessionIndexEntry {
  archived: boolean;
  hasInflight: boolean;
  journalMtimeMs: number;
  journalSize: number;
  metadata: SessionMetadata;
  preview?: string;
}

export interface IndexedTurnText {
  assistantText: string;
  sessionId: string;
  turnId: string;
  userText: string;
}

export function toSessionSummary(entry: SessionIndexEntry): SessionSummary {
  const { metadata } = entry;
  return {
    sessionId: metadata.sessionId,
    archived: entry.archived,
    binding: metadata.binding,
    status: metadata.status,
    ...(metadata.activeTurnId === undefined
      ? {}
      : { activeTurnId: metadata.activeTurnId }),
    ...(metadata.responseId === undefined
      ? {}
      : { responseId: metadata.responseId }),
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
    ...(metadata.title === undefined ? {} : { title: metadata.title }),
    ...(metadata.titleSource === undefined
      ? {}
      : { titleSource: metadata.titleSource }),
    ...(entry.preview === undefined ? {} : { preview: entry.preview }),
    ...(metadata.fork === undefined ? {} : { fork: metadata.fork }),
  };
}

export function initialMetadata(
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

export function overlayInflightMetadata(
  base: SessionMetadata,
  inflight: InflightTurnSnapshot,
): SessionMetadata {
  const {
    responseId: _oldResponseId,
    providerEventId: _oldEventId,
    activeTurnId: _oldTurnId,
    interactionIndex: _oldInteraction,
    ...stable
  } = base;
  return {
    ...stable,
    activeTurnId: inflight.turnId,
    interactionIndex: inflight.interactionIndex,
    lastEventIndex: inflight.eventIndex,
    lastSequenceNumber: inflight.lastSequenceNumber,
    ...(inflight.providerEventId === undefined
      ? {}
      : { providerEventId: inflight.providerEventId }),
    ...(inflight.responseId === undefined
      ? {}
      : { responseId: inflight.responseId }),
    status: inflight.status,
    updatedAt:
      inflight.updatedAt.localeCompare(base.updatedAt) < 0
        ? base.updatedAt
        : inflight.updatedAt,
  };
}

export function rebuildSealedMetadata(
  sessionId: string,
  records: readonly JournalRecord[],
): SessionMetadata {
  const created = records[0] as SessionCreatedRecord;
  let metadata = initialMetadata(sessionId, created);

  for (let index = 1; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.kind === "session.titled") {
      metadata = {
        ...metadata,
        title: record.title,
        titleSource: record.source,
      };
    } else if (record.kind === "turn.committed") {
      const { responseId: _prevResponseId, ...withoutPrev } = metadata;
      metadata = {
        ...withoutPrev,
        ...(record.responseId === undefined
          ? {}
          : { responseId: record.responseId }),
        lastSequenceNumber: record.lastSequenceNumber ?? -1,
        lastEventIndex: record.lastEventIndex ?? -1,
        status: record.status,
        updatedAt:
          record.at.localeCompare(metadata.updatedAt) < 0
            ? metadata.updatedAt
            : record.at,
      };
    }
  }

  return metadata;
}

export function extractIndexedTurns(
  sessionId: string,
  records: readonly JournalRecord[],
  provider: BackendProvider,
): IndexedTurnText[] {
  const result: IndexedTurnText[] = [];
  for (const record of records) {
    if (record.kind !== "turn.committed") continue;
    const { userText, assistantText } = extractPlainTurnText(record, provider);
    if (userText || assistantText) {
      result.push({
        sessionId,
        turnId: record.turnId,
        userText,
        assistantText,
      });
    }
  }
  return result;
}
