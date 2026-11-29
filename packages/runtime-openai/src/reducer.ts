import {
  extractToolActivityDescriptor,
  isJsonObject,
  isTerminalStatus,
  type AssistantMessagePhase,
  type JsonObject,
  type JsonValue,
  type NativeItem,
  type NormalizedEvent,
  type RunStatus,
  type TerminalStatus,
  type ToolStatus,
} from "@mas-chat/protocol";

import {
  ResponseIdentityError,
  ResponseSequenceError,
  ResponseStreamError,
} from "./errors.js";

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

export interface TerminalResponse {
  items: NativeItem[];
  response?: JsonObject;
  status: TerminalStatus;
}

export interface ReduceResult {
  duplicate: boolean;
  error?: Error;
  ignored?: boolean;
  normalized: NormalizedEvent[];
  state: ResponseProjection;
  terminal?: TerminalResponse;
  unsequenced?: boolean;
}

export interface ExtractedFunctionCall {
  readonly callId: string;
  readonly itemId: string;
  readonly name: string;
  readonly rawArguments: unknown;
}

interface EventEnvelopeBase {
  readonly responseId?: string;
  readonly sequenceNumber?: number;
  readonly sourceType: string;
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
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw.trim());
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function countVisibleMessageChars(items: readonly NativeItem[]): number {
  let total = 0;
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isJsonObject(part) && typeof part.text === "string") {
        total += part.text.length;
      }
    }
  }
  return total;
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

export function partialItemsFromProjection(
  projection: ResponseProjection,
): NativeItem[] {
  const entries: Array<{ item: NativeItem; outputIndex: number }> = [
    ...Object.values(projection.reasoning).map((r) => ({
      outputIndex: r.outputIndex,
      item: {
        id: r.id,
        type: "reasoning",
        summary: r.summary ? [{ type: "summary_text", text: r.summary }] : [],
      } as NativeItem,
    })),
    ...Object.values(projection.tools).map((t) => ({
      outputIndex: t.outputIndex,
      item: {
        id: t.id,
        type: t.toolType,
        status: t.status,
        ...(t.callId === undefined ? {} : { call_id: t.callId }),
        ...(t.name === undefined ? {} : { name: t.name }),
        ...(t.action === undefined ? {} : { action: t.action }),
        ...(t.argumentText === undefined ? {} : { arguments: t.argumentText }),
      } as NativeItem,
    })),
    ...Object.values(projection.assistantMessages).map((m) => ({
      outputIndex: m.outputIndex,
      item: {
        id: m.id,
        type: "message",
        role: "assistant",
        phase: m.phase,
        status: m.status,
        content: [
          { type: "output_text", text: m.text, annotations: m.annotations },
        ],
      } as NativeItem,
    })),
  ];
  return entries
    .sort((a, b) => a.outputIndex - b.outputIndex)
    .map((e) => e.item);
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
  return {
    projection: structuredClone(raw.projection) as unknown as ResponseProjection,
    terminal: isJsonObject(raw.terminal)
      ? (structuredClone(raw.terminal) as unknown as TerminalResponse)
      : undefined,
  };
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

function joinPartsText(parts: JsonValue | undefined): string {
  return arrayValue(parts)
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

function toolStatus(value: JsonValue | undefined): ToolStatus {
  const status = stringValue(value);
  return status === "searching" || status === "completed" || status === "failed"
    ? status
    : "in_progress";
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
    const done = type === "response.output_item.done";
    const projection: AssistantMessageProjection = {
      id: itemId,
      outputIndex,
      phase: phaseFromItem(item),
      status: messageStatusFromItem(item),
      text: done ? joinPartsText(item.content) : (existing?.text ?? ""),
      annotations: done ? itemAnnotations(item) : (existing?.annotations ?? []),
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
          ? joinPartsText(item.summary)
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
  const itemId = stringValue(event.item_id) ?? "unknown";
  const outputIndex = numberValue(event.output_index) ?? -1;

  if (type === "response.function_call_arguments.delta") {
    const existing = next.tools[itemId];
    next.tools[itemId] = {
      id: itemId,
      callId: existing?.callId ?? itemId,
      outputIndex: existing?.outputIndex ?? outputIndex,
      toolType: existing?.toolType ?? "function_call",
      status: "in_progress",
      argumentText: `${existing?.argumentText ?? ""}${stringValue(event.delta) ?? ""}`,
      ...(existing?.name === undefined ? {} : { name: existing.name }),
      ...(existing?.action === undefined ? {} : { action: existing.action }),
    };
    return true;
  }
  if (type === "response.function_call_arguments.done") {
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
    const delta = stringValue(event.delta) ?? "";
    next.reasoning[itemId] = {
      id: itemId,
      outputIndex,
      summary: `${next.reasoning[itemId]?.summary ?? ""}${delta}`,
    };
    normalized.push({ ...base, kind: "reasoning", itemId, delta, expandable: false });
    return true;
  }
  if (type === "response.reasoning_summary_text.done") {
    normalized.push({ ...base, kind: "reasoning", itemId, expandable: false });
    return true;
  }
  if (type === "response.output_text.delta") {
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
  if (status === "completed") extractFunctionCalls(items);
  return { status, items, ...(response === undefined ? {} : { response }) };
}

export function acceptCancellation(
  response: JsonObject,
  responseId: string,
): TerminalResponse {
  if (typeof response.id === "string" && response.id !== responseId) {
    throw new ResponseIdentityError(responseId, response.id);
  }
  if (!isTerminalStatus(response.status)) {
    throw new Error(
      `Cancel did not return a terminal response: ${String(response.status)}`,
    );
  }
  return terminalResponse(response.status, response);
}

function streamError(event: JsonObject): ResponseStreamError {
  return new ResponseStreamError(
    typeof event.message === "string" ? event.message : undefined,
  );
}

function responseIdFromEvent(event: JsonObject): string | undefined {
  return (
    stringValue(event.response_id) ??
    (isJsonObject(event.response) ? stringValue(event.response.id) : undefined)
  );
}

const TERMINAL_EVENT_STATUS: Readonly<Record<string, TerminalStatus>> = {
  "response.completed": "completed",
  "response.failed": "failed",
  "response.incomplete": "incomplete",
  "response.cancelled": "cancelled",
};

function canHandleWithoutCursor(type: string): boolean {
  return (
    type === "response.created" ||
    type === "response.queued" ||
    type === "response.in_progress" ||
    TERMINAL_EVENT_STATUS[type] !== undefined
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
      { eventType: type, eventKeys: Object.keys(event).sort() },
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
    throw new Error("Response stream emitted an event before response ID was known");
  }
  const terminalStatus = TERMINAL_EVENT_STATUS[type];
  const terminal =
    terminalStatus === undefined
      ? undefined
      : terminalResponse(
          terminalStatus,
          isJsonObject(event.response) ? event.response : undefined,
        );

  const next = cloneProjection(state);
  if (sequenceNumber !== undefined) next.lastSequenceNumber = sequenceNumber;
  next.responseId = responseId;
  const base: EventEnvelopeBase = {
    sourceType: type,
    responseId,
    ...(sequenceNumber === undefined ? {} : { sequenceNumber }),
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
    if (terminalStatus !== undefined) {
      next.status = terminalStatus;
      if (isJsonObject(event.response) && isJsonObject(event.response.usage)) {
        next.usage = event.response.usage;
      }
      normalized.push({ ...base, kind: "terminal", status: terminalStatus });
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
    ...(sequenceNumber === undefined ? { unsequenced: true } : {}),
  };
}
