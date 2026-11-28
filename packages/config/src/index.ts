import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import {
  assertNever,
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

function categoryForConfigErrorCode(
  code: ConfigErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "invalid_config":
      return "bad_request";
    default:
      return assertNever(code);
  }
}

export class ConfigError extends Error implements CodedDomainError {
  readonly code: ConfigErrorCode = "invalid_config";
  readonly domainCategory: DomainErrorCategory;

  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
    this.domainCategory = categoryForConfigErrorCode(this.code);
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

function definedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function stringValue(
  values: Record<string, string>,
  name: string,
  fallback: string,
): string {
  const value = (values[name] ?? fallback).trim();
  if (!value) throw new ConfigError(`${name} must not be empty`);
  return value;
}

function optionalModelValue(
  values: Record<string, string>,
  name: string,
  fallback: string,
): string | undefined {
  const value = (values[name] ?? fallback).trim();
  if (
    !value ||
    ["0", "false", "no", "off", "none"].includes(value.toLowerCase())
  ) {
    return undefined;
  }
  return value;
}

function enumValue<const T extends readonly string[]>(
  values: Record<string, string>,
  name: string,
  allowed: T,
  fallback: T[number],
): T[number] {
  const value = values[name]?.trim().toLowerCase() ?? fallback;
  if (!allowed.includes(value)) {
    throw new ConfigError(`${name} must be one of: ${allowed.join(", ")}`);
  }
  return value;
}

function booleanValue(
  values: Record<string, string>,
  name: string,
  fallback: boolean,
): boolean {
  const value = values[name]?.trim().toLowerCase();
  if (value === undefined) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new ConfigError(`${name} must be true/false, yes/no, on/off, or 1/0`);
}

function integerValue(
  values: Record<string, string>,
  name: string,
  fallback: number,
  max: number,
): number {
  const value = Number(values[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ConfigError(`${name} must be an integer from 1 to ${max}`);
  }
  return value;
}

function optionalIntegerValue(
  values: Record<string, string>,
  name: string,
  max: number,
): number | undefined {
  const raw = values[name]?.trim();
  if (
    !raw ||
    ["auto", "default", "none", "off"].includes(raw.toLowerCase())
  ) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ConfigError(`${name} must be an integer from 1 to ${max}`);
  }
  return value;
}

export function parseLoopbackPort(
  raw: string | undefined,
  name: string,
  fallback: number,
): number {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return fallback;
  if (!/^\d+$/.test(trimmed)) {
    throw new ConfigError(`${name} must be an integer port from 0 to 65535`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65_535) {
    throw new ConfigError(`${name} must be an integer port from 0 to 65535`);
  }
  return value;
}

export function parseLoopbackHost(
  raw: string | undefined,
  name: string,
  fallback: string,
): string {
  const candidate = raw === undefined ? fallback : raw.trim();
  if (!candidate) {
    throw new ConfigError(`${name} must not be empty`);
  }
  const lowered = candidate.toLowerCase();
  if (!LOOPBACK_HOSTS.has(lowered)) {
    throw new ConfigError(
      `${name} must be a loopback address (127.0.0.1, ::1, or localhost)`,
    );
  }
  return lowered === "[::1]" ? "::1" : lowered;
}

function portValue(
  values: Record<string, string>,
  name: string,
  fallback: number,
): number {
  return parseLoopbackPort(values[name], name, fallback);
}

function loopbackHostValue(
  values: Record<string, string>,
  name: string,
  fallback: string,
): string {
  return parseLoopbackHost(values[name], name, fallback);
}

function dailyBudgetUsdValue(values: Record<string, string>): number | null {
  const raw = values.MAS_CHAT_DAILY_WORKER_BUDGET_USD?.trim();
  if (!raw || ["auto", "default"].includes(raw.toLowerCase())) {
    return DEFAULT_DAILY_WORKER_BUDGET_USD;
  }
  if (["off", "none", "unlimited"].includes(raw.toLowerCase())) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 10_000) {
    throw new ConfigError(
      "MAS_CHAT_DAILY_WORKER_BUDGET_USD must be a number from 0 to 10000 or 'off'",
    );
  }
  return value;
}

function foldTriggerValue(values: Record<string, string>): number | null {
  const raw = values.MAS_CHAT_FOLD_TRIGGER_CHARS?.trim();
  if (!raw || ["auto", "default"].includes(raw.toLowerCase())) {
    return DEFAULT_FOLD_TRIGGER_CHARS;
  }
  if (["0", "false", "no", "off", "none"].includes(raw.toLowerCase())) {
    return null;
  }
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_FOLD_TRIGGER_CHARS
  ) {
    throw new ConfigError(
      `MAS_CHAT_FOLD_TRIGGER_CHARS must be an integer from 1 to ${MAX_FOLD_TRIGGER_CHARS} or 'off'`,
    );
  }
  return value;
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
    throw new ConfigError(`${name} must be an absolute URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`${name} must use http or https`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConfigError(
      `${name} must not contain credentials, a query, or a fragment`,
    );
  }
  return value.replace(/\/+$/, "");
}

export function parseBackend(value: unknown): BackendProvider {
  if (value !== "openai" && value !== "gemini") {
    throw new ConfigError(
      "Backend must be explicitly selected as openai or gemini",
    );
  }
  return value;
}

function credentials(
  values: Record<string, string>,
  dotEnv: Record<string, string>,
  provider: BackendProvider,
): { apiKey?: string; apiKeySource: ApiKeySource } {
  const name = `${provider.toUpperCase()}_API_KEY`;
  const apiKey = values[name]?.trim();
  if (!apiKey) return { apiKeySource: "missing" };
  const apiKeySource: ApiKeySource = Object.hasOwn(dotEnv, name)
    ? ".env"
    : "environment";
  return { apiKey, apiKeySource };
}

function parseDaemonRuntimeConfig(
  values: Record<string, string>,
): DaemonRuntimeConfig {
  return {
    host: loopbackHostValue(values, "MAS_CHAT_DAEMON_HOST", DEFAULT_DAEMON_HOST),
    port: portValue(values, "MAS_CHAT_DAEMON_PORT", DEFAULT_DAEMON_PORT),
    autoDream: enumValue(
      values,
      "MAS_CHAT_AUTO_DREAM",
      ["manual", "auto", "off"] as const,
      "manual",
    ),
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
      throw new ConfigError(`Cannot parse ${envFilePath}`);
    }
  }
  const cliValues: Record<string, string> = {};
  if (options.overrides?.dataDir !== undefined) {
    const trimmedDir = options.overrides.dataDir.trim();
    if (!trimmedDir) {
      throw new ConfigError("--data-dir must be a non-empty path");
    }
    cliValues.MAS_CHAT_DATA_DIR = trimmedDir;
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
    web: {
      host: loopbackHostValue(values, "MAS_CHAT_WEB_HOST", DEFAULT_DAEMON_HOST),
      port: portValue(values, "MAS_CHAT_WEB_PORT", DEFAULT_WEB_PORT),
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

/** Consume the readiness computed by loadConfig; never validate the key again. */
export function requireApiKey(config: ProviderConfig): string {
  if (config.apiKeySource === "missing") {
    throw new ConfigError(
      `${config.provider.toUpperCase()}_API_KEY is not configured`,
    );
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

/**
 * Symmetric peer provider resolution without hardcoded `"openai"` bias:
 * 1. Explicit provider argument (`explicitProvider`);
 * 2. Configured `MAS_CHAT_BACKEND` (`config.selectedBackend`);
 * 3. Most recently updated workspace Resident Bot seat with configured credentials;
 * 4. Sole configured peer credential (`OPENAI_API_KEY` xor `GEMINI_API_KEY`);
 * 5. Most recently updated workspace Resident Bot seat (if any);
 * 6. Throws `ConfigError` when both or neither peer is configured without disambiguation
 *    (unless `allowUnconfiguredFallback` is explicitly requested for read-only tool catalog inspection).
 */
export function resolveAmbientProvider(
  config: AppConfig,
  options?: ResolveAmbientProviderOptions,
): BackendProvider {
  if (options?.explicitProvider !== undefined) {
    return options.explicitProvider;
  }
  if (config.selectedBackend !== undefined) {
    return config.selectedBackend;
  }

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

  if (options?.allowUnconfiguredFallback) {
    return "openai";
  }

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
