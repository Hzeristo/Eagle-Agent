import { Effect } from "effect";
import OpenAI from "openai";
import {
  formatTurnDigestPrompt,
  normalizeTokenUsage,
  sanitizeGeneratedDigest,
  tryPromiseEffect,
  TURN_DIGEST_INSTRUCTIONS,
  type SidecarGeneratedText,
  type TurnDigestPromptSlice,
} from "@mas-chat/protocol";

export interface OpenAIDigestGeneratorConfig {
  apiKey: string;
  baseURL: string;
  model: string;
  timeoutMs?: number;
}

export function createOpenAIDigestGenerator(
  config: OpenAIDigestGeneratorConfig,
): (
  slice: TurnDigestPromptSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratedText | undefined> {
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    maxRetries: 0,
    timeout: config.timeoutMs ?? 30_000,
  });

  return (slice: TurnDigestPromptSlice, signal?: AbortSignal) =>
    Effect.runPromise(
      tryPromiseEffect(() =>
        client.responses.create(
          {
            model: config.model,
            store: false,
            stream: false,
            instructions: TURN_DIGEST_INSTRUCTIONS,
            input: formatTurnDigestPrompt(slice),
            max_output_tokens: 4096,
          },
          ...(signal ? [{ signal }] : []),
        ),
      ).pipe(
        Effect.map((response) => {
          const clean = sanitizeGeneratedDigest(response.output_text ?? "");
          if (!clean) return undefined;
          const usage = normalizeTokenUsage(response.usage, "openai");
          return { text: clean, ...(usage === undefined ? {} : { usage }) };
        }),
      ),
    );
}
