import {
  normalizeLocalToolHost,
  type LegacyToolExecutorLike,
  type LocalToolHost,
  type RunBackend,
} from "@mas-chat/protocol";
import { GeminiBackend } from "./backend.js";
import type { GeminiRequestSettings, buildGeminiRequest } from "./request.js";
import type { GeminiRunStore } from "./store.js";
import {
  createGoogleInteractionsTransport,
  type GeminiTransport,
} from "./transport.js";

export interface GeminiBackendConfig extends GeminiRequestSettings {
  apiKey: string;
  baseURL: string;
  model: string;
}

export interface GeminiBackendDependencies {
  ids?: () => string;
  onRequest?: (request: ReturnType<typeof buildGeminiRequest>) => void;
  store: GeminiRunStore;
  toolHost?: LocalToolHost | LegacyToolExecutorLike;
  transport?: GeminiTransport;
}

export function createGeminiBackend(
  config: GeminiBackendConfig,
  dependencies: GeminiBackendDependencies,
): RunBackend {
  const { apiKey, baseURL, ...requestSettings } = config;
  const nativeTransport =
    dependencies.transport ??
    createGoogleInteractionsTransport(
      apiKey,
      baseURL,
      requestSettings.idleTimeoutMs,
    );
  const transport: GeminiTransport = dependencies.onRequest
    ? {
        create(request, signal) {
          dependencies.onRequest!(structuredClone(request));
          return nativeTransport.create(request, signal);
        },
        resume: (id, cursor, signal) =>
          nativeTransport.resume(id, cursor, signal),
        retrieve: (id, signal) => nativeTransport.retrieve(id, signal),
        cancel: (id, signal) => nativeTransport.cancel(id, signal),
      }
    : nativeTransport;

  const toolHost = normalizeLocalToolHost(
    dependencies.toolHost,
    requestSettings.localToolDefinitions,
  );
  const settings: GeminiRequestSettings = {
    ...requestSettings,
    ...(toolHost && requestSettings.localToolDefinitions === undefined
      ? { localToolDefinitions: toolHost.definitions }
      : {}),
  };

  return new GeminiBackend(
    dependencies.store,
    transport,
    dependencies.ids,
    settings,
    toolHost,
  );
}
