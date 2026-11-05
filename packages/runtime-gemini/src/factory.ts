import type { RunBackend, RunStore } from "@mas-chat/protocol";
import { createWebTools, type LocalWebTools, type WebToolsSettings } from "@mas-chat/web-tools";
import { GeminiBackend } from "./backend.js";
import {
  createGoogleInteractionsTransport,
  type GeminiTransport,
} from "./transport.js";
import type { GeminiParameters, buildGeminiRequest } from "./request.js";

export interface GeminiBackendConfig {
  localWebTools?: WebToolsSettings;
  apiKey: string;
  baseURL: string;
  model: string;
  thinkingLevel?: "low" | "medium" | "high";
  thinkingSummaries?: "auto" | "none";
  maxOutputTokens?: number;
  idleTimeoutMs?: number;
  webSearch?: boolean;
  codeExecution?: boolean;
  urlContext?: boolean;
}
export interface GeminiBackendDependencies {
  webTools?: LocalWebTools;
  store: RunStore;
  transport?: GeminiTransport;
  ids?: () => string;
  onRequest?: (request: ReturnType<typeof buildGeminiRequest>) => void;
}

export function createGeminiBackend(
  config: GeminiBackendConfig,
  dependencies: GeminiBackendDependencies,
): RunBackend {
  const { store, ids, onRequest } = dependencies;
  const nativeTransport =
    dependencies.transport ??
    createGoogleInteractionsTransport(
      config.apiKey,
      config.baseURL,
      config.idleTimeoutMs,
    );
  const transport: GeminiTransport = {
    create(request, signal) {
      onRequest?.(structuredClone(request));
      return nativeTransport.create(request, signal);
    },
    resume: (id, cursor, signal) => nativeTransport.resume(id, cursor, signal),
    retrieve: (id, signal) => nativeTransport.retrieve(id, signal),
    cancel: (id, signal) => nativeTransport.cancel(id, signal),
  };
  const parameters: GeminiParameters = {
    ...(config.localWebTools ? { enableLocalWebTools: true } : {}),
    ...(config.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: config.thinkingLevel }),
    ...(config.thinkingSummaries === undefined
      ? {}
      : { thinkingSummaries: config.thinkingSummaries }),
    ...(config.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: config.maxOutputTokens }),
    ...(config.idleTimeoutMs === undefined
      ? {}
      : { idleTimeoutMs: config.idleTimeoutMs }),
    ...(config.webSearch === undefined
      ? {}
      : { enableWebSearch: config.webSearch }),
    ...(config.codeExecution === undefined
      ? {}
      : { enableCodeExecution: config.codeExecution }),
    ...(config.urlContext === undefined
      ? {}
      : { enableUrlContext: config.urlContext }),
  };
  const webTools = config.localWebTools
    ? dependencies.webTools ?? createWebTools(config.localWebTools) : undefined;
  return new GeminiBackend(store, transport, ids, parameters, config.model, webTools);
}
