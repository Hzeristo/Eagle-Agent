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
        openai ??= { ...profiles.openai, apiKey: requireApiKey(profiles.openai) };
        backend = implementations.openai(
          { ...openai, model: binding.model },
          { store },
        );
      } else {
        gemini ??= { ...profiles.gemini, apiKey: requireApiKey(profiles.gemini) };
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
export function projectTurn(turn: ResolvedTurn, records: JournalRecord[]) {
  const created = records.find((record) => record.kind === "session.created");
  const project = projections[created!.binding.provider];
  return project(turn, records);
}
