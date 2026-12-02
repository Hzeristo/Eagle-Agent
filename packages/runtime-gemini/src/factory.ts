import type { ProviderAdapter } from "@mas-chat/protocol";
import { GeminiProviderAdapter } from "./backend.js";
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

export interface GeminiAdapterDependencies {
  onRequest?: (request: ReturnType<typeof buildGeminiRequest>) => void;
  transport?: GeminiTransport;
}

/**
 * Stateless Gemini `ProviderAdapter` factory (`docs/daemon-architecture-design.md` §2.2).
 * Owns SDK client & Keep-Alive transport internally with ZERO `TurnRunStore` dependency.
 */
export function createGeminiProviderAdapter(
  config: GeminiBackendConfig,
  dependencies: GeminiAdapterDependencies = {},
): ProviderAdapter {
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

  return new GeminiProviderAdapter(transport, requestSettings);
}
