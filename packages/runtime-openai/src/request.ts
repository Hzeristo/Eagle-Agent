import { createHash } from "node:crypto";
import type {
  FunctionTool,
  ResponseCreateParamsStreaming,
  ResponseIncludable,
  ResponseInputItem,
  Tool,
} from "openai/resources/responses/responses";
import {
  webToolDefinitions,
  type WebToolDefinition,
} from "@mas-chat/web-tools";

import {
  buildSessionInstructions,
  type BackendRunPolicy,
  type JsonObject,
  type RunConfigurationSnapshot,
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
  localToolDefinitions?: readonly WebToolDefinition[];
  localWebToolsEnabled?: boolean;
  maxOutputTokens?: number;
  maxToolRounds?: number;
  model?: string;
  reasoningEffort?: RuntimeReasoningEffort;
  reasoningSummary?: RuntimeReasoningSummary;
  textVerbosity?: RuntimeTextVerbosity;
  webSearch?: boolean;
}

export interface StatelessRequestOptions
  extends OpenAIRequestSettings,
    BackendRunPolicy {
  foldedThroughTurnId?: string | null;
  sessionId?: string;
}

export function derivePromptCacheKey(sessionId: string): string {
  return createHash("sha256")
    .update(`mas-chat-cache:${sessionId}`)
    .digest("hex")
    .slice(0, 32);
}

function toFunctionTool(definition: WebToolDefinition): FunctionTool {
  return {
    type: "function",
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    strict: false,
  };
}

function buildTools(
  localDefs: readonly WebToolDefinition[],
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
  const instructions = buildSessionInstructions(history.length > 0, options);
  const localDefs =
    options.localToolDefinitions ??
    (options.localWebToolsEnabled ? webToolDefinitions : []);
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
  return {
    model: options.model ?? "gpt-6-astra",
    ...(background ? { background: true as const } : {}),
    stream: true,
    store: false,
    input: [...history, ...newItems],
    ...(options.sessionId
      ? { prompt_cache_key: derivePromptCacheKey(options.sessionId) }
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
