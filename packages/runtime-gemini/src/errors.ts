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

export class GeminiProtocolError extends Error implements CodedDomainError {
  readonly code: GeminiProtocolErrorCode;
  readonly domainCategory: DomainErrorCategory;

  constructor(
    message: string,
    code: GeminiProtocolErrorCode = "gemini_protocol_error",
  ) {
    super(message);
    this.name = "GeminiProtocolError";
    this.code = code;
    this.domainCategory = categoryForProtocolCode(code);
  }
}

export class ForegroundInteractionNotResumableError extends GeminiProtocolError {
  constructor(message = "A legacy foreground Gemini turn cannot be resumed") {
    super(message, "foreground_not_resumable");
    this.name = "ForegroundInteractionNotResumableError";
  }
}

export class GeminiIdleTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Gemini stream was idle for ${timeoutMs} ms`);
    this.name = "GeminiIdleTimeoutError";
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

const CODE_ALIASES: Record<string, string> = {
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

function collectCauseChain(
  error: unknown,
  maxDepth = 6,
): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  let cursor: unknown = error;
  for (let depth = 0; depth < maxDepth && cursor != null; depth++) {
    const rec = asRecord(cursor);
    if (!Object.keys(rec).length && !(cursor instanceof Error)) break;
    chain.push(rec);
    cursor = rec.cause;
  }
  return chain;
}

function extractInvalidFields(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.details)) return [];
  const fields: string[] = [];
  for (const detail of body.details) {
    const rec = asRecord(detail);
    if (!Array.isArray(rec.fieldViolations)) continue;
    for (const violation of rec.fieldViolations) {
      const field = asRecord(violation).field;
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
  status?: number;
  code?: string;
  syscall?: string;
  invalidFields?: string[];
  timedOut?: boolean;
}

/** Extract safe transport/RPC codes and schema field paths across nested causes without echoing secrets. */
function providerFields(error: unknown): ExtractedProviderFields {
  const chain = collectCauseChain(error);
  const root = chain[0] ?? {};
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
        body = asRecord(parsed.error);
        if (!Object.keys(body).length) body = parsed;
      }
    } catch {
      /* Provider returned a non-JSON body. */
    }
  }
  if (!Object.keys(body).length && typeof root.message === "string") {
    try {
      body = asRecord(asRecord(JSON.parse(root.message)).error);
    } catch {
      /* Not JSON. */
    }
  }
  if (!Object.keys(body).length) body = root;

  const statusCandidates = [
    ...chain.flatMap((node) => [node.status, node.statusCode]),
    body.code,
  ];
  const status = statusCandidates.find(
    (value) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 100 &&
      value <= 599,
  ) as number | undefined;

  let code: string | undefined;
  const codeCandidates = [
    root.code,
    root.status,
    body.code,
    body.status,
    ...chain.slice(1).flatMap((node) => [node.code, node.status]),
  ];
  for (const candidate of codeCandidates) {
    code = normalizeCode(candidate);
    if (code) break;
  }

  let syscall: string | undefined;
  let timedOut = code !== undefined && TIMEOUT_CODES.has(code);
  for (const node of chain) {
    if (
      !syscall &&
      typeof node.syscall === "string" &&
      SAFE_SYSCALLS.has(node.syscall)
    ) {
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

export class GeminiProviderError extends Error {
  readonly fields: ExtractedProviderFields;

  constructor(error: unknown) {
    super("Gemini returned an error event");
    this.name = "GeminiProviderError";
    this.fields = providerFields(error);
  }
}

export type GeminiRunErrorCode = "gemini_rate_limited" | "gemini_run_failed";

function categoryForRunErrorCode(
  code: GeminiRunErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "gemini_rate_limited":
      return "rate_limited";
    case "gemini_run_failed":
      return "upstream_failure";
    default:
      return assertNever(code);
  }
}

export class GeminiRunError extends Error implements CodedDomainError {
  readonly code: GeminiRunErrorCode;
  readonly domainCategory: DomainErrorCategory;

  constructor(readonly diagnostic: JsonObject) {
    super(String(diagnostic.message));
    this.name = "GeminiRunError";
    const code: GeminiRunErrorCode =
      diagnostic.category === "rate_limit"
        ? "gemini_rate_limited"
        : "gemini_run_failed";
    this.code = code;
    this.domainCategory = categoryForRunErrorCode(code);
  }
}

export function geminiFailure(
  error: unknown,
  stage: GeminiFailureStage,
): JsonObject {
  if (error instanceof GeminiRunError) return error.diagnostic;
  const { timedOut, ...fields } =
    error instanceof GeminiProviderError ? error.fields : providerFields(error);
  let category = "provider";
  let description = "Gemini request failed";
  if (error instanceof GeminiProtocolError) {
    category = "protocol";
    description = error.message; // Messages constructed locally; no provider text.
  } else if (error instanceof GeminiIdleTimeoutError) {
    category = "timeout";
    description = error.message;
  } else if (stage === "persist") {
    category = "storage";
    description = "Could not persist the Gemini turn";
  } else if (fields.status === 401 || fields.code === "UNAUTHENTICATED") {
    category = "authentication";
    description =
      stage === "request"
        ? "Gemini request authentication failed"
        : stage === "task"
          ? "Gemini task failed authentication after it was accepted; this does not establish an invalid API key"
          : "Gemini authentication failed while reading an existing task; this does not establish an invalid API key";
  } else if (fields.status === 403 || fields.code === "PERMISSION_DENIED") {
    category = "permission";
    description = "Gemini project or model access was denied";
  } else if (fields.status === 429 || fields.code === "RESOURCE_EXHAUSTED") {
    category = "rate_limit";
    description = "Gemini rate limit or quota was exhausted";
  } else if (fields.status === 404 || fields.code === "NOT_FOUND") {
    category = "model_or_endpoint";
    description = "Gemini model or API endpoint was not found";
  } else if (fields.status === 400 || fields.code === "INVALID_ARGUMENT") {
    category = "request";
    description = "Gemini rejected the request parameters";
  } else if (timedOut && !fields.status && stage !== "task") {
    category = "timeout";
    description = "Gemini connection timed out waiting for response";
  } else if (
    !fields.status &&
    !(error instanceof GeminiProviderError) &&
    stage !== "task"
  ) {
    category = "network";
    description = "Gemini connection failed";
  }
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

/** Native task errors are distinct from HTTP authentication of create/get. */
export function geminiTaskFailure(
  response: JsonObject,
  taskId?: string,
): JsonObject | undefined {
  if (response.status !== "failed") return undefined;
  const errors = Array.isArray(response.errors) ? response.errors : [];
  const error = errors.find(isJsonObject);
  const diagnostic = geminiFailure(
    new GeminiProviderError(error ?? {}),
    "task",
  );
  const code = String(diagnostic.code ?? "");
  return {
    ...diagnostic,
    source: "remote_task",
    taskAccepted: true,
    ...(taskId ? { taskId } : {}),
    ...(code === "UNAUTHENTICATED" ? { credentialValidity: "unknown" } : {}),
    remoteStatus: "failed",
  };
}
