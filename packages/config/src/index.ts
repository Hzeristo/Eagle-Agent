import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import {
  DEFAULT_DATA_DIRECTORY,
  type BackendProvider,
  type BackendRunPolicy,
  type SessionBinding,
} from "@mas-chat/protocol";
import {
  baseUrlValue,
  booleanValue,
  ConfigError,
  credentials,
  DEFAULT_BOT_MAX_TOOL_ROUNDS,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAILY_WORKER_BUDGET_USD,
  DEFAULT_EPOCH_CEILING_CHARS,
  DEFAULT_EPOCH_IDLE_ROLLOVER_MS,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  DEFAULT_WORKER_MAX_TOOL_ROUNDS,
  DEFAULT_WORKER_UNCACHED_TOKEN_LIMIT,
  definedEnvironment,
  enumValue,
  foldTriggerValue,
  integerValue,
  MAX_CONFIGURABLE_OUTPUT_TOKENS,
  optionalIntegerValue,
  optionalModelValue,
  parseBackend,
  parseDaemonRuntimeConfig,
  stringValue,
  type ApiKeySource,
  type AutoDreamMode,
  type ConfigErrorCode,
  type DaemonRuntimeConfig,
} from "./env-parsers.js";
import {
  createPromptSource,
  DEFAULT_PROMPT_FILE_PATH,
  DEFAULT_WORKER_PROMPT_FILE_PATH,
  SEED_READING_CRAFT_TOPIC_PATH,
  type PromptProfile,
} from "./prompt-file.js";

export {
  ConfigError,
  DEFAULT_BOT_MAX_TOOL_ROUNDS,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAILY_WORKER_BUDGET_USD,
  DEFAULT_EPOCH_CEILING_CHARS,
  DEFAULT_EPOCH_IDLE_ROLLOVER_MS,
  DEFAULT_MAX_CONCURRENT_WORKERS,
  DEFAULT_WORKER_MAX_TOOL_ROUNDS,
  DEFAULT_WORKER_UNCACHED_TOKEN_LIMIT,
  parseBackend,
  type ApiKeySource,
  type AutoDreamMode,
  type ConfigErrorCode,
  type DaemonRuntimeConfig,
} from "./env-parsers.js";
export {
  DEFAULT_PROMPT_FILE_PATH,
  DEFAULT_WORKER_PROMPT_FILE_PATH,
  SEED_READING_CRAFT_TOPIC_PATH,
  type PromptProfile,
} from "./prompt-file.js";
export { DEFAULT_FOLD_TRIGGER_CHARS } from "@mas-chat/protocol";

export const DEFAULT_GEMINI_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_TOOL_ROUNDS = DEFAULT_WORKER_MAX_TOOL_ROUNDS;

interface ConnectionConfig {
  readonly apiKey?: string;
  readonly apiKeySource: ApiKeySource;
  readonly baseURL: string;
  readonly model: string;
  readonly titleModel?: string;
  readonly webSearch: boolean;
}

export interface LocalWebToolsConfig {
  readonly directory: string;
  readonly generalWeb: boolean;
  readonly bakaTsuki: boolean;
}

export interface OpenAIConfig extends ConnectionConfig {
  readonly localWebTools?: LocalWebToolsConfig;
  readonly provider: "openai";
  readonly api: "responses";
  readonly backgroundFallback: "never" | "on_unsupported";
  readonly codeInterpreter: boolean;
  readonly maxOutputTokens?: number;
  readonly maxToolRounds: number;
  readonly reasoningEffort:
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | "max";
  readonly reasoningSummary: "auto" | "concise" | "detailed";
  readonly textVerbosity: "low" | "medium" | "high";
}

export interface GeminiConfig extends ConnectionConfig {
  readonly localWebTools?: LocalWebToolsConfig;
  readonly provider: "gemini";
  readonly api: "interactions";
  readonly thinkingLevel: "low" | "medium" | "high";
  readonly thinkingSummaries: "auto" | "none";
  readonly maxOutputTokens?: number;
  readonly maxToolRounds: number;
  readonly idleTimeoutMs: number;
  readonly codeExecution: boolean;
  readonly urlContext: boolean;
}

export type ProviderConfig = OpenAIConfig | GeminiConfig;

export interface AppConfig {
  readonly selectedBackend?: BackendProvider;
  readonly providers: Readonly<{ openai: OpenAIConfig; gemini: GeminiConfig }>;
  readonly daemon: DaemonRuntimeConfig;
  readonly dataDirectory: string;
  readonly foldTriggerChars: number | null;
  readonly promptFilePath: string;
  readonly readPrompt: () => PromptProfile;
  readonly workerPromptFilePath: string;
  readonly readWorkerPrompt: () => PromptProfile;
  readonly envFileLoaded: boolean;
  readonly envFilePath: string;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  envFileName?: string;
  promptFilePath?: string;
  workerPromptFilePath?: string;
}

/** Read once, validate both peers, and return a readonly application configuration. */
export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const envFilePath = path.resolve(cwd, options.envFileName ?? ".env");
  let dotEnv: Record<string, string> = {};
  const envFileLoaded = existsSync(envFilePath);
  if (envFileLoaded) {
    try {
      dotEnv = definedEnvironment(parseEnv(readFileSync(envFilePath, "utf8")));
    } catch {
      throw new ConfigError(`Cannot parse ${envFilePath}`);
    }
  }
  const values = {
    ...definedEnvironment(options.env ?? process.env),
    ...dotEnv,
  };
  const dataDirectory = path.resolve(
    cwd,
    stringValue(values, "MAS_CHAT_DATA_DIR", DEFAULT_DATA_DIRECTORY),
  );
  const foldTriggerChars = foldTriggerValue(values);
  const selected = values.MAS_CHAT_BACKEND?.trim();
  const selectedBackend = selected ? parseBackend(selected) : undefined;
  const webDocumentsDirectory = path.join(dataDirectory, "web-documents");
  const openaiGeneralWebTools = booleanValue(
    values,
    "OPENAI_LOCAL_WEB_TOOLS",
    true,
  );
  const openaiBakaTsukiTools = booleanValue(
    values,
    "OPENAI_BAKA_TSUKI_TOOLS",
    openaiGeneralWebTools,
  );
  const openaiTitleModel = optionalModelValue(values, "OPENAI_TITLE_MODEL", "");
  const openaiMaxOutputTokens = optionalIntegerValue(
    values,
    "OPENAI_MAX_OUTPUT_TOKENS",
    MAX_CONFIGURABLE_OUTPUT_TOKENS,
  );
  const openai: OpenAIConfig = {
    ...(openaiGeneralWebTools || openaiBakaTsukiTools
      ? {
          localWebTools: {
            directory: webDocumentsDirectory,
            generalWeb: openaiGeneralWebTools,
            bakaTsuki: openaiBakaTsukiTools,
          },
        }
      : {}),
    provider: "openai",
    api: "responses",
    ...credentials(values, dotEnv, "openai"),
    baseURL: baseUrlValue(
      values,
      "OPENAI_BASE_URL",
      "https://api.openai.com/v1",
    ),
    model: stringValue(values, "OPENAI_MODEL", "gpt-6-astra"),
    ...(openaiTitleModel === undefined ? {} : { titleModel: openaiTitleModel }),
    ...(openaiMaxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: openaiMaxOutputTokens }),
    maxToolRounds: integerValue(
      values,
      "OPENAI_MAX_TOOL_ROUNDS",
      DEFAULT_MAX_TOOL_ROUNDS,
      100,
    ),
    webSearch: booleanValue(values, "OPENAI_WEB_SEARCH", true),
    backgroundFallback: enumValue(
      values,
      "OPENAI_BACKGROUND_FALLBACK",
      ["never", "on_unsupported"] as const,
      "on_unsupported",
    ),
    codeInterpreter: booleanValue(values, "OPENAI_CODE_INTERPRETER", false),
    reasoningEffort: enumValue(
      values,
      "OPENAI_REASONING_EFFORT",
      ["minimal", "low", "medium", "high", "xhigh", "max"] as const,
      "max",
    ),
    reasoningSummary: enumValue(
      values,
      "OPENAI_REASONING_SUMMARY",
      ["auto", "concise", "detailed"] as const,
      "auto",
    ),
    textVerbosity: enumValue(
      values,
      "OPENAI_TEXT_VERBOSITY",
      ["low", "medium", "high"] as const,
      "medium",
    ),
  };
  const generalWebTools = booleanValue(
    values,
    "GEMINI_LOCAL_WEB_TOOLS",
    true,
  );
  const bakaTsukiTools = booleanValue(
    values,
    "GEMINI_BAKA_TSUKI_TOOLS",
    generalWebTools,
  );
  const geminiTitleModel = optionalModelValue(
    values,
    "GEMINI_TITLE_MODEL",
    "gemini-4-hydrogen",
  );
  const geminiMaxOutputTokens = optionalIntegerValue(
    values,
    "GEMINI_MAX_OUTPUT_TOKENS",
    MAX_CONFIGURABLE_OUTPUT_TOKENS,
  );
  const gemini: GeminiConfig = {
    ...(generalWebTools || bakaTsukiTools
      ? {
          localWebTools: {
            directory: webDocumentsDirectory,
            generalWeb: generalWebTools,
            bakaTsuki: bakaTsukiTools,
          },
        }
      : {}),
    provider: "gemini",
    api: "interactions",
    ...credentials(values, dotEnv, "gemini"),
    baseURL: baseUrlValue(
      values,
      "GEMINI_BASE_URL",
      "https://generativelanguage.googleapis.com",
    ),
    model: stringValue(values, "GEMINI_MODEL", "gemini-4-argon"),
    ...(geminiTitleModel === undefined ? {} : { titleModel: geminiTitleModel }),
    ...(geminiMaxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: geminiMaxOutputTokens }),
    webSearch: booleanValue(values, "GEMINI_WEB_SEARCH", true),
    codeExecution: booleanValue(values, "GEMINI_CODE_EXECUTION", false),
    urlContext: booleanValue(values, "GEMINI_URL_CONTEXT", false),
    thinkingLevel: enumValue(
      values,
      "GEMINI_THINKING_LEVEL",
      ["low", "medium", "high"] as const,
      "medium",
    ),
    thinkingSummaries: enumValue(
      values,
      "GEMINI_THINKING_SUMMARIES",
      ["auto", "none"] as const,
      "auto",
    ),
    maxToolRounds: integerValue(
      values,
      "GEMINI_MAX_TOOL_ROUNDS",
      DEFAULT_MAX_TOOL_ROUNDS,
      100,
    ),
    idleTimeoutMs: integerValue(
      values,
      "GEMINI_IDLE_TIMEOUT_MS",
      DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
      3600000,
    ),
  };
  const promptFilePath = options.promptFilePath
    ? path.resolve(cwd, options.promptFilePath)
    : DEFAULT_PROMPT_FILE_PATH;
  const readPrompt = createPromptSource(
    promptFilePath,
    (message) => new ConfigError(message),
  );
  const workerPromptFilePath = options.workerPromptFilePath
    ? path.resolve(cwd, options.workerPromptFilePath)
    : DEFAULT_WORKER_PROMPT_FILE_PATH;
  const readWorkerPrompt = createPromptSource(
    workerPromptFilePath,
    (message) => new ConfigError(message),
  );
  return {
    ...(selectedBackend === undefined ? {} : { selectedBackend }),
    providers: { openai, gemini },
    daemon: parseDaemonRuntimeConfig(values),
    dataDirectory,
    foldTriggerChars,
    promptFilePath,
    readPrompt,
    workerPromptFilePath,
    readWorkerPrompt,
    envFileLoaded,
    envFilePath,
  };
}

/** Consume the readiness computed by loadConfig; never validate the key again. */
export function requireApiKey(config: ProviderConfig): string {
  if (config.apiKeySource === "missing") {
    throw new ConfigError(
      `${config.provider.toUpperCase()}_API_KEY is not configured`,
    );
  }
  return config.apiKey!;
}

export function sessionBinding(
  config: AppConfig,
  provider: BackendProvider | undefined = config.selectedBackend,
): SessionBinding {
  if (provider === undefined) {
    throw new ConfigError(
      "Select openai or gemini explicitly with --backend, the session API, or MAS_CHAT_BACKEND",
    );
  }
  const profile = config.providers[provider];
  return {
    provider: profile.provider,
    api: profile.api,
    model: profile.model,
  } as SessionBinding;
}

export function conversationPolicy(config: AppConfig): BackendRunPolicy {
  const prompt = config.readPrompt();
  return {
    developerPrompt: prompt.developerPrompt,
    sessionFollowingInstruction: prompt.sessionFollowingInstruction,
    foldTriggerChars: config.foldTriggerChars,
  };
}

export function publicConfig(config: AppConfig) {
  const redact = <T extends ProviderConfig>(profile: T) => {
    const { apiKey: _secret, ...safe } = profile;
    return { ...safe, apiKeyConfigured: profile.apiKeySource !== "missing" };
  };
  return {
    selectedBackend: config.selectedBackend ?? null,
    foldTriggerChars: config.foldTriggerChars,
    daemon: config.daemon,
    providers: {
      openai: redact(config.providers.openai),
      gemini: redact(config.providers.gemini),
    },
  };
}
