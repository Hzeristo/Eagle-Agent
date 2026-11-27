import {
  composeLocalToolHost,
  type BackendProvider,
  type ComposeToolHostOptions,
  type JsonObject,
  type LocalToolHost,
  type RunBackend,
  type SessionBinding,
  type SessionSearchHit,
  type SidecarGeneratedText,
  type ToolCapabilityScope,
  type ToolPack,
  type TurnDigestPromptSlice,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import {
  requireApiKey,
  SEED_READING_CRAFT_TOPIC_PATH,
  type AppConfig,
  type GeminiConfig,
  type LocalWebToolsConfig,
  type OpenAIConfig,
} from "@mas-chat/config";
import {
  BoardStore,
  createBoardToolPack,
  createMemoryToolPack,
  MemoryStore,
  type TranscriptSearchCard,
} from "@mas-chat/memory";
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

export type BackendRunStore = OpenAIRunStore &
  GeminiRunStore & {
    searchSessions?: (
      query: string,
      filter?: TurnSearchFilter,
    ) => Promise<SessionSearchHit[]>;
  };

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

function buildTranscriptSearchPort(store: BackendRunStore) {
  const searchFn = store.searchSessions?.bind(store);
  if (!searchFn) return undefined;

  return async (
    queries: readonly string[],
    limit: number,
  ): Promise<readonly TranscriptSearchCard[]> => {
    const byTurnKey = new Map<
      string,
      { hit: SessionSearchHit; matchedQueries: Set<string> }
    >();

    for (const query of queries) {
      const hits = await searchFn(query, { includeArchived: true, limit });
      for (const hit of hits) {
        const key = `${hit.sessionId}/${hit.turnId}`;
        let entry = byTurnKey.get(key);
        if (!entry) {
          entry = { hit, matchedQueries: new Set() };
          byTurnKey.set(key, entry);
        }
        entry.matchedQueries.add(query);
      }
    }

    return [...byTurnKey.values()].slice(0, limit).map(({ hit, matchedQueries }) => {
      const combined = `${hit.userText} — ${hit.assistantText}`
        .replace(/\s+/g, " ")
        .trim();
      const excerpt =
        [...combined].length <= 160
          ? combined
          : `${[...combined].slice(0, 159).join("")}…`;
      return {
        source: "transcript" as const,
        ref: `turn:${hit.sessionId}/${hit.turnId}`,
        sessionId: hit.sessionId,
        turnId: hit.turnId,
        ...(hit.title ? { title: hit.title } : {}),
        excerpt,
        matchedQueries: [...matchedQueries],
        updatedAt: hit.updatedAt,
      };
    });
  };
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
  const transcriptSearch = buildTranscriptSearchPort(store);
  const memoryStore = new MemoryStore({
    dataDirectory: config.dataDirectory,
    seedReadingCraftPath: SEED_READING_CRAFT_TOPIC_PATH,
    ...(transcriptSearch ? { transcriptSearch } : {}),
  });
  const boardStore = new BoardStore({
    dataDirectory: config.dataDirectory,
  });
  const memoryPack = createMemoryToolPack(memoryStore);
  const boardPack = createBoardToolPack(boardStore);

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

  function composeForRole(
    options: RoleToolHostOptions,
  ): LocalToolHost | undefined {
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

    const effectiveOptions: ComposeToolHostOptions =
      options.actor === "worker" && options.allowedCapabilities === undefined
        ? { ...options, allowedCapabilities: DEFAULT_WORKER_CAPABILITIES }
        : options;

    const host = composeLocalToolHost(packs, effectiveOptions);
    return host.definitions.length > 0 ? host : undefined;
  }

  return {
    boardStore,
    memoryStore,

    close(): void {
      memoryStore.close();
    },

    createToolHostForRole(
      options: RoleToolHostOptions,
    ): LocalToolHost | undefined {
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
