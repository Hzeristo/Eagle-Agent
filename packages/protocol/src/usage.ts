import type { BackendProvider, JsonObject } from "./index.js";
import { isJsonObject } from "./utils.js";

/**
 * Canonical single-call token ledger satisfying a provider-independent billing invariant:
 * - `uncachedInputTokens = inputTokens - cachedInputTokens`
 * - `billedOutputTokens = visibleOutputTokens + reasoningTokens`
 */
export interface TokenUsage {
  cachedInputTokens: number;
  inputTokens: number;
  reasoningTokens: number;
  toolUseTokens: number;
  totalTokens: number;
  visibleOutputTokens: number;
}

export interface TurnUsage {
  interactions: TokenUsage[];
  totals: TokenUsage;
}

export interface SidecarGeneratedText {
  text: string;
  usage?: TokenUsage;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0
    ? Math.trunc(value)
    : 0;
}

export function isValidTokenUsage(value: unknown): value is TokenUsage {
  return (
    isJsonObject(value) &&
    typeof value.inputTokens === "number" &&
    Number.isSafeInteger(value.inputTokens) &&
    value.inputTokens >= 0 &&
    typeof value.cachedInputTokens === "number" &&
    Number.isSafeInteger(value.cachedInputTokens) &&
    value.cachedInputTokens >= 0 &&
    typeof value.visibleOutputTokens === "number" &&
    Number.isSafeInteger(value.visibleOutputTokens) &&
    value.visibleOutputTokens >= 0 &&
    typeof value.reasoningTokens === "number" &&
    Number.isSafeInteger(value.reasoningTokens) &&
    value.reasoningTokens >= 0 &&
    typeof value.toolUseTokens === "number" &&
    Number.isSafeInteger(value.toolUseTokens) &&
    value.toolUseTokens >= 0 &&
    typeof value.totalTokens === "number" &&
    Number.isSafeInteger(value.totalTokens) &&
    value.totalTokens >= 0
  );
}

export function isValidTurnUsage(value: unknown): value is TurnUsage {
  return (
    isJsonObject(value) &&
    Array.isArray(value.interactions) &&
    value.interactions.length > 0 &&
    value.interactions.every(isValidTokenUsage) &&
    isValidTokenUsage(value.totals)
  );
}

/**
 * Normalizes heterogeneous OpenAI Responses / Gemini Interactions raw `usage` payloads once at
 * the boundary so downstream storage, analytics, and billing equations never branch by vendor:
 * - Gemini `total_output_tokens` excludes `total_thought_tokens`.
 * - OpenAI `output_tokens` includes `output_tokens_details.reasoning_tokens` (subtracted here).
 * - Both providers include cached tokens inside total input tokens.
 */
export function normalizeTokenUsage(
  raw: unknown,
  provider: BackendProvider,
): TokenUsage | undefined {
  if (!isJsonObject(raw)) return undefined;

  if (provider === "gemini") {
    const hasAnyField =
      raw.total_tokens !== undefined ||
      raw.total_input_tokens !== undefined ||
      raw.total_output_tokens !== undefined ||
      raw.total_thought_tokens !== undefined;
    if (!hasAnyField) return undefined;

    const inputTokens = nonNegativeInt(raw.total_input_tokens);
    const cachedInputTokens = Math.min(
      inputTokens,
      nonNegativeInt(raw.total_cached_tokens),
    );
    const visibleOutputTokens = nonNegativeInt(raw.total_output_tokens);
    const reasoningTokens = nonNegativeInt(raw.total_thought_tokens);
    const toolUseTokens = nonNegativeInt(raw.total_tool_use_tokens);
    const computedTotal =
      inputTokens + visibleOutputTokens + reasoningTokens + toolUseTokens;
    const totalTokens =
      raw.total_tokens !== undefined
        ? Math.max(computedTotal, nonNegativeInt(raw.total_tokens))
        : computedTotal;

    return {
      inputTokens,
      cachedInputTokens,
      visibleOutputTokens,
      reasoningTokens,
      toolUseTokens,
      totalTokens,
    };
  }

  // OpenAI Responses API (`usage: { input_tokens, input_tokens_details, output_tokens, output_tokens_details, total_tokens }`)
  const hasOpenAIField =
    raw.total_tokens !== undefined ||
    raw.input_tokens !== undefined ||
    raw.output_tokens !== undefined;
  if (!hasOpenAIField) return undefined;

  const inputTokens = nonNegativeInt(raw.input_tokens);
  const inputDetails = isJsonObject(raw.input_tokens_details)
    ? raw.input_tokens_details
    : undefined;
  const cachedInputTokens = Math.min(
    inputTokens,
    nonNegativeInt(inputDetails?.cached_tokens),
  );
  const rawOutputTokens = nonNegativeInt(raw.output_tokens);
  const outputDetails = isJsonObject(raw.output_tokens_details)
    ? raw.output_tokens_details
    : undefined;
  const reasoningTokens = Math.min(
    rawOutputTokens,
    nonNegativeInt(outputDetails?.reasoning_tokens),
  );
  const visibleOutputTokens = Math.max(0, rawOutputTokens - reasoningTokens);
  const computedTotal = inputTokens + visibleOutputTokens + reasoningTokens;
  const totalTokens =
    raw.total_tokens !== undefined
      ? Math.max(computedTotal, nonNegativeInt(raw.total_tokens))
      : computedTotal;

  return {
    inputTokens,
    cachedInputTokens,
    visibleOutputTokens,
    reasoningTokens,
    toolUseTokens: 0,
    totalTokens,
  };
}

export function emptyTokenUsage(): TokenUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    visibleOutputTokens: 0,
    reasoningTokens: 0,
    toolUseTokens: 0,
    totalTokens: 0,
  };
}

export function sumTokenUsages(usages: readonly TokenUsage[]): TokenUsage {
  const acc = emptyTokenUsage();
  for (const u of usages) {
    acc.inputTokens += u.inputTokens;
    acc.cachedInputTokens += u.cachedInputTokens;
    acc.visibleOutputTokens += u.visibleOutputTokens;
    acc.reasoningTokens += u.reasoningTokens;
    acc.toolUseTokens += u.toolUseTokens;
    acc.totalTokens += u.totalTokens;
  }
  return acc;
}

export function summarizeTurnUsage(
  slots: readonly (TokenUsage | null | undefined)[],
): TurnUsage | undefined {
  const interactions = slots.filter(
    (entry): entry is TokenUsage => entry !== null && entry !== undefined,
  );
  if (interactions.length === 0) return undefined;
  return {
    interactions,
    totals: sumTokenUsages(interactions),
  };
}

/**
 * Strips echoed `output` (OpenAI) and `steps` (Gemini snapshot retrieve) from terminal
 * response envelopes so `TurnCommittedRecord.response` never duplicates `outputItems`.
 */
export function stripRedundantResponseItems(
  response: JsonObject | undefined,
): JsonObject | undefined {
  if (!response) return undefined;
  if (!("output" in response) && !("steps" in response)) {
    return response;
  }
  const { output: _output, steps: _steps, ...slim } = response;
  return slim;
}
