import * as Data from "effect/Data";
import {
  assertNever,
  isJsonObject,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";

export type GeminiFailureStage =
  | "request"
  | "stream"
  | "task"
  | "persist"
  | "tool";

export type GeminiProtocolErrorCode =
  | "gemini_protocol_error"
  | "no_resumable_task"
  | "foreground_not_resumable";

function categoryForProtocolCode(
  code: GeminiProtocolErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "no_resumable_task":
    case "foreground_not_resumable":
      return "conflict";
    case "gemini_protocol_error":
      return "upstream_failure";
    default:
      return assertNever(code);
  }
}

export class GeminiProtocolError
  extends Data.TaggedError("GeminiProtocolError")<{
    readonly code: GeminiProtocolErrorCode;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(
    message: string,
    code: GeminiProtocolErrorCode = "gemini_protocol_error",
  ) {
    super({ code, domainCategory: categoryForProtocolCode(code), message });
  }
}

export class ForegroundInteractionNotResumableError extends GeminiProtocolError {
  constructor(message = "A legacy foreground Gemini turn cannot be resumed") {
    super(message, "foreground_not_resumable");
    this.name = "ForegroundInteractionNotResumableError";
  }
}

export class GeminiIdleTimeoutError extends Data.TaggedError(
  "GeminiIdleTimeoutError",
)<{ readonly message: string; readonly timeoutMs: number }> {
  constructor(timeoutMs: number) {
    super({ timeoutMs, message: `Gemini stream was idle for ${timeoutMs} ms` });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const KNOWN_CODES = new Set([
  "INVALID_ARGUMENT",
  "FAILED_PRECONDITION",
  "OUT_OF_RANGE",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "NOT_FOUND",
  "RESOURCE_EXHAUSTED",
  "CANCELLED",
  "ABORTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "UNKNOWN",
  "DATA_LOSS",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "EPIPE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TIMEOUT_CODES = new Set([
  "DEADLINE_EXCEEDED",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TIMEOUT_ERROR_NAMES = new Set([
  "RequestTimeoutError",
  "APIConnectionTimeoutError",
  "TimeoutError",
  "HeadersTimeoutError",
  "ConnectTimeoutError",
]);

const SAFE_SYSCALLS = new Set([
  "connect",
  "read",
  "write",
  "getaddrinfo",
  "send",
  "recv",
]);

const SAFE_FIELD_PATH = /^[a-zA-Z0-9_.\[\]-]{1,120}$/;

const CODE_ALIASES: Readonly<Record<string, string>> = {
  INVALID_REQUEST: "INVALID_ARGUMENT",
  INTERNAL_ERROR: "INTERNAL",
  UNAUTHORIZED: "UNAUTHENTICATED",
  FORBIDDEN: "PERMISSION_DENIED",
  TOO_MANY_REQUESTS: "RESOURCE_EXHAUSTED",
  RATE_LIMIT_EXCEEDED: "RESOURCE_EXHAUSTED",
  SERVICE_UNAVAILABLE: "UNAVAILABLE",
  TIMEOUT: "DEADLINE_EXCEEDED",
};

function normalizeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const upper = value.trim().toUpperCase();
  const mapped = CODE_ALIASES[upper] ?? upper;
  return KNOWN_CODES.has(mapped) ? mapped : undefined;
}

function collectCauseChain(error: unknown, maxDepth = 6): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  for (let depth = 0, cur: unknown = error; depth < maxDepth && cur != null; depth++) {
    const rec = asRecord(cur);
    if (!Object.keys(rec).length && !(cur instanceof Error)) break;
    chain.push(rec);
    cur = rec.cause;
  }
  return chain;
}

function extractInvalidFields(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.details)) return [];
  const fields: string[] = [];
  for (const detail of body.details) {
    const violations = asRecord(detail).fieldViolations;
    if (!Array.isArray(violations)) continue;
    for (const v of violations) {
      const field = asRecord(v).field;
      if (
        typeof field === "string" &&
        SAFE_FIELD_PATH.test(field) &&
        !fields.includes(field)
      ) {
        fields.push(field);
        if (fields.length >= 8) return fields;
      }
    }
  }
  return fields;
}

export interface ExtractedProviderFields {
  code?: string;
  invalidFields?: string[];
  status?: number;
  syscall?: string;
  timedOut?: boolean;
}

function parseErrorBody(root: Record<string, unknown>): Record<string, unknown> {
  let body = asRecord(root.error);
  if (asRecord(body.error).status !== undefined) body = asRecord(body.error);
  if (
    !Object.keys(body).length &&
    typeof root.body === "string" &&
    root.body.length <= 65536
  ) {
    try {
      const rawBody = root.body.trim().startsWith("{")
        ? root.body
        : root.body
            .split(/\r?\n/)
            .find((line) => line.startsWith("data: "))
            ?.slice(6);
      if (rawBody) {
        const parsed = asRecord(JSON.parse(rawBody));
        body = Object.keys(asRecord(parsed.error)).length
          ? asRecord(parsed.error)
          : parsed;
      }
    } catch {
      /* non-JSON body */
    }
  }
  if (!Object.keys(body).length && typeof root.message === "string") {
    try {
      body = asRecord(asRecord(JSON.parse(root.message)).error);
    } catch {
      /* non-JSON message */
    }
  }
  return Object.keys(body).length ? body : root;
}

function providerFields(error: unknown): ExtractedProviderFields {
  const chain = collectCauseChain(error);
  const root = chain[0] ?? {};
  const body = parseErrorBody(root);

  const status = [...chain.flatMap((n) => [n.status, n.statusCode]), body.code].find(
    (v): v is number =>
      typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599,
  );

  let code: string | undefined;
  for (const candidate of [
    root.code,
    root.status,
    body.code,
    body.status,
    ...chain.slice(1).flatMap((n) => [n.code, n.status]),
  ]) {
    code = normalizeCode(candidate);
    if (code) break;
  }

  let syscall: string | undefined;
  let timedOut = code !== undefined && TIMEOUT_CODES.has(code);
  for (const node of chain) {
    if (!syscall && typeof node.syscall === "string" && SAFE_SYSCALLS.has(node.syscall)) {
      syscall = node.syscall;
    }
    if (typeof node.name === "string" && TIMEOUT_ERROR_NAMES.has(node.name)) {
      timedOut = true;
    }
  }
  if (timedOut && !code) code = "DEADLINE_EXCEEDED";

  const invalidFields = extractInvalidFields(body);
  return {
    ...(status === undefined ? {} : { status }),
    ...(code ? { code } : {}),
    ...(syscall ? { syscall } : {}),
    ...(invalidFields.length > 0 ? { invalidFields } : {}),
    ...(timedOut ? { timedOut: true } : {}),
  };
}

export class GeminiProviderError extends Data.TaggedError("GeminiProviderError")<{
  readonly fields: ExtractedProviderFields;
  readonly message: string;
}> {
  constructor(error: unknown) {
    super({
      fields: providerFields(error),
      message: "Gemini returned an error event",
    });
  }
}

export type GeminiRunErrorCode = "gemini_rate_limited" | "gemini_run_failed";

export class GeminiRunError
  extends Data.TaggedError("GeminiRunError")<{
    readonly code: GeminiRunErrorCode;
    readonly diagnostic: JsonObject;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(diagnostic: JsonObject) {
    const rateLimited = diagnostic.category === "rate_limit";
    super({
      code: rateLimited ? "gemini_rate_limited" : "gemini_run_failed",
      domainCategory: rateLimited ? "rate_limited" : "upstream_failure",
      diagnostic,
      message: String(diagnostic.message),
    });
  }
}

function classifyGeminiError(
  error: unknown,
  stage: GeminiFailureStage,
  fields: ExtractedProviderFields,
  timedOut: boolean | undefined,
): readonly [category: string, description: string] {
  if (error instanceof GeminiProtocolError) return ["protocol", error.message];
  if (error instanceof GeminiIdleTimeoutError) return ["timeout", error.message];
  if (stage === "persist") return ["storage", "Could not persist the Gemini turn"];
  if (fields.status === 401 || fields.code === "UNAUTHENTICATED") {
    return [
      "authentication",
      stage === "request"
        ? "Gemini request authentication failed"
        : stage === "task"
          ? "Gemini task failed authentication after it was accepted; this does not establish an invalid API key"
          : "Gemini authentication failed while reading an existing task; this does not establish an invalid API key",
    ];
  }
  if (fields.status === 403 || fields.code === "PERMISSION_DENIED") {
    return ["permission", "Gemini project or model access was denied"];
  }
  if (fields.status === 429 || fields.code === "RESOURCE_EXHAUSTED") {
    return ["rate_limit", "Gemini rate limit or quota was exhausted"];
  }
  if (fields.status === 404 || fields.code === "NOT_FOUND") {
    return ["model_or_endpoint", "Gemini model or API endpoint was not found"];
  }
  if (fields.status === 400 || fields.code === "INVALID_ARGUMENT") {
    return ["request", "Gemini rejected the request parameters"];
  }
  if (timedOut && !fields.status && stage !== "task") {
    return ["timeout", "Gemini connection timed out waiting for response"];
  }
  if (!fields.status && !(error instanceof GeminiProviderError) && stage !== "task") {
    return ["network", "Gemini connection failed"];
  }
  return ["provider", "Gemini request failed"];
}

export function geminiFailure(
  error: unknown,
  stage: GeminiFailureStage,
): JsonObject {
  if (error instanceof GeminiRunError) return error.diagnostic;
  const { timedOut, ...fields } =
    error instanceof GeminiProviderError ? error.fields : providerFields(error);
  const [category, description] = classifyGeminiError(
    error,
    stage,
    fields,
    timedOut,
  );
  const details = [
    fields.status ? `HTTP ${fields.status}` : undefined,
    fields.code,
    fields.syscall ? `syscall=${fields.syscall}` : undefined,
    fields.invalidFields?.length
      ? `fields=${fields.invalidFields.join(",")}`
      : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  return {
    name: "GeminiRunError",
    category,
    stage,
    ...fields,
    message: `${description} [${stage}${details ? `; ${details}` : ""}]`,
  };
}

export function geminiTaskFailure(
  response: JsonObject,
  taskId?: string,
): JsonObject | undefined {
  if (response.status !== "failed") return undefined;
  const error = Array.isArray(response.errors)
    ? response.errors.find(isJsonObject)
    : undefined;
  const diagnostic = geminiFailure(new GeminiProviderError(error ?? {}), "task");
  return {
    ...diagnostic,
    source: "remote_task",
    taskAccepted: true,
    ...(taskId ? { taskId } : {}),
    ...(diagnostic.code === "UNAUTHENTICATED"
      ? { credentialValidity: "unknown" }
      : {}),
    remoteStatus: "failed",
  };
}
