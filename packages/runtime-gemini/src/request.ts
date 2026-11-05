import type { Interactions } from "@google/genai";
import { webToolDefinitions } from "@mas-chat/web-tools";
import {
  DEFAULT_DEVELOPER_PROMPT,
  DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
  DEFAULT_SESSION_FOLLOWING_INSTRUCTION_V1,
  type BackendStartOptions,
  type NativeItem,
  type RunConfigurationSnapshot,
} from "@mas-chat/protocol";

export interface GeminiParameters {
  enableLocalWebTools?: boolean;
  thinkingLevel?: "low" | "medium" | "high";
  thinkingSummaries?: "auto" | "none";
  maxOutputTokens?: number;
  idleTimeoutMs?: number;
  enableWebSearch?: boolean;
  enableCodeExecution?: boolean;
  enableUrlContext?: boolean;
}
export interface GeminiRequestOptions extends Pick<BackendStartOptions,
  "developerPrompt" | "sessionFollowingInstruction"> {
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
    store: true,
    background: true,
    generation_config: {
      thinking_level: level,
      thinking_summaries: summaries,
      max_output_tokens: maxTokens,
    },
    tools: [
      ...(parameters.enableLocalWebTools
        ? webToolDefinitions.map((definition) => ({ ...definition, type: "function" as const })) : []),
      ...(parameters.enableWebSearch === false
        ? [] : [{ type: "google_search" as const }]),
      ...(parameters.enableCodeExecution
        ? [{ type: "code_execution" as const }] : []),
      ...(parameters.enableUrlContext
        ? [{ type: "url_context" as const }] : []),
    ],
  } satisfies Interactions.InteractionCreateParams.CreateModelInteractionParamsStreaming;
}

export function snapshotGeminiRequest(
  request: ReturnType<typeof buildGeminiRequest>,
  idleTimeoutMs = DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
): RunConfigurationSnapshot {
  return {
    model: request.model,
    background: request.background,
    stream: true,
    store: request.store,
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
