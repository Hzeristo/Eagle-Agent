import type { RunBackend, RunStore } from "@mas-chat/protocol";
import { GeminiBackend } from "./backend.js";
import {
  createGoogleInteractionsTransport,
  type GeminiTransport,
} from "./transport.js";
import type { GeminiParameters, buildGeminiRequest } from "./request.js";

export interface GeminiBackendConfig {
  apiKey: string;
  baseURL: string;
  model: string;
  thinkingLevel?: "low" | "medium" | "high";
  thinkingSummaries?: "auto" | "none";
  maxOutputTokens?: number;
  idleTimeoutMs?: number;
  webSearch?: boolean;
}
export interface GeminiBackendDependencies {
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
  };
  const parameters: GeminiParameters = {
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
  };
  return new GeminiBackend(store, transport, ids, parameters, config.model);
}
