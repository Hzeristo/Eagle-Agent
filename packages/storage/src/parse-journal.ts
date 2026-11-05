import { JOURNAL_SCHEMA_VERSION, type JournalRecord } from "@mas-chat/protocol";
import { JournalCorruptionError, SessionStateError } from "./errors.js";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCursor(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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
  let provider: "openai" | "gemini";
  const terminalStatuses = ["completed", "failed", "incomplete", "cancelled"];
  const statuses = ["idle", "queued", "in_progress", ...terminalStatuses];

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
    if (!isObject(value) || value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
      throw new SessionStateError(
        "Unsupported journal format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
      );
    }
    if (typeof value.sessionId !== "string" || typeof value.at !== "string")
      throw new SessionStateError("Invalid persisted record header");
    sessionId ??= value.sessionId;
    if (value.sessionId !== sessionId)
      throw new SessionStateError(
        `Journal for ${sessionId} contains record for ${value.sessionId}`,
      );
    if (records.length === 0 && value.kind !== "session.created")
      throw new SessionStateError(`Session ${sessionId} has no creation record`);

    if (value.kind === "session.created") {
      if (records.length !== 0)
        throw new SessionStateError("Duplicate session creation record");
      const binding = value.binding;
      if (
        !isObject(binding) ||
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
    } else {
      if (typeof value.turnId !== "string")
        throw new SessionStateError("Invalid persisted turn ID");
      if (value.kind === "turn.input") {
        if (turnIds.has(value.turnId))
          throw new SessionStateError(`Turn ${value.turnId} has duplicate input`);
        if (
          value.lineage !== undefined &&
          (!isObject(value.lineage) ||
            (value.lineage.parentTurnId !== null &&
              (typeof value.lineage.parentTurnId !== "string" ||
                !turnIds.has(value.lineage.parentTurnId))))
        ) {
          throw new SessionStateError(
            `Turn ${value.turnId} references an unknown parent`,
          );
        }
        const configuration = value.configuration;
        if (
          !isObject(configuration) ||
          typeof configuration.background !== "boolean" ||
          typeof configuration.model !== "string" ||
          !(
            configuration.store === false ||
            (provider! === "gemini" && configuration.background === true && configuration.store === true)
          ) ||
          configuration.stream !== true
        ) {
          throw new SessionStateError("Invalid persisted request configuration");
        }
        turnIds.add(value.turnId);
        interactionIndices.set(value.turnId, 0);
      } else if (!turnIds.has(value.turnId)) {
        throw new SessionStateError(`Record references unknown turn ${value.turnId}`);
      }
      switch (value.kind) {
        case "interaction.input": {
          const config = value.configuration;
          if (provider! !== "gemini" || !isCursor(value.interactionIndex) ||
            value.interactionIndex !== interactionIndices.get(value.turnId as string)! + 1 ||
            !isCursor(value.outputOffset) || !isCursor(value.eventIndex) ||
            !Array.isArray(value.items) || !value.items.every(isObject) ||
            !isObject(config) || config.background !== true || config.store !== true ||
            config.stream !== true || typeof config.model !== "string")
            throw new SessionStateError("Invalid persisted interaction continuation");
          interactionIndices.set(value.turnId as string, value.interactionIndex);
          break;
        }
        case "tool.result": {
          const key = `${value.turnId}:${value.interactionIndex}:${value.callId}`;
          if (provider! !== "gemini" || value.interactionIndex !== interactionIndices.get(value.turnId as string) ||
            typeof value.callId !== "string" || !value.callId || !isObject(value.item) ||
            !isCursor(value.eventIndex) || resultIds.has(key))
            throw new SessionStateError("Invalid persisted tool result");
          resultIds.add(key);
          break;
        }
        case "turn.input":
        case "turn.output":
          if (!Array.isArray(value.items) || !value.items.every(isObject))
            throw new SessionStateError("Invalid persisted native items");
          if (value.kind === "turn.output" && !terminalStatuses.includes(String(value.status)))
            throw new SessionStateError("Invalid persisted terminal status");
          break;
        case "response.event":
          if (
            !isObject(value.event) ||
            !isCursor(value.eventIndex) ||
            !isCursor(value.sequenceNumber) ||
            (value.diagnostic !== undefined && !isObject(value.diagnostic)) ||
            (value.interactionIndex !== undefined && value.interactionIndex !== interactionIndices.get(value.turnId as string)) ||
            (value.reducedItems !== undefined && (!Array.isArray(value.reducedItems) || !value.reducedItems.every(isObject))) ||
            !statuses.includes(String(value.status))
          ) {
            throw new SessionStateError("Invalid persisted event checkpoint");
          }
          break;
        case "turn.aborted":
        case "turn.failed":
          if (!isObject(value.error))
            throw new SessionStateError("Invalid persisted turn failure");
          break;
        default:
          throw new SessionStateError(`Unknown journal record kind ${String(value.kind)}`);
      }
    }
    records.push(value as unknown as JournalRecord);
  }
  if (records.length === 0)
    throw new SessionStateError(`Session ${sessionId ?? "journal"} has no creation record`);
  return records;
}
