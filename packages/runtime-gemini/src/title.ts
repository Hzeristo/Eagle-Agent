import { Effect } from "effect";
import type { Interactions } from "@google/genai";
import {
  forEachStream,
  formatSessionTitlePrompt,
  formatTurnDigestPrompt,
  isJsonObject,
  normalizeTokenUsage,
  sanitizeGeneratedDigest,
  sanitizeGeneratedTitle,
  SESSION_TITLE_INSTRUCTIONS,
  tryPromiseEffect,
  TURN_DIGEST_INSTRUCTIONS,
  type JsonObject,
  type SessionTitlePromptSlice,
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

function createSidecarStreamOpener(
  config: GeminiTitleGeneratorConfig,
  defaultTimeoutMs: number,
): (
  request: GeminiStreamingParams,
  signal?: AbortSignal,
) => Promise<AsyncIterable<JsonObject>> {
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

function runGeminiSidecarTextEffect(
  openStream: (
    request: GeminiStreamingParams,
    signal?: AbortSignal,
  ) => Promise<AsyncIterable<JsonObject>>,
  model: string,
  systemInstruction: string,
  prompt: string,
  maxOutputTokens: number,
  signal?: AbortSignal,
): Effect.Effect<{ text: string; usage?: TokenUsage }, unknown> {
  return Effect.gen(function* () {
    const stream = yield* tryPromiseEffect(() =>
      openStream(
        {
          model,
          system_instruction: systemInstruction,
          input: [
            { type: "user_input", content: [{ type: "text", text: prompt }] },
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
        return "continue" as const;
      }),
    );

    const usage = normalizeTokenUsage(rawUsage, "gemini");
    return {
      text: snapshotText || streamed,
      ...(usage === undefined ? {} : { usage }),
    };
  });
}

function createGeminiSidecarGenerator<TSlice>(
  config: GeminiTitleGeneratorConfig,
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
  const openStream = createSidecarStreamOpener(config, spec.defaultTimeoutMs);
  return (slice: TSlice, signal?: AbortSignal) =>
    Effect.runPromise(
      runGeminiSidecarTextEffect(
        openStream,
        config.model,
        spec.instructions,
        spec.formatPrompt(slice),
        spec.maxOutputTokens,
        signal,
      ).pipe(
        Effect.map(({ text, usage }) => {
          const clean = spec.sanitize(text);
          return clean
            ? { text: clean, ...(usage === undefined ? {} : { usage }) }
            : undefined;
        }),
      ),
    );
}

export function createGeminiTitleGenerator(
  config: GeminiTitleGeneratorConfig,
): (
  slice: SessionTitlePromptSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratedText | undefined> {
  return createGeminiSidecarGenerator(config, {
    defaultTimeoutMs: 20_000,
    instructions: SESSION_TITLE_INSTRUCTIONS,
    formatPrompt: formatSessionTitlePrompt,
    maxOutputTokens: 1024,
    sanitize: sanitizeGeneratedTitle,
  });
}

export function createGeminiDigestGenerator(
  config: GeminiTitleGeneratorConfig,
): (
  slice: TurnDigestPromptSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratedText | undefined> {
  return createGeminiSidecarGenerator(config, {
    defaultTimeoutMs: 30_000,
    instructions: TURN_DIGEST_INSTRUCTIONS,
    formatPrompt: formatTurnDigestPrompt,
    maxOutputTokens: 4096,
    sanitize: sanitizeGeneratedDigest,
  });
}
