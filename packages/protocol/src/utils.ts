import type { BackendRunPolicy, JsonObject } from "./types.js";

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

export function escapeFtsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

export function escapeLikeSubstring(query: string): string {
  return `%${query.replace(/[\\%_]/g, "\\$&")}%`;
}

function serializeErrorRecordInner(
  error: unknown,
  remainingDepth: number,
  seen: Set<unknown>,
): JsonObject {
  if (typeof error !== "object" || error === null) {
    return { name: "UnknownError", message: String(error) };
  }
  if (seen.has(error)) {
    return { name: "CircularError", message: "[Circular error.cause]" };
  }
  seen.add(error);
  try {
    const details = error as {
      cause?: unknown;
      code?: unknown;
      details?: unknown;
      errno?: unknown;
      message?: unknown;
      name?: unknown;
      status?: unknown;
      syscall?: unknown;
      type?: unknown;
    };
    const name =
      error instanceof Error
        ? error.name
        : typeof details.name === "string" && details.name
          ? details.name
          : "UnknownError";
    const message =
      error instanceof Error
        ? error.message
        : typeof details.message === "string"
          ? details.message
          : String(error);

    return {
      name,
      message,
      ...(typeof details.status === "number" ? { status: details.status } : {}),
      ...(typeof details.code === "string" || typeof details.code === "number"
        ? { code: details.code }
        : {}),
      ...(typeof details.errno === "number" || typeof details.errno === "string"
        ? { errno: details.errno }
        : {}),
      ...(typeof details.syscall === "string"
        ? { syscall: details.syscall }
        : {}),
      ...(typeof details.type === "string" ? { errorType: details.type } : {}),
      ...(isJsonObject(details.details) ? { details: details.details } : {}),
      ...(details.cause !== undefined &&
      details.cause !== null &&
      remainingDepth > 0
        ? {
            cause: serializeErrorRecordInner(
              details.cause,
              remainingDepth - 1,
              seen,
            ),
          }
        : {}),
    };
  } finally {
    seen.delete(error);
  }
}

/**
 * Converts an Error or nested `error.cause` chain (`maxCauseDepth = 4` by default)
 * into a structured diagnostic `JsonObject` preserving transport `code`, `errno`,
 * `syscall`, and HTTP `status` without exposing credentials.
 */
export function toErrorRecord(
  error: unknown,
  maxCauseDepth = 4,
): JsonObject {
  return serializeErrorRecordInner(error, maxCauseDepth, new Set<unknown>());
}

/**
 * Stateless APIs (OpenAI store:false, Gemini without previous_interaction_id)
 * send request-level instructions on every turn without persisting them in
 * replay items. Combining base + following instructions from Turn 1 onward
 * keeps Token-0 prefix bytes identical across Turn 1 and Turn 2+ for KV cache hits.
 */
export function buildSessionInstructions(
  policy?: BackendRunPolicy,
): string | undefined;
/** @deprecated Pass `(policy)` directly; `_hasHistory` is unused. */
export function buildSessionInstructions(
  _hasHistory: boolean,
  policy?: BackendRunPolicy,
): string | undefined;
export function buildSessionInstructions(
  first?: BackendRunPolicy | boolean,
  second?: BackendRunPolicy,
): string | undefined {
  const policy = (typeof first === "boolean" ? second : first) ?? {};
  if (!policy.developerPrompt) {
    return undefined;
  }

  const base = policy.developerPrompt.trim();
  if (!base) return undefined;

  const following = policy.sessionFollowingInstruction?.trim();
  const combined = [base, following]
    .filter((section): section is string => Boolean(section))
    .join("\n\n");
  return combined || undefined;
}
