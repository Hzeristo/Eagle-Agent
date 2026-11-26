import {
  collectCitations,
  describeToolCall,
  isJsonObject,
  splitReasoningHeadline,
  type AssistantMessagePhase,
  type JsonObject,
  type NativeItem,
  type ResolvedTurn,
  type ToolStatus,
  type TurnProcessStep,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import { parseToolArguments } from "./reducer.js";

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textValue).join("");
  if (isJsonObject(value)) return stringValue(value.text) ?? "";
  return "";
}

function phaseValue(item: NativeItem): AssistantMessagePhase {
  const phase = stringValue(item.phase);
  return phase === "commentary" || phase === "final_answer" ? phase : "unknown";
}

function toolStatusFromItem(
  item: NativeItem,
  fallbackCompleted: boolean,
): ToolStatus {
  const status = stringValue(item.status);
  if (status === "searching" || status === "completed" || status === "failed") {
    return status;
  }
  if (status === "in_progress") return "in_progress";
  return fallbackCompleted ? "completed" : "in_progress";
}

function projectNativeItems(
  turnId: string,
  items: readonly NativeItem[],
  fallbackCompleted: boolean,
  turnActive: boolean,
): Pick<TurnTextProjection, "assistantMessages" | "processSteps"> {
  const assistantMessages: TurnTextProjection["assistantMessages"] = [];
  const processSteps: TurnProcessStep[] = [];
  const openCalls = new Map<
    string,
    { args: JsonObject | undefined; id: string; listIndex: number; name?: string }
  >();

  for (const [index, item] of items.entries()) {
    const itemType = stringValue(item.type) ?? "";
    if (itemType === "message") {
      const text = textValue(item.content);
      if (text !== "") {
        assistantMessages.push({
          id: stringValue(item.id) ?? `${turnId}:assistant:${index}`,
          phase: phaseValue(item),
          text,
          citations: collectCitations(item.content),
        });
      }
      continue;
    }

    if (itemType === "reasoning") {
      const raw = textValue(item.summary).trim();
      if (!raw) continue;
      const split = splitReasoningHeadline(raw, false);
      processSteps.push({
        kind: "reasoning",
        id: stringValue(item.id) ?? `${turnId}:reasoning:${index}`,
        title: split.title,
        text: "",
        expandable: false,
      });
      continue;
    }

    if (itemType === "function_call_output") {
      const callId = stringValue(item.call_id);
      const paired = callId ? openCalls.get(callId) : undefined;
      if (callId) openCalls.delete(callId);
      const result = parseToolArguments(item.output);
      const failed = result?.ok === false;
      const name = stringValue(item.name) ?? paired?.name;
      const desc = describeToolCall({
        toolType: "function_result",
        ...(name ? { name } : {}),
        ...(paired?.args ? { arguments: paired.args } : {}),
        phase: failed ? "failed" : "done",
        ...(result ? { result } : {}),
      });
      const step: TurnProcessStep = {
        kind: "tool",
        id: paired?.id ?? `${turnId}:tool:${index}`,
        toolType: "function_result",
        status: failed ? "failed" : "completed",
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      };
      if (paired) {
        processSteps[paired.listIndex] = step;
      } else {
        processSteps.push(step);
      }
      continue;
    }

    if (itemType.endsWith("_call")) {
      const isFunctionCall = itemType === "function_call";
      const status: ToolStatus = isFunctionCall
        ? stringValue(item.status) === "failed"
          ? "failed"
          : turnActive
            ? "in_progress"
            : fallbackCompleted
              ? "completed"
              : "in_progress"
        : toolStatusFromItem(item, fallbackCompleted);
      const action = isJsonObject(item.action)
        ? item.action
        : parseToolArguments(item.arguments);
      const name = stringValue(item.name);
      const stepId =
        stringValue(item.id) ??
        stringValue(item.call_id) ??
        `${turnId}:tool:${index}`;
      const callId = stringValue(item.call_id) ?? stringValue(item.id);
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
      const listIndex = processSteps.length;
      processSteps.push({
        kind: "tool",
        id: stepId,
        toolType: itemType,
        status,
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      });
      if (isFunctionCall && callId) {
        openCalls.set(callId, {
          args: action,
          id: stepId,
          listIndex,
          ...(name ? { name } : {}),
        });
      }
    }
  }

  return {
    assistantMessages,
    ...(processSteps.length > 0 ? { processSteps } : {}),
  };
}

export function projectOpenAITurn(turn: ResolvedTurn): TurnTextProjection {
  const turnActive = turn.status === "queued" || turn.status === "in_progress";
  const fallbackCompleted =
    turn.status === "completed" && turn.response?.localStop !== true;
  const projected = projectNativeItems(
    turn.turnId,
    turn.outputItems,
    fallbackCompleted,
    turnActive,
  );

  return {
    userText: turn.inputItems
      .filter((item) => stringValue(item.role) === "user")
      .map((item) => textValue(item.content))
      .join("\n"),
    ...projected,
  };
}
