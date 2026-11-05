import type { JsonObject } from "@mas-chat/protocol";

export type GeminiFailureStage = "request" | "stream" | "task" | "persist" | "tool";

export class GeminiProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiProtocolError";
  }
}

export class GeminiIdleTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Gemini stream was idle for ${timeoutMs} ms`);
    this.name = "GeminiIdleTimeoutError";
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const codes = new Set([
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
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** Extract only known codes; provider messages can echo credentials and payloads. */
function providerFields(error: unknown): { status?: number; code?: string } {
  const root = object(error);
  let body = object(root.error);
  if (object(body.error).status !== undefined) body = object(body.error);
  if (
    !Object.keys(body).length &&
    typeof root.body === "string" &&
    root.body.length <= 65536
  ) {
    try {
      const parsed = object(JSON.parse(root.body));
      body = object(parsed.error);
      if (!Object.keys(body).length) body = parsed;
    } catch {
      /* Provider returned a non-JSON body. */
    }
  }
  if (!Object.keys(body).length && typeof root.message === "string") {
    try {
      body = object(object(JSON.parse(root.message)).error);
    } catch {
      /* Not JSON. */
    }
  }
  if (!Object.keys(body).length) body = root;
  const cause = object(root.cause);
  const status = [root.status, root.statusCode, body.code].find(
    (value) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 100 &&
      value <= 599,
  ) as number | undefined;
  const code = [root.code, root.status, body.code, body.status, cause.code].find(
    (value) => typeof value === "string" && codes.has(value),
  ) as string | undefined;
  return {
    ...(status === undefined ? {} : { status }),
    ...(code ? { code } : {}),
  };
}

export class GeminiProviderError extends Error {
  readonly fields: { status?: number; code?: string };
  constructor(error: unknown) {
    super("Gemini returned an error event");
    this.name = "GeminiProviderError";
    this.fields = providerFields(error);
  }
}

export class GeminiRunError extends Error {
  constructor(readonly diagnostic: JsonObject) {
    super(String(diagnostic.message));
    this.name = "GeminiRunError";
  }
}

export function geminiFailure(
  error: unknown,
  stage: GeminiFailureStage,
): JsonObject {
  if (error instanceof GeminiRunError) return structuredClone(error.diagnostic);
  const fields =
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
    description = stage === "request"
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
  } else if (!fields.status && !(error instanceof GeminiProviderError) && stage !== "task") {
    category = "network";
    description = "Gemini connection failed";
  }
  const details = [
    fields.status ? `HTTP ${fields.status}` : undefined,
    fields.code,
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
export function geminiTaskFailure(response: JsonObject, taskId?: string): JsonObject | undefined {
  if (response.status !== "failed") return undefined;
  const errors = Array.isArray(response.errors) ? response.errors : [];
  const error = errors.find((entry) => typeof entry === "object" && entry !== null);
  const diagnostic = geminiFailure(new GeminiProviderError(error ?? {}), "task");
  const code = String(diagnostic.code ?? "");
  return { ...diagnostic,
    source: "remote_task", taskAccepted: true,
    ...(taskId ? { taskId } : {}),
    ...(code === "UNAUTHENTICATED" ? { credentialValidity: "unknown" } : {}),
    remoteStatus: "failed",
  };
}
