import type {
  ResponseCreateParamsStreaming,
  ResponseIncludable,
  ResponseInputItem,
  Tool,
} from "openai/resources/responses/responses";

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
  model?: string;
  reasoningEffort?: RuntimeReasoningEffort;
  reasoningSummary?: RuntimeReasoningSummary;
  textVerbosity?: RuntimeTextVerbosity;
  webSearch?: boolean;
}

export interface StatelessRequestOptions
  extends OpenAIRequestSettings,
    BackendRunPolicy {}

function buildTools(webSearch: boolean, codeInterpreter: boolean): Tool[] {
  const tools: Tool[] = [];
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
  const tools = buildTools(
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
    ...(instructions === undefined ? {} : { instructions }),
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
): RunConfigurationSnapshot {
  return {
    model: String(request.model),
    background: request.background === true,
    stream: true,
    store: false,
    ...(typeof request.instructions === "string"
      ? { instructions: request.instructions }
      : {}),
    reasoning: (request.reasoning ?? {}) as JsonObject,
    text: (request.text ?? {}) as JsonObject,
    tools: (request.tools ?? []) as unknown as JsonObject[],
    include: request.include ?? [],
  };
}
