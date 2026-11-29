import * as Schema from "effect/Schema";
import type { BackendProvider, JsonObject } from "./index.js";
import { isJsonObject } from "./utils.js";

const SafeNonNegInt = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
).pipe(
  Schema.refine((n): n is number => Number.isSafeInteger(n)),
);

/**
 * Canonical single-call token ledger `Effect.Schema` SSOT:
 * - `uncachedInputTokens = inputTokens - cachedInputTokens`
 * - `billedOutputTokens = visibleOutputTokens + reasoningTokens`
 */
export const TokenUsageSchema: Schema.Codec<TokenUsage> = Schema.Struct({
  cachedInputTokens: SafeNonNegInt,
  inputTokens: SafeNonNegInt,
  reasoningTokens: SafeNonNegInt,
  toolUseTokens: SafeNonNegInt,
  totalTokens: SafeNonNegInt,
  visibleOutputTokens: SafeNonNegInt,
});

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

export const TurnUsageSchema: Schema.Codec<TurnUsage> = Schema.Struct({
  interactions: Schema.Array(TokenUsageSchema).check(Schema.isMinLength(1)),
  totals: TokenUsageSchema,
}) as unknown as Schema.Codec<TurnUsage>;

export interface SidecarGeneratedText {
  text: string;
  usage?: TokenUsage;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

export const isValidTokenUsage: (value: unknown) => value is TokenUsage =
  Schema.is(TokenUsageSchema);

export const isValidTurnUsage: (value: unknown) => value is TurnUsage =
  Schema.is(TurnUsageSchema);

export function normalizeTokenUsage(
  raw: unknown,
  provider: BackendProvider,
): TokenUsage | undefined {
  if (!isJsonObject(raw)) return undefined;

  if (provider === "gemini") {
    if (
      raw.total_tokens === undefined &&
      raw.total_input_tokens === undefined &&
      raw.total_output_tokens === undefined &&
      raw.total_thought_tokens === undefined
    ) {
      return undefined;
    }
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
    return {
      inputTokens,
      cachedInputTokens,
      visibleOutputTokens,
      reasoningTokens,
      toolUseTokens,
      totalTokens:
        raw.total_tokens !== undefined
          ? Math.max(computedTotal, nonNegativeInt(raw.total_tokens))
          : computedTotal,
    };
  }

  if (
    raw.total_tokens === undefined &&
    raw.input_tokens === undefined &&
    raw.output_tokens === undefined
  ) {
    return undefined;
  }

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

  return {
    inputTokens,
    cachedInputTokens,
    visibleOutputTokens,
    reasoningTokens,
    toolUseTokens: 0,
    totalTokens:
      raw.total_tokens !== undefined
        ? Math.max(computedTotal, nonNegativeInt(raw.total_tokens))
        : computedTotal,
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
  return interactions.length === 0
    ? undefined
    : { interactions, totals: sumTokenUsages(interactions) };
}

export function stripRedundantResponseItems(
  response: JsonObject | undefined,
): JsonObject | undefined {
  if (!response || (!("output" in response) && !("steps" in response))) {
    return response;
  }
  const { output: _output, steps: _steps, ...slim } = response;
  return slim;
}
