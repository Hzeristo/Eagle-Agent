import {
  collectCitations,
  describeToolCall,
  isJsonObject,
  splitReasoningHeadline,
  type AssistantMessagePhase,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type ResolvedTurn,
  type ToolStatus,
  type TurnProcessStep,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import {
  createResponseProjection,
  parseToolArguments,
  replayResponseEvent,
} from "./reducer.js";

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

function projectTerminalTurn(
  turn: ResolvedTurn,
): Pick<TurnTextProjection, "assistantMessages" | "processSteps"> {
  return projectNativeItems(
    turn.input.turnId,
    turn.output!.items,
    turn.status === "completed",
    false,
  );
}

function projectActiveTurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): Pick<TurnTextProjection, "assistantMessages" | "processSteps"> {
  const { turnId } = turn.input;
  let currentInteraction = 0;
  for (const record of records) {
    if (record.kind === "interaction.input" && record.turnId === turnId) {
      currentInteraction = record.interactionIndex;
    }
  }

  const priorItems: NativeItem[] = [];
  const currentToolResults = new Map<string, NativeItem>();
  let currentReducedItems: NativeItem[] | undefined;
  let projection = createResponseProjection();

  const reducedByInteraction = new Map<number, NativeItem[]>();
  const toolResultsByInteraction = new Map<number, NativeItem[]>();

  for (const record of records) {
    if ("turnId" in record && record.turnId !== turnId) continue;
    if (record.kind === "response.event") {
      const idx = record.interactionIndex ?? 0;
      if (record.reducedItems) {
        reducedByInteraction.set(idx, record.reducedItems);
      }
      if (idx === currentInteraction) {
        if (record.reducedItems) {
          currentReducedItems = record.reducedItems;
        }
        projection = replayResponseEvent(projection, record).state;
      }
    } else if (record.kind === "tool.result") {
      const list = toolResultsByInteraction.get(record.interactionIndex) ?? [];
      list.push(record.item);
      toolResultsByInteraction.set(record.interactionIndex, list);
      if (record.interactionIndex === currentInteraction) {
        currentToolResults.set(record.callId, record.item);
      }
    }
  }

  for (let idx = 0; idx < currentInteraction; idx += 1) {
    const items = reducedByInteraction.get(idx) ?? [];
    const results = toolResultsByInteraction.get(idx) ?? [];
    priorItems.push(...items, ...results);
  }

  if (currentReducedItems) {
    return projectNativeItems(
      turnId,
      [...priorItems, ...currentReducedItems, ...currentToolResults.values()],
      false,
      true,
    );
  }

  const priorProjected = projectNativeItems(turnId, priorItems, true, true);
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
    const toolResultItem = tool.callId
      ? currentToolResults.get(tool.callId)
      : undefined;
    const parsedResult = toolResultItem
      ? parseToolArguments(toolResultItem.output)
      : undefined;
    const status: ToolStatus = toolResultItem
      ? parsedResult?.ok === false
        ? "failed"
        : "completed"
      : tool.status;
    const desc = describeToolCall({
      toolType: toolResultItem ? "function_result" : tool.toolType,
      ...(tool.name ? { name: tool.name } : {}),
      ...(tool.action ? { arguments: tool.action } : {}),
      phase:
        status === "failed"
          ? "failed"
          : status === "completed"
            ? "done"
            : "active",
      ...(parsedResult ? { result: parsedResult } : {}),
    });
    orderedProcessEntries.push({
      outputIndex: tool.outputIndex,
      step: {
        kind: "tool",
        id: tool.id,
        toolType: toolResultItem ? "function_result" : tool.toolType,
        status,
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      },
    });
  }

  orderedProcessEntries.sort((a, b) => a.outputIndex - b.outputIndex);
  const processSteps = [
    ...(priorProjected.processSteps ?? []),
    ...orderedProcessEntries.map((entry) => entry.step),
  ];

  const liveAssistantMessages = Object.values(projection.assistantMessages)
    .sort((left, right) => left.outputIndex - right.outputIndex)
    .filter((message) => message.text !== "")
    .map((message) => ({
      id: message.id,
      phase: message.phase,
      text: message.text,
      citations: collectCitations([{ annotations: message.annotations }]),
    }));

  const assistantMessages = [
    ...priorProjected.assistantMessages,
    ...liveAssistantMessages,
  ];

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
    turn.output !== undefined && turn.output.response?.localStop !== true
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
