import { Effect } from "effect";
import OpenAI from "openai";
import {
  formatSessionTitlePrompt,
  formatTurnDigestPrompt,
  normalizeTokenUsage,
  sanitizeGeneratedDigest,
  sanitizeGeneratedTitle,
  SESSION_TITLE_INSTRUCTIONS,
  tryPromiseEffect,
  TURN_DIGEST_INSTRUCTIONS,
  type SessionTitlePromptSlice,
  type SidecarGeneratedText,
  type TurnDigestPromptSlice,
} from "@mas-chat/protocol";

export interface OpenAITitleGeneratorConfig {
  apiKey: string;
  baseURL: string;
  model: string;
  timeoutMs?: number;
}

function createOpenAISidecarGenerator<TSlice>(
  config: OpenAITitleGeneratorConfig,
  spec: {
    readonly defaultTimeoutMs: number;
    readonly formatPrompt: (slice: TSlice) => string;
    readonly instructions: string;
    readonly maxOutputTokens: number;
    readonly sanitize: (raw: string) => string | undefined;
  },
): (
  slice: TSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratedText | undefined> {
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    maxRetries: 0,
    timeout: config.timeoutMs ?? spec.defaultTimeoutMs,
  });

  return (slice: TSlice, signal?: AbortSignal) =>
    Effect.runPromise(
      tryPromiseEffect(() =>
        client.responses.create(
          {
            model: config.model,
            store: false,
            stream: false,
            instructions: spec.instructions,
            input: spec.formatPrompt(slice),
            max_output_tokens: spec.maxOutputTokens,
          },
          ...(signal ? [{ signal }] : []),
        ),
      ).pipe(
        Effect.map((response) => {
          const clean = spec.sanitize(response.output_text ?? "");
          if (!clean) return undefined;
          const usage = normalizeTokenUsage(response.usage, "openai");
          return { text: clean, ...(usage === undefined ? {} : { usage }) };
        }),
      ),
    );
}

export function createOpenAITitleGenerator(
  config: OpenAITitleGeneratorConfig,
): (
  slice: SessionTitlePromptSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratedText | undefined> {
  return createOpenAISidecarGenerator(config, {
    defaultTimeoutMs: 20_000,
    instructions: SESSION_TITLE_INSTRUCTIONS,
    formatPrompt: formatSessionTitlePrompt,
    maxOutputTokens: 1024,
    sanitize: sanitizeGeneratedTitle,
  });
}

export function createOpenAIDigestGenerator(
  config: OpenAITitleGeneratorConfig,
): (
  slice: TurnDigestPromptSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratedText | undefined> {
  return createOpenAISidecarGenerator(config, {
    defaultTimeoutMs: 30_000,
    instructions: TURN_DIGEST_INSTRUCTIONS,
    formatPrompt: formatTurnDigestPrompt,
    maxOutputTokens: 4096,
    sanitize: sanitizeGeneratedDigest,
  });
}
