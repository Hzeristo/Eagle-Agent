import {
  isJsonObject,
  JOURNAL_SCHEMA_VERSION,
  type BackendProvider,
  type JournalRecord,
} from "@mas-chat/protocol";
import { JournalCorruptionError, SessionStateError } from "./errors.js";

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "incomplete",
  "cancelled",
]);
const RUN_STATUSES = new Set([
  "idle",
  "queued",
  "in_progress",
  ...TERMINAL_STATUSES,
]);

function isCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isObjectArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isJsonObject);
}

/** The only validation boundary for persisted session data. Native payloads stay opaque. */
export function parseJournal(
  text: string,
  expectedSessionId?: string,
): JournalRecord[] {
  const hasCompleteLastLine = text.length === 0 || text.endsWith("\n");
  const lines = text.split("\n");
  const records: JournalRecord[] = [];
  const turnIds = new Set<string>();
  const interactionIndices = new Map<string, number>();
  const resultIds = new Set<string>();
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
      );
    }
    if (typeof value.sessionId !== "string" || typeof value.at !== "string") {
      throw new SessionStateError("Invalid persisted record header");
    }
    sessionId ??= value.sessionId;
    if (value.sessionId !== sessionId) {
      throw new SessionStateError(
        `Journal for ${sessionId} contains record for ${value.sessionId}`,
      );
    }

    if (value.kind === "session.created") {
      if (records.length !== 0) {
        throw new SessionStateError("Duplicate session creation record");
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
        throw new SessionStateError("Invalid persisted session binding");
      }
      provider = binding.provider;
      records.push(value as unknown as JournalRecord);
      continue;
    }

    if (records.length === 0) {
      throw new SessionStateError(`Session ${sessionId} has no creation record`);
    }
    if (value.kind === "session.titled") {
      if (
        typeof value.title !== "string" ||
        !value.title.trim() ||
        value.title.length > 200 ||
        (value.source !== "auto" && value.source !== "user")
      ) {
        throw new SessionStateError("Invalid persisted session title");
      }
      records.push(value as unknown as JournalRecord);
      continue;
    }
    if (typeof value.turnId !== "string") {
      throw new SessionStateError("Invalid persisted turn ID");
    }

    switch (value.kind) {
      case "turn.input": {
        if (turnIds.has(value.turnId)) {
          throw new SessionStateError(`Turn ${value.turnId} has duplicate input`);
        }
        if (
          value.lineage !== undefined &&
          (!isJsonObject(value.lineage) ||
            (value.lineage.parentTurnId !== null &&
              (typeof value.lineage.parentTurnId !== "string" ||
                !turnIds.has(value.lineage.parentTurnId))))
        ) {
          throw new SessionStateError(
            `Turn ${value.turnId} references an unknown parent`,
          );
        }
        const config = value.configuration;
        if (
          !isJsonObject(config) ||
          typeof config.background !== "boolean" ||
          typeof config.model !== "string" ||
          !(
            config.store === false ||
            (provider === "gemini" &&
              config.background === true &&
              config.store === true)
          ) ||
          config.stream !== true
        ) {
          throw new SessionStateError("Invalid persisted request configuration");
        }
        if (!isObjectArray(value.items)) {
          throw new SessionStateError("Invalid persisted native items");
        }
        turnIds.add(value.turnId);
        interactionIndices.set(value.turnId, 0);
        break;
      }

      case "interaction.input": {
        if (!turnIds.has(value.turnId)) {
          throw new SessionStateError(
            `Record references unknown turn ${value.turnId}`,
          );
        }
        const config = value.configuration;
        const validProviderConfig =
          isJsonObject(config) &&
          config.stream === true &&
          typeof config.model === "string" &&
          (provider === "openai"
            ? config.store === false && typeof config.background === "boolean"
            : provider === "gemini" &&
              config.background === true &&
              config.store === true);
        if (
          !validProviderConfig ||
          !isCursor(value.interactionIndex) ||
          value.interactionIndex !== interactionIndices.get(value.turnId)! + 1 ||
          !isCursor(value.outputOffset) ||
          !isCursor(value.eventIndex) ||
          !isObjectArray(value.items)
        ) {
          throw new SessionStateError("Invalid persisted interaction continuation");
        }
        interactionIndices.set(value.turnId, value.interactionIndex);
        break;
      }

      case "tool.result": {
        if (!turnIds.has(value.turnId)) {
          throw new SessionStateError(
            `Record references unknown turn ${value.turnId}`,
          );
        }
        const key = `${value.turnId}:${value.interactionIndex}:${value.callId}`;
        if (
          (provider !== "gemini" && provider !== "openai") ||
          value.interactionIndex !== interactionIndices.get(value.turnId) ||
          typeof value.callId !== "string" ||
          !value.callId ||
          !isJsonObject(value.item) ||
          !isCursor(value.eventIndex) ||
          resultIds.has(key)
        ) {
          throw new SessionStateError("Invalid persisted tool result");
        }
        resultIds.add(key);
        break;
      }

      case "response.event": {
        if (!turnIds.has(value.turnId)) {
          throw new SessionStateError(
            `Record references unknown turn ${value.turnId}`,
          );
        }
        if (
          !isJsonObject(value.event) ||
          !isCursor(value.eventIndex) ||
          (value.sequenceNumber !== undefined &&
            !isCursor(value.sequenceNumber)) ||
          (value.diagnostic !== undefined && !isJsonObject(value.diagnostic)) ||
          (value.interactionIndex !== undefined &&
            value.interactionIndex !== interactionIndices.get(value.turnId)) ||
          (value.reducedItems !== undefined &&
            !isObjectArray(value.reducedItems)) ||
          !RUN_STATUSES.has(String(value.status))
        ) {
          throw new SessionStateError("Invalid persisted event checkpoint");
        }
        break;
      }

      case "turn.output": {
        if (!turnIds.has(value.turnId)) {
          throw new SessionStateError(
            `Record references unknown turn ${value.turnId}`,
          );
        }
        if (!isObjectArray(value.items)) {
          throw new SessionStateError("Invalid persisted native items");
        }
        if (!TERMINAL_STATUSES.has(String(value.status))) {
          throw new SessionStateError("Invalid persisted terminal status");
        }
        break;
      }

      case "turn.aborted":
      case "turn.failed": {
        if (!turnIds.has(value.turnId)) {
          throw new SessionStateError(
            `Record references unknown turn ${value.turnId}`,
          );
        }
        if (!isJsonObject(value.error)) {
          throw new SessionStateError("Invalid persisted turn failure");
        }
        break;
      }

      default:
        throw new SessionStateError(
          `Unknown journal record kind ${String(value.kind)}`,
        );
    }

    records.push(value as unknown as JournalRecord);
  }

  if (records.length === 0) {
    throw new SessionStateError(
      `Session ${sessionId ?? "journal"} has no creation record`,
    );
  }
  return records;
}
