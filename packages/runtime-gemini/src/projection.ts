import {
  collectCitations,
  describeToolCall,
  isJsonObject,
  splitReasoningHeadline,
  type JournalRecord,
  type NativeItem,
  type ResolvedTurn,
  type ToolStatus,
  type TurnProcessStep,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import { replayTurnJournal, stepText } from "./reducer.js";

type Message = TurnTextProjection["assistantMessages"][number];

const GEMINI_TOOL_TYPES = new Set([
  "google_search_call",
  "google_search_result",
  "code_execution_call",
  "code_execution_result",
  "url_context_call",
  "url_context_result",
  "function_call",
  "function_result",
]);

function toMessage(turnId: string, index: number, step: NativeItem): Message {
  return {
    id: `${turnId}:step:${index}`,
    phase: "unknown",
    text: stepText(step.content),
    citations: collectCitations(step.content),
  };
}

function projectProcessSteps(
  turn: ResolvedTurn,
  entries: ReadonlyArray<readonly [number, NativeItem]>,
): TurnProcessStep[] {
  const { turnId } = turn.input;
  const turnActive = turn.status === "queued" || turn.status === "in_progress";
  const steps: TurnProcessStep[] = [];
  const openCalls = new Map<
    string,
    { listIndex: number; callStep: NativeItem }
  >();

  for (const [index, step] of entries) {
    const stepType = typeof step.type === "string" ? step.type : "";
    if (stepType === "thought") {
      const raw = stepText(step.summary).trim();
      if (!raw) continue;
      const split = splitReasoningHeadline(raw, true);
      steps.push({
        kind: "reasoning",
        id: `${turnId}:step:${index}`,
        title: split.title,
        text: split.text,
        expandable: split.expandable,
      });
      continue;
    }

    if (!GEMINI_TOOL_TYPES.has(stepType)) continue;

    if (stepType.endsWith("_result")) {
      const callId =
        typeof step.call_id === "string" && step.call_id
          ? step.call_id
          : undefined;
      const paired = callId ? openCalls.get(callId) : undefined;
      if (callId) openCalls.delete(callId);
      const callStep = paired?.callStep;
      const name =
        typeof step.name === "string"
          ? step.name
          : typeof callStep?.name === "string"
            ? callStep.name
            : undefined;
      const args = isJsonObject(callStep?.arguments)
        ? callStep.arguments
        : isJsonObject(step.arguments)
          ? step.arguments
          : undefined;
      const failed = step.is_error === true;
      const desc = describeToolCall({
        toolType: stepType,
        ...(name ? { name } : {}),
        ...(args ? { arguments: args } : {}),
        phase: failed ? "failed" : "done",
        ...(isJsonObject(step.result) ? { result: step.result } : {}),
      });
      const updated: TurnProcessStep = {
        kind: "tool",
        id: paired
          ? steps[paired.listIndex]!.id
          : `${turnId}:step:${index}`,
        toolType: stepType,
        status: failed ? "failed" : "completed",
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      };
      if (paired) {
        steps[paired.listIndex] = updated;
      } else {
        steps.push(updated);
      }
      continue;
    }

    const rawId =
      typeof step.id === "string" && step.id ? step.id : undefined;
    const isError = step.is_error === true;
    const pendingResult = stepType === "function_call" && turnActive;
    const status: ToolStatus = isError
      ? "failed"
      : pendingResult
        ? "in_progress"
        : "completed";
    const desc = describeToolCall({
      toolType: stepType,
      ...(typeof step.name === "string" ? { name: step.name } : {}),
      ...(isJsonObject(step.arguments) ? { arguments: step.arguments } : {}),
      phase:
        status === "failed"
          ? "failed"
          : status === "completed"
            ? "done"
            : "active",
    });
    const listIndex = steps.length;
    steps.push({
      kind: "tool",
      id: `${turnId}:step:${index}`,
      toolType: stepType,
      status,
      icon: desc.icon,
      title: desc.title,
      ...(desc.detail ? { detail: desc.detail } : {}),
      ...(desc.errorText ? { errorText: desc.errorText } : {}),
    });
    if (rawId) {
      openCalls.set(rawId, { listIndex, callStep: step });
    }
  }

  return steps;
}

export function projectGeminiTurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection {
  const { turnId } = turn.input;
  let entries: Array<readonly [number, NativeItem]>;
  if (!turn.output || turn.output.response?.localStop === true) {
    const { prefix, assembler, toolResults } = replayTurnJournal(turn, records);
    const liveEntries = assembler.stepEntries();
    const nextOffset =
      (liveEntries.at(-1)?.[0] ?? prefix.length - 1) + 1;
    entries = [
      ...prefix.map((step, index) => [index, step] as const),
      ...liveEntries,
      ...[...toolResults.values()].map(
        (step, idx) => [nextOffset + idx, step] as const,
      ),
    ];
  } else {
    entries = turn.output.items.map((step, index) => [index, step] as const);
  }

  const processSteps = projectProcessSteps(turn, entries);

  return {
    userText: turn.input.items
      .filter((step) => step.type === "user_input")
      .map((step) => stepText(step.content))
      .join("\n"),
    ...(processSteps.length > 0 ? { processSteps } : {}),
    assistantMessages: entries.flatMap(([index, step]) => {
      if (step.type !== "model_output") return [];
      const message = toMessage(turnId, index, step);
      return message.text ? [message] : [];
    }),
  };
}
