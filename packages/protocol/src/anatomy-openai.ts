import { collectCitations } from "./citations.js";
import {
  extractAnatomyText,
  opaqueCharsInObject,
  parseJsonObjectSafe,
  plainCharsWithoutOpaqueState,
  type FinalAnswerTurnPart,
  type ToolExchangeTurnPart,
  type TurnAnatomyMetrics,
  type TurnPart,
} from "./anatomy.js";
import { extractMidTurnSteerText } from "./steer-codec.js";
import {
  extractToolActivityDescriptor,
  resolveCanonicalToolName,
} from "./tool-specs.js";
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
  if (
    status === "searching" ||
    status === "completed" ||
    status === "failed" ||
    status === "in_progress"
  ) {
    return status;
  }
  return fallbackCompleted ? "completed" : "in_progress";
}

export function analyzeOpenAITurnItems(
  turn: Pick<
    ResolvedTurn,
    "inputItems" | "outputItems" | "response" | "status" | "turnId"
  >,
): {
  finalAnswers: FinalAnswerTurnPart[];
  metrics: TurnAnatomyMetrics;
  parts: TurnPart[];
  userInput: { chars: number; text: string };
} {
  const userText = turn.inputItems
    .filter((item) => item.role === "user")
    .map((item) => extractAnatomyText(item.content))
    .join("\n")
    .trim();

  const turnActive = turn.status === "queued" || turn.status === "in_progress";
  const fallbackCompleted =
    turn.status === "completed" && turn.response?.localStop !== true;

  const parts: TurnPart[] = [];
  const openCalls = new Map<string, number>();

  const lastSteerIdx = turn.outputItems.findLastIndex(
    (item) => item.role === "user",
  );
  const messageIndices: number[] = [];
  for (let i = 0; i < turn.outputItems.length; i += 1) {
    const item = turn.outputItems[i]!;
    if (item.type !== "message") continue;
    messageIndices.push(i);
  }
  const postSteerMessages = messageIndices.filter((idx) => idx > lastSteerIdx);
  const candidateMessageIndices =
    postSteerMessages.length > 0 ? postSteerMessages : messageIndices;
  const explicitFinalIndices = new Set<number>();
  const nonCommentaryIndices = new Set<number>();
  for (const i of candidateMessageIndices) {
    const item = turn.outputItems[i]!;
    if (item.phase === "final_answer") explicitFinalIndices.add(i);
    if (item.phase !== "commentary") nonCommentaryIndices.add(i);
  }
  const finalIndexSet =
    explicitFinalIndices.size > 0
      ? explicitFinalIndices
      : nonCommentaryIndices.size > 0
        ? nonCommentaryIndices
        : new Set(candidateMessageIndices.slice(-1));

  let reasoningSummaryChars = 0;
  let commentaryChars = 0;
  let steerCount = 0;
  let steerChars = 0;
  let toolCallCount = 0;
  let toolPayloadChars = 0;
  let finalAnswerChars = 0;
  let opaqueSignatureChars = 0;

  for (const [index, item] of turn.outputItems.entries()) {
    opaqueSignatureChars += opaqueCharsInObject(item);
    if (item.role === "user") {
      const steer = extractMidTurnSteerText(item, "openai");
      if (steer) {
        steerCount += 1;
        steerChars += steer.cleanText.length;
        parts.push({
          kind: "steer",
          id:
            typeof item.id === "string"
              ? item.id
              : `${turn.turnId}:steer:${index}`,
          text: steer.cleanText,
          rawText: steer.rawText,
          chars: steer.cleanText.length,
        });
      }
      continue;
    }
    const itemType = typeof item.type === "string" ? item.type : "";

    if (itemType === "reasoning") {
      const summaryText = extractAnatomyText(item.summary).trim();
      const encLen =
        typeof item.encrypted_content === "string"
          ? item.encrypted_content.length
          : 0;
      reasoningSummaryChars += summaryText.length;
      if (summaryText || encLen > 0) {
        parts.push({
          kind: "reasoning",
          id:
            typeof item.id === "string"
              ? item.id
              : `${turn.turnId}:reasoning:${index}`,
          provider: "openai",
          summaryText,
          summaryChars: summaryText.length,
          expandable: false,
          hasOpaqueState: encLen > 0,
          opaqueStateChars: encLen,
        });
      }
      continue;
    }

    if (itemType === "message") {
      const text = extractAnatomyText(item.content);
      if (text === "") continue;
      const id =
        typeof item.id === "string"
          ? item.id
          : `${turn.turnId}:assistant:${index}`;
      const phase: AssistantMessagePhase =
        item.phase === "commentary" || item.phase === "final_answer"
          ? item.phase
          : "unknown";
      if (!finalIndexSet.has(index) || phase === "commentary") {
        commentaryChars += text.length;
        parts.push({
          kind: "commentary",
          id,
          text,
          chars: text.length,
        });
      } else {
        finalAnswerChars += text.length;
        parts.push({
          kind: "final_answer",
          id,
          phase,
          text,
          chars: text.length,
          citations: collectCitations(item.content),
        });
      }
      continue;
    }

    if (itemType === "function_call_output") {
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const resultChars = plainCharsWithoutOpaqueState(item.output);
      toolPayloadChars += resultChars;
      const parsedResult = parseJsonObjectSafe(item.output);
      const rawResult: JsonValue | undefined =
        parsedResult ??
        (typeof item.output === "string" ? item.output : undefined);
      const failed = parsedResult?.ok === false;
      const pairedIdx = callId ? openCalls.get(callId) : undefined;
      if (callId) openCalls.delete(callId);

      if (pairedIdx !== undefined) {
        const prev = parts[pairedIdx] as ToolExchangeTurnPart;
        const explicitName =
          typeof item.name === "string" ? item.name : prev.toolName;
        parts[pairedIdx] = {
          ...prev,
          toolName: explicitName,
          toolType: "function_result",
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(rawResult === undefined ? {} : { result: rawResult }),
          resultChars,
          descriptor: extractToolActivityDescriptor({
            toolType: "function_result",
            name: explicitName,
            ...(prev.arguments ? { arguments: prev.arguments } : {}),
            result: parsedResult,
          }),
        };
      } else {
        const toolName = resolveCanonicalToolName(
          "function_result",
          typeof item.name === "string" ? item.name : undefined,
        );
        parts.push({
          kind: "tool_exchange",
          id: `${turn.turnId}:tool:${index}`,
          callId: callId || `${turn.turnId}:tool:${index}`,
          origin: "local",
          toolType: "function_result",
          toolName,
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(rawResult === undefined ? {} : { result: rawResult }),
          argChars: 0,
          resultChars,
          opaqueStateChars: 0,
          descriptor: extractToolActivityDescriptor({
            toolType: "function_result",
            name: toolName,
            result: parsedResult,
          }),
        });
      }
      continue;
    }

    if (itemType.endsWith("_call")) {
      const isFunction = itemType === "function_call";
      toolCallCount += 1;
      const argChars = isFunction
        ? plainCharsWithoutOpaqueState(item.name) +
          plainCharsWithoutOpaqueState(item.arguments)
        : plainCharsWithoutOpaqueState(item);
      toolPayloadChars += argChars;

      const status: ToolStatus = isFunction
        ? item.status === "failed"
          ? "failed"
          : turnActive
            ? "in_progress"
            : fallbackCompleted
              ? "completed"
              : "in_progress"
        : openAIToolStatus(item, fallbackCompleted);
      const args = isJsonObject(item.action)
        ? item.action
        : parseJsonObjectSafe(item.arguments);
      const explicitName =
        typeof item.name === "string" ? item.name : undefined;
      const toolName = resolveCanonicalToolName(itemType, explicitName);
      const stepId =
        (typeof item.id === "string" && item.id) ||
        (typeof item.call_id === "string" && item.call_id) ||
        `${turn.turnId}:tool:${index}`;
      const callId =
        (typeof item.call_id === "string" && item.call_id) || stepId;
      const listIndex = parts.length;
      parts.push({
        kind: "tool_exchange",
        id: stepId,
        callId,
        origin: isFunction ? "local" : "hosted",
        toolType: itemType,
        toolName,
        status,
        isError: status === "failed",
        ...(args ? { arguments: args } : {}),
        argChars,
        resultChars: 0,
        opaqueStateChars: opaqueCharsInObject(item),
        descriptor: extractToolActivityDescriptor({
          toolType: itemType,
          ...(explicitName ? { name: explicitName } : {}),
          ...(args ? { arguments: args } : {}),
        }),
      });
      if (isFunction) {
        openCalls.set(callId, listIndex);
      }
    }
  }

  const finalAnswers = parts.filter(
    (part): part is FinalAnswerTurnPart => part.kind === "final_answer",
  );
  const scaffoldingChars =
    toolPayloadChars + reasoningSummaryChars + commentaryChars;
  return {
    userInput: { text: userText, chars: userText.length },
    parts,
    finalAnswers,
    metrics: {
      userChars: userText.length,
      steerCount,
      steerChars,
      reasoningSummaryChars,
      commentaryChars,
      toolCallCount,
      toolPayloadChars,
      scaffoldingChars,
      finalAnswerChars,
      plainTotalChars:
        userText.length + steerChars + scaffoldingChars + finalAnswerChars,
      opaqueSignatureChars,
      hasTools: toolCallCount > 0 || toolPayloadChars > 0,
    },
  };
}
