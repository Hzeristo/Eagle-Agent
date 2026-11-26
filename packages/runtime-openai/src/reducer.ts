import {
  describeToolCall,
  isJsonObject,
  type AssistantMessagePhase,
  type JsonObject,
  type JsonValue,
  type NativeItem,
  type NormalizedEvent,
  type RunStatus,
  type TerminalStatus,
  type ToolStatus,
} from "@mas-chat/protocol";

import { ResponseIdentityError, ResponseSequenceError } from "./errors.js";

export interface AssistantMessageProjection {
  annotations: JsonObject[];
  id: string;
  outputIndex: number;
  phase: AssistantMessagePhase;
  status: "in_progress" | "completed" | "incomplete";
  text: string;
}

export interface ReasoningProjection {
  id: string;
  outputIndex: number;
  summary: string;
}

export interface ToolProjection {
  action?: JsonObject;
  argumentText?: string;
  callId?: string;
  id: string;
  name?: string;
  outputIndex: number;
  status: ToolStatus;
  toolType: string;
}

export interface ResponseProjection {
  assistantMessages: Record<string, AssistantMessageProjection>;
  lastSequenceNumber: number;
  reasoning: Record<string, ReasoningProjection>;
  responseId?: string;
  status: RunStatus;
  tools: Record<string, ToolProjection>;
  usage?: JsonObject;
}

export interface ReduceResult {
  duplicate: boolean;
  error?: Error;
  ignored?: boolean;
  normalized: NormalizedEvent[];
  state: ResponseProjection;
  terminal?: TerminalResponse;
  /** True when the provider event was handled without advancing its cursor. */
  unsequenced?: boolean;
}

export interface TerminalResponse {
  items: NativeItem[];
  response?: JsonObject;
  status: TerminalStatus;
}

export interface ExtractedFunctionCall {
  readonly callId: string;
  readonly itemId: string;
  readonly name: string;
  readonly rawArguments: unknown;
}

function arrayValue(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : undefined;
}

export function parseToolArguments(raw: unknown): JsonObject | undefined {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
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
  if (
    status !== "completed" &&
    status !== "failed" &&
    status !== "incomplete" &&
    status !== "cancelled"
  ) {
    throw new Error(
      `Cancel did not return a terminal response: ${String(status)}`,
    );
  }
  return terminalResponse(status, response);
}

function streamError(event: JsonObject): Error {
  const message =
    typeof event.message === "string"
      ? event.message
      : "The response stream emitted an error event";
  const error = new Error(`Response stream error: ${message}`);
  error.name = "ResponseStreamError";
  return error;
}

function responseIdFromEvent(event: JsonObject): string | undefined {
  const direct = stringValue(event.response_id);
  if (direct !== undefined) return direct;
  const response = isJsonObject(event.response) ? event.response : undefined;
  return stringValue(response?.id);
}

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

function isToolItemType(type: string): boolean {
  return type.endsWith("_call");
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

function cloneProjection(state: ResponseProjection): ResponseProjection {
  return {
    status: state.status,
    lastSequenceNumber: state.lastSequenceNumber,
    assistantMessages: { ...state.assistantMessages },
    reasoning: { ...state.reasoning },
    tools: { ...state.tools },
    ...(state.responseId === undefined ? {} : { responseId: state.responseId }),
    ...(state.usage === undefined ? {} : { usage: state.usage }),
  };
}

export function createResponseProjection(): ResponseProjection {
  return {
    status: "idle",
    lastSequenceNumber: -1,
    assistantMessages: {},
    reasoning: {},
    tools: {},
  };
}

/** Converts live streaming ResponseProjection into display-ready NativeItems. */
export function partialItemsFromProjection(
  projection: ResponseProjection,
): NativeItem[] {
  const entries: Array<{ item: NativeItem; outputIndex: number }> = [];

  for (const reasoning of Object.values(projection.reasoning)) {
    entries.push({
      outputIndex: reasoning.outputIndex,
      item: {
        id: reasoning.id,
        type: "reasoning",
        summary: reasoning.summary
          ? [{ type: "summary_text", text: reasoning.summary }]
          : [],
      },
    });
  }

  for (const tool of Object.values(projection.tools)) {
    entries.push({
      outputIndex: tool.outputIndex,
      item: {
        id: tool.id,
        type: tool.toolType,
        status: tool.status,
        ...(tool.callId === undefined ? {} : { call_id: tool.callId }),
        ...(tool.name === undefined ? {} : { name: tool.name }),
        ...(tool.action === undefined ? {} : { action: tool.action }),
        ...(tool.argumentText === undefined
          ? {}
          : { arguments: tool.argumentText }),
      },
    });
  }

  for (const message of Object.values(projection.assistantMessages)) {
    entries.push({
      outputIndex: message.outputIndex,
      item: {
        id: message.id,
        type: "message",
        role: "assistant",
        phase: message.phase,
        status: message.status,
        content: [
          {
            type: "output_text",
            text: message.text,
            annotations: message.annotations,
          },
        ],
      },
    });
  }

  entries.sort((left, right) => left.outputIndex - right.outputIndex);
  return entries.map((entry) => entry.item);
}

export function serializeOpenAIState(
  projection: ResponseProjection,
  terminal?: TerminalResponse,
): JsonObject {
  return {
    projection: projection as unknown as JsonObject,
    ...(terminal === undefined
      ? {}
      : { terminal: terminal as unknown as JsonObject }),
  };
}

export function restoreOpenAIState(raw: JsonObject | undefined): {
  projection: ResponseProjection;
  terminal: TerminalResponse | undefined;
} {
  if (!raw || !isJsonObject(raw.projection)) {
    return { projection: createResponseProjection(), terminal: undefined };
  }
  const projection = structuredClone(
    raw.projection,
  ) as unknown as ResponseProjection;
  const terminal = isJsonObject(raw.terminal)
    ? (structuredClone(raw.terminal) as unknown as TerminalResponse)
    : undefined;
  return { projection, terminal };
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
  const base = {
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
      isToolItemType(itemType)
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
      const callId =
        stringValue(item.call_id) ?? existing?.callId ?? itemId;
      const status: ToolStatus =
        itemType === "function_call"
          ? stringValue(item.status) === "failed"
            ? "failed"
            : "in_progress"
          : toolStatus(item.status);
      const projection: ToolProjection = {
        id: itemId,
        callId,
        outputIndex,
        toolType: itemType,
        status,
        ...(name === undefined ? {} : { name }),
        ...(argumentText === undefined ? {} : { argumentText }),
        ...(action === undefined ? {} : { action }),
      };
      next.tools[itemId] = projection;
      const desc = describeToolCall({
        toolType: itemType,
        ...(name ? { name } : {}),
        ...(action ? { arguments: action } : {}),
        phase:
          status === "failed"
            ? "failed"
            : status === "completed"
              ? "done"
              : "active",
      });
      normalized.push({
        ...base,
        kind: "tool",
        itemId,
        callId,
        toolType: itemType,
        status,
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      });
    } else {
      normalized.push({ ...base, kind: "unknown", raw: event });
    }
  } else if (type === "response.function_call_arguments.delta") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    const outputIndex = numberValue(event.output_index) ?? -1;
    const delta = stringValue(event.delta) ?? "";
    const existing = next.tools[itemId];
    const argumentText = `${existing?.argumentText ?? ""}${delta}`;
    next.tools[itemId] = {
      id: itemId,
      callId: existing?.callId ?? itemId,
      outputIndex: existing?.outputIndex ?? outputIndex,
      toolType: existing?.toolType ?? "function_call",
      status: "in_progress",
      argumentText,
      ...(existing?.name === undefined ? {} : { name: existing.name }),
      ...(existing?.action === undefined ? {} : { action: existing.action }),
    };
  } else if (type === "response.function_call_arguments.done") {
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
    const desc = describeToolCall({
      toolType: "function_call",
      ...(name ? { name } : {}),
      ...(action ? { arguments: action } : {}),
      phase: "active",
    });
    normalized.push({
      ...base,
      kind: "tool",
      itemId,
      callId,
      toolType: "function_call",
      status: "in_progress",
      icon: desc.icon,
      title: desc.title,
      ...(desc.detail ? { detail: desc.detail } : {}),
      ...(desc.errorText ? { errorText: desc.errorText } : {}),
    });
  } else if (type === "response.reasoning_summary_text.delta") {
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
  } else if (type === "response.reasoning_summary_text.done") {
    const itemId = stringValue(event.item_id) ?? "unknown";
    normalized.push({ ...base, kind: "reasoning", itemId, expandable: false });
  } else if (type === "response.output_text.delta") {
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
  } else if (type === "response.output_text.annotation.added") {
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
  } else if (type.startsWith("response.web_search_call.")) {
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
    const desc = describeToolCall({
      toolType: "web_search_call",
      ...(action ? { arguments: action } : {}),
      phase: status === "completed" ? "done" : "active",
    });
    normalized.push({
      ...base,
      kind: "tool",
      itemId,
      callId: existing?.callId ?? itemId,
      toolType: "web_search_call",
      status,
      icon: desc.icon,
      title: desc.title,
      ...(desc.detail ? { detail: desc.detail } : {}),
      ...(desc.errorText ? { errorText: desc.errorText } : {}),
    });
  } else {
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
        ...(usage === undefined ? {} : { usage }),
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
