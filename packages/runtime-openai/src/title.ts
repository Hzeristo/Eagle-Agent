import OpenAI from "openai";
import {
  sanitizeGeneratedTitle,
  SESSION_TITLE_INSTRUCTIONS,
} from "@mas-chat/protocol";

export interface OpenAITitleGeneratorConfig {
  apiKey: string;
  baseURL: string;
  model: string;
  timeoutMs?: number;
}

export interface OpenAITitlePromptSlice {
  assistantText: string;
  userText: string;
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
    slice: OpenAITitlePromptSlice,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const prompt = [
      `用户提问：\n${slice.userText.trim().slice(0, 600)}`,
      `助手回答摘录：\n${slice.assistantText.trim().slice(0, 1000)}`,
    ].join("\n\n");

    const response = await client.responses.create(
      {
        model: config.model,
        store: false,
        stream: false,
        instructions: SESSION_TITLE_INSTRUCTIONS,
        input: prompt,
        max_output_tokens: 256,
      },
      ...(signal ? [{ signal }] : []),
    );

    return sanitizeGeneratedTitle(response.output_text ?? "");
  };
}
