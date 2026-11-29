import type {
  LocalToolHost,
  RunBackend,
  TurnRunStore,
} from "@mas-chat/protocol";
import { GeminiBackend } from "./backend.js";
import type { GeminiRequestSettings, buildGeminiRequest } from "./request.js";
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
  store: TurnRunStore;
  toolHost?: LocalToolHost;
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
        resetConnections: () => nativeTransport.resetConnections?.(),
      }
    : nativeTransport;

  const toolHost = dependencies.toolHost;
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
