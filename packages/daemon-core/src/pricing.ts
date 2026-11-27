import type { BackendProvider, TokenUsage } from "@mas-chat/protocol";

export interface ModelRateCard {
  readonly cachedInputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
  readonly uncachedInputPerMillionUsd: number;
}

const DEFAULT_MODEL_RATES: Readonly<Record<string, ModelRateCard>> = {
  "gpt-6-astra": {
    uncachedInputPerMillionUsd: 2.5,
    cachedInputPerMillionUsd: 0.25,
    outputPerMillionUsd: 10.0,
  },
  "gemini-4-argon": {
    uncachedInputPerMillionUsd: 2.0,
    cachedInputPerMillionUsd: 0.1,
    outputPerMillionUsd: 12.0,
  },
  "gemini-4-carbon": {
    uncachedInputPerMillionUsd: 1.25,
    cachedInputPerMillionUsd: 0.0625,
    outputPerMillionUsd: 5.0,
  },
  "gemini-4-hydrogen": {
    uncachedInputPerMillionUsd: 0.15,
    cachedInputPerMillionUsd: 0.015,
    outputPerMillionUsd: 0.6,
  },
};

const FALLBACK_PROVIDER_RATES: Readonly<Record<BackendProvider, ModelRateCard>> = {
  openai: {
    uncachedInputPerMillionUsd: 2.5,
    cachedInputPerMillionUsd: 0.25,
    outputPerMillionUsd: 10.0,
  },
  gemini: {
    uncachedInputPerMillionUsd: 2.0,
    cachedInputPerMillionUsd: 0.1,
    outputPerMillionUsd: 10.0,
  },
};

/**
 * Pure deterministic cost estimator for 3D ledger accounting and Worker daily spend circuit breaking.
 */
export function estimateUsageCostUsd(
  provider: BackendProvider,
  model: string,
  usage: TokenUsage,
  customRates?: Readonly<Record<string, ModelRateCard>>,
): number {
  const rate =
    customRates?.[model] ??
    DEFAULT_MODEL_RATES[model] ??
    FALLBACK_PROVIDER_RATES[provider];

  const cached = Math.max(
    0,
    Math.min(usage.inputTokens, usage.cachedInputTokens),
  );
  const uncached = Math.max(0, usage.inputTokens - cached);
  const billedOut =
    Math.max(0, usage.visibleOutputTokens) +
    Math.max(0, usage.reasoningTokens) +
    Math.max(0, usage.toolUseTokens);

  const usd =
    (uncached / 1_000_000) * rate.uncachedInputPerMillionUsd +
    (cached / 1_000_000) * rate.cachedInputPerMillionUsd +
    (billedOut / 1_000_000) * rate.outputPerMillionUsd;

  return Math.round(usd * 1e8) / 1e8;
}
