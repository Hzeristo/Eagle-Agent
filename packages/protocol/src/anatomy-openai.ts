import {
  createTurnPartAccumulator,
  extractAnatomyText,
  opaqueCharsInObject,
  parseJsonObjectSafe,
  plainCharsWithoutOpaqueState,
  type AnalyzedProviderTurn,
} from "./anatomy.js";
import type {
  AssistantMessagePhase,
  JsonValue,
  NativeItem,
  ResolvedTurn,
  ToolStatus,
} from "./types.js";
import { isJsonObject } from "./utils.js";

function openAIToolStatus(
  item: NativeItem,
  fallbackCompleted: boolean,
): ToolStatus {
  const status = typeof item.status === "string" ? item.status : undefined;
  return status === "searching" ||
    status === "completed" ||
    status === "failed" ||
    status === "in_progress"
    ? status
    : fallbackCompleted
      ? "completed"
      : "in_progress";
}

export function analyzeOpenAITurnItems(
  turn: Pick<
    ResolvedTurn,
    "inputItems" | "outputItems" | "response" | "status" | "turnId"
  >,
): AnalyzedProviderTurn {
  const userText = turn.inputItems
    .filter((item) => item.role === "user")
    .map((item) => extractAnatomyText(item.content))
    .join("\n")
    .trim();

  const turnActive = turn.status === "queued" || turn.status === "in_progress";
  const fallbackCompleted =
    turn.status === "completed" && turn.response?.localStop !== true;

  const lastSteerIdx = turn.outputItems.findLastIndex(
    (item) => item.role === "user",
  );
  const messageIndices = turn.outputItems
    .map((item, idx) => (item.type === "message" ? idx : -1))
    .filter((idx) => idx >= 0);
  const postSteerMessages = messageIndices.filter((idx) => idx > lastSteerIdx);
  const candidateMessageIndices =
    postSteerMessages.length > 0 ? postSteerMessages : messageIndices;
  const explicitFinalIndices = new Set(
    candidateMessageIndices.filter(
      (i) => turn.outputItems[i]!.phase === "final_answer",
    ),
  );
  const nonCommentaryIndices = new Set(
    candidateMessageIndices.filter(
      (i) => turn.outputItems[i]!.phase !== "commentary",
    ),
  );
  const finalIndexSet =
    explicitFinalIndices.size > 0
      ? explicitFinalIndices
      : nonCommentaryIndices.size > 0
        ? nonCommentaryIndices
        : new Set(candidateMessageIndices.slice(-1));

  const acc = createTurnPartAccumulator("openai", userText);

  for (const [index, item] of turn.outputItems.entries()) {
    acc.addOpaque(opaqueCharsInObject(item));
    if (item.role === "user") {
      acc.addSteer(
        item,
        typeof item.id === "string" ? item.id : `${turn.turnId}:steer:${index}`,
      );
      continue;
    }
    const itemType = typeof item.type === "string" ? item.type : "";

    if (itemType === "reasoning") {
      acc.addReasoning(
        typeof item.id === "string"
          ? item.id
          : `${turn.turnId}:reasoning:${index}`,
        item.summary,
        typeof item.encrypted_content === "string"
          ? item.encrypted_content.length
          : 0,
        false,
      );
      continue;
    }

    if (itemType === "message") {
      const phase: AssistantMessagePhase =
        item.phase === "commentary" || item.phase === "final_answer"
          ? item.phase
          : "unknown";
      acc.addAssistant(
        typeof item.id === "string"
          ? item.id
          : `${turn.turnId}:assistant:${index}`,
        item.content,
        !finalIndexSet.has(index) || phase === "commentary",
        phase,
      );
      continue;
    }

    if (itemType === "function_call_output") {
      const parsedResult = parseJsonObjectSafe(item.output);
      const rawResult: JsonValue | undefined =
        parsedResult ??
        (typeof item.output === "string" ? item.output : undefined);
      acc.addToolResult({
        callId:
          typeof item.call_id === "string" && item.call_id
            ? item.call_id
            : undefined,
        fallbackId: `${turn.turnId}:tool:${index}`,
        origin: "local",
        toolType: "function_result",
        ...(typeof item.name === "string" ? { explicitName: item.name } : {}),
        preservePrevName: true,
        failed: parsedResult?.ok === false,
        rawResult,
        descriptorResult: parsedResult,
        resultChars: plainCharsWithoutOpaqueState(item.output),
        opaqueStateChars: 0,
      });
      continue;
    }

    if (itemType.endsWith("_call")) {
      const isFunction = itemType === "function_call";
      const stepId =
        (typeof item.id === "string" && item.id) ||
        (typeof item.call_id === "string" && item.call_id) ||
        `${turn.turnId}:tool:${index}`;
      const callId =
        (typeof item.call_id === "string" && item.call_id) || stepId;
      const args = isJsonObject(item.action)
        ? item.action
        : parseJsonObjectSafe(item.arguments);
      acc.addToolCall({
        id: stepId,
        callId,
        origin: isFunction ? "local" : "hosted",
        toolType: itemType,
        ...(typeof item.name === "string" ? { explicitName: item.name } : {}),
        status: isFunction
          ? item.status === "failed"
            ? "failed"
            : turnActive
              ? "in_progress"
              : fallbackCompleted
                ? "completed"
                : "in_progress"
          : openAIToolStatus(item, fallbackCompleted),
        ...(args ? { args } : {}),
        argChars: isFunction
          ? plainCharsWithoutOpaqueState(item.name) +
            plainCharsWithoutOpaqueState(item.arguments)
          : plainCharsWithoutOpaqueState(item),
        opaqueStateChars: opaqueCharsInObject(item),
        ...(isFunction ? { registerKey: callId } : {}),
      });
    }
  }

  return acc.finish();
}
