import { createHash } from "node:crypto";
import type {
  FunctionTool,
  ResponseCreateParamsStreaming,
  ResponseIncludable,
  ResponseInputItem,
  Tool,
} from "openai/resources/responses/responses";

import {
  buildFoldedHistoryFromTurns,
  isJsonObject,
  latestCompletedTurnIdFromTurns,
  renderHistoryAtWatermark,
  type JsonObject,
  type ProtocolToolSpec,
  type ResolvedTurn,
  type RunConfigurationSnapshot,
  type ToolSchemaDefinition,
} from "@mas-chat/protocol";

export type RuntimeReasoningEffort =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";
export type RuntimeReasoningSummary = "auto" | "concise" | "detailed";
export type RuntimeTextVerbosity = "low" | "medium" | "high";
export type BackgroundFallbackPolicy = "never" | "on_unsupported";

export interface OpenAIRequestSettings {
  backgroundFallback?: BackgroundFallbackPolicy;
  codeInterpreter?: boolean;
  localToolDefinitions?: readonly ToolSchemaDefinition[];
  maxOutputTokens?: number;
  maxToolRounds?: number;
  model?: string;
  reasoningEffort?: RuntimeReasoningEffort;
  reasoningSummary?: RuntimeReasoningSummary;
  textVerbosity?: RuntimeTextVerbosity;
  webSearch?: boolean;
}

export interface StatelessRequestOptions extends OpenAIRequestSettings {
  developerPrompt?: string | null;
  foldedThroughTurnId?: string | null;
  sessionId?: string;
  threadId?: string;
}

export interface BuildOpenAIInputOptions {
  readonly contextStartTurnId?: string | null;
  readonly customSpecs?: Readonly<Record<string, ProtocolToolSpec>>;
  readonly foldTriggerChars?: number | null;
  readonly parentTurnId?: string | null;
}

export function derivePromptCacheKey(threadOrSessionId: string): string {
  return createHash("sha256")
    .update(`mas-chat-cache:${threadOrSessionId}`)
    .digest("hex")
    .slice(0, 32);
}

export function buildOpenAIInput(
  turns: readonly ResolvedTurn[],
  options: BuildOpenAIInputOptions = {},
): {
  readonly foldedThroughTurnId: string | null;
  readonly history: ResponseInputItem[];
} {
  const parentTurnId =
    options.parentTurnId === undefined
      ? latestCompletedTurnIdFromTurns(turns)
      : options.parentTurnId;
  const folded = buildFoldedHistoryFromTurns(
    turns,
    "openai",
    parentTurnId,
    options.foldTriggerChars,
    options.customSpecs,
    options.contextStartTurnId,
  );
  return {
    foldedThroughTurnId: folded.foldedThroughTurnId,
    history: folded.history as ResponseInputItem[],
  };
}

export function renderOpenAIHistoryAtWatermark(
  turns: readonly ResolvedTurn[],
  parentTurnId: string | null,
  foldedThroughTurnId: string | null | undefined,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
  contextStartTurnId?: string | null,
): ResponseInputItem[] {
  return renderHistoryAtWatermark(
    turns,
    "openai",
    parentTurnId,
    foldedThroughTurnId,
    customSpecs,
    contextStartTurnId,
  ) as ResponseInputItem[];
}

function toFunctionTool(definition: ToolSchemaDefinition): FunctionTool {
  return {
    type: "function",
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    strict: false,
  };
}

function buildTools(
  localDefs: readonly ToolSchemaDefinition[],
  webSearch: boolean,
  codeInterpreter: boolean,
): Tool[] {
  const tools: Tool[] = localDefs.map(toFunctionTool);
  if (webSearch) {
    tools.push({ type: "web_search" });
  }
  if (codeInterpreter) {
    tools.push({ type: "code_interpreter", container: { type: "auto" } });
  }
  return tools;
}

export function buildStatelessResponseRequest(
  history: ResponseInputItem[],
  newItems: ResponseInputItem[],
  options: StatelessRequestOptions = {},
  background = true,
): ResponseCreateParamsStreaming {
  const instructions = options.developerPrompt?.trim() || undefined;
  const localDefs = options.localToolDefinitions ?? [];
  const tools = buildTools(
    localDefs,
    options.webSearch ?? true,
    options.codeInterpreter ?? false,
  );
  const include: ResponseIncludable[] = ["reasoning.encrypted_content"];
  if (
    tools.some(
      (tool) =>
        tool.type === "web_search" || tool.type === "web_search_preview",
    )
  ) {
    include.push("web_search_call.action.sources");
  }
  if (tools.some((tool) => tool.type === "code_interpreter")) {
    include.push("code_interpreter_call.outputs");
  }
  const cacheKeyOwner = options.threadId ?? options.sessionId;
  return {
    model: options.model ?? "gpt-6-astra",
    ...(background ? { background: true as const } : {}),
    stream: true,
    store: false,
    input: [...history, ...newItems],
    ...(cacheKeyOwner
      ? { prompt_cache_key: derivePromptCacheKey(cacheKeyOwner) }
      : {}),
    ...(instructions === undefined ? {} : { instructions }),
    ...(options.maxOutputTokens === undefined
      ? {}
      : { max_output_tokens: options.maxOutputTokens }),
    reasoning: {
      effort: options.reasoningEffort ?? "max",
      summary: options.reasoningSummary ?? "auto",
      context: "all_turns",
    },
    text: {
      verbosity: options.textVerbosity ?? "medium",
    },
    tools,
    include,
  };
}

export function snapshotRunConfiguration(
  request: ResponseCreateParamsStreaming,
  foldedThroughTurnId?: string | null,
): RunConfigurationSnapshot {
  return {
    model: String(request.model),
    background: request.background === true,
    stream: true,
    store: false,
    ...(foldedThroughTurnId === undefined ? {} : { foldedThroughTurnId }),
    ...(typeof request.prompt_cache_key === "string"
      ? { prompt_cache_key: request.prompt_cache_key }
      : {}),
    ...(typeof request.instructions === "string"
      ? { instructions: request.instructions }
      : {}),
    ...(typeof request.max_output_tokens === "number"
      ? { max_output_tokens: request.max_output_tokens }
      : {}),
    reasoning: (request.reasoning ?? {}) as JsonObject,
    text: (request.text ?? {}) as JsonObject,
    tools: (request.tools ?? []) as unknown as JsonObject[],
    include: request.include ?? [],
  };
}

export function requestFromSnapshot(
  configuration: RunConfigurationSnapshot,
  input: ResponseInputItem[],
  background: boolean,
): ResponseCreateParamsStreaming {
  const include = Array.isArray(configuration.include)
    ? (configuration.include.filter(
        (entry): entry is string => typeof entry === "string",
      ) as NonNullable<ResponseCreateParamsStreaming["include"]>)
    : undefined;
  return {
    model: configuration.model,
    ...(background ? { background: true as const } : {}),
    stream: true,
    store: false,
    input,
    ...(typeof configuration.prompt_cache_key === "string"
      ? { prompt_cache_key: configuration.prompt_cache_key }
      : {}),
    ...(typeof configuration.instructions === "string"
      ? { instructions: configuration.instructions }
      : {}),
    ...(typeof configuration.max_output_tokens === "number"
      ? { max_output_tokens: configuration.max_output_tokens }
      : {}),
    ...(isJsonObject(configuration.reasoning)
      ? {
          reasoning: configuration.reasoning as NonNullable<
            ResponseCreateParamsStreaming["reasoning"]
          >,
        }
      : {}),
    ...(isJsonObject(configuration.text)
      ? {
          text: configuration.text as NonNullable<
            ResponseCreateParamsStreaming["text"]
          >,
        }
      : {}),
    tools: (configuration.tools ?? []) as unknown as Tool[],
    ...(include ? { include } : {}),
  };
}
