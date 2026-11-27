import OpenAI from "openai";
import {
  formatSessionTitlePrompt,
  formatTurnDigestPrompt,
  normalizeTokenUsage,
  sanitizeGeneratedDigest,
  sanitizeGeneratedTitle,
  SESSION_TITLE_INSTRUCTIONS,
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

const DEFAULT_TITLE_TIMEOUT_MS = 20_000;

export function createOpenAITitleGenerator(config: OpenAITitleGeneratorConfig) {
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    maxRetries: 0,
    timeout: config.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS,
  });

  return async function generateOpenAITitle(
    slice: SessionTitlePromptSlice,
    signal?: AbortSignal,
  ): Promise<SidecarGeneratedText | undefined> {
    const response = await client.responses.create(
      {
        model: config.model,
        store: false,
        stream: false,
        instructions: SESSION_TITLE_INSTRUCTIONS,
        input: formatSessionTitlePrompt(slice),
        max_output_tokens: 1024,
      },
      ...(signal ? [{ signal }] : []),
    );

    const clean = sanitizeGeneratedTitle(response.output_text ?? "");
    if (!clean) return undefined;
    const usage = normalizeTokenUsage(response.usage, "openai");
    return { text: clean, ...(usage === undefined ? {} : { usage }) };
  };
}

const DEFAULT_DIGEST_TIMEOUT_MS = 30_000;

export function createOpenAIDigestGenerator(config: OpenAITitleGeneratorConfig) {
  const client = new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    maxRetries: 0,
    timeout: config.timeoutMs ?? DEFAULT_DIGEST_TIMEOUT_MS,
  });

  return async function generateOpenAIDigest(
    slice: TurnDigestPromptSlice,
    signal?: AbortSignal,
  ): Promise<SidecarGeneratedText | undefined> {
    const response = await client.responses.create(
      {
        model: config.model,
        store: false,
        stream: false,
        instructions: TURN_DIGEST_INSTRUCTIONS,
        input: formatTurnDigestPrompt(slice),
        max_output_tokens: 4096,
      },
      ...(signal ? [{ signal }] : []),
    );

    const clean = sanitizeGeneratedDigest(response.output_text ?? "");
    if (!clean) return undefined;
    const usage = normalizeTokenUsage(response.usage, "openai");
    return { text: clean, ...(usage === undefined ? {} : { usage }) };
  };
}
