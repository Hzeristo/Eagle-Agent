import type {
  JournalRecord,
  ResolvedTurn,
  RunBackend,
  RunStore,
  SessionBinding,
} from "@mas-chat/protocol";
import {
  requireApiKey,
  type AppConfig,
  type OpenAIConfig,
  type GeminiConfig,
} from "@mas-chat/config";
import {
  createOpenAIBackend,
  projectOpenAITurn,
} from "@mas-chat/runtime-openai";
import {
  createGeminiBackend,
  projectGeminiTurn,
} from "@mas-chat/runtime-gemini";

export interface BackendFactories {
  openai(
    config: OpenAIConfig & { apiKey: string },
    dependencies: { store: RunStore },
  ): RunBackend;
  gemini(
    config: GeminiConfig & { apiKey: string },
    dependencies: { store: RunStore },
  ): RunBackend;
}
const factories: BackendFactories = {
  openai: createOpenAIBackend,
  gemini: createGeminiBackend,
};

/** Readonly configuration in; no SDK construction or environment reads here. */
export function createBackendRegistry(
  store: RunStore,
  config: AppConfig,
  implementations: BackendFactories = factories,
) {
  const profiles = config.providers;
  const cached = new Map<string, RunBackend>();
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
        backend = implementations.openai(
          {
            ...profiles.openai,
            model: binding.model,
            apiKey: requireApiKey(profiles.openai),
          },
          { store },
        );
      } else {
        backend = implementations.gemini(
          {
            ...profiles.gemini,
            model: binding.model,
            apiKey: requireApiKey(profiles.gemini),
          },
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
export function projectTurn(turn: ResolvedTurn, records: JournalRecord[]) {
  const created = records.find((record) => record.kind === "session.created");
  const project = projections[created!.binding.provider];
  return project(turn, records);
}
