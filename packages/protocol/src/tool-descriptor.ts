import type { ToolActivityDescriptor } from "./anatomy.js";
import type { JsonObject, JsonValue } from "./types.js";
import { isJsonObject } from "./utils.js";

export function stringListFromJson(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Resolves any provider tool step type + optional function name to a single canonical tool key.
 */
export function resolveCanonicalToolName(
  toolType: string,
  explicitName?: string,
): string {
  if (explicitName && explicitName.trim()) return explicitName.trim();
  switch (toolType) {
    case "google_search_call":
    case "google_search_result":
      return "google_search";
    case "web_search_call":
      return "web_search";
    case "url_context_call":
    case "url_context_result":
      return "url_context";
    case "code_execution_call":
    case "code_execution_result":
      return "code_execution";
    case "code_interpreter_call":
      return "code_interpreter";
    default:
      return toolType;
  }
}

/**
 * Extracts compact, whitelisted structured telemetry from tool arguments and results.
 * Safe for live tool activity projection without leaking code, raw text bodies, or secrets.
 */
export function extractToolActivityDescriptor(options: {
  arguments?: JsonObject;
  name?: string;
  result?: unknown;
  toolType: string;
}): ToolActivityDescriptor {
  const { toolType, arguments: args } = options;
  const result = isJsonObject(options.result) ? options.result : undefined;
  const descriptor: ToolActivityDescriptor = {};

  for (const key of [
    "action",
    "view",
    "page",
    "url",
    "query",
    "path",
    "ref",
    "scope",
    "category",
  ] as const) {
    const val = args?.[key];
    if (typeof val === "string" && val.trim()) descriptor[key] = val.trim();
  }
  if (typeof args?.thread_id === "string" && args.thread_id.trim()) {
    descriptor.threadId = args.thread_id.trim();
  }

  const refs = stringListFromJson(args?.refs);
  if (refs.length > 0) descriptor.refs = refs.slice(0, 16);

  const pages = stringListFromJson(args?.pages);
  if (pages.length > 0) descriptor.pages = pages.slice(0, 24);

  const isHostedUrlContext =
    toolType === "url_context_call" || toolType === "url_context_result";
  if (!isHostedUrlContext) {
    const urls = stringListFromJson(args?.urls);
    if (urls.length > 0) descriptor.urls = urls.slice(0, 16);
  } else if (Array.isArray(args?.urls)) {
    descriptor.resultCount = args.urls.length;
  }

  const queries = stringListFromJson(args?.queries);
  if (queries.length > 0) descriptor.queries = queries.slice(0, 8);
  if (Array.isArray(args?.sources)) descriptor.sourceCount = args.sources.length;
  if (typeof args?.start_line === "number") descriptor.startLine = args.start_line;
  if (typeof args?.end_line === "number") descriptor.endLine = args.end_line;

  if (
    !result ||
    toolType === "code_execution_result" ||
    toolType === "url_context_result"
  ) {
    return descriptor;
  }

  if (typeof result.ok === "boolean") descriptor.ok = result.ok;
  if (typeof result.spilled_chars === "number") {
    descriptor.spilledChars = result.spilled_chars;
  }
  if (typeof result.bridge_calls === "number") {
    descriptor.bridgeCallCount = result.bridge_calls;
  }
  const artifactRefs = stringListFromJson(result.artifacts);
  if (artifactRefs.length > 0) descriptor.artifactRefs = artifactRefs.slice(0, 16);

  const workspaceFiles = stringListFromJson(result.workspace_files);
  if (workspaceFiles.length > 0) {
    descriptor.workspaceFiles = workspaceFiles.slice(0, 16);
  }
  if (typeof result.thread_id === "string" && result.thread_id.trim()) {
    descriptor.threadId = result.thread_id.trim();
  }
  if (typeof result.ref === "string" && result.ref.trim()) {
    descriptor.ref = result.ref.trim();
  } else if (
    isJsonObject(result.document) &&
    typeof result.document.ref === "string" &&
    result.document.ref.trim()
  ) {
    descriptor.ref = result.document.ref.trim();
  }
  if (typeof result.path === "string" && result.path.trim()) {
    descriptor.path = result.path.trim();
  }
  if (typeof result.start_line === "number") descriptor.startLine = result.start_line;
  if (typeof result.end_line === "number") {
    descriptor.endLine = result.end_line;
  } else if (Array.isArray(result.lines) && result.lines.length > 0) {
    const first = result.lines[0];
    const last = result.lines.at(-1);
    if (isJsonObject(first) && typeof first.line === "number") {
      descriptor.startLine = first.line;
    }
    if (isJsonObject(last) && typeof last.line === "number") {
      descriptor.endLine = last.line;
    }
  }

  if (isJsonObject(result.document)) {
    if (typeof result.document.title === "string" && result.document.title.trim()) {
      descriptor.documentTitle = result.document.title.trim();
    }
    if (typeof result.document.line_count === "number") {
      descriptor.lineCount = result.document.line_count;
    }
  } else if (typeof result.line_count === "number") {
    descriptor.lineCount = result.line_count;
  }

  if (Array.isArray(result.subpages)) descriptor.subpageCount = result.subpages.length;
  if (Array.isArray(result.sections)) descriptor.sectionCount = result.sections.length;

  if (Array.isArray(result.results)) {
    descriptor.resultCount = result.results.length;
    let matchCount = 0;
    let sawMatchStructure = false;
    for (const docResult of result.results) {
      if (!isJsonObject(docResult)) continue;
      if (Array.isArray(docResult.matches)) {
        sawMatchStructure = true;
        for (const block of docResult.matches) {
          if (isJsonObject(block) && Array.isArray(block.match_lines)) {
            matchCount += block.match_lines.length;
          } else {
            matchCount += 1;
          }
        }
      } else if (Array.isArray(docResult.links)) {
        sawMatchStructure = true;
        matchCount += docResult.links.length;
      }
    }
    if (sawMatchStructure || descriptor.queries !== undefined) {
      descriptor.hitDocCount = result.results.length;
      descriptor.matchCount = matchCount;
    }
  } else if (Array.isArray(result.hits)) {
    descriptor.resultCount = result.hits.length;
    descriptor.matchCount = result.hits.length;
  }

  if (isJsonObject(result.error)) {
    if (typeof result.error.code === "string") descriptor.errorCode = result.error.code;
    if (typeof result.error.kind === "string") descriptor.failureKind = result.error.kind;
    if (typeof result.error.message === "string") {
      descriptor.errorMessage = result.error.message.trim();
    }
  }

  if (Array.isArray(result.errors) && result.errors.length > 0) {
    descriptor.failedCount = result.errors.length;
    const targets = result.errors
      .map((entry) =>
        isJsonObject(entry) && typeof entry.target === "string"
          ? entry.target
          : undefined,
      )
      .filter((entry): entry is string => Boolean(entry));
    if (targets.length > 0) descriptor.failedTargets = targets.slice(0, 12);
  }

  return descriptor;
}
