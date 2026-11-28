import {
  extractToolActivityDescriptor,
  isJsonObject,
  type AssistantMessagePhase,
  type JsonObject,
  type JsonValue,
  type NormalizedEvent,
  type ToolStatus,
} from "@mas-chat/protocol";

import {
  arrayValue,
  numberValue,
  parseToolArguments,
  stringValue,
  type AssistantMessageProjection,
  type EventEnvelopeBase,
  type ResponseProjection,
} from "./projection.js";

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

export function applyOutputItemLifecycleEvent(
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

export function applyStreamingDeltaOrToolEvent(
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
    normalized.push({ ...base, kind: "reasoning", itemId, delta, expandable: false });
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
