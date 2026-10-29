import OpenAI from "openai";
import type { RunBackend, RunStore } from "@mas-chat/protocol";
import { OpenAIBackend } from "./backend.js";
import { RunController, type BackgroundFallbackPolicy } from "./controller.js";
import {
  OpenAIResponsesTransport,
  type ResponsesTransport,
} from "./transport.js";
import type {
  RuntimeReasoningEffort,
  RuntimeReasoningSummary,
  RuntimeTextVerbosity,
} from "./request.js";

export interface OpenAIBackendConfig {
  apiKey: string;
  baseURL: string;
  model: string;
  reasoningEffort?: RuntimeReasoningEffort;
  reasoningSummary?: RuntimeReasoningSummary;
  textVerbosity?: RuntimeTextVerbosity;
  backgroundFallback?: BackgroundFallbackPolicy;
  webSearch?: boolean;
  codeInterpreter?: boolean;
}
export interface OpenAIBackendDependencies {
  store: RunStore;
  transport?: ResponsesTransport;
  ids?: () => string;
}

function createClient(config: Pick<OpenAIBackendConfig, "apiKey" | "baseURL">) {
  return new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    maxRetries: 0,
  });
}

/** Provider-specific diagnostic; callers never receive the SDK client. */
export async function inspectOpenAIModels(config: OpenAIBackendConfig) {
  const page = await createClient(config).models.list();
  return {
    count: page.data.length,
    configuredModelListed: page.data.some((model) => model.id === config.model),
    sampleIds: page.data.slice(0, 5).map((model) => model.id),
  };
}

/** All SDK ownership stays inside this factory. Construction performs no request. */
export function createOpenAIBackend(
  config: OpenAIBackendConfig,
  dependencies: OpenAIBackendDependencies,
): RunBackend {
  const { store, ids } = dependencies;
  const transport =
    dependencies.transport ??
    new OpenAIResponsesTransport(createClient(config));
  return new OpenAIBackend(new RunController(store, transport, ids), {
    model: config.model,
    ...(config.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: config.reasoningEffort }),
    ...(config.reasoningSummary === undefined
      ? {}
      : { reasoningSummary: config.reasoningSummary }),
    ...(config.textVerbosity === undefined
      ? {}
      : { textVerbosity: config.textVerbosity }),
    ...(config.backgroundFallback === undefined
      ? {}
      : { backgroundFallback: config.backgroundFallback }),
    ...(config.webSearch === undefined
      ? {}
      : { enableWebSearch: config.webSearch }),
    ...(config.codeInterpreter === undefined
      ? {}
      : { enableCodeInterpreter: config.codeInterpreter }),
  });
}
