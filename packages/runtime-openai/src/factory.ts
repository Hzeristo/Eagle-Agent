import OpenAI from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import type {
  LocalToolHost,
  RunBackend,
  TurnRunStore,
} from "@mas-chat/protocol";
import { OpenAIBackend } from "./backend.js";
import type { OpenAIRequestSettings } from "./request.js";
import {
  OpenAIResponsesTransport,
  type ResponsesTransport,
} from "./transport.js";
import { OpenAIWarmWebSocketPool } from "./ws-transport.js";

export interface OpenAIBackendConfig extends OpenAIRequestSettings {
  apiKey: string;
  baseURL: string;
  enableWarmWebSocket?: boolean;
  model: string;
  wsIdleLeaseMs?: number;
}

export interface OpenAIBackendDependencies {
  ids?: () => string;
  onRequest?: (request: ResponseCreateParamsStreaming) => void;
  store: TurnRunStore;
  toolHost?: LocalToolHost;
  transport?: ResponsesTransport;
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

/** All SDK ownership stays inside this factory. Construction performs no request. */
export function createOpenAIBackend(
  config: OpenAIBackendConfig,
  dependencies: OpenAIBackendDependencies,
): RunBackend {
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

  const toolHost = dependencies.toolHost;
  const settings: OpenAIRequestSettings = {
    ...requestSettings,
    ...(toolHost && requestSettings.localToolDefinitions === undefined
      ? { localToolDefinitions: toolHost.definitions }
      : {}),
  };

  return new OpenAIBackend(
    dependencies.store,
    transport,
    settings,
    dependencies.ids,
    toolHost,
  );
}
