import type { Interactions } from "@google/genai";
import {
  buildFoldedHistoryFromTurns,
  renderHistoryAtWatermark,
  type FoldedHistoryPlan,
  type NativeItem,
  type ProtocolToolSpec,
  type ResolvedTurn,
  type RunConfigurationSnapshot,
  type ToolSchemaDefinition,
} from "@mas-chat/protocol";

export const DEFAULT_GEMINI_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface GeminiRequestSettings {
  codeExecution?: boolean;
  idleTimeoutMs?: number;
  localToolDefinitions?: readonly ToolSchemaDefinition[];
  maxOutputTokens?: number;
  maxToolRounds?: number;
  model?: string;
  reconnectDelayMs?: number;
  thinkingLevel?: "low" | "medium" | "high";
  thinkingSummaries?: "auto" | "none";
  urlContext?: boolean;
  webSearch?: boolean;
}

export interface GeminiRequestOptions extends GeminiRequestSettings {
  background?: boolean;
  developerPrompt?: string | null;
  foldTriggerChars?: number | null;
}

export function buildGeminiContents(
  turns: readonly ResolvedTurn[],
  headTurnId: string | null | undefined,
  foldTriggerChars: number | null | undefined,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
  contextStartTurnId?: string | null,
): FoldedHistoryPlan {
  return buildFoldedHistoryFromTurns(
    turns,
    "gemini",
    headTurnId,
    foldTriggerChars,
    customSpecs,
    contextStartTurnId,
  );
}

export function restoreGeminiBaseInput(
  turns: readonly ResolvedTurn[],
  parentTurnId: string | null,
  foldedThroughTurnId: string | null | undefined,
  inputItems: readonly NativeItem[],
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
  contextStartTurnId?: string | null,
): NativeItem[] {
  return [
    ...renderHistoryAtWatermark(
      turns,
      "gemini",
      parentTurnId,
      foldedThroughTurnId,
      customSpecs,
      contextStartTurnId,
    ),
    ...inputItems,
  ];
}

export function buildGeminiRequest(
  history: NativeItem[],
  input: NativeItem[],
  options: GeminiRequestOptions = {},
) {
  const instructions = options.developerPrompt?.trim() || undefined;
  const localDefs = options.localToolDefinitions ?? [];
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
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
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

export function requestFromSnapshot(
  configuration: RunConfigurationSnapshot,
  items: NativeItem[],
): ReturnType<typeof buildGeminiRequest> {
  return {
    model: configuration.model,
    input: items as ReturnType<typeof buildGeminiRequest>["input"],
    stream: true,
    store: true,
    background: true,
    generation_config: configuration.generation_config as ReturnType<
      typeof buildGeminiRequest
    >["generation_config"],
    tools: configuration.tools as ReturnType<typeof buildGeminiRequest>["tools"],
    ...(configuration.instructions
      ? { system_instruction: configuration.instructions }
      : {}),
  };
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
