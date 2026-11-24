import {
  collectCitations,
  describeToolCall,
  isJsonObject,
  splitReasoningHeadline,
  type AssistantMessagePhase,
  type JournalRecord,
  type NativeItem,
  type ResolvedTurn,
  type ToolStatus,
  type TurnProcessStep,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import { createResponseProjection, replayResponseEvent } from "./reducer.js";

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

function toolStatusFromItem(item: NativeItem, fallbackCompleted: boolean): ToolStatus {
  const status = stringValue(item.status);
  if (status === "searching" || status === "completed" || status === "failed") {
    return status;
  }
  if (status === "in_progress") return "in_progress";
  return fallbackCompleted ? "completed" : "in_progress";
}

function projectTerminalTurn(
  turn: ResolvedTurn,
): Pick<TurnTextProjection, "assistantMessages" | "processSteps"> {
  const { turnId } = turn.input;
  const fallbackCompleted = turn.status === "completed";
  const assistantMessages: TurnTextProjection["assistantMessages"] = [];
  const processSteps: TurnProcessStep[] = [];

  for (const [index, item] of turn.output!.items.entries()) {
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

    if (itemType.endsWith("_call")) {
      const status = toolStatusFromItem(item, fallbackCompleted);
      const action = isJsonObject(item.action)
        ? item.action
        : isJsonObject(item.arguments)
          ? item.arguments
          : undefined;
      const desc = describeToolCall({
        toolType: itemType,
        ...(stringValue(item.name) ? { name: stringValue(item.name)! } : {}),
        ...(action ? { arguments: action } : {}),
        phase:
          status === "failed"
            ? "failed"
            : status === "completed"
              ? "done"
              : "active",
      });
      processSteps.push({
        kind: "tool",
        id: stringValue(item.id) ?? `${turnId}:tool:${index}`,
        toolType: itemType,
        status,
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      });
    }
  }

  return {
    assistantMessages,
    ...(processSteps.length > 0 ? { processSteps } : {}),
  };
}

function projectActiveTurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): Pick<TurnTextProjection, "assistantMessages" | "processSteps"> {
  let projection = createResponseProjection();
  for (const record of records) {
    if (
      record.kind === "response.event" &&
      record.turnId === turn.input.turnId
    ) {
      projection = replayResponseEvent(projection, record).state;
    }
  }

  const orderedProcessEntries: Array<{
    outputIndex: number;
    step: TurnProcessStep;
  }> = [];

  for (const reasoning of Object.values(projection.reasoning)) {
    const raw = reasoning.summary.trim();
    if (!raw) continue;
    const split = splitReasoningHeadline(raw, false);
    orderedProcessEntries.push({
      outputIndex: reasoning.outputIndex,
      step: {
        kind: "reasoning",
        id: reasoning.id,
        title: split.title,
        text: "",
        expandable: false,
      },
    });
  }

  for (const tool of Object.values(projection.tools)) {
    const desc = describeToolCall({
      toolType: tool.toolType,
      ...(tool.action ? { arguments: tool.action } : {}),
      phase:
        tool.status === "failed"
          ? "failed"
          : tool.status === "completed"
            ? "done"
            : "active",
    });
    orderedProcessEntries.push({
      outputIndex: tool.outputIndex,
      step: {
        kind: "tool",
        id: tool.id,
        toolType: tool.toolType,
        status: tool.status,
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      },
    });
  }

  orderedProcessEntries.sort((a, b) => a.outputIndex - b.outputIndex);
  const processSteps = orderedProcessEntries.map((entry) => entry.step);

  const assistantMessages = Object.values(projection.assistantMessages)
    .sort((left, right) => left.outputIndex - right.outputIndex)
    .filter((message) => message.text !== "")
    .map((message) => ({
      id: message.id,
      phase: message.phase,
      text: message.text,
      citations: collectCitations([{ annotations: message.annotations }]),
    }));

  return {
    assistantMessages,
    ...(processSteps.length > 0 ? { processSteps } : {}),
  };
}

export function projectOpenAITurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection {
  const projected =
    turn.output !== undefined
      ? projectTerminalTurn(turn)
      : projectActiveTurn(turn, records);

  return {
    userText: turn.input.items
      .filter((item) => stringValue(item.role) === "user")
      .map((item) => textValue(item.content))
      .join("\n"),
    ...projected,
  };
}
