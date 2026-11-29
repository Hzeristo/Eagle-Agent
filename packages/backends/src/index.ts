import { Effect } from "effect";
import {
  compilePythonToolStubs,
  compileTypeScriptToolStubs,
  composeLocalToolHost,
  tryPromiseEffect,
  type BackendProvider,
  type ComposeLocalToolHostOptions,
  type JsonObject,
  type ProtocolToolSpec,
  type RunBackend,
  type SessionBinding,
  type SessionSearchHit,
  type SessionTitlePromptSlice,
  type SidecarGeneratedText,
  type ToolCapabilityScope,
  type ToolHubCatalogSnapshot,
  type ToolHubHost,
  type ToolInvocationHook,
  type ToolPack,
  type TurnDigestPromptSlice,
  type TurnRunStore,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import {
  requireApiKey,
  resolveAmbientProvider,
  SEED_READING_CRAFT_TOPIC_PATH,
  type AppConfig,
  type GeminiConfig,
  type LocalWebToolsConfig,
  type OpenAIConfig,
  type ResolveAmbientProviderOptions,
} from "@mas-chat/config";

export { resolveAmbientProvider, type ResolveAmbientProviderOptions };
import {
  BoardStore,
  createBoardToolPack,
  createMemoryToolPack,
  createTranscriptSearchPort,
  MemoryStore,
} from "@mas-chat/memory";
import {
  createOpenAIBackend,
  createOpenAIDigestGenerator,
  createOpenAITitleGenerator,
  inspectOpenAIModels,
  type OpenAIBackendConfig,
  type OpenAIBackendDependencies,
} from "@mas-chat/runtime-openai";
import {
  createGeminiBackend,
  createGeminiDigestGenerator,
  createGeminiTitleGenerator,
  type GeminiBackendConfig,
  type GeminiBackendDependencies,
} from "@mas-chat/runtime-gemini";
import { createWebToolPack, WEB_TOOL_SPECS } from "@mas-chat/web-tools";

export type BackendRunStore = TurnRunStore & {
  searchTurns?: (
    query: string,
    filter?: TurnSearchFilter,
  ) => Promise<SessionSearchHit[]>;
};

export interface BackendRequestObservers {
  onGeminiRequest?: (request: JsonObject) => void;
  onOpenAIRequest?: (request: JsonObject) => void;
  onToolInvocationAttempt?: ToolInvocationHook;
}

export type SidecarGeneratorReturn = string | SidecarGeneratedText | undefined;

export type TitleGeneratorFn = (
  slice: SessionTitlePromptSlice,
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

export interface RoleToolHostOptions extends ComposeLocalToolHostOptions {
  readonly extraPacks?: readonly ToolPack[];
  readonly provider: BackendProvider;
}

export interface BackendRegistryStores {
  readonly boardStore?: BoardStore;
  readonly memoryStore?: MemoryStore;
  readonly onToolInvocationAttempt?: ToolInvocationHook;
}

export type RoleToolHubHost = ToolHubHost & {
  readonly specs: Readonly<Record<string, ProtocolToolSpec>>;
};

export interface BackendRegistry {
  readonly boardStore: BoardStore;
  close(): void;
  compileSdkStubsForRole(
    options: RoleToolHostOptions,
    language?: "python" | "typescript",
  ): string;
  createToolHostForRole(options: RoleToolHostOptions): RoleToolHubHost | undefined;
  describeToolCatalogForRole(options: RoleToolHostOptions): ToolHubCatalogSnapshot;
  generateTitle(
    provider: BackendProvider,
    slice: SessionTitlePromptSlice,
    signal?: AbortSignal,
  ): Promise<SidecarGeneratorReturn>;
  generateTurnDigest(
    provider: BackendProvider,
    slice: TurnDigestPromptSlice,
    signal?: AbortSignal,
  ): Promise<SidecarGeneratorReturn>;
  get(binding: SessionBinding): RunBackend;
  inspectOpenAIModels(): ReturnType<typeof inspectOpenAIModels>;
  readonly memoryStore: MemoryStore;
  resetConnections(): Promise<void>;
  resetConnectionsEffect(): Effect.Effect<void>;
}

const DEFAULT_WORKER_CAPABILITIES: readonly ToolCapabilityScope[] = [
  "public_web",
  "graph_recall",
];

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
>(
  profile: T,
): Omit<
  T,
  "localWebTools" | "apiKeySource" | "provider" | "api" | "titleModel"
> {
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
  stores?: BackendRegistryStores,
): BackendRegistry {
  const profiles = config.providers;
  const cached = new Map<string, RunBackend>();
  const webPacks = new Map<string, ToolPack>();
  const ownsMemoryStore = stores?.memoryStore === undefined;
  const transcriptSearch = createTranscriptSearchPort(
    store.searchTurns?.bind(store),
  );
  const memoryStore =
    stores?.memoryStore ??
    new MemoryStore({
      dataDirectory: config.dataDirectory,
      seedReadingCraftPath: SEED_READING_CRAFT_TOPIC_PATH,
      ...(transcriptSearch ? { transcriptSearch } : {}),
    });
  const boardStore =
    stores?.boardStore ??
    new BoardStore({
      dataDirectory: config.dataDirectory,
    });
  const memoryPack = createMemoryToolPack(memoryStore);
  const boardPack = createBoardToolPack(boardStore);

  let openai: (OpenAIConfig & { apiKey: string }) | undefined;
  let gemini: (GeminiConfig & { apiKey: string }) | undefined;
  const titlers: Partial<Record<BackendProvider, TitleGeneratorFn>> = {};
  const digesters: Partial<Record<BackendProvider, DigestGeneratorFn>> = {};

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

  function composeForRole(
    options: RoleToolHostOptions,
  ): RoleToolHubHost | undefined {
    const webPack = resolveWebPack(options.provider);
    const customPacks: ToolPack[] = [
      ...extraToolPacks,
      ...(options.extraPacks ?? []),
    ];
    const overriddenNames = new Set(
      customPacks.flatMap((p) => p.definitions.map((d) => d.name)),
    );
    const builtinPacks = [
      ...(webPack ? [webPack] : []),
      memoryPack,
      boardPack,
    ].filter((pack) =>
      pack.definitions.every((d) => !overriddenNames.has(d.name)),
    );

    const packs: ToolPack[] = [...builtinPacks, ...customPacks];
    if (packs.length === 0) return undefined;

    const invocationHook =
      options.onToolInvocationAttempt ??
      stores?.onToolInvocationAttempt ??
      observers.onToolInvocationAttempt;
    const effectiveOptions: ComposeLocalToolHostOptions = {
      ...options,
      ...(options.actor === "worker" &&
      options.allowedCapabilities === undefined
        ? { allowedCapabilities: DEFAULT_WORKER_CAPABILITIES }
        : {}),
      ...(invocationHook ? { onToolInvocationAttempt: invocationHook } : {}),
    };

    const host = composeLocalToolHost(packs, effectiveOptions);
    if (host.definitions.length === 0 && host.sdkOperations.length === 0) {
      return undefined;
    }
    return {
      ...host,
      specs: {
        ...WEB_TOOL_SPECS,
        ...(host.specs ?? {}),
      },
    };
  }

  function runSidecar<TSlice>(
    provider: BackendProvider,
    cache: Partial<
      Record<
        BackendProvider,
        (slice: TSlice, signal?: AbortSignal) => Promise<SidecarGeneratorReturn>
      >
    >,
    builders: Record<
      BackendProvider,
      (cfg: {
        apiKey: string;
        baseURL: string;
        model: string;
      }) => (
        slice: TSlice,
        signal?: AbortSignal,
      ) => Promise<SidecarGeneratorReturn>
    >,
    slice: TSlice,
    signal?: AbortSignal,
  ): Promise<SidecarGeneratorReturn> {
    const profile = profiles[provider];
    if (!profile.titleModel || profile.apiKeySource === "missing") {
      return Promise.resolve(undefined);
    }
    cache[provider] ??= builders[provider]({
      apiKey: requireApiKey(profile),
      baseURL: profile.baseURL,
      model: profile.titleModel,
    });
    return cache[provider]!(slice, signal);
  }

  const resetConnectionsEffect = (): Effect.Effect<void> =>
    Effect.forEach(
      cached.values(),
      (backend) =>
        tryPromiseEffect(() => Promise.resolve(backend.resetConnections?.())).pipe(
          Effect.catch(() => Effect.void),
        ),
      { concurrency: "unbounded", discard: true },
    );

  return {
    boardStore,
    memoryStore,
    resetConnectionsEffect,

    close(): void {
      for (const backend of cached.values()) {
        void backend.resetConnections?.();
      }
      if (ownsMemoryStore) {
        memoryStore.close();
      }
    },

    async resetConnections(): Promise<void> {
      await Promise.allSettled(
        [...cached.values()].map((backend) =>
          Promise.resolve(backend.resetConnections?.()),
        ),
      );
    },

    compileSdkStubsForRole(
      options: RoleToolHostOptions,
      language: "python" | "typescript" = "python",
    ): string {
      const host = composeForRole(options);
      if (!host || host.sdkOperations.length === 0) return "";
      return language === "python"
        ? compilePythonToolStubs(host.sdkOperations)
        : compileTypeScriptToolStubs(host.sdkOperations);
    },

    createToolHostForRole(
      options: RoleToolHostOptions,
    ): RoleToolHubHost | undefined {
      return composeForRole(options);
    },

    describeToolCatalogForRole(
      options: RoleToolHostOptions,
    ): ToolHubCatalogSnapshot {
      const host = composeForRole(options);
      return host
        ? host.describeCatalog()
        : { topLevelTools: [], sdkOperations: [] };
    },

    get(binding: SessionBinding): RunBackend {
      const key = JSON.stringify([
        binding.provider,
        binding.api,
        binding.model,
      ]);
      const existing = cached.get(key);
      if (existing) return existing;
      const toolHost = composeForRole({
        provider: binding.provider,
        actor: "bot",
      });
      let backend: RunBackend;
      if (binding.provider === "openai") {
        openai ??= {
          ...profiles.openai,
          apiKey: requireApiKey(profiles.openai),
        };
        backend = implementations.openai(
          { ...stripWebToolsProfile(openai), model: binding.model },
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
        backend = implementations.gemini(
          { ...stripWebToolsProfile(gemini), model: binding.model },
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

    generateTitle(
      provider: BackendProvider,
      slice: SessionTitlePromptSlice,
      signal?: AbortSignal,
    ): Promise<SidecarGeneratorReturn> {
      return runSidecar(
        provider,
        titlers,
        {
          openai: implementations.openaiTitle ?? createOpenAITitleGenerator,
          gemini: implementations.geminiTitle ?? createGeminiTitleGenerator,
        },
        slice,
        signal,
      );
    },

    generateTurnDigest(
      provider: BackendProvider,
      slice: TurnDigestPromptSlice,
      signal?: AbortSignal,
    ): Promise<SidecarGeneratorReturn> {
      return runSidecar(
        provider,
        digesters,
        {
          openai: implementations.openaiDigest ?? createOpenAIDigestGenerator,
          gemini: implementations.geminiDigest ?? createGeminiDigestGenerator,
        },
        slice,
        signal,
      );
    },

    inspectOpenAIModels() {
      openai ??= {
        ...profiles.openai,
        apiKey: requireApiKey(profiles.openai),
      };
      return inspectOpenAIModels(stripWebToolsProfile(openai));
    },
  };
}
