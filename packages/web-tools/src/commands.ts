import type { JsonObject } from "@mas-chat/protocol";
import { normalizeBakaTsukiPage } from "./baka-tsuki-api.js";
import { assertPublicHttpUrl, WebToolError } from "./network.js";
import {
  DEFAULT_CONTEXT_LINES,
  MAX_BAKA_TSUKI_PAGES,
  MAX_CONTEXT_LINES,
  MAX_SEARCH_QUERIES,
  MAX_WEB_URLS,
  type WebToolSelection,
} from "./tool-schemas.js";

export {
  bakaTsukiIndexResultSchema,
  bakaTsukiSearchResultSchema,
  bakaTsukiToolDefinition,
  DEFAULT_CONTEXT_LINES,
  MAX_BAKA_TSUKI_PAGES,
  MAX_CONTEXT_LINES,
  MAX_SEARCH_QUERIES,
  MAX_WEB_URLS,
  readWebToolDefinition,
  resolveWebToolDefinitions,
  resolveWebToolOperations,
  WEB_TOOL_TIMEOUT_MS,
  webReadResultSchema,
  type WebToolDefinition,
  type WebToolSelection,
} from "./tool-schemas.js";

export interface ReadFacetOptions {
  readonly view: "content" | "links" | "headings";
  readonly queries?: readonly [string, ...string[]];
  readonly start: number;
  readonly end?: number;
  readonly contextLines: number;
  readonly refresh: boolean;
}

export interface ReadWebCommand {
  readonly name: "read_web";
  readonly urls: readonly [URL, ...URL[]];
  readonly options: ReadFacetOptions;
}

export type BakaTsukiCommand =
  | {
      readonly name: "baka_tsuki";
      readonly action: "search";
      readonly query: string;
    }
  | {
      readonly name: "baka_tsuki";
      readonly action: "index";
      readonly page: string;
    }
  | {
      readonly name: "baka_tsuki";
      readonly action: "read";
      readonly pages: readonly [string, ...string[]];
      readonly options: ReadFacetOptions;
    };

export type Command = ReadWebCommand | BakaTsukiCommand;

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

function parseBoolArg(
  value: unknown,
  message: string,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new WebToolError("arguments", message);
  return value;
}

function parseQueries(value: unknown): [string, ...string[]] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > MAX_SEARCH_QUERIES ||
    !value.every(
      (q): q is string =>
        typeof q === "string" && q.length >= 1 && q.length <= 1000,
    )
  ) {
    throw new WebToolError(
      "arguments",
      `queries must be an array of 1 to ${MAX_SEARCH_QUERIES} strings (1 to 1000 characters each)`,
    );
  }
  const unique = [...new Set(value)];
  return [unique[0]!, ...unique.slice(1)];
}

function parseReadFacetOptions(
  value: JsonObject,
  targetCount: number,
): ReadFacetOptions {
  if ("start_character" in value && value.start_character !== undefined) {
    throw new WebToolError(
      "arguments",
      "start_character is not supported; paginate by line using start_line and end_line",
    );
  }

  const view = value.view ?? "content";
  if (view !== "content" && view !== "links" && view !== "headings") {
    throw new WebToolError(
      "arguments",
      "view must be 'content', 'links', or 'headings'",
    );
  }

  if (
    targetCount > 1 &&
    (value.start_line !== undefined || value.end_line !== undefined)
  ) {
    throw new WebToolError(
      "arguments",
      "start_line and end_line only apply to a single target; omit them when searching across multiple targets",
    );
  }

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
  const refresh = parseBoolArg(
    value.refresh,
    "refresh must be a boolean",
    false,
  );

  if (view === "headings") {
    if (
      targetCount !== 1 ||
      value.queries !== undefined ||
      value.context_lines !== undefined
    ) {
      throw new WebToolError(
        "arguments",
        "view='headings' requires 1 target and does not accept queries or context_lines",
      );
    }
    return {
      view,
      start,
      ...(end !== undefined ? { end } : {}),
      contextLines: DEFAULT_CONTEXT_LINES,
      refresh,
    };
  }

  if (view === "links") {
    if (value.context_lines !== undefined) {
      throw new WebToolError(
        "arguments",
        "view='links' does not accept context_lines",
      );
    }
    if (value.queries !== undefined) {
      return {
        view,
        queries: parseQueries(value.queries),
        start,
        ...(end !== undefined ? { end } : {}),
        contextLines: DEFAULT_CONTEXT_LINES,
        refresh,
      };
    }
    if (targetCount !== 1) {
      throw new WebToolError(
        "arguments",
        "Listing links without queries requires 1 target",
      );
    }
    return {
      view,
      start,
      ...(end !== undefined ? { end } : {}),
      contextLines: DEFAULT_CONTEXT_LINES,
      refresh,
    };
  }

  if (value.queries !== undefined) {
    const queries = parseQueries(value.queries);
    const contextLines = parseIntArg(
      value.context_lines,
      `context_lines must be an integer from 0 to ${MAX_CONTEXT_LINES}`,
      { min: 0, max: MAX_CONTEXT_LINES, fallback: DEFAULT_CONTEXT_LINES },
    );
    return {
      view,
      queries,
      start,
      ...(end !== undefined ? { end } : {}),
      contextLines,
      refresh,
    };
  }

  if (targetCount !== 1) {
    throw new WebToolError(
      "arguments",
      "Sequential reading without queries requires 1 target; pass queries to search across multiple targets",
    );
  }
  if (value.context_lines !== undefined) {
    throw new WebToolError("arguments", "context_lines requires queries");
  }
  return {
    view,
    start,
    ...(end !== undefined ? { end } : {}),
    contextLines: DEFAULT_CONTEXT_LINES,
    refresh,
  };
}

function parseUrls(value: unknown): [URL, ...URL[]] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > MAX_WEB_URLS
  ) {
    throw new WebToolError(
      "arguments",
      `urls must be an array of 1 to ${MAX_WEB_URLS} HTTP(S) URLs`,
    );
  }
  const seen = new Set<string>();
  const parsed: URL[] = [];
  for (const raw of value) {
    if (typeof raw !== "string" || !raw || raw.length > 8192) {
      throw new WebToolError(
        "arguments",
        "Each URL must be a string of 1 to 8192 characters",
      );
    }
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new WebToolError("arguments", "Each URL must be absolute");
    }
    assertPublicHttpUrl(url, "arguments");
    url.hash = "";
    if (!seen.has(url.href)) {
      seen.add(url.href);
      parsed.push(url);
    }
  }
  return [parsed[0]!, ...parsed.slice(1)];
}

const READ_OPTION_KEYS = [
  "view",
  "queries",
  "start_line",
  "end_line",
  "context_lines",
  "refresh",
] as const;

function assertNoReadOptions(value: JsonObject, action: string): void {
  if (
    READ_OPTION_KEYS.some((key) => value[key] !== undefined) ||
    value.start_character !== undefined
  ) {
    throw new WebToolError(
      "arguments",
      `action='${action}' does not accept read/search options`,
    );
  }
}

function parseBakaTsukiCommand(value: JsonObject): BakaTsukiCommand {
  const action = value.action;
  if (action === "search") {
    assertNoReadOptions(value, "search");
    if (value.page !== undefined || value.pages !== undefined) {
      throw new WebToolError(
        "arguments",
        "action='search' only accepts query",
      );
    }
    const query = typeof value.query === "string" ? value.query.trim() : "";
    if (!query || query.length > 200) {
      throw new WebToolError(
        "arguments",
        "query must be 1 to 200 characters for action='search'",
      );
    }
    return { name: "baka_tsuki", action: "search", query };
  }
  if (action === "index") {
    assertNoReadOptions(value, "index");
    if (value.query !== undefined || value.pages !== undefined) {
      throw new WebToolError("arguments", "action='index' only accepts page");
    }
    if (typeof value.page !== "string") {
      throw new WebToolError(
        "arguments",
        "page is required for action='index'",
      );
    }
    return {
      name: "baka_tsuki",
      action: "index",
      page: normalizeBakaTsukiPage(value.page),
    };
  }
  if (action === "read") {
    if (value.query !== undefined || value.page !== undefined) {
      throw new WebToolError(
        "arguments",
        "action='read' uses pages (and optional queries), not query or page",
      );
    }
    if (
      !Array.isArray(value.pages) ||
      value.pages.length < 1 ||
      value.pages.length > MAX_BAKA_TSUKI_PAGES ||
      !value.pages.every((item): item is string => typeof item === "string")
    ) {
      throw new WebToolError(
        "arguments",
        `pages must be an array of 1 to ${MAX_BAKA_TSUKI_PAGES} Baka-Tsuki page titles or URLs`,
      );
    }
    const unique = [...new Set(value.pages.map(normalizeBakaTsukiPage))];
    const pages: [string, ...string[]] = [unique[0]!, ...unique.slice(1)];
    return {
      name: "baka_tsuki",
      action: "read",
      pages,
      options: parseReadFacetOptions(value, pages.length),
    };
  }
  throw new WebToolError(
    "arguments",
    "action must be 'search', 'index', or 'read'",
  );
}

/** Sole validation boundary for model-controlled tool arguments. */
export function parseCommand(
  name: string,
  value: JsonObject,
  selection: WebToolSelection = {},
): Command {
  const generalEnabled = selection.generalWeb ?? true;
  const bakaTsukiEnabled = selection.bakaTsuki ?? true;

  if (name === "read_web") {
    if (!generalEnabled) {
      throw new WebToolError("unknown_tool", "read_web is not enabled");
    }
    const urls = parseUrls(value.urls);
    return {
      name: "read_web",
      urls,
      options: parseReadFacetOptions(value, urls.length),
    };
  }

  if (name === "baka_tsuki") {
    if (!bakaTsukiEnabled) {
      throw new WebToolError("unknown_tool", "baka_tsuki is not enabled");
    }
    return parseBakaTsukiCommand(value);
  }

  throw new WebToolError("unknown_tool", "Unknown local web tool");
}
