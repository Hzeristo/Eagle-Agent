import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import {
  decodeWithSchema,
  DEFAULT_DATA_DIRECTORY,
  DEFAULT_FOLD_TRIGGER_CHARS,
  type BackendProvider,
  type BackendRunPolicy,
  type CodedDomainError,
  type DomainErrorCategory,
  type SessionBinding,
} from "@mas-chat/protocol";
import {
  createPromptSource,
  DEFAULT_PROMPT_FILE_PATH,
  DEFAULT_WORKER_PROMPT_FILE_PATH,
  SEED_READING_CRAFT_TOPIC_PATH,
  type PromptProfile,
} from "./prompt-file.js";

export {
  DEFAULT_PROMPT_FILE_PATH,
  DEFAULT_WORKER_PROMPT_FILE_PATH,
  SEED_READING_CRAFT_TOPIC_PATH,
  type PromptProfile,
} from "./prompt-file.js";
export { DEFAULT_FOLD_TRIGGER_CHARS } from "@mas-chat/protocol";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 4319;
export const DEFAULT_WEB_PORT = 8787;
export const DEFAULT_BOT_MAX_TOOL_ROUNDS = 6;
export const DEFAULT_WORKER_MAX_TOOL_ROUNDS = 24;
export const DEFAULT_MAX_CONCURRENT_WORKERS = 2;
export const DEFAULT_DAILY_WORKER_BUDGET_USD = 2.0;
export const DEFAULT_EPOCH_IDLE_ROLLOVER_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_EPOCH_CEILING_CHARS = 240_000;
export const DEFAULT_WORKER_UNCACHED_TOKEN_LIMIT = 400_000;
export const DEFAULT_GEMINI_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_TOOL_ROUNDS = DEFAULT_WORKER_MAX_TOOL_ROUNDS;

const MAX_CONFIGURABLE_OUTPUT_TOKENS = 1_048_576;
const MAX_FOLD_TRIGGER_CHARS = 10_000_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const DISABLED_TOKENS = new Set(["0", "false", "no", "off", "none"]);

export type AutoDreamMode = "manual" | "auto" | "off";

export interface DaemonRuntimeConfig {
  readonly autoDream: AutoDreamMode;
  readonly botMaxToolRounds: number;
  readonly dailyWorkerBudgetUsd: number | null;
  readonly epochCeilingChars: number;
  readonly epochIdleRolloverMs: number;
  readonly host: string;
  readonly maxConcurrentWorkers: number;
  readonly port: number;
  readonly workerMaxToolRounds: number;
  readonly workerUncachedTokenLimit: number;
}

export interface WebRuntimeConfig {
  readonly host: string;
  readonly port: number;
}

export type ApiKeySource = ".env" | "environment" | "missing";
export type ConfigErrorCode = "invalid_config";

export class ConfigError
  extends Data.TaggedError("ConfigError")<{
    readonly code: ConfigErrorCode;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message: string) {
    super({ code: "invalid_config", domainCategory: "bad_request", message });
  }
}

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
  readonly web: WebRuntimeConfig;
  readonly dataDirectory: string;
  readonly foldTriggerChars: number | null;
  readonly promptFilePath: string;
  readonly readPrompt: () => PromptProfile;
  readonly workerPromptFilePath: string;
  readonly readWorkerPrompt: () => PromptProfile;
  readonly envFileLoaded: boolean;
  readonly envFilePath: string;
}

export interface ConfigCliOverrides {
  readonly daemonHost?: string;
  readonly daemonPort?: number | string;
  readonly dataDir?: string;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  envFileName?: string;
  overrides?: ConfigCliOverrides;
  promptFilePath?: string;
  workerPromptFilePath?: string;
}

const failConfig = (message: string): never => {
  throw new ConfigError(message);
};

const NonEmptyEnvSchema = Schema.Trim.check(Schema.isNonEmpty());
const PortDigitsSchema = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(65_535),
);
const BackendProviderSchema = Schema.Literals(["openai", "gemini"]);

const boundedEnvInt = (max: number) =>
  Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(max),
  );

function definedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

const stringValue = (
  values: Record<string, string>,
  name: string,
  fallback: string,
): string =>
  decodeWithSchema(
    NonEmptyEnvSchema,
    values[name] ?? fallback,
    () => failConfig(`${name} must not be empty`),
  );

const optionalModelValue = (
  values: Record<string, string>,
  name: string,
  fallback: string,
): string | undefined => {
  const value = (values[name] ?? fallback).trim();
  return !value || DISABLED_TOKENS.has(value.toLowerCase()) ? undefined : value;
};

const enumValue = <const T extends readonly [string, ...string[]]>(
  values: Record<string, string>,
  name: string,
  allowed: T,
  fallback: T[number],
): T[number] =>
  decodeWithSchema(
    Schema.Literals(allowed),
    values[name]?.trim().toLowerCase() ?? fallback,
    () => failConfig(`${name} must be one of: ${allowed.join(", ")}`),
  );

const booleanValue = (
  values: Record<string, string>,
  name: string,
  fallback: boolean,
): boolean => {
  const raw = values[name]?.trim().toLowerCase();
  if (raw === undefined) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return failConfig(`${name} must be true/false, yes/no, on/off, or 1/0`);
};

const integerValue = (
  values: Record<string, string>,
  name: string,
  fallback: number,
  max: number,
): number =>
  decodeWithSchema(
    boundedEnvInt(max),
    String(values[name] ?? fallback).trim(),
    () => failConfig(`${name} must be an integer from 1 to ${max}`),
  );

const optionalIntegerValue = (
  values: Record<string, string>,
  name: string,
  max: number,
): number | undefined => {
  const raw = values[name]?.trim();
  if (!raw || ["auto", "default", "none", "off"].includes(raw.toLowerCase())) {
    return undefined;
  }
  return decodeWithSchema(boundedEnvInt(max), raw, () =>
    failConfig(`${name} must be an integer from 1 to ${max}`),
  );
};

export function parseLoopbackPort(
  raw: string | undefined,
  name: string,
  fallback: number,
): number {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return fallback;
  if (!/^\d+$/.test(trimmed)) {
    failConfig(`${name} must be an integer port from 0 to 65535`);
  }
  return decodeWithSchema(PortDigitsSchema, trimmed, () =>
    failConfig(`${name} must be an integer port from 0 to 65535`),
  );
}

export function parseLoopbackHost(
  raw: string | undefined,
  name: string,
  fallback: string,
): string {
  const candidate = (raw === undefined ? fallback : raw).trim().toLowerCase();
  if (!candidate) failConfig(`${name} must not be empty`);
  if (!LOOPBACK_HOSTS.has(candidate)) {
    failConfig(
      `${name} must be a loopback address (127.0.0.1, ::1, or localhost)`,
    );
  }
  return candidate === "[::1]" ? "::1" : candidate;
}

function dailyBudgetUsdValue(values: Record<string, string>): number | null {
  const raw = values.MAS_CHAT_DAILY_WORKER_BUDGET_USD?.trim();
  if (!raw || ["auto", "default"].includes(raw.toLowerCase())) {
    return DEFAULT_DAILY_WORKER_BUDGET_USD;
  }
  if (["off", "none", "unlimited"].includes(raw.toLowerCase())) return null;
  return decodeWithSchema(
    Schema.NumberFromString.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(10_000),
    ),
    raw,
    () =>
      failConfig(
        "MAS_CHAT_DAILY_WORKER_BUDGET_USD must be a number from 0 to 10000 or 'off'",
      ),
  );
}

function foldTriggerValue(values: Record<string, string>): number | null {
  const raw = values.MAS_CHAT_FOLD_TRIGGER_CHARS?.trim();
  if (!raw || ["auto", "default"].includes(raw.toLowerCase())) {
    return DEFAULT_FOLD_TRIGGER_CHARS;
  }
  if (DISABLED_TOKENS.has(raw.toLowerCase())) return null;
  return decodeWithSchema(boundedEnvInt(MAX_FOLD_TRIGGER_CHARS), raw, () =>
    failConfig(
      `MAS_CHAT_FOLD_TRIGGER_CHARS must be an integer from 1 to ${MAX_FOLD_TRIGGER_CHARS} or 'off'`,
    ),
  );
}

function baseUrlValue(
  values: Record<string, string>,
  name: string,
  fallback: string,
): string {
  const value = stringValue(values, name, fallback);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return failConfig(`${name} must be an absolute URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    failConfig(`${name} must use http or https`);
  }
  if (url.username || url.password || url.search || url.hash) {
    failConfig(`${name} must not contain credentials, a query, or a fragment`);
  }
  return value.replace(/\/+$/, "");
}

export function parseBackend(value: unknown): BackendProvider {
  return decodeWithSchema(BackendProviderSchema, value, () =>
    failConfig("Backend must be explicitly selected as openai or gemini"),
  );
}

function credentials(
  values: Record<string, string>,
  dotEnv: Record<string, string>,
  provider: BackendProvider,
): { apiKey?: string; apiKeySource: ApiKeySource } {
  const name = `${provider.toUpperCase()}_API_KEY`;
  const apiKey = values[name]?.trim();
  if (!apiKey) return { apiKeySource: "missing" };
  return {
    apiKey,
    apiKeySource: Object.hasOwn(dotEnv, name) ? ".env" : "environment",
  };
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
      failConfig(`Cannot parse ${envFilePath}`);
    }
  }
  const cliValues: Record<string, string> = {};
  if (options.overrides?.dataDir !== undefined) {
    cliValues.MAS_CHAT_DATA_DIR = decodeWithSchema(
      NonEmptyEnvSchema,
      options.overrides.dataDir,
      () => failConfig("--data-dir must be a non-empty path"),
    );
  }
  if (options.overrides?.daemonHost !== undefined) {
    cliValues.MAS_CHAT_DAEMON_HOST = parseLoopbackHost(
      options.overrides.daemonHost,
      "--host",
      DEFAULT_DAEMON_HOST,
    );
  }
  if (options.overrides?.daemonPort !== undefined) {
    const rawPort =
      typeof options.overrides.daemonPort === "number"
        ? Number.isSafeInteger(options.overrides.daemonPort)
          ? String(options.overrides.daemonPort)
          : "invalid"
        : options.overrides.daemonPort;
    cliValues.MAS_CHAT_DAEMON_PORT = String(
      parseLoopbackPort(rawPort, "--port", DEFAULT_DAEMON_PORT),
    );
  }
  const values = {
    ...definedEnvironment(options.env ?? process.env),
    ...dotEnv,
    ...cliValues,
  };
  const dataDirectory = path.resolve(
    cwd,
    stringValue(values, "MAS_CHAT_DATA_DIR", DEFAULT_DATA_DIRECTORY),
  );
  const foldTriggerChars = foldTriggerValue(values);
  const selected = values.MAS_CHAT_BACKEND?.trim();
  const selectedBackend = selected ? parseBackend(selected) : undefined;
  const webDocumentsDirectory = path.join(dataDirectory, "web-documents");

  const openaiGeneralWebTools = booleanValue(values, "OPENAI_LOCAL_WEB_TOOLS", true);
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
    baseURL: baseUrlValue(values, "OPENAI_BASE_URL", "https://api.openai.com/v1"),
    model: stringValue(values, "OPENAI_MODEL", "gpt-6-astra"),
    ...(openaiTitleModel === undefined ? {} : { titleModel: openaiTitleModel }),
    ...(openaiMaxOutputTokens === undefined ? {} : { maxOutputTokens: openaiMaxOutputTokens }),
    maxToolRounds: integerValue(values, "OPENAI_MAX_TOOL_ROUNDS", DEFAULT_MAX_TOOL_ROUNDS, 100),
    webSearch: booleanValue(values, "OPENAI_WEB_SEARCH", true),
    backgroundFallback: enumValue(
      values,
      "OPENAI_BACKGROUND_FALLBACK",
      ["never", "on_unsupported"],
      "on_unsupported",
    ),
    codeInterpreter: booleanValue(values, "OPENAI_CODE_INTERPRETER", false),
    reasoningEffort: enumValue(
      values,
      "OPENAI_REASONING_EFFORT",
      ["minimal", "low", "medium", "high", "xhigh", "max"],
      "max",
    ),
    reasoningSummary: enumValue(
      values,
      "OPENAI_REASONING_SUMMARY",
      ["auto", "concise", "detailed"],
      "auto",
    ),
    textVerbosity: enumValue(
      values,
      "OPENAI_TEXT_VERBOSITY",
      ["low", "medium", "high"],
      "medium",
    ),
  };

  const generalWebTools = booleanValue(values, "GEMINI_LOCAL_WEB_TOOLS", true);
  const bakaTsukiTools = booleanValue(values, "GEMINI_BAKA_TSUKI_TOOLS", generalWebTools);
  const geminiTitleModel = optionalModelValue(values, "GEMINI_TITLE_MODEL", "gemini-4-hydrogen");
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
    ...(geminiMaxOutputTokens === undefined ? {} : { maxOutputTokens: geminiMaxOutputTokens }),
    webSearch: booleanValue(values, "GEMINI_WEB_SEARCH", true),
    codeExecution: booleanValue(values, "GEMINI_CODE_EXECUTION", false),
    urlContext: booleanValue(values, "GEMINI_URL_CONTEXT", false),
    thinkingLevel: enumValue(values, "GEMINI_THINKING_LEVEL", ["low", "medium", "high"], "medium"),
    thinkingSummaries: enumValue(values, "GEMINI_THINKING_SUMMARIES", ["auto", "none"], "auto"),
    maxToolRounds: integerValue(values, "GEMINI_MAX_TOOL_ROUNDS", DEFAULT_MAX_TOOL_ROUNDS, 100),
    idleTimeoutMs: integerValue(
      values,
      "GEMINI_IDLE_TIMEOUT_MS",
      DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
      3_600_000,
    ),
  };

  const promptFilePath = options.promptFilePath
    ? path.resolve(cwd, options.promptFilePath)
    : DEFAULT_PROMPT_FILE_PATH;
  const readPrompt = createPromptSource(promptFilePath, (msg) => new ConfigError(msg));
  const workerPromptFilePath = options.workerPromptFilePath
    ? path.resolve(cwd, options.workerPromptFilePath)
    : DEFAULT_WORKER_PROMPT_FILE_PATH;
  const readWorkerPrompt = createPromptSource(
    workerPromptFilePath,
    (msg) => new ConfigError(msg),
  );

  return {
    ...(selectedBackend === undefined ? {} : { selectedBackend }),
    providers: { openai, gemini },
    daemon: {
      host: parseLoopbackHost(values.MAS_CHAT_DAEMON_HOST, "MAS_CHAT_DAEMON_HOST", DEFAULT_DAEMON_HOST),
      port: parseLoopbackPort(values.MAS_CHAT_DAEMON_PORT, "MAS_CHAT_DAEMON_PORT", DEFAULT_DAEMON_PORT),
      autoDream: enumValue(values, "MAS_CHAT_AUTO_DREAM", ["manual", "auto", "off"], "manual"),
      botMaxToolRounds: integerValue(
        values,
        "MAS_CHAT_BOT_MAX_TOOL_ROUNDS",
        DEFAULT_BOT_MAX_TOOL_ROUNDS,
        100,
      ),
      workerMaxToolRounds: integerValue(
        values,
        "MAS_CHAT_WORKER_MAX_TOOL_ROUNDS",
        DEFAULT_WORKER_MAX_TOOL_ROUNDS,
        100,
      ),
      maxConcurrentWorkers: integerValue(
        values,
        "MAS_CHAT_MAX_CONCURRENT_WORKERS",
        DEFAULT_MAX_CONCURRENT_WORKERS,
        16,
      ),
      dailyWorkerBudgetUsd: dailyBudgetUsdValue(values),
      epochIdleRolloverMs: integerValue(
        values,
        "MAS_CHAT_EPOCH_IDLE_ROLLOVER_MS",
        DEFAULT_EPOCH_IDLE_ROLLOVER_MS,
        86_400_000,
      ),
      epochCeilingChars: integerValue(
        values,
        "MAS_CHAT_EPOCH_CEILING_CHARS",
        DEFAULT_EPOCH_CEILING_CHARS,
        MAX_FOLD_TRIGGER_CHARS,
      ),
      workerUncachedTokenLimit: integerValue(
        values,
        "MAS_CHAT_WORKER_UNCACHED_TOKEN_LIMIT",
        DEFAULT_WORKER_UNCACHED_TOKEN_LIMIT,
        50_000_000,
      ),
    },
    web: {
      host: parseLoopbackHost(values.MAS_CHAT_WEB_HOST, "MAS_CHAT_WEB_HOST", DEFAULT_DAEMON_HOST),
      port: parseLoopbackPort(values.MAS_CHAT_WEB_PORT, "MAS_CHAT_WEB_PORT", DEFAULT_WEB_PORT),
    },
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

export function requireApiKey(config: ProviderConfig): string {
  if (config.apiKeySource === "missing") {
    throw new ConfigError(`${config.provider.toUpperCase()}_API_KEY is not configured`);
  }
  return config.apiKey!;
}

export interface ResolveAmbientProviderOptions {
  readonly activeBots?: ReadonlyArray<{
    readonly binding: SessionBinding;
    readonly updatedAt: string;
  }>;
  readonly allowUnconfiguredFallback?: boolean;
  readonly explicitProvider?: BackendProvider;
}

export function resolveAmbientProvider(
  config: AppConfig,
  options?: ResolveAmbientProviderOptions,
): BackendProvider {
  if (options?.explicitProvider !== undefined) return options.explicitProvider;
  if (config.selectedBackend !== undefined) return config.selectedBackend;

  const hasOpenAI = config.providers.openai.apiKeySource !== "missing";
  const hasGemini = config.providers.gemini.apiKeySource !== "missing";

  if (options?.activeBots && options.activeBots.length > 0) {
    const sorted = [...options.activeBots].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    const configuredSeat = sorted.find((bot) =>
      bot.binding.provider === "openai" ? hasOpenAI : hasGemini,
    );
    if (configuredSeat) return configuredSeat.binding.provider;
    if (sorted[0]) return sorted[0].binding.provider;
  }

  if (hasOpenAI && !hasGemini) return "openai";
  if (hasGemini && !hasOpenAI) return "gemini";
  if (options?.allowUnconfiguredFallback) return "openai";

  throw new ConfigError(
    "Select openai or gemini explicitly with --backend, the request body, or MAS_CHAT_BACKEND",
  );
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
  return { provider: profile.provider, api: profile.api, model: profile.model } as SessionBinding;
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
