import type { Interactions } from "@google/genai";
import {
  DEFAULT_DEVELOPER_PROMPT,
  DEFAULT_SESSION_FOLLOWING_INSTRUCTION_V1,
  type BackendStartOptions,
  type NativeItem,
  type RunConfigurationSnapshot,
} from "@mas-chat/protocol";

export interface GeminiParameters {
  thinkingLevel?: "low" | "medium" | "high";
  thinkingSummaries?: "auto" | "none";
  maxOutputTokens?: number;
  idleTimeoutMs?: number;
  enableWebSearch?: boolean;
}
export interface GeminiRequestOptions extends BackendStartOptions {
  model?: string;
  parameters?: GeminiParameters;
}

export function buildGeminiRequest(
  history: NativeItem[],
  input: NativeItem[],
  options: GeminiRequestOptions,
) {
  const parameters = options.parameters ?? {};
  const level = parameters.thinkingLevel ?? "medium";
  const summaries = parameters.thinkingSummaries ?? "auto";
  const maxTokens = parameters.maxOutputTokens ?? 65536;
  const instructions =
    options.developerPrompt === null
      ? undefined
      : [
          ...(history.length === 0
            ? [options.developerPrompt ?? DEFAULT_DEVELOPER_PROMPT]
            : []),
          ...(options.sessionFollowingInstruction === null
            ? []
            : [
                options.sessionFollowingInstruction ??
                  DEFAULT_SESSION_FOLLOWING_INSTRUCTION_V1,
              ]),
        ]
          .map((value) => value.trim())
          .filter(Boolean)
          .join("\n\n");
  return {
    model: options.model ?? "gemini-4-argon",
    input: [...history, ...input] as unknown as Interactions.Step[],
    ...(instructions ? { system_instruction: instructions } : {}),
    stream: true,
    store: false,
    background: false,
    generation_config: {
      thinking_level: level,
      thinking_summaries: summaries,
      max_output_tokens: maxTokens,
    },
    tools:
      parameters.enableWebSearch === false
        ? []
        : [{ type: "google_search" as const }],
  } satisfies Interactions.InteractionCreateParams.CreateModelInteractionParamsStreaming;
}

export function snapshotGeminiRequest(
  request: ReturnType<typeof buildGeminiRequest>,
  idleTimeoutMs = 300000,
): RunConfigurationSnapshot {
  return {
    model: request.model,
    background: false,
    stream: true,
    store: false,
    api: "interactions",
    apiVersion: "v1beta",
    idleTimeoutMs,
    ...(request.system_instruction
      ? { instructions: request.system_instruction }
      : {}),
    generation_config: request.generation_config,
    tools: request.tools,
  };
}
