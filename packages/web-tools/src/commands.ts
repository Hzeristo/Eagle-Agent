import type { JsonObject } from "@mas-chat/protocol";
import { assertPublicHttpUrl, WebToolError } from "./network.js";

const ID_PATTERN = /^[a-f0-9]{64}$/;
export const MAX_SEARCH_DOCS = 32;
export const MAX_CONTEXT_LINES = 20;
export const DEFAULT_CONTEXT_LINES = 2;

const schema = (properties: JsonObject, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const webToolDefinitions = [
  {
    name: "fetch_page",
    description:
      "Fetch a public static HTML/text page and save a complete immutable snapshot. Returns document metadata (document_id, URLs, title, line_count, tables, row range) and a short preview. Use read_document to read ranges or search snapshots; a preview is not the whole page.",
    parameters: schema({ url: { type: "string" } }, ["url"]),
  },
  {
    name: "read_document",
    description:
      "Read line ranges or search literal text in saved webpage snapshots. Returns only lines/matches and pagination cursors—never document metadata (keep document_id, URL, title, and line_count from fetch_page). Pass document_ids with 1 ID to read [start_line, end_line], or pass query with 1-32 document_ids and optional context_lines (0-20, default 2) to search. Output is character-budget paginated: follow next_line/next_character while has_more is true.",
    parameters: schema(
      {
        document_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "1 snapshot ID from fetch_page for range reading, or 1-32 IDs to search together with query.",
        },
        query: {
          type: "string",
          description:
            "Case-insensitive literal text to find. Omit to read lines sequentially.",
        },
        start_line: {
          type: "integer",
          description:
            "1-based start extraction line (default 1; in multi-document search applies to the first document).",
        },
        end_line: {
          type: "integer",
          description:
            "1-based inclusive end extraction line (default end of document).",
        },
        context_lines: {
          type: "integer",
          description:
            "Surrounding lines before and after each match (0-20, default 2). Only with query.",
        },
        start_character: {
          type: "integer",
          description:
            "0-based character offset on start_line to resume a truncated line (range read only).",
        },
      },
      ["document_ids"],
    ),
  },
] as const;

export interface FetchPageCommand {
  readonly name: "fetch_page";
  readonly url: URL;
}

export interface RangeReadCommand {
  readonly name: "read_range";
  readonly id: string;
  readonly start: number;
  readonly end?: number;
  readonly character: number;
}

export interface SearchReadCommand {
  readonly name: "read_search";
  readonly ids: readonly [string, ...string[]];
  readonly query: string;
  readonly start: number;
  readonly end?: number;
  readonly contextLines: number;
}

export type Command = FetchPageCommand | RangeReadCommand | SearchReadCommand;

function parseIntArg(
  value: unknown,
  message: string,
  options: { min: number; max?: number; fallback?: number },
): number {
  const candidate = value === undefined ? options.fallback : value;
  if (
    typeof candidate !== "number" ||
    !Number.isSafeInteger(candidate) ||
    candidate < options.min ||
    (options.max !== undefined && candidate > options.max)
  ) {
    throw new WebToolError("arguments", message);
  }
  return candidate;
}

function parseDocumentIds(value: unknown): [string, ...string[]] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > MAX_SEARCH_DOCS ||
    !value.every((id): id is string => typeof id === "string" && ID_PATTERN.test(id))
  ) {
    throw new WebToolError(
      "arguments",
      `document_ids must be an array of 1 to ${MAX_SEARCH_DOCS} valid snapshot IDs`,
    );
  }
  const unique = [...new Set(value)];
  return [unique[0]!, ...unique.slice(1)];
}

/** Sole validation boundary for model-controlled tool arguments. */
export function parseCommand(name: string, value: JsonObject): Command {
  if (name === "fetch_page") {
    if (typeof value.url !== "string" || value.url.length > 8192) {
      throw new WebToolError(
        "arguments",
        "url must be a string of at most 8192 characters",
      );
    }
    let url: URL;
    try {
      url = new URL(value.url);
    } catch {
      throw new WebToolError("arguments", "url must be absolute");
    }
    assertPublicHttpUrl(url, "arguments");
    url.hash = "";
    return { name, url };
  }
  if (name !== "read_document") {
    throw new WebToolError("unknown_tool", "Unknown local web tool");
  }

  const ids = parseDocumentIds(value.document_ids);
  const start = parseIntArg(
    value.start_line,
    "start_line must be a positive integer",
    { min: 1, fallback: 1 },
  );
  const end =
    value.end_line === undefined
      ? undefined
      : parseIntArg(
          value.end_line,
          "end_line must be an integer greater than or equal to start_line",
          { min: start },
        );

  if (value.query !== undefined) {
    if (
      typeof value.query !== "string" ||
      !value.query ||
      value.query.length > 1000
    ) {
      throw new WebToolError(
        "arguments",
        "query must contain 1 to 1000 characters",
      );
    }
    if (value.start_character !== undefined) {
      throw new WebToolError(
        "arguments",
        "start_character cannot be used with query",
      );
    }
    const contextLines = parseIntArg(
      value.context_lines,
      `context_lines must be an integer from 0 to ${MAX_CONTEXT_LINES}`,
      { min: 0, max: MAX_CONTEXT_LINES, fallback: DEFAULT_CONTEXT_LINES },
    );
    return {
      name: "read_search",
      ids,
      query: value.query,
      start,
      ...(end !== undefined ? { end } : {}),
      contextLines,
    };
  }

  if (ids.length !== 1) {
    throw new WebToolError(
      "arguments",
      "Range reads require exactly one snapshot ID in document_ids",
    );
  }
  if (value.context_lines !== undefined) {
    throw new WebToolError("arguments", "context_lines requires query");
  }
  const character = parseIntArg(
    value.start_character,
    "start_character must be a nonnegative integer",
    { min: 0, fallback: 0 },
  );
  return {
    name: "read_range",
    id: ids[0],
    start,
    ...(end !== undefined ? { end } : {}),
    character,
  };
}
