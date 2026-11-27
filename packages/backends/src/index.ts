import type {
  BackendProvider,
  JsonObject,
  RunBackend,
  SessionBinding,
  SidecarGeneratedText,
  TurnDigestPromptSlice,
} from "@mas-chat/protocol";
import {
  requireApiKey,
  type AppConfig,
  type GeminiConfig,
  type OpenAIConfig,
} from "@mas-chat/config";
import {
  createOpenAIBackend,
  createOpenAIDigestGenerator,
  createOpenAITitleGenerator,
  inspectOpenAIModels,
  type OpenAIBackendDependencies,
  type OpenAIRunStore,
} from "@mas-chat/runtime-openai";
import {
  createGeminiBackend,
  createGeminiDigestGenerator,
  createGeminiTitleGenerator,
  type GeminiBackendDependencies,
  type GeminiRunStore,
} from "@mas-chat/runtime-gemini";

export type BackendRunStore = OpenAIRunStore & GeminiRunStore;

export interface BackendRequestObservers {
  onGeminiRequest?: (request: JsonObject) => void;
  onOpenAIRequest?: (request: JsonObject) => void;
}

export type SidecarGeneratorReturn = string | SidecarGeneratedText | undefined;

export type TitleGeneratorFn = (
  slice: { assistantText: string; userText: string },
  signal?: AbortSignal,
) => Promise<SidecarGeneratorReturn>;

export type DigestGeneratorFn = (
  slice: TurnDigestPromptSlice,
  signal?: AbortSignal,
) => Promise<SidecarGeneratorReturn>;

export interface BackendFactories {
  gemini(
    config: GeminiConfig & { apiKey: string },
    dependencies: GeminiBackendDependencies,
  ): RunBackend;
  geminiDigest?(config: {
    apiKey: string;
    baseURL: string;
    model: string;
  }): DigestGeneratorFn;
  geminiTitle?(config: {
    apiKey: string;
    baseURL: string;
    model: string;
  }): TitleGeneratorFn;
  openai(
    config: OpenAIConfig & { apiKey: string },
    dependencies: OpenAIBackendDependencies,
  ): RunBackend;
  openaiDigest?(config: {
    apiKey: string;
    baseURL: string;
    model: string;
  }): DigestGeneratorFn;
  openaiTitle?(config: {
    apiKey: string;
    baseURL: string;
    model: string;
  }): TitleGeneratorFn;
}

const factories: BackendFactories = {
  openai: createOpenAIBackend,
  gemini: createGeminiBackend,
  openaiTitle: createOpenAITitleGenerator,
  geminiTitle: createGeminiTitleGenerator,
  openaiDigest: createOpenAIDigestGenerator,
  geminiDigest: createGeminiDigestGenerator,
};

/** Readonly configuration in; no SDK construction or environment reads here. */
export function createBackendRegistry(
  store: BackendRunStore,
  config: AppConfig,
  implementations: BackendFactories = factories,
  observers: BackendRequestObservers = {},
) {
  const profiles = config.providers;
  const cached = new Map<string, RunBackend>();
  let openai: (OpenAIConfig & { apiKey: string }) | undefined;
  let gemini: (GeminiConfig & { apiKey: string }) | undefined;
  let openaiTitler: TitleGeneratorFn | undefined;
  let geminiTitler: TitleGeneratorFn | undefined;
  let openaiDigester: DigestGeneratorFn | undefined;
  let geminiDigester: DigestGeneratorFn | undefined;

  return {
    get(binding: SessionBinding): RunBackend {
      const key = JSON.stringify([
        binding.provider,
        binding.api,
        binding.model,
      ]);
      const existing = cached.get(key);
      if (existing) return existing;
      let backend: RunBackend;
      if (binding.provider === "openai") {
        openai ??= {
          ...profiles.openai,
          apiKey: requireApiKey(profiles.openai),
        };
        backend = implementations.openai(
          { ...openai, model: binding.model },
          {
            store,
            ...(observers.onOpenAIRequest
              ? {
                  onRequest: (req) =>
                    observers.onOpenAIRequest!(req as unknown as JsonObject),
                }
              : {}),
          },
        );
      } else {
        gemini ??= {
          ...profiles.gemini,
          apiKey: requireApiKey(profiles.gemini),
        };
        backend = implementations.gemini(
          { ...gemini, model: binding.model },
          {
            store,
            ...(observers.onGeminiRequest
              ? {
                  onRequest: (req) =>
                    observers.onGeminiRequest!(req as unknown as JsonObject),
                }
              : {}),
          },
        );
      }
      cached.set(key, backend);
      return backend;
    },

    async generateTitle(
      provider: BackendProvider,
      slice: { assistantText: string; userText: string },
      signal?: AbortSignal,
    ): Promise<SidecarGeneratorReturn> {
      if (provider === "openai") {
        const profile = profiles.openai;
        if (!profile.titleModel || profile.apiKeySource === "missing") {
          return undefined;
        }
        const build = implementations.openaiTitle ?? createOpenAITitleGenerator;
        openaiTitler ??= build({
          apiKey: requireApiKey(profile),
          baseURL: profile.baseURL,
          model: profile.titleModel,
        });
        return openaiTitler(slice, signal);
      }

      const profile = profiles.gemini;
      if (!profile.titleModel || profile.apiKeySource === "missing") {
        return undefined;
      }
      const build = implementations.geminiTitle ?? createGeminiTitleGenerator;
      geminiTitler ??= build({
        apiKey: requireApiKey(profile),
        baseURL: profile.baseURL,
        model: profile.titleModel,
      });
      return geminiTitler(slice, signal);
    },

    async generateTurnDigest(
      provider: BackendProvider,
      slice: TurnDigestPromptSlice,
      signal?: AbortSignal,
    ): Promise<SidecarGeneratorReturn> {
      if (provider === "openai") {
        const profile = profiles.openai;
        if (!profile.titleModel || profile.apiKeySource === "missing") {
          return undefined;
        }
        const build =
          implementations.openaiDigest ?? createOpenAIDigestGenerator;
        openaiDigester ??= build({
          apiKey: requireApiKey(profile),
          baseURL: profile.baseURL,
          model: profile.titleModel,
        });
        return openaiDigester(slice, signal);
      }

      const profile = profiles.gemini;
      if (!profile.titleModel || profile.apiKeySource === "missing") {
        return undefined;
      }
      const build =
        implementations.geminiDigest ?? createGeminiDigestGenerator;
      geminiDigester ??= build({
        apiKey: requireApiKey(profile),
        baseURL: profile.baseURL,
        model: profile.titleModel,
      });
      return geminiDigester(slice, signal);
    },

    async inspectOpenAIModels() {
      openai ??= {
        ...profiles.openai,
        apiKey: requireApiKey(profiles.openai),
      };
      return inspectOpenAIModels(openai);
    },
  };
}
