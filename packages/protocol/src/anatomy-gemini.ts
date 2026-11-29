import {
  createTurnPartAccumulator,
  extractAnatomyText,
  opaqueCharsInObject,
  plainCharsWithoutOpaqueState,
  type AnalyzedProviderTurn,
} from "./anatomy.js";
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
): AnalyzedProviderTurn {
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
  const afterBoundary = allModelIndices.filter((idx) => idx > lastBoundaryIdx);
  const finalModelIndexSet = new Set(
    afterBoundary.length > 0 ? afterBoundary : allModelIndices.slice(-1),
  );

  const acc = createTurnPartAccumulator("gemini", userText);

  for (const [index, step] of turn.outputItems.entries()) {
    const stepSigLen = opaqueCharsInObject(step);
    acc.addOpaque(stepSigLen);
    const stepType = typeof step.type === "string" ? step.type : "";
    const stepId = `${turn.turnId}:step:${index}`;

    if (stepType === "user_input") {
      acc.addSteer(step, stepId);
      continue;
    }
    if (stepType === "thought") {
      acc.addReasoning(stepId, step.summary, stepSigLen, true);
      continue;
    }
    if (stepType === "model_output") {
      acc.addAssistant(
        stepId,
        step.content,
        !finalModelIndexSet.has(index),
        "unknown",
      );
      continue;
    }
    if (!GEMINI_TOOL_TYPES.has(stepType)) continue;

    if (stepType.endsWith("_result")) {
      acc.addToolResult({
        callId:
          typeof step.call_id === "string" && step.call_id
            ? step.call_id
            : undefined,
        fallbackId: stepId,
        origin: stepType === "function_result" ? "local" : "hosted",
        toolType: stepType,
        ...(typeof step.name === "string" ? { explicitName: step.name } : {}),
        failed: step.is_error === true,
        rawResult: step.result,
        descriptorResult: step.result,
        resultChars: plainCharsWithoutOpaqueState(step.result),
        opaqueStateChars: stepSigLen,
      });
      continue;
    }

    const isFunction = stepType === "function_call";
    const status: ToolStatus =
      step.is_error === true
        ? "failed"
        : isFunction && turnActive
          ? "in_progress"
          : "completed";
    const rawId =
      typeof step.id === "string" && step.id ? step.id : stepId;
    acc.addToolCall({
      id: stepId,
      callId: rawId,
      origin: isFunction ? "local" : "hosted",
      toolType: stepType,
      ...(typeof step.name === "string" ? { explicitName: step.name } : {}),
      status,
      ...(isJsonObject(step.arguments) ? { args: step.arguments } : {}),
      argChars:
        plainCharsWithoutOpaqueState(step.name) +
        plainCharsWithoutOpaqueState(step.arguments),
      opaqueStateChars: stepSigLen,
      ...(typeof step.id === "string" && step.id
        ? { registerKey: step.id }
        : {}),
    });
  }

  return acc.finish();
}
