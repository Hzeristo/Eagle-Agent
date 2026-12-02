import { Effect } from "effect";
import {
  omitUndefined,
  tryPromiseEffect,
  type JsonObject,
  type ProviderAdapter,
  type SessionBinding,
} from "@mas-chat/protocol";
import {
  requireApiKey,
  resolveAmbientProvider,
  type AppConfig,
  type GeminiConfig,
  type OpenAIConfig,
  type ResolveAmbientProviderOptions,
} from "@mas-chat/config";
import {
  createOpenAIProviderAdapter,
  type OpenAIAdapterDependencies,
  type OpenAIBackendConfig,
} from "@mas-chat/runtime-openai";
import {
  createGeminiProviderAdapter,
  type GeminiAdapterDependencies,
  type GeminiBackendConfig,
} from "@mas-chat/runtime-gemini";

export { resolveAmbientProvider, type ResolveAmbientProviderOptions };

export interface BackendRequestObservers {
  readonly onGeminiRequest?: (request: JsonObject) => void;
  readonly onOpenAIRequest?: (request: JsonObject) => void;
}

export interface BackendAdapterFactories {
  readonly gemini: (
    config: GeminiBackendConfig,
    dependencies?: GeminiAdapterDependencies,
  ) => ProviderAdapter;
  readonly openai: (
    config: OpenAIBackendConfig,
    dependencies?: OpenAIAdapterDependencies,
  ) => ProviderAdapter;
}

export interface BackendRegistry {
  get(binding: SessionBinding): ProviderAdapter;
  resetConnections(): Promise<void>;
  resetConnectionsEffect(): Effect.Effect<void>;
}

const DEFAULT_FACTORIES: BackendAdapterFactories = {
  openai: createOpenAIProviderAdapter,
  gemini: createGeminiProviderAdapter,
};

function stripProfileMeta<
  T extends (OpenAIConfig | GeminiConfig) & { apiKey: string },
>(profile: T): Omit<T, "apiKeySource" | "provider" | "api"> {
  const { apiKeySource: _s, provider: _p, api: _a, ...rest } = profile;
  return rest;
}

/**
 * Pure Layer 3 `SessionBinding -> ProviderAdapter` registry (`docs/daemon-architecture-design.md` §2.2).
 * Zero persistence stores (`@mas-chat/storage`, `@mas-chat/memory`, `@mas-chat/web-tools`),
 * zero SDK construction, lazy per-provider credential validation, and pooled connection reset.
 */
export function createBackendRegistry(
  config: AppConfig,
  implementations: BackendAdapterFactories = DEFAULT_FACTORIES,
  observers: BackendRequestObservers = {},
): BackendRegistry {
  const cached = new Map<string, ProviderAdapter>();
  let openai: (OpenAIConfig & { apiKey: string }) | undefined;
  let gemini: (GeminiConfig & { apiKey: string }) | undefined;

  function get(binding: SessionBinding): ProviderAdapter {
    const key = `${binding.provider}:${binding.api}:${binding.model}`;
    const existing = cached.get(key);
    if (existing) return existing;

    let adapter: ProviderAdapter;
    if (binding.provider === "openai") {
      openai ??= {
        ...config.providers.openai,
        apiKey: requireApiKey(config.providers.openai),
      };
      adapter = implementations.openai(
        { ...stripProfileMeta(openai), model: binding.model },
        omitUndefined({
          onRequest: observers.onOpenAIRequest
            ? (req: unknown) => observers.onOpenAIRequest!(req as JsonObject)
            : undefined,
        }),
      );
    } else {
      gemini ??= {
        ...config.providers.gemini,
        apiKey: requireApiKey(config.providers.gemini),
      };
      adapter = implementations.gemini(
        { ...stripProfileMeta(gemini), model: binding.model },
        omitUndefined({
          onRequest: observers.onGeminiRequest
            ? (req: unknown) => observers.onGeminiRequest!(req as JsonObject)
            : undefined,
        }),
      );
    }
    cached.set(key, adapter);
    return adapter;
  }

  function resetConnectionsEffect(): Effect.Effect<void> {
    return Effect.forEach(
      [...cached.values()],
      (adapter) => {
        const res = adapter.resetConnections?.();
        if (!res) return Effect.void;
        if (Effect.isEffect(res)) return Effect.ignore(res);
        return Effect.ignore(tryPromiseEffect(() => Promise.resolve(res)));
      },
      { discard: true },
    );
  }

  async function resetConnections(): Promise<void> {
    await Promise.allSettled(
      [...cached.values()].map(async (adapter) => {
        const res = adapter.resetConnections?.();
        if (res && !Effect.isEffect(res)) await res;
      }),
    );
  }

  return { get, resetConnections, resetConnectionsEffect };
}
