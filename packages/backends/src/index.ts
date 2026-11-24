import type {
  BackendProvider,
  JournalRecord,
  ResolvedTurn,
  RunBackend,
  SessionBinding,
  SessionCreatedRecord,
  TurnTextProjection,
} from "@mas-chat/protocol";
import {
  requireApiKey,
  type AppConfig,
  type GeminiConfig,
  type OpenAIConfig,
} from "@mas-chat/config";
import {
  createOpenAIBackend,
  projectOpenAITurn,
  type OpenAIRunStore,
} from "@mas-chat/runtime-openai";
import {
  createGeminiBackend,
  projectGeminiTurn,
  type GeminiRunStore,
} from "@mas-chat/runtime-gemini";

export type BackendRunStore = OpenAIRunStore & GeminiRunStore;

export interface BackendFactories {
  openai(
    config: OpenAIConfig & { apiKey: string },
    dependencies: { store: OpenAIRunStore },
  ): RunBackend;
  gemini(
    config: GeminiConfig & { apiKey: string },
    dependencies: { store: GeminiRunStore },
  ): RunBackend;
}

const factories: BackendFactories = {
  openai: createOpenAIBackend,
  gemini: createGeminiBackend,
};

/** Readonly configuration in; no SDK construction or environment reads here. */
export function createBackendRegistry(
  store: BackendRunStore,
  config: AppConfig,
  implementations: BackendFactories = factories,
) {
  const profiles = config.providers;
  const cached = new Map<string, RunBackend>();
  let openai: (OpenAIConfig & { apiKey: string }) | undefined;
  let gemini: (GeminiConfig & { apiKey: string }) | undefined;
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
          { store },
        );
      } else {
        gemini ??= {
          ...profiles.gemini,
          apiKey: requireApiKey(profiles.gemini),
        };
        backend = implementations.gemini(
          { ...gemini, model: binding.model },
          { store },
        );
      }
      cached.set(key, backend);
      return backend;
    },
  };
}

const projections = { openai: projectOpenAITurn, gemini: projectGeminiTurn };

/** Reading native history never requires credentials or an SDK client. */
export function projectTurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
  provider: BackendProvider = (records[0] as SessionCreatedRecord).binding
    .provider,
): TurnTextProjection {
  return projections[provider](turn, records);
}
