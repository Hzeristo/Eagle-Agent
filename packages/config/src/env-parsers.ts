import {
  assertNever,
  DEFAULT_FOLD_TRIGGER_CHARS,
  type BackendProvider,
  type CodedDomainError,
  type DomainErrorCategory,
} from "@mas-chat/protocol";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 8787;
export const DEFAULT_BOT_MAX_TOOL_ROUNDS = 6;
export const DEFAULT_WORKER_MAX_TOOL_ROUNDS = 24;
export const DEFAULT_MAX_CONCURRENT_WORKERS = 2;
export const DEFAULT_DAILY_WORKER_BUDGET_USD = 2.0;
export const DEFAULT_EPOCH_IDLE_ROLLOVER_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_EPOCH_CEILING_CHARS = 240_000;
export const DEFAULT_WORKER_UNCACHED_TOKEN_LIMIT = 400_000;
export const MAX_CONFIGURABLE_OUTPUT_TOKENS = 1_048_576;
export const MAX_FOLD_TRIGGER_CHARS = 10_000_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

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

export type ApiKeySource = ".env" | "environment" | "missing";

export type ConfigErrorCode = "invalid_config";

function categoryForConfigErrorCode(code: ConfigErrorCode): DomainErrorCategory {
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

export function definedEnvironment(
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

export function stringValue(
  values: Record<string, string>,
  name: string,
  fallback: string,
): string {
  const value = (values[name] ?? fallback).trim();
  if (!value) throw new ConfigError(`${name} must not be empty`);
  return value;
}

export function optionalModelValue(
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

export function enumValue<const T extends readonly string[]>(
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

export function booleanValue(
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

export function integerValue(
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

export function optionalIntegerValue(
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

export function portValue(
  values: Record<string, string>,
  name: string,
  fallback: number,
): number {
  const raw = values[name]?.trim();
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65_535) {
    throw new ConfigError(`${name} must be an integer port from 0 to 65535`);
  }
  return value;
}

export function loopbackHostValue(
  values: Record<string, string>,
  name: string,
  fallback: string,
): string {
  const host = stringValue(values, name, fallback).toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new ConfigError(
      `${name} must be a loopback address (127.0.0.1, ::1, or localhost)`,
    );
  }
  return host;
}

export function dailyBudgetUsdValue(
  values: Record<string, string>,
): number | null {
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

export function foldTriggerValue(
  values: Record<string, string>,
): number | null {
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

export function baseUrlValue(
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

export function credentials(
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

export function parseDaemonRuntimeConfig(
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
