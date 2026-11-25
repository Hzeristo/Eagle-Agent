import OpenAI from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import type { RunBackend } from "@mas-chat/protocol";
import {
  createWebTools,
  resolveWebToolDefinitions,
  type LocalWebTools,
  type WebToolsSettings,
} from "@mas-chat/web-tools";
import { OpenAIBackend } from "./backend.js";
import type { OpenAIRequestSettings } from "./request.js";
import type { OpenAIRunStore } from "./store.js";
import {
  OpenAIResponsesTransport,
  type ResponsesTransport,
} from "./transport.js";

export interface OpenAIBackendConfig
  extends Omit<
    OpenAIRequestSettings,
    "localToolDefinitions" | "localWebToolsEnabled"
  > {
  apiKey: string;
  baseURL: string;
  localWebTools?: WebToolsSettings;
  model: string;
}

export interface OpenAIBackendDependencies {
  ids?: () => string;
  onRequest?: (request: ResponseCreateParamsStreaming) => void;
  store: OpenAIRunStore;
  transport?: ResponsesTransport;
  webTools?: LocalWebTools;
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
  const { apiKey, baseURL, localWebTools, ...requestSettings } = config;
  const nativeTransport =
    dependencies.transport ??
    new OpenAIResponsesTransport(createClient({ apiKey, baseURL }));
  const transport: ResponsesTransport = dependencies.onRequest
    ? {
        create(request, signal) {
          dependencies.onRequest!(structuredClone(request));
          return nativeTransport.create(request, signal);
        },
        resume: (id, startingAfter, signal) =>
          nativeTransport.resume(id, startingAfter, signal),
        cancel: (id) => nativeTransport.cancel(id),
      }
    : nativeTransport;

  const webTools = localWebTools
    ? (dependencies.webTools ?? createWebTools(localWebTools))
    : undefined;
  const settings: OpenAIRequestSettings = {
    ...requestSettings,
    ...(localWebTools && webTools
      ? {
          localToolDefinitions:
            webTools.definitions ?? resolveWebToolDefinitions(localWebTools),
        }
      : {}),
  };

  return new OpenAIBackend(
    dependencies.store,
    transport,
    settings,
    dependencies.ids,
    webTools,
  );
}
