import {
  extractToolActivityDescriptor,
  isJsonObject,
  isTerminalStatus,
  type AssistantMessagePhase,
  type JsonObject,
  type JsonValue,
  type NativeItem,
  type NormalizedEvent,
  type TerminalStatus,
  type ToolStatus,
} from "@mas-chat/protocol";

import {
  ResponseIdentityError,
  ResponseSequenceError,
  ResponseStreamError,
} from "./errors.js";
import {
  arrayValue,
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

function phaseFromItem(item: JsonObject): AssistantMessagePhase {
  const phase = stringValue(item.phase);
  return phase === "commentary" || phase === "final_answer" ? phase : "unknown";
}

function messageStatusFromItem(
  item: JsonObject,
): AssistantMessageProjection["status"] {
  const status = stringValue(item.status);
  return status === "completed" || status === "incomplete"
    ? status
    : "in_progress";
}

function itemText(item: JsonObject): string {
  return arrayValue(item.content)
    .filter(isJsonObject)
    .map((part) => stringValue(part.text) ?? "")
    .join("");
}

function itemAnnotations(item: JsonObject): JsonObject[] {
  return arrayValue(item.content)
    .filter(isJsonObject)
    .flatMap((part) => arrayValue(part.annotations))
    .filter(isJsonObject);
}

function reasoningSummary(item: JsonObject): string {
  return arrayValue(item.summary)
    .filter(isJsonObject)
    .map((part) => stringValue(part.text) ?? "")
    .join("");
}

function toolStatus(value: JsonValue | undefined): ToolStatus {
  const status = stringValue(value);
  if (
    status === "searching" ||
    status === "completed" ||
    status === "failed"
  ) {
    return status;
  }
  return "in_progress";
}

function applyOutputItemLifecycleEvent(
  next: ResponseProjection,
  event: JsonObject,
  type: string,
  base: EventEnvelopeBase,
  normalized: NormalizedEvent[],
): void {
  const item = isJsonObject(event.item) ? event.item : undefined;
  const outputIndex = numberValue(event.output_index) ?? -1;
  const itemId = item === undefined ? undefined : stringValue(item.id);
  const itemType = item === undefined ? undefined : stringValue(item.type);

  if (item !== undefined && itemId !== undefined && itemType === "message") {
    const existing = next.assistantMessages[itemId];
    const projection: AssistantMessageProjection = {
      id: itemId,
      outputIndex,
      phase: phaseFromItem(item),
      status: messageStatusFromItem(item),
      text:
        type === "response.output_item.done"
          ? itemText(item)
          : (existing?.text ?? ""),
      annotations:
        type === "response.output_item.done"
          ? itemAnnotations(item)
          : (existing?.annotations ?? []),
    };
    next.assistantMessages[itemId] = projection;
    normalized.push({
      ...base,
      kind: "assistant_text",
      itemId,
      phase: projection.phase,
    });
  } else if (
    item !== undefined &&
    itemId !== undefined &&
    itemType === "reasoning"
  ) {
    next.reasoning[itemId] = {
      id: itemId,
      outputIndex,
      summary:
        type === "response.output_item.done"
          ? reasoningSummary(item)
          : (next.reasoning[itemId]?.summary ?? ""),
    };
    normalized.push({ ...base, kind: "reasoning", itemId, expandable: false });
  } else if (
    item !== undefined &&
    itemId !== undefined &&
    itemType !== undefined &&
    itemType.endsWith("_call")
  ) {
    const existing = next.tools[itemId];
    const rawArgs = item.arguments;
    const argumentText =
      typeof rawArgs === "string" ? rawArgs : existing?.argumentText;
    const action =
      (isJsonObject(item.action) ? item.action : undefined) ??
      parseToolArguments(rawArgs) ??
      existing?.action;
    const name = stringValue(item.name) ?? existing?.name;
    const callId = stringValue(item.call_id) ?? existing?.callId ?? itemId;
    const status: ToolStatus =
      itemType === "function_call"
        ? stringValue(item.status) === "failed"
          ? "failed"
          : "in_progress"
        : toolStatus(item.status);
    next.tools[itemId] = {
      id: itemId,
      callId,
      outputIndex,
      toolType: itemType,
      status,
      ...(name === undefined ? {} : { name }),
      ...(argumentText === undefined ? {} : { argumentText }),
      ...(action === undefined ? {} : { action }),
    };
    normalized.push({
      ...base,
      kind: "tool",
      itemId,
      callId,
      toolType: itemType,
      ...(name ? { name } : {}),
      status,
      descriptor: extractToolActivityDescriptor({
        toolType: itemType,
        ...(name ? { name } : {}),
        ...(action ? { arguments: action } : {}),
      }),
    });
  } else {
    normalized.push({ ...base, kind: "unknown", raw: event });
  }
}

function applyStreamingDeltaOrToolEvent(
  next: ResponseProjection,
  event: JsonObject,
  type: string,
  base: EventEnvelopeBase,
  normalized: NormalizedEvent[],
): boolean {
  if (type === "response.function_call_arguments.delta") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    const outputIndex = numberValue(event.output_index) ?? -1;
    const delta = stringValue(event.delta) ?? "";
    const existing = next.tools[itemId];
    next.tools[itemId] = {
      id: itemId,
      callId: existing?.callId ?? itemId,
      outputIndex: existing?.outputIndex ?? outputIndex,
      toolType: existing?.toolType ?? "function_call",
      status: "in_progress",
      argumentText: `${existing?.argumentText ?? ""}${delta}`,
      ...(existing?.name === undefined ? {} : { name: existing.name }),
      ...(existing?.action === undefined ? {} : { action: existing.action }),
    };
    return true;
  }
  if (type === "response.function_call_arguments.done") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    const outputIndex = numberValue(event.output_index) ?? -1;
    const argumentText = stringValue(event.arguments) ?? "";
    const existing = next.tools[itemId];
    const action = parseToolArguments(argumentText) ?? existing?.action;
    const name = existing?.name;
    const callId = existing?.callId ?? itemId;
    next.tools[itemId] = {
      id: itemId,
      callId,
      outputIndex: existing?.outputIndex ?? outputIndex,
      toolType: existing?.toolType ?? "function_call",
      status: "in_progress",
      argumentText,
      ...(name === undefined ? {} : { name }),
      ...(action === undefined ? {} : { action }),
    };
    normalized.push({
      ...base,
      kind: "tool",
      itemId,
      callId,
      toolType: "function_call",
      ...(name ? { name } : {}),
      status: "in_progress",
      descriptor: extractToolActivityDescriptor({
        toolType: "function_call",
        ...(name ? { name } : {}),
        ...(action ? { arguments: action } : {}),
      }),
    });
    return true;
  }
  if (type === "response.reasoning_summary_text.delta") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    const outputIndex = numberValue(event.output_index) ?? -1;
    const delta = stringValue(event.delta) ?? "";
    const existing = next.reasoning[itemId];
    next.reasoning[itemId] = {
      id: itemId,
      outputIndex,
      summary: `${existing?.summary ?? ""}${delta}`,
    };
    normalized.push({
      ...base,
      kind: "reasoning",
      itemId,
      delta,
      expandable: false,
    });
    return true;
  }
  if (type === "response.reasoning_summary_text.done") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    normalized.push({ ...base, kind: "reasoning", itemId, expandable: false });
    return true;
  }
  if (type === "response.output_text.delta") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    const outputIndex = numberValue(event.output_index) ?? -1;
    const delta = stringValue(event.delta) ?? "";
    const existing = next.assistantMessages[itemId];
    const phase = existing?.phase ?? "unknown";
    next.assistantMessages[itemId] = {
      id: itemId,
      outputIndex,
      phase,
      status: "in_progress",
      text: `${existing?.text ?? ""}${delta}`,
      annotations: existing?.annotations ?? [],
    };
    normalized.push({ ...base, kind: "assistant_text", itemId, phase, delta });
    return true;
  }
  if (type === "response.output_text.annotation.added") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    const outputIndex = numberValue(event.output_index) ?? -1;
    const annotation = isJsonObject(event.annotation) ? event.annotation : {};
    const existing = next.assistantMessages[itemId];
    next.assistantMessages[itemId] = {
      id: itemId,
      outputIndex,
      phase: existing?.phase ?? "unknown",
      status: existing?.status ?? "in_progress",
      text: existing?.text ?? "",
      annotations: [...(existing?.annotations ?? []), annotation],
    };
    normalized.push({ ...base, kind: "annotation", itemId, annotation });
    return true;
  }
  if (type.startsWith("response.web_search_call.")) {
    const itemId = stringValue(event.item_id) ?? "unknown";
    const outputIndex = numberValue(event.output_index) ?? -1;
    const status = type.endsWith(".completed")
      ? "completed"
      : type.endsWith(".searching")
        ? "searching"
        : "in_progress";
    const existing = next.tools[itemId];
    const action = existing?.action;
    next.tools[itemId] = {
      id: itemId,
      callId: existing?.callId ?? itemId,
      outputIndex,
      toolType: existing?.toolType ?? "web_search_call",
      status,
      ...(action === undefined ? {} : { action }),
    };
    normalized.push({
      ...base,
      kind: "tool",
      itemId,
      callId: existing?.callId ?? itemId,
      toolType: "web_search_call",
      name: "web_search",
      status,
      descriptor: extractToolActivityDescriptor({
        toolType: "web_search_call",
        ...(action ? { arguments: action } : {}),
      }),
    });
    return true;
  }
  return false;
}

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
