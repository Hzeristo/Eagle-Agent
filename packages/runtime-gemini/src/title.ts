import { Effect } from "effect";
import type { Interactions } from "@google/genai";
import {
  forEachStream,
  formatTurnDigestPrompt,
  isJsonObject,
  normalizeTokenUsage,
  sanitizeGeneratedDigest,
  tryPromiseEffect,
  TURN_DIGEST_INSTRUCTIONS,
  type JsonObject,
  type SidecarGeneratedText,
  type TurnDigestPromptSlice,
} from "@mas-chat/protocol";
import { stepText } from "./reducer.js";
import {
  createGoogleInteractionsTransport,
  type GeminiStreamingParams,
} from "./transport.js";

export interface GeminiDigestGeneratorConfig {
  apiKey: string;
  baseURL: string;
  createStream?: (
    request: GeminiStreamingParams,
    signal?: AbortSignal,
  ) => Promise<AsyncIterable<JsonObject>>;
  model: string;
  timeoutMs?: number;
}

export function createGeminiDigestGenerator(
  config: GeminiDigestGeneratorConfig,
): (
  slice: TurnDigestPromptSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratedText | undefined> {
  let defaultTransport:
    | ReturnType<typeof createGoogleInteractionsTransport>
    | undefined;
  const openStream =
    config.createStream ??
    ((request: GeminiStreamingParams, signal?: AbortSignal) => {
      defaultTransport ??= createGoogleInteractionsTransport(
        config.apiKey,
        config.baseURL,
        config.timeoutMs ?? 30_000,
      );
      return defaultTransport.createStream(request, signal);
    });

  return (slice: TurnDigestPromptSlice, signal?: AbortSignal) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const prompt = formatTurnDigestPrompt(slice);
        const stream = yield* tryPromiseEffect(() =>
          openStream(
            {
              model: config.model,
              system_instruction: TURN_DIGEST_INSTRUCTIONS,
              input: [
                { type: "user_input", content: [{ type: "text", text: prompt }] },
              ] as unknown as Interactions.Step[],
              stream: true,
              store: false,
              background: false,
              generation_config: {
                thinking_level: "low",
                thinking_summaries: "none",
                max_output_tokens: 4096,
              },
              tools: [],
            },
            signal,
          ),
        );

        const modelStepIndices = new Set<number>();
        let streamed = "";
        let snapshotText = "";
        let rawUsage: unknown;

        yield* forEachStream(stream, (event) =>
          Effect.sync(() => {
            if (
              isJsonObject(event.interaction) &&
              isJsonObject(event.interaction.usage)
            ) {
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
          }),
        );

        const clean = sanitizeGeneratedDigest(snapshotText || streamed);
        if (!clean) return undefined;
        const usage = normalizeTokenUsage(rawUsage, "gemini");
        return { text: clean, ...(usage === undefined ? {} : { usage }) };
      }),
    );
}
