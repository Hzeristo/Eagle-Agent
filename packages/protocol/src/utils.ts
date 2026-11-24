import {
  DEFAULT_DEVELOPER_PROMPT,
  DEFAULT_SESSION_FOLLOWING_INSTRUCTION_V1,
  type BackendRunPolicy,
  type JsonObject,
} from "./index.js";

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toErrorRecord(
  error: unknown,
  maxCauseDepth = 0,
): JsonObject {
  if (!(error instanceof Error)) {
    return { name: "UnknownError", message: String(error) };
  }
  const details = error as Error & {
    cause?: unknown;
    code?: unknown;
    status?: unknown;
    type?: unknown;
  };
  return {
    name: error.name,
    message: error.message,
    ...(typeof details.status === "number" ? { status: details.status } : {}),
    ...(typeof details.code === "string" ? { code: details.code } : {}),
    ...(typeof details.type === "string" ? { errorType: details.type } : {}),
    ...(details.cause !== undefined && maxCauseDepth > 0
      ? { cause: toErrorRecord(details.cause, maxCauseDepth - 1) }
      : {}),
  };
}

/**
 * Stateless APIs (OpenAI store:false, Gemini without previous_interaction_id)
 * do not persist request-level instructions across turns, so the concise base
 * developer prompt is sent on every turn without entering replay items, while
 * the multi-turn following cue is appended only when prior history exists.
 */
export function buildSessionInstructions(
  hasHistory: boolean,
  policy: BackendRunPolicy = {},
): string | undefined {
  if (policy.developerPrompt === null) {
    return undefined;
  }

  const base = (policy.developerPrompt ?? DEFAULT_DEVELOPER_PROMPT).trim();
  if (!hasHistory) {
    return base || undefined;
  }

  const following =
    policy.sessionFollowingInstruction === null
      ? undefined
      : (policy.sessionFollowingInstruction ??
        DEFAULT_SESSION_FOLLOWING_INSTRUCTION_V1);

  const combined = [base, following?.trim()]
    .filter((section): section is string => Boolean(section))
    .join("\n\n");
  return combined || undefined;
}
