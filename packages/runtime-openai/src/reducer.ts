import {
  isJsonObject,
  isTerminalStatus,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type TerminalStatus,
} from "@mas-chat/protocol";

import {
  ResponseIdentityError,
  ResponseSequenceError,
  ResponseStreamError,
} from "./errors.js";
import {
  applyOutputItemLifecycleEvent,
  applyStreamingDeltaOrToolEvent,
} from "./item-reducers.js";
import {
  cloneProjection,
  countVisibleMessageChars,
  createResponseProjection,
  numberValue,
  parseToolArguments,
  partialItemsFromProjection,
  restoreOpenAIState,
  serializeOpenAIState,
  stringValue,
  type AssistantMessageProjection,
  type EventEnvelopeBase,
  type ExtractedFunctionCall,
  type ReasoningProjection,
  type ReduceResult,
  type ResponseProjection,
  type TerminalResponse,
  type ToolProjection,
} from "./projection.js";

export {
  countVisibleMessageChars,
  createResponseProjection,
  parseToolArguments,
  partialItemsFromProjection,
  restoreOpenAIState,
  serializeOpenAIState,
  type AssistantMessageProjection,
  type ExtractedFunctionCall,
  type ReasoningProjection,
  type ReduceResult,
  type ResponseProjection,
  type TerminalResponse,
  type ToolProjection,
};

export function extractFunctionCalls(
  items: readonly NativeItem[],
): ExtractedFunctionCall[] {
  const calls: ExtractedFunctionCall[] = [];
  const seenCallIds = new Set<string>();
  for (const item of items) {
    if (item.type !== "function_call") continue;
    const callId = stringValue(item.call_id) ?? stringValue(item.id);
    const name = stringValue(item.name);
    if (!callId || !name) {
      throw new Error(
        "OpenAI terminal function_call item must include non-empty call_id and name",
      );
    }
    if (seenCallIds.has(callId)) {
      throw new Error(`Duplicate OpenAI function_call ID: ${callId}`);
    }
    seenCallIds.add(callId);
    calls.push({
      callId,
      itemId: stringValue(item.id) ?? callId,
      name,
      rawArguments: item.arguments,
    });
  }
  return calls;
}

function terminalResponse(
  status: TerminalStatus,
  response?: JsonObject,
): TerminalResponse {
  const output = response?.output ?? [];
  if (!Array.isArray(output) || output.some((item) => !isJsonObject(item))) {
    throw new Error("Response terminal output must contain native objects");
  }
  const items = output as NativeItem[];
  if (status === "completed") {
    extractFunctionCalls(items);
  }
  return {
    status,
    items,
    ...(response === undefined ? {} : { response }),
  };
}

/** Cancellation is a separate external response, accepted here just like SSE. */
export function acceptCancellation(
  response: JsonObject,
  responseId: string,
): TerminalResponse {
  if (typeof response.id === "string" && response.id !== responseId) {
    throw new ResponseIdentityError(responseId, response.id);
  }
  const status = response.status;
  if (!isTerminalStatus(status)) {
    throw new Error(
      `Cancel did not return a terminal response: ${String(status)}`,
    );
  }
  return terminalResponse(status, response);
}

function streamError(event: JsonObject): ResponseStreamError {
  return new ResponseStreamError(
    typeof event.message === "string" ? event.message : undefined,
  );
}

function responseIdFromEvent(event: JsonObject): string | undefined {
  const direct = stringValue(event.response_id);
  if (direct !== undefined) return direct;
  const response = isJsonObject(event.response) ? event.response : undefined;
  return stringValue(response?.id);
}

function statusFromTerminalType(type: string): TerminalStatus | undefined {
  switch (type) {
    case "response.completed":
      return "completed";
    case "response.failed":
      return "failed";
    case "response.incomplete":
      return "incomplete";
    case "response.cancelled":
      return "cancelled";
    default:
      return undefined;
  }
}

function canHandleWithoutCursor(type: string): boolean {
  return (
    type === "response.created" ||
    type === "response.queued" ||
    type === "response.in_progress" ||
    statusFromTerminalType(type) !== undefined
  );
}

export function reduceResponseEvent(
  state: ResponseProjection,
  event: JsonObject,
): ReduceResult {
  const type = stringValue(event.type) ?? "unknown";
  if (type !== "unknown" && type !== "error" && !type.startsWith("response.")) {
    return { state, normalized: [], duplicate: false, ignored: true };
  }
  if (type === "error" && event.sequence_number === undefined) {
    throw streamError(event);
  }
  const sequenceNumber = numberValue(event.sequence_number);
  const unsequenced =
    sequenceNumber === undefined && canHandleWithoutCursor(type);
  if (
    (sequenceNumber === undefined && !unsequenced) ||
    (sequenceNumber !== undefined && sequenceNumber < 0)
  ) {
    throw new ResponseSequenceError(
      state.lastSequenceNumber + 1,
      sequenceNumber,
      {
        eventType: type,
        eventKeys: Object.keys(event).sort(),
      },
    );
  }
  if (
    sequenceNumber !== undefined &&
    sequenceNumber <= state.lastSequenceNumber
  ) {
    return { state, normalized: [], duplicate: true };
  }

  const incomingResponseId = responseIdFromEvent(event);
  if (
    state.responseId !== undefined &&
    incomingResponseId !== undefined &&
    incomingResponseId !== state.responseId
  ) {
    throw new ResponseIdentityError(state.responseId, incomingResponseId);
  }

  const responseId = incomingResponseId ?? state.responseId;
  if (responseId === undefined) {
    throw new Error(
      "Response stream emitted an event before response ID was known",
    );
  }
  const terminalStatus = statusFromTerminalType(type);
  const terminal =
    terminalStatus === undefined
      ? undefined
      : terminalResponse(
          terminalStatus,
          isJsonObject(event.response) ? event.response : undefined,
        );
  return applyResponseEvent(
    state,
    event,
    type,
    sequenceNumber,
    responseId,
    terminal,
  );
}

function applyResponseEvent(
  state: ResponseProjection,
  event: JsonObject,
  type: string,
  sequenceNumber: number | undefined,
  responseId: string | undefined,
  terminal: TerminalResponse | undefined,
): ReduceResult {
  const unsequenced = sequenceNumber === undefined;
  const next = cloneProjection(state);
  if (sequenceNumber !== undefined) next.lastSequenceNumber = sequenceNumber;
  if (responseId !== undefined) next.responseId = responseId;
  const base: EventEnvelopeBase = {
    sourceType: type,
    ...(sequenceNumber === undefined ? {} : { sequenceNumber }),
    ...(next.responseId === undefined ? {} : { responseId: next.responseId }),
  };
  const normalized: NormalizedEvent[] = [];

  if (type === "response.created" || type === "response.queued") {
    next.status = "queued";
    normalized.push({ ...base, kind: "lifecycle", status: "queued" });
  } else if (type === "response.in_progress") {
    next.status = "in_progress";
    normalized.push({ ...base, kind: "lifecycle", status: "in_progress" });
  } else if (
    type === "response.output_item.added" ||
    type === "response.output_item.done"
  ) {
    applyOutputItemLifecycleEvent(next, event, type, base, normalized);
  } else if (
    !applyStreamingDeltaOrToolEvent(next, event, type, base, normalized)
  ) {
    const terminalStatus = statusFromTerminalType(type);
    if (terminalStatus !== undefined) {
      next.status = terminalStatus;
      const response = isJsonObject(event.response)
        ? event.response
        : undefined;
      const usage =
        response !== undefined && isJsonObject(response.usage)
          ? response.usage
          : undefined;
      if (usage !== undefined) {
        next.usage = usage;
      }
      normalized.push({
        ...base,
        kind: "terminal",
        status: terminalStatus,
      });
    } else if (type === "error") {
      normalized.push({
        ...base,
        kind: "error",
        error: isJsonObject(event.error) ? event.error : event,
      });
    } else {
      normalized.push({ ...base, kind: "unknown", raw: event });
    }
  }

  return {
    state: next,
    normalized,
    duplicate: false,
    ...(terminal === undefined ? {} : { terminal }),
    ...(type === "error" ? { error: streamError(event) } : {}),
    ...(unsequenced ? { unsequenced: true } : {}),
  };
}
