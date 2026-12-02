import type http from "node:http";
import {
  parseBackend,
  sessionBinding,
  type AppConfig,
} from "@mas-chat/config";
import type { KernelRuntime, UserWorkbenchFacet } from "@mas-chat/daemon-core";
import {
  createSchemaDecoders,
  type BackendProvider,
  type SafeIntDecodeOptions,
  type SchemaBoundaryDecoders,
  type SessionBinding,
} from "@mas-chat/protocol";
import { BadRequestError } from "./http-utils.js";

export interface DaemonRouteDependencies {
  readonly closeServer: () => Promise<void>;
  readonly config: AppConfig;
  readonly onShutdownRequested?: () => void;
  readonly runtime: KernelRuntime;
  readonly sseCleanups: Set<() => void>;
  readonly startedAt: string;
  readonly workbench: UserWorkbenchFacet;
}

export type SubRouteHandler = (
  deps: DaemonRouteDependencies,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
) => Promise<boolean>;

export const bodyDecoders: SchemaBoundaryDecoders = createSchemaDecoders(
  (msg) => {
    throw new BadRequestError(msg);
  },
);

export function queryRawParam(url: URL, name: string): string | undefined {
  if (!url.searchParams.has(name)) return undefined;
  const values = url.searchParams.getAll(name);
  if (values.length > 1) {
    throw new BadRequestError(`Duplicate query parameter '${name}'`);
  }
  return values[0]!;
}

export function queryOptNonEmptyString(
  url: URL,
  name: string,
): string | undefined {
  const raw = queryRawParam(url, name);
  if (raw === undefined) return undefined;
  return bodyDecoders.reqNonEmptyString(raw, name);
}

export function queryReqNonEmptyString(url: URL, name: string): string {
  const raw = queryRawParam(url, name);
  if (raw === undefined) {
    throw new BadRequestError(`${name} is required`);
  }
  return bodyDecoders.reqNonEmptyString(raw, name);
}

export function queryOptBoolean(url: URL, name: string): boolean | undefined {
  const raw = queryRawParam(url, name);
  if (raw === undefined) return undefined;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new BadRequestError(
    `${name} must be a boolean ('1', 'true', '0', or 'false')`,
  );
}

export function parseSafeIntText(
  raw: string,
  field: string,
  options?: SafeIntDecodeOptions,
): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new BadRequestError(`${field} must be a safe integer`);
  }
  return bodyDecoders.reqSafeInt(Number(trimmed), field, options);
}

export function queryOptSafeInt(
  url: URL,
  name: string,
  options?: SafeIntDecodeOptions,
): number | undefined {
  const raw = queryRawParam(url, name);
  if (raw === undefined) return undefined;
  return parseSafeIntText(raw, name, options);
}

export function resolveOptionalBindingInput(
  config: AppConfig,
  rawProvider: unknown,
  rawModel?: unknown,
  fallbackProvider?: BackendProvider,
): SessionBinding | undefined {
  if (rawProvider === undefined && rawModel === undefined) {
    return undefined;
  }
  const providerStr = bodyDecoders.optNonEmptyString(rawProvider, "backend");
  const modelStr = bodyDecoders.optNonEmptyString(rawModel, "model");
  const provider = providerStr
    ? parseBackend(providerStr)
    : (fallbackProvider ?? config.selectedBackend);
  const base = sessionBinding(config, provider);
  return modelStr ? { ...base, model: modelStr } : base;
}
