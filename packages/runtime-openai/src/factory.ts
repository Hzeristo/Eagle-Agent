import OpenAI from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import type { ProviderAdapter } from "@mas-chat/protocol";
import { OpenAIProviderAdapter } from "./backend.js";
import type { OpenAIRequestSettings } from "./request.js";
import {
  OpenAIResponsesTransport,
  type ResponsesTransport,
} from "./transport.js";
import {
  OpenAIWarmWebSocketPool,
  type OpenAIWebSocketRuntimeRunner,
} from "./ws-transport.js";

export interface OpenAIBackendConfig extends OpenAIRequestSettings {
  apiKey: string;
  baseURL: string;
  enableWarmWebSocket?: boolean;
  model: string;
  wsIdleLeaseMs?: number;
}

export interface OpenAIAdapterDependencies {
  onRequest?: (request: ResponseCreateParamsStreaming) => void;
  transport?: ResponsesTransport;
  wsRuntime?: OpenAIWebSocketRuntimeRunner;
}

function createClient(
  config: Pick<OpenAIBackendConfig, "apiKey" | "baseURL">,
) {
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

/**
 * Stateless OpenAI `ProviderAdapter` factory (`docs/daemon-architecture-design.md` §2.2).
 * Owns SDK client & warm WebSocket pool internally with ZERO `TurnRunStore` dependency.
 */
export function createOpenAIProviderAdapter(
  config: OpenAIBackendConfig,
  dependencies: OpenAIAdapterDependencies = {},
): ProviderAdapter {
  const {
    apiKey,
    baseURL,
    enableWarmWebSocket = true,
    wsIdleLeaseMs,
    ...requestSettings
  } = config;
  const wsPool =
    dependencies.transport === undefined && enableWarmWebSocket
      ? new OpenAIWarmWebSocketPool({
          apiKey,
          baseURL,
          ...(wsIdleLeaseMs === undefined
            ? {}
            : { idleLeaseMs: wsIdleLeaseMs }),
          ...(dependencies.wsRuntime === undefined
            ? {}
            : { runtime: dependencies.wsRuntime }),
        })
      : undefined;
  const nativeTransport =
    dependencies.transport ??
    new OpenAIResponsesTransport(createClient({ apiKey, baseURL }), {
      ...(wsPool ? { wsPool } : {}),
    });
  const transport: ResponsesTransport = dependencies.onRequest
    ? {
        create(request, signal) {
          dependencies.onRequest!(structuredClone(request));
          return nativeTransport.create(request, signal);
        },
        resume: (id, startingAfter, signal) =>
          nativeTransport.resume(id, startingAfter, signal),
        cancel: (id) => nativeTransport.cancel(id),
        resetConnections: () => nativeTransport.resetConnections?.(),
      }
    : nativeTransport;

  return new OpenAIProviderAdapter(transport, requestSettings);
}
