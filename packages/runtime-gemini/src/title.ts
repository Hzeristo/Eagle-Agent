import type { Interactions } from "@google/genai";
import {
  isJsonObject,
  sanitizeGeneratedTitle,
  SESSION_TITLE_INSTRUCTIONS,
  type JsonObject,
} from "@mas-chat/protocol";
import { stepText } from "./reducer.js";
import {
  createGoogleInteractionsTransport,
  type GeminiStreamingParams,
} from "./transport.js";

export interface GeminiTitleGeneratorConfig {
  apiKey: string;
  baseURL: string;
  createStream?: (
    request: GeminiStreamingParams,
    signal?: AbortSignal,
  ) => Promise<AsyncIterable<JsonObject>>;
  model: string;
  timeoutMs?: number;
}

export interface TitlePromptSlice {
  assistantText: string;
  userText: string;
}

const DEFAULT_TITLE_TIMEOUT_MS = 20_000;

export function createGeminiTitleGenerator(config: GeminiTitleGeneratorConfig) {
  let defaultTransport:
    | ReturnType<typeof createGoogleInteractionsTransport>
    | undefined;
  const openStream =
    config.createStream ??
    ((request: GeminiStreamingParams, signal?: AbortSignal) => {
      defaultTransport ??= createGoogleInteractionsTransport(
        config.apiKey,
        config.baseURL,
        config.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS,
      );
      return defaultTransport.createStream(request, signal);
    });

  return async function generateGeminiTitle(
    slice: TitlePromptSlice,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const prompt = [
      `用户提问：\n${slice.userText.trim().slice(0, 600)}`,
      `助手回答摘录：\n${slice.assistantText.trim().slice(0, 1000)}`,
    ].join("\n\n");

    const stream = await openStream(
      {
        model: config.model,
        system_instruction: SESSION_TITLE_INSTRUCTIONS,
        input: [
          {
            type: "user_input",
            content: [{ type: "text", text: prompt }],
          },
        ] as unknown as Interactions.Step[],
        stream: true,
        store: false,
        background: false,
        generation_config: {
          thinking_level: "low",
          thinking_summaries: "none",
          max_output_tokens: 512,
        },
        tools: [],
      },
      signal,
    );

    const modelStepIndices = new Set<number>();
    let streamed = "";
    let snapshotText = "";

    for await (const event of stream) {
      if (
        event.event_type === "step.start" &&
        typeof event.index === "number" &&
        isJsonObject(event.step) &&
        event.step.type === "model_output"
      ) {
        modelStepIndices.add(event.index);
        streamed += stepText(event.step.content);
      } else if (
        event.event_type === "step.delta" &&
        typeof event.index === "number" &&
        modelStepIndices.has(event.index) &&
        isJsonObject(event.delta) &&
        event.delta.type === "text" &&
        typeof event.delta.text === "string"
      ) {
        streamed += event.delta.text;
      } else if (
        event.event_type === "interaction.completed" &&
        isJsonObject(event.interaction) &&
        Array.isArray(event.interaction.steps)
      ) {
        snapshotText = event.interaction.steps
          .filter(
            (step): step is JsonObject =>
              isJsonObject(step) && step.type === "model_output",
          )
          .map((step) => stepText(step.content))
          .join("");
      }
    }

    return sanitizeGeneratedTitle(snapshotText || streamed);
  };
}
