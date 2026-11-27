import type { Interactions } from "@google/genai";
import {
  formatTurnDigestPrompt,
  isJsonObject,
  normalizeTokenUsage,
  sanitizeGeneratedDigest,
  sanitizeGeneratedTitle,
  SESSION_TITLE_INSTRUCTIONS,
  TURN_DIGEST_INSTRUCTIONS,
  type JsonObject,
  type SidecarGeneratedText,
  type TokenUsage,
  type TurnDigestPromptSlice,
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
const DEFAULT_DIGEST_TIMEOUT_MS = 30_000;

function createSidecarStreamOpener(
  config: GeminiTitleGeneratorConfig,
  defaultTimeoutMs: number,
) {
  let defaultTransport:
    | ReturnType<typeof createGoogleInteractionsTransport>
    | undefined;
  return (
    config.createStream ??
    ((request: GeminiStreamingParams, signal?: AbortSignal) => {
      defaultTransport ??= createGoogleInteractionsTransport(
        config.apiKey,
        config.baseURL,
        config.timeoutMs ?? defaultTimeoutMs,
      );
      return defaultTransport.createStream(request, signal);
    })
  );
}

async function runGeminiSidecarText(
  openStream: (
    request: GeminiStreamingParams,
    signal?: AbortSignal,
  ) => Promise<AsyncIterable<JsonObject>>,
  model: string,
  systemInstruction: string,
  prompt: string,
  maxOutputTokens: number,
  signal?: AbortSignal,
): Promise<{ text: string; usage?: TokenUsage }> {
  const stream = await openStream(
    {
      model,
      system_instruction: systemInstruction,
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
        max_output_tokens: maxOutputTokens,
      },
      tools: [],
    },
    signal,
  );

  const modelStepIndices = new Set<number>();
  let streamed = "";
  let snapshotText = "";
  let rawUsage: unknown;

  for await (const event of stream) {
    if (isJsonObject(event.interaction) && isJsonObject(event.interaction.usage)) {
      rawUsage = event.interaction.usage;
    } else if (isJsonObject(event.usage)) {
      rawUsage = event.usage;
    }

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

  const usage = normalizeTokenUsage(rawUsage, "gemini");
  return {
    text: snapshotText || streamed,
    ...(usage === undefined ? {} : { usage }),
  };
}

export function createGeminiTitleGenerator(config: GeminiTitleGeneratorConfig) {
  const openStream = createSidecarStreamOpener(config, DEFAULT_TITLE_TIMEOUT_MS);

  return async function generateGeminiTitle(
    slice: TitlePromptSlice,
    signal?: AbortSignal,
  ): Promise<SidecarGeneratedText | undefined> {
    const prompt = [
      `用户提问：\n${slice.userText.trim().slice(0, 600)}`,
      `助手回答摘录：\n${slice.assistantText.trim().slice(0, 1000)}`,
    ].join("\n\n");

    const { text: raw, usage } = await runGeminiSidecarText(
      openStream,
      config.model,
      SESSION_TITLE_INSTRUCTIONS,
      prompt,
      1024,
      signal,
    );
    const clean = sanitizeGeneratedTitle(raw);
    if (!clean) return undefined;
    return { text: clean, ...(usage === undefined ? {} : { usage }) };
  };
}

export function createGeminiDigestGenerator(config: GeminiTitleGeneratorConfig) {
  const openStream = createSidecarStreamOpener(
    config,
    DEFAULT_DIGEST_TIMEOUT_MS,
  );

  return async function generateGeminiDigest(
    slice: TurnDigestPromptSlice,
    signal?: AbortSignal,
  ): Promise<SidecarGeneratedText | undefined> {
    const { text: raw, usage } = await runGeminiSidecarText(
      openStream,
      config.model,
      TURN_DIGEST_INSTRUCTIONS,
      formatTurnDigestPrompt(slice),
      4096,
      signal,
    );
    const clean = sanitizeGeneratedDigest(raw);
    if (!clean) return undefined;
    return { text: clean, ...(usage === undefined ? {} : { usage }) };
  };
}
