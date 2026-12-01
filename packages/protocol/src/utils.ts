import type { JsonObject } from "./types.js";

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip keys whose value is `undefined` so object literals satisfy `exactOptionalPropertyTypes` without ternary spreads. */
export type OmitUndefinedValues<T extends Record<string, unknown>> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

export function omitUndefined<T extends Record<string, unknown>>(
  obj: T,
): OmitUndefinedValues<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as OmitUndefinedValues<T>;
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
