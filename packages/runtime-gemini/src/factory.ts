import type { RunBackend } from "@mas-chat/protocol";
import {
  createWebTools,
  type LocalWebTools,
  type WebToolsSettings,
} from "@mas-chat/web-tools";
import { GeminiBackend } from "./backend.js";
import type { GeminiRequestSettings, buildGeminiRequest } from "./request.js";
import type { GeminiRunStore } from "./store.js";
import {
  createGoogleInteractionsTransport,
  type GeminiTransport,
} from "./transport.js";

export interface GeminiBackendConfig
  extends Omit<GeminiRequestSettings, "localWebToolsEnabled"> {
  apiKey: string;
  baseURL: string;
  localWebTools?: WebToolsSettings;
  model: string;
}

export interface GeminiBackendDependencies {
  ids?: () => string;
  onRequest?: (request: ReturnType<typeof buildGeminiRequest>) => void;
  store: GeminiRunStore;
  transport?: GeminiTransport;
  webTools?: LocalWebTools;
}

export function createGeminiBackend(
  config: GeminiBackendConfig,
  dependencies: GeminiBackendDependencies,
): RunBackend {
  const { apiKey, baseURL, localWebTools, ...requestSettings } = config;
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

  const settings: GeminiRequestSettings = {
    ...requestSettings,
    ...(localWebTools ? { localWebToolsEnabled: true } : {}),
  };
  const webTools = localWebTools
    ? (dependencies.webTools ?? createWebTools(localWebTools))
    : undefined;

  return new GeminiBackend(
    dependencies.store,
    transport,
    dependencies.ids,
    settings,
    webTools,
  );
}
