import OpenAI from "openai";
import type { RunBackend } from "@mas-chat/protocol";
import { OpenAIBackend } from "./backend.js";
import type { OpenAIRequestSettings } from "./request.js";
import type { OpenAIRunStore } from "./store.js";
import {
  OpenAIResponsesTransport,
  type ResponsesTransport,
} from "./transport.js";

export interface OpenAIBackendConfig extends OpenAIRequestSettings {
  apiKey: string;
  baseURL: string;
  model: string;
}

export interface OpenAIBackendDependencies {
  store: OpenAIRunStore;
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
  const { apiKey, baseURL, ...settings } = config;
  const transport =
    dependencies.transport ??
    new OpenAIResponsesTransport(createClient({ apiKey, baseURL }));
  return new OpenAIBackend(
    dependencies.store,
    transport,
    settings,
    dependencies.ids,
  );
}
