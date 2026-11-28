import {
  isJsonObject,
  isValidTokenUsage,
  isValidTurnUsage,
  JOURNAL_SCHEMA_VERSION,
  type BackendProvider,
  type InflightToolResult,
  type InflightTurnSnapshot,
  type JournalRecord,
} from "@mas-chat/protocol";
import { JournalCorruptionError, SessionStateError } from "./errors.js";

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "incomplete",
  "cancelled",
]);
const INFLIGHT_STATUSES = new Set([
  "queued",
  "in_progress",
  ...TERMINAL_STATUSES,
]);

function isCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSignedCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= -1;
}

function isObjectArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isJsonObject);
}

function isValidLineage(
  value: unknown,
  turnIds: ReadonlySet<string>,
): boolean {
  if (!isJsonObject(value)) return false;
  if (
    value.parentTurnId !== null &&
    (typeof value.parentTurnId !== "string" || !turnIds.has(value.parentTurnId))
  ) {
    return false;
  }
  if (value.fork !== undefined) {
    if (
      !isJsonObject(value.fork) ||
      typeof value.fork.sourceTurnId !== "string" ||
      !value.fork.sourceTurnId ||
      (value.fork.kind !== "edit" &&
        value.fork.kind !== "retry" &&
        value.fork.kind !== "coalesce" &&
        value.fork.kind !== "transport_fallback")
    ) {
      return false;
    }
  }
  return true;
}

export function isValidRunConfig(
  value: unknown,
  provider: BackendProvider,
  turnIds: ReadonlySet<string>,
): boolean {
  if (!isJsonObject(value)) return false;
  if (
    value.foldedThroughTurnId !== undefined &&
    value.foldedThroughTurnId !== null &&
    (typeof value.foldedThroughTurnId !== "string" ||
      !turnIds.has(value.foldedThroughTurnId))
  ) {
    return false;
  }
  return (
    typeof value.background === "boolean" &&
    typeof value.model === "string" &&
    value.stream === true &&
    (value.store === false ||
      (provider === "gemini" &&
        value.background === true &&
        value.store === true))
  );
}

/** Sole validation boundary for persisted turns.jsonl data. Native payloads stay opaque. */
export function parseJournal(
  text: string,
  expectedSessionId?: string,
): JournalRecord[] {
  const hasCompleteLastLine = text.length === 0 || text.endsWith("\n");
  const lines = text.split("\n");
  const records: JournalRecord[] = [];
  const turnIds = new Set<string>();
  let sessionId = expectedSessionId;
  let provider: BackendProvider | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "") continue;

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      if (index === lines.length - 1 && !hasCompleteLastLine) break;
      throw new JournalCorruptionError(index + 1, error);
    }

    if (!isJsonObject(value) || value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
      throw new SessionStateError(
        "Unsupported journal format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        "migration_required",
      );
    }
    if (typeof value.sessionId !== "string" || typeof value.at !== "string") {
      throw new SessionStateError(
        "Invalid persisted record header",
        "corrupt_state",
      );
    }
    sessionId ??= value.sessionId;
    if (value.sessionId !== sessionId) {
      throw new SessionStateError(
        `Journal for ${sessionId} contains record for ${value.sessionId}`,
        "corrupt_state",
      );
    }

    if (value.kind === "session.created") {
      if (records.length !== 0) {
        throw new SessionStateError(
          "Duplicate session creation record",
          "corrupt_state",
        );
      }
      const binding = value.binding;
      if (
        !isJsonObject(binding) ||
        typeof binding.model !== "string" ||
        !binding.model.trim() ||
        !(
          (binding.provider === "openai" && binding.api === "responses") ||
          (binding.provider === "gemini" && binding.api === "interactions")
        )
      ) {
        throw new SessionStateError(
          "Invalid persisted session binding",
          "corrupt_state",
        );
      }
      provider = binding.provider;
      records.push(value as unknown as JournalRecord);
      continue;
    }

    if (records.length === 0 || provider === undefined) {
      throw new SessionStateError(
        `Session ${sessionId} has no creation record`,
        "corrupt_state",
      );
    }

    if (value.kind === "session.titled") {
      if (
        typeof value.title !== "string" ||
        !value.title.trim() ||
        value.title.length > 200 ||
        (value.source !== "auto" && value.source !== "user") ||
        (value.usage !== undefined && !isValidTokenUsage(value.usage))
      ) {
        throw new SessionStateError(
          "Invalid persisted session title",
          "corrupt_state",
        );
      }
      records.push(value as unknown as JournalRecord);
      continue;
    }

    if (value.kind === "turn.committed") {
      if (typeof value.turnId !== "string" || !value.turnId) {
        throw new SessionStateError(
          "Invalid persisted turn ID",
          "corrupt_state",
        );
      }
      if (turnIds.has(value.turnId)) {
        throw new SessionStateError(
          `Turn ${value.turnId} has duplicate commit`,
          "corrupt_state",
        );
      }
      if (!isValidLineage(value.lineage, turnIds)) {
        throw new SessionStateError(
          `Turn ${value.turnId} references an unknown parent`,
          "corrupt_state",
        );
      }
      if (!isValidRunConfig(value.configuration, provider, turnIds)) {
        throw new SessionStateError(
          "Invalid persisted request configuration",
          "corrupt_state",
        );
      }
      if (
        typeof value.startedAt !== "string" ||
        !isObjectArray(value.inputItems) ||
        !isObjectArray(value.outputItems) ||
        !TERMINAL_STATUSES.has(String(value.status)) ||
        (value.responseId !== undefined &&
          typeof value.responseId !== "string") ||
        (value.response !== undefined && !isJsonObject(value.response)) ||
        (value.usage !== undefined && !isValidTurnUsage(value.usage)) ||
        (value.error !== undefined && !isJsonObject(value.error)) ||
        (value.aborted !== undefined && value.aborted !== true)
      ) {
        throw new SessionStateError(
          "Invalid persisted committed turn",
          "corrupt_state",
        );
      }
      turnIds.add(value.turnId);
      records.push(value as unknown as JournalRecord);
      continue;
    }

    if (value.kind === "turn.digest") {
      if (
        typeof value.turnId !== "string" ||
        !turnIds.has(value.turnId) ||
        typeof value.digest !== "string" ||
        !value.digest.trim() ||
        value.digest.length > 4000 ||
        (value.usage !== undefined && !isValidTokenUsage(value.usage))
      ) {
        throw new SessionStateError(
          "Invalid persisted turn digest",
          "corrupt_state",
        );
      }
      records.push(value as unknown as JournalRecord);
      continue;
    }

    throw new SessionStateError(
      `Unknown journal record kind ${String(value.kind)}`,
      "corrupt_state",
    );
  }

  if (records.length === 0) {
    throw new SessionStateError(
      `Session ${sessionId ?? "journal"} has no creation record`,
      "corrupt_state",
    );
  }
  return records;
}

function isToolResultEntry(value: unknown): value is InflightToolResult {
  return (
    isJsonObject(value) &&
    typeof value.callId === "string" &&
    value.callId.length > 0 &&
    isJsonObject(value.item)
  );
}

/** Validates an ephemeral inflight.json recovery checkpoint. */
export function parseInflight(
  text: string,
  expectedSessionId: string,
  provider: BackendProvider,
  committedTurnIds: ReadonlySet<string>,
): InflightTurnSnapshot | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new JournalCorruptionError(1, error);
  }

  if (!isJsonObject(value) || value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new SessionStateError(
      "Unsupported inflight format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
      "migration_required",
    );
  }
  if (value.sessionId !== expectedSessionId) {
    throw new SessionStateError(
      `Inflight checkpoint for ${expectedSessionId} contains ${String(value.sessionId)}`,
      "corrupt_state",
    );
  }
  if (typeof value.turnId !== "string" || !value.turnId) {
    throw new SessionStateError(
      "Invalid persisted inflight turn ID",
      "corrupt_state",
    );
  }
  if (committedTurnIds.has(value.turnId)) {
    return undefined;
  }

  if (!isValidLineage(value.lineage, committedTurnIds)) {
    throw new SessionStateError(
      `Inflight turn ${value.turnId} references an unknown parent`,
      "corrupt_state",
    );
  }
  if (!isValidRunConfig(value.configuration, provider, committedTurnIds)) {
    throw new SessionStateError(
      "Invalid persisted request configuration",
      "corrupt_state",
    );
  }
  if (
    typeof value.startedAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    !INFLIGHT_STATUSES.has(String(value.status)) ||
    !isCursor(value.interactionIndex) ||
    !isSignedCursor(value.eventIndex) ||
    !isSignedCursor(value.lastSequenceNumber) ||
    !isObjectArray(value.inputItems) ||
    !isObjectArray(value.prefix) ||
    !isObjectArray(value.reducedItems) ||
    !Array.isArray(value.toolResults) ||
    !value.toolResults.every(isToolResultEntry) ||
    (value.responseId !== undefined && typeof value.responseId !== "string") ||
    (value.providerEventId !== undefined &&
      typeof value.providerEventId !== "string") ||
    (value.providerState !== undefined && !isJsonObject(value.providerState)) ||
    (value.diagnostic !== undefined && !isJsonObject(value.diagnostic)) ||
    (value.interactionUsages !== undefined &&
      (!Array.isArray(value.interactionUsages) ||
        !value.interactionUsages.every(
          (slot) => slot === null || isValidTokenUsage(slot),
        )))
  ) {
    throw new SessionStateError(
      "Invalid persisted inflight turn state",
      "corrupt_state",
    );
  }

  return value as unknown as InflightTurnSnapshot;
}
