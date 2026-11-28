import { collectCitations } from "./citations.js";
import {
  extractAnatomyText,
  opaqueCharsInObject,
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
import type { ResolvedTurn, ToolStatus } from "./types.js";
import { isJsonObject } from "./utils.js";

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

export function analyzeGeminiTurnSteps(
  turn: Pick<ResolvedTurn, "inputItems" | "outputItems" | "status" | "turnId">,
): {
  finalAnswers: FinalAnswerTurnPart[];
  metrics: TurnAnatomyMetrics;
  parts: TurnPart[];
  userInput: { chars: number; text: string };
} {
  const userText = turn.inputItems
    .filter((step) => step.type === "user_input")
    .map((step) => extractAnatomyText(step.content))
    .join("\n")
    .trim();

  const turnActive = turn.status === "queued" || turn.status === "in_progress";
  const lastBoundaryIdx = turn.outputItems.findLastIndex(
    (step) =>
      step.type === "user_input" ||
      (typeof step.type === "string" && GEMINI_TOOL_TYPES.has(step.type)),
  );
  const allModelIndices = turn.outputItems
    .map((step, idx) => (step.type === "model_output" ? idx : -1))
    .filter((idx) => idx >= 0);
  const afterBoundaryModelIndices = allModelIndices.filter(
    (idx) => idx > lastBoundaryIdx,
  );
  const finalModelIndexSet = new Set(
    afterBoundaryModelIndices.length > 0
      ? afterBoundaryModelIndices
      : allModelIndices.slice(-1),
  );

  const parts: TurnPart[] = [];
  const openCalls = new Map<string, number>();

  let reasoningSummaryChars = 0;
  let commentaryChars = 0;
  let steerCount = 0;
  let steerChars = 0;
  let toolCallCount = 0;
  let toolPayloadChars = 0;
  let finalAnswerChars = 0;
  let opaqueSignatureChars = 0;

  for (const [index, step] of turn.outputItems.entries()) {
    const stepSigLen = opaqueCharsInObject(step);
    opaqueSignatureChars += stepSigLen;
    const stepType = typeof step.type === "string" ? step.type : "";

    if (stepType === "user_input") {
      const steer = extractMidTurnSteerText(step, "gemini");
      if (steer) {
        steerCount += 1;
        steerChars += steer.cleanText.length;
        parts.push({
          kind: "steer",
          id: `${turn.turnId}:step:${index}`,
          text: steer.cleanText,
          rawText: steer.rawText,
          chars: steer.cleanText.length,
        });
      }
      continue;
    }

    if (stepType === "thought") {
      const summaryText = extractAnatomyText(step.summary).trim();
      reasoningSummaryChars += summaryText.length;
      if (summaryText || stepSigLen > 0) {
        parts.push({
          kind: "reasoning",
          id: `${turn.turnId}:step:${index}`,
          provider: "gemini",
          summaryText,
          summaryChars: summaryText.length,
          expandable: true,
          hasOpaqueState: stepSigLen > 0,
          opaqueStateChars: stepSigLen,
        });
      }
      continue;
    }

    if (stepType === "model_output") {
      const text = extractAnatomyText(step.content);
      if (!text) continue;
      const id = `${turn.turnId}:step:${index}`;
      if (!finalModelIndexSet.has(index)) {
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
          phase: "unknown",
          text,
          chars: text.length,
          citations: collectCitations(step.content),
        });
      }
      continue;
    }

    if (!GEMINI_TOOL_TYPES.has(stepType)) continue;

    if (stepType.endsWith("_result")) {
      const callId =
        typeof step.call_id === "string" && step.call_id
          ? step.call_id
          : undefined;
      const resultChars = plainCharsWithoutOpaqueState(step.result);
      toolPayloadChars += resultChars;
      const failed = step.is_error === true;
      const pairedIdx = callId ? openCalls.get(callId) : undefined;
      if (callId) openCalls.delete(callId);

      if (pairedIdx !== undefined) {
        const prev = parts[pairedIdx] as ToolExchangeTurnPart;
        const explicitName =
          typeof step.name === "string" ? step.name : prev.toolName;
        parts[pairedIdx] = {
          ...prev,
          toolType: stepType,
          toolName: resolveCanonicalToolName(stepType, explicitName),
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(step.result === undefined ? {} : { result: step.result }),
          resultChars,
          opaqueStateChars: prev.opaqueStateChars + stepSigLen,
          descriptor: extractToolActivityDescriptor({
            toolType: stepType,
            name: explicitName,
            ...(prev.arguments ? { arguments: prev.arguments } : {}),
            result: step.result,
          }),
        };
      } else {
        const explicitName =
          typeof step.name === "string" ? step.name : undefined;
        const toolName = resolveCanonicalToolName(stepType, explicitName);
        parts.push({
          kind: "tool_exchange",
          id: `${turn.turnId}:step:${index}`,
          callId: callId ?? `${turn.turnId}:step:${index}`,
          origin: stepType === "function_result" ? "local" : "hosted",
          toolType: stepType,
          toolName,
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(step.result === undefined ? {} : { result: step.result }),
          argChars: 0,
          resultChars,
          opaqueStateChars: stepSigLen,
          descriptor: extractToolActivityDescriptor({
            toolType: stepType,
            ...(explicitName ? { name: explicitName } : {}),
            result: step.result,
          }),
        });
      }
      continue;
    }

    toolCallCount += 1;
    const argChars =
      plainCharsWithoutOpaqueState(step.name) +
      plainCharsWithoutOpaqueState(step.arguments);
    toolPayloadChars += argChars;
    const isFunction = stepType === "function_call";
    const isError = step.is_error === true;
    const status: ToolStatus = isError
      ? "failed"
      : isFunction && turnActive
        ? "in_progress"
        : "completed";
    const args = isJsonObject(step.arguments) ? step.arguments : undefined;
    const explicitName = typeof step.name === "string" ? step.name : undefined;
    const toolName = resolveCanonicalToolName(stepType, explicitName);
    const rawId =
      typeof step.id === "string" && step.id
        ? step.id
        : `${turn.turnId}:step:${index}`;
    const listIndex = parts.length;
    parts.push({
      kind: "tool_exchange",
      id: `${turn.turnId}:step:${index}`,
      callId: rawId,
      origin: isFunction ? "local" : "hosted",
      toolType: stepType,
      toolName,
      status,
      isError,
      ...(args ? { arguments: args } : {}),
      argChars,
      resultChars: 0,
      opaqueStateChars: stepSigLen,
      descriptor: extractToolActivityDescriptor({
        toolType: stepType,
        ...(explicitName ? { name: explicitName } : {}),
        ...(args ? { arguments: args } : {}),
      }),
    });
    if (typeof step.id === "string" && step.id) {
      openCalls.set(step.id, listIndex);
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
