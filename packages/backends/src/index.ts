import {
  composeLocalToolHost,
  type BackendProvider,
  type ComposeToolHostOptions,
  type JsonObject,
  type LocalToolHost,
  type RunBackend,
  type SessionBinding,
  type SidecarGeneratedText,
  type ToolPack,
  type TurnDigestPromptSlice,
} from "@mas-chat/protocol";
import {
  requireApiKey,
  type AppConfig,
  type GeminiConfig,
  type LocalWebToolsConfig,
  type OpenAIConfig,
} from "@mas-chat/config";
import {
  createOpenAIBackend,
  createOpenAIDigestGenerator,
  createOpenAITitleGenerator,
  inspectOpenAIModels,
  type OpenAIBackendConfig,
  type OpenAIBackendDependencies,
  type OpenAIRunStore,
} from "@mas-chat/runtime-openai";
import {
  createGeminiBackend,
  createGeminiDigestGenerator,
  createGeminiTitleGenerator,
  type GeminiBackendConfig,
  type GeminiBackendDependencies,
  type GeminiRunStore,
} from "@mas-chat/runtime-gemini";
import { createWebToolPack } from "@mas-chat/web-tools";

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
    config: GeminiBackendConfig,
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
    config: OpenAIBackendConfig,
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

export interface RoleToolHostOptions extends ComposeToolHostOptions {
  readonly extraPacks?: readonly ToolPack[];
  readonly provider: BackendProvider;
}

const factories: BackendFactories = {
  openai: createOpenAIBackend,
  gemini: createGeminiBackend,
  openaiTitle: createOpenAITitleGenerator,
  geminiTitle: createGeminiTitleGenerator,
  openaiDigest: createOpenAIDigestGenerator,
  geminiDigest: createGeminiDigestGenerator,
};

function webConfigKey(web: LocalWebToolsConfig): string {
  return JSON.stringify([web.directory, web.generalWeb, web.bakaTsuki]);
}

function stripWebToolsProfile<
  T extends (OpenAIConfig | GeminiConfig) & { apiKey: string },
>(profile: T): Omit<T, "localWebTools" | "apiKeySource" | "provider" | "api" | "titleModel"> {
  const {
    localWebTools: _web,
    apiKeySource: _src,
    provider: _prov,
    api: _api,
    titleModel: _title,
    ...rest
  } = profile;
  return rest;
}

/** Readonly configuration in; no SDK construction or environment reads here. */
export function createBackendRegistry(
  store: BackendRunStore,
  config: AppConfig,
  implementations: BackendFactories = factories,
  observers: BackendRequestObservers = {},
  extraToolPacks: readonly ToolPack[] = [],
) {
  const profiles = config.providers;
  const cached = new Map<string, RunBackend>();
  const webPacks = new Map<string, ToolPack>();
  let openai: (OpenAIConfig & { apiKey: string }) | undefined;
  let gemini: (GeminiConfig & { apiKey: string }) | undefined;
  let openaiTitler: TitleGeneratorFn | undefined;
  let geminiTitler: TitleGeneratorFn | undefined;
  let openaiDigester: DigestGeneratorFn | undefined;
  let geminiDigester: DigestGeneratorFn | undefined;

  function resolveWebPack(provider: BackendProvider): ToolPack | undefined {
    const webCfg = profiles[provider].localWebTools;
    if (!webCfg) return undefined;
    const key = webConfigKey(webCfg);
    let pack = webPacks.get(key);
    if (!pack) {
      pack = createWebToolPack(webCfg);
      webPacks.set(key, pack);
    }
    return pack;
  }

  function composeForRole(options: RoleToolHostOptions): LocalToolHost | undefined {
    const webPack = resolveWebPack(options.provider);
    const packs: ToolPack[] = [
      ...(webPack ? [webPack] : []),
      ...extraToolPacks,
      ...(options.extraPacks ?? []),
    ];
    if (packs.length === 0) return undefined;
    const host = composeLocalToolHost(packs, options);
    return host.definitions.length > 0 ? host : undefined;
  }

  return {
    createToolHostForRole(options: RoleToolHostOptions): LocalToolHost | undefined {
      return composeForRole(options);
    },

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
        const toolHost = composeForRole({ provider: "openai", actor: "bot" });
        backend = implementations.openai(
          {
            ...stripWebToolsProfile(openai),
            model: binding.model,
            ...(toolHost ? { localToolDefinitions: toolHost.definitions } : {}),
          },
          {
            store,
            ...(toolHost ? { toolHost } : {}),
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
        const toolHost = composeForRole({ provider: "gemini", actor: "bot" });
        backend = implementations.gemini(
          {
            ...stripWebToolsProfile(gemini),
            model: binding.model,
            ...(toolHost ? { localToolDefinitions: toolHost.definitions } : {}),
          },
          {
            store,
            ...(toolHost ? { toolHost } : {}),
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
      return inspectOpenAIModels(stripWebToolsProfile(openai));
    },
  };
}
