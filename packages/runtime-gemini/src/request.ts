import type { Interactions } from "@google/genai";
import {
  webToolDefinitions,
  type WebToolDefinition,
} from "@mas-chat/web-tools";
import {
  buildSessionInstructions,
  type BackendRunPolicy,
  type NativeItem,
  type RunConfigurationSnapshot,
} from "@mas-chat/protocol";

export const DEFAULT_GEMINI_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface GeminiRequestSettings {
  codeExecution?: boolean;
  idleTimeoutMs?: number;
  localToolDefinitions?: readonly WebToolDefinition[];
  localWebToolsEnabled?: boolean;
  maxOutputTokens?: number;
  maxToolRounds?: number;
  model?: string;
  thinkingLevel?: "low" | "medium" | "high";
  thinkingSummaries?: "auto" | "none";
  urlContext?: boolean;
  webSearch?: boolean;
}

export interface GeminiRequestOptions
  extends GeminiRequestSettings,
    BackendRunPolicy {}

export function buildGeminiRequest(
  history: NativeItem[],
  input: NativeItem[],
  options: GeminiRequestOptions = {},
) {
  const instructions = buildSessionInstructions(history.length > 0, options);
  const localDefs =
    options.localToolDefinitions ??
    (options.localWebToolsEnabled ? webToolDefinitions : []);
  return {
    model: options.model ?? "gemini-4-argon",
    input: [...history, ...input] as unknown as Interactions.Step[],
    ...(instructions ? { system_instruction: instructions } : {}),
    stream: true,
    store: true,
    background: true,
    generation_config: {
      thinking_level: options.thinkingLevel ?? "medium",
      thinking_summaries: options.thinkingSummaries ?? "auto",
      ...(options.maxOutputTokens === undefined
        ? {}
        : { max_output_tokens: options.maxOutputTokens }),
    },
    tools: [
      ...localDefs.map((definition) => ({
        ...definition,
        type: "function" as const,
      })),
      ...(options.webSearch === false
        ? []
        : [{ type: "google_search" as const }]),
      ...(options.codeExecution ? [{ type: "code_execution" as const }] : []),
      ...(options.urlContext ? [{ type: "url_context" as const }] : []),
    ],
  } satisfies Interactions.InteractionCreateParams.CreateModelInteractionParamsStreaming;
}

export function snapshotGeminiRequest(
  request: ReturnType<typeof buildGeminiRequest>,
  idleTimeoutMs = DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
  foldedThroughTurnId?: string | null,
): RunConfigurationSnapshot {
  return {
    model: request.model,
    background: request.background,
    stream: true,
    store: request.store,
    api: "interactions",
    apiVersion: "v1beta",
    idleTimeoutMs,
    ...(foldedThroughTurnId === undefined ? {} : { foldedThroughTurnId }),
    ...(request.system_instruction
      ? { instructions: request.system_instruction }
      : {}),
    generation_config: request.generation_config,
    tools: request.tools,
  };
}
