import type { BackendProvider, NativeItem } from "./types.js";
import { isJsonObject } from "./utils.js";

export const STEER_UPDATE_OPEN_TAG = "<steer_update>";
export const STEER_UPDATE_CLOSE_TAG = "</steer_update>";
export const DEFAULT_PREEMPT_FALLBACK_NOTE =
  "Previous step was preempted; proceed directly with the updated context.";

const PRE_WRAPPED_ENVELOPE_RE =
  /^<(?:steer_update|board_delta|trigger_batch)\b[\s\S]*<\/(?:steer_update|board_delta|trigger_batch)>$/;

export function wrapSteerText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (PRE_WRAPPED_ENVELOPE_RE.test(trimmed)) {
    return trimmed;
  }
  return `${STEER_UPDATE_OPEN_TAG}\n${trimmed}\n${STEER_UPDATE_CLOSE_TAG}`;
}

export function unwrapSteerText(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith(STEER_UPDATE_OPEN_TAG) &&
    trimmed.endsWith(STEER_UPDATE_CLOSE_TAG)
  ) {
    return trimmed
      .slice(
        STEER_UPDATE_OPEN_TAG.length,
        trimmed.length - STEER_UPDATE_CLOSE_TAG.length,
      )
      .trim();
  }
  return trimmed;
}

function extractRawItemText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractRawItemText).join("");
  if (isJsonObject(value) && typeof value.text === "string") return value.text;
  return "";
}

/**
 * Ensures mid-turn steer items injected at `STEP_BOUNDARY` carry `<steer_update>` tags
 * in valid native provider item shape (`{ role: "user", ... }` or `{ type: "user_input", ... }`).
 */
export function normalizeSteerNativeItems(
  items: readonly NativeItem[],
  provider: BackendProvider,
  defaultFallbackNote?: string,
): NativeItem[] {
  const source =
    items.length > 0
      ? items
      : defaultFallbackNote
        ? [
            provider === "openai"
              ? { role: "user", content: defaultFallbackNote }
              : {
                  type: "user_input",
                  content: [{ type: "text", text: defaultFallbackNote }],
                },
          ]
        : [];

  return source.map((item) => {
    if (provider === "openai") {
      if (item.role === "user" && typeof item.content === "string") {
        return { ...item, content: wrapSteerText(item.content) };
      }
      if (item.type === "user_input") {
        const text = extractRawItemText(item.content);
        return { role: "user", content: wrapSteerText(text) };
      }
      return structuredClone(item);
    }

    if (item.type === "user_input") {
      const text = extractRawItemText(item.content);
      if (text.trim()) {
        return {
          ...item,
          type: "user_input",
          content: [{ type: "text", text: wrapSteerText(text) }],
        };
      }
      return structuredClone(item);
    }
    if (item.role === "user") {
      const text = extractRawItemText(item.content);
      return {
        type: "user_input",
        content: [{ type: "text", text: wrapSteerText(text) }],
      };
    }
    return structuredClone(item);
  });
}

export function extractMidTurnSteerText(
  item: NativeItem,
  provider: BackendProvider,
): { cleanText: string; rawText: string } | undefined {
  if (provider === "openai") {
    if (item.role !== "user") return undefined;
    const rawText = extractRawItemText(item.content).trim();
    if (!rawText) return undefined;
    return { rawText, cleanText: unwrapSteerText(rawText) };
  }
  if (item.type !== "user_input") return undefined;
  const rawText = extractRawItemText(item.content).trim();
  if (!rawText) return undefined;
  return { rawText, cleanText: unwrapSteerText(rawText) };
}
