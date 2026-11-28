import type { ToolActivityDescriptor, ToolExchangeTurnPart } from "./anatomy.js";
import type { JsonObject, JsonValue } from "./index.js";
import { isJsonObject } from "./utils.js";

export interface ProtocolToolSpec {
  readonly kind: "local" | "hosted";
  readonly name: string;
  formatMechanicalStub(
    part: Pick<
      ToolExchangeTurnPart,
      "arguments" | "descriptor" | "isError" | "result" | "toolName"
    >,
  ): string;
}

function stringList(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function clampInline(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function parseJsonObject(raw: unknown): JsonObject | undefined {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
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
 * Safe for live `ToolNormalizedEvent` without leaking code, raw text bodies, or secrets.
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

  if (typeof args?.action === "string" && args.action.trim()) {
    descriptor.action = args.action.trim();
  }
  if (typeof args?.view === "string" && args.view.trim()) {
    descriptor.view = args.view.trim();
  }
  if (typeof args?.page === "string" && args.page.trim()) {
    descriptor.page = args.page.trim();
  }
  if (typeof args?.url === "string" && args.url.trim()) {
    descriptor.url = args.url.trim();
  }
  if (typeof args?.query === "string" && args.query.trim()) {
    descriptor.query = args.query.trim();
  }
  if (typeof args?.path === "string" && args.path.trim()) {
    descriptor.path = args.path.trim();
  }
  if (typeof args?.ref === "string" && args.ref.trim()) {
    descriptor.ref = args.ref.trim();
  }
  if (typeof args?.scope === "string" && args.scope.trim()) {
    descriptor.scope = args.scope.trim();
  }
  if (typeof args?.category === "string" && args.category.trim()) {
    descriptor.category = args.category.trim();
  }
  if (typeof args?.job_id === "string" && args.job_id.trim()) {
    descriptor.jobId = args.job_id.trim();
  }

  const refs = stringList(args?.refs);
  if (refs.length > 0) descriptor.refs = refs.slice(0, 16);

  const pages = stringList(args?.pages);
  if (pages.length > 0) descriptor.pages = pages.slice(0, 24);

  const isHostedUrlContext =
    toolType === "url_context_call" || toolType === "url_context_result";
  if (!isHostedUrlContext) {
    const urls = stringList(args?.urls);
    if (urls.length > 0) descriptor.urls = urls.slice(0, 16);
  } else if (Array.isArray(args?.urls)) {
    descriptor.resultCount = args.urls.length;
  }

  const queries = stringList(args?.queries);
  if (queries.length > 0) descriptor.queries = queries.slice(0, 8);
  if (Array.isArray(args?.sources)) {
    descriptor.sourceCount = args.sources.length;
  }

  if (typeof args?.start_line === "number") {
    descriptor.startLine = args.start_line;
  }
  if (typeof args?.end_line === "number") {
    descriptor.endLine = args.end_line;
  }

  // Never expose raw hosted code_execution / url_context result bodies in live events.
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
  const artifactRefs = stringList(result.artifacts);
  if (artifactRefs.length > 0) {
    descriptor.artifactRefs = artifactRefs.slice(0, 16);
  }
  const workspaceFiles = stringList(result.workspace_files);
  if (workspaceFiles.length > 0) {
    descriptor.workspaceFiles = workspaceFiles.slice(0, 16);
  }
  if (typeof result.job_id === "string" && result.job_id.trim()) {
    descriptor.jobId = result.job_id.trim();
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
  if (typeof result.start_line === "number") {
    descriptor.startLine = result.start_line;
  }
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
    if (
      typeof result.document.title === "string" &&
      result.document.title.trim()
    ) {
      descriptor.documentTitle = result.document.title.trim();
    }
    if (typeof result.document.line_count === "number") {
      descriptor.lineCount = result.document.line_count;
    }
  } else if (typeof result.line_count === "number") {
    descriptor.lineCount = result.line_count;
  }

  if (Array.isArray(result.subpages)) {
    descriptor.subpageCount = result.subpages.length;
  }
  if (Array.isArray(result.sections)) {
    descriptor.sectionCount = result.sections.length;
  }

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
    if (typeof result.error.code === "string") {
      descriptor.errorCode = result.error.code;
    }
    if (typeof result.error.kind === "string") {
      descriptor.failureKind = result.error.kind;
    }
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
    if (targets.length > 0) {
      descriptor.failedTargets = targets.slice(0, 12);
    }
  }

  return descriptor;
}

function describeErrorOutcome(result: JsonObject | undefined): string {
  const errObj = result && isJsonObject(result.error) ? result.error : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "error";
  const message =
    typeof errObj?.message === "string" ? clampInline(errObj.message, 64) : "";
  return message ? `FAILED (${code}: ${message})` : `FAILED (${code})`;
}

function summarizeSearchResultStub(
  scopeLabel: string,
  queries: readonly string[],
  result: JsonObject | undefined,
): string {
  const qText = queries
    .slice(0, 4)
    .map((q) => JSON.stringify(clampInline(q, 24)))
    .join(", ");
  const queryClause =
    queries.length > 4 ? `[${qText}, +${queries.length - 4}]` : `[${qText}]`;

  if (!result || result.ok === false) {
    return `${scopeLabel}, queries=${queryClause}) -> ${describeErrorOutcome(result)}`;
  }

  const docs = Array.isArray(result.results) ? result.results : [];
  if (docs.length === 0) {
    const skipped = Array.isArray(result.errors) ? result.errors.length : 0;
    return `${scopeLabel}, queries=${queryClause}) -> 0 hits${skipped > 0 ? ` (${skipped} unavailable)` : ""}`;
  }

  const docSummaries: string[] = [];
  for (const doc of docs.slice(0, 6)) {
    if (!isJsonObject(doc)) continue;
    const docMeta = isJsonObject(doc.document) ? doc.document : doc;
    const label =
      (typeof docMeta.title === "string" && docMeta.title.trim()) ||
      (typeof docMeta.target === "string" && docMeta.target.trim()) ||
      (typeof docMeta.url === "string" && docMeta.url.trim()) ||
      (typeof doc.target === "string" && doc.target.trim()) ||
      "doc";
    const lineNums: number[] = [];
    if (Array.isArray(doc.matches)) {
      for (const match of doc.matches) {
        if (isJsonObject(match) && Array.isArray(match.match_lines)) {
          for (const ln of match.match_lines) {
            if (typeof ln === "number") lineNums.push(ln);
          }
        }
      }
    }
    const lineText =
      lineNums.length > 0
        ? ` lines ${lineNums.slice(0, 6).join(",")}${lineNums.length > 6 ? "…" : ""}`
        : "";
    docSummaries.push(`${clampInline(label, 48)}${lineText}`);
  }
  const extra = docs.length > 6 ? `, +${docs.length - 6} more docs` : "";
  return `${scopeLabel}, queries=${queryClause}) -> hits in ${docSummaries.join("; ")}${extra}`;
}

function summarizeReadSpanOutcome(
  args: JsonObject | undefined,
  result: JsonObject | undefined,
): string {
  if (!result || result.ok === false) {
    return describeErrorOutcome(result);
  }
  const view = typeof args?.view === "string" ? args.view : "content";
  if (view !== "content") {
    const count = Array.isArray(result[view])
      ? (result[view] as unknown[]).length
      : undefined;
    return count !== undefined ? `view=${view} (${count} items)` : `view=${view}`;
  }
  const start =
    typeof result.start_line === "number"
      ? result.start_line
      : typeof args?.start_line === "number"
        ? args.start_line
        : undefined;
  const end =
    typeof result.end_line === "number"
      ? result.end_line
      : typeof args?.end_line === "number"
        ? args.end_line
        : undefined;
  const total =
    isJsonObject(result.document) &&
    typeof result.document.line_count === "number"
      ? result.document.line_count
      : typeof result.line_count === "number"
        ? result.line_count
        : undefined;
  const hasMore = result.has_more === true;
  const rangePart =
    start !== undefined && end !== undefined
      ? `lines ${start}-${end}${total !== undefined ? ` of ${total}` : ""}`
      : total !== undefined
        ? `${total} lines`
        : "ok";
  return `${rangePart}, ${hasMore ? "has_more=true" : "complete"}`;
}

function formatStandardFieldFallback(
  toolName: string,
  args: JsonObject | undefined,
  result: JsonObject | undefined,
  failed: boolean,
): string {
  const action =
    typeof args?.action === "string" && args.action.trim()
      ? `.${args.action.trim()}`
      : "";
  const kv: string[] = [];
  for (const key of [
    "ref",
    "path",
    "job_id",
    "query",
    "slug",
  ] as const) {
    const val = args?.[key];
    if (typeof val === "string" && val.trim()) {
      kv.push(`${key}=${JSON.stringify(clampInline(val, 56))}`);
    }
  }
  const queries = stringList(args?.queries);
  if (queries.length > 0) {
    kv.push(`queries=${JSON.stringify(queries.slice(0, 3))}`);
  }
  if (typeof args?.offset === "number") {
    kv.push(`offset=${args.offset}`);
  }

  const head =
    kv.length > 0
      ? `${toolName}${action}(${kv.join(", ")})`
      : args && Object.keys(args).length > 0
        ? `${toolName}(${clampInline(JSON.stringify(args), 72)})`
        : `${toolName}${action}()`;

  if (failed) {
    const partialNote =
      typeof result?.captured_stdout === "string" &&
      result.captured_stdout.trim()
        ? " [partial stdout preserved]"
        : "";
    return `${head} -> ${describeErrorOutcome(result)}${partialNote}`;
  }

  const extras: string[] = [];
  if (typeof result?.bridge_calls === "number" && result.bridge_calls > 0) {
    extras.push(`${result.bridge_calls} bridge calls`);
  }
  const artifacts = stringList(result?.artifacts);
  if (artifacts.length > 0) {
    extras.push(`artifacts=${JSON.stringify(artifacts.slice(0, 4))}`);
  }
  const wsFiles = stringList(result?.workspace_files);
  if (wsFiles.length > 0) {
    extras.push(`files=${JSON.stringify(wsFiles.slice(0, 4))}`);
  }
  const spilled =
    typeof result?.spilled_chars === "number" ? result.spilled_chars : 0;
  if (spilled > 0) {
    extras.push(`+${spilled} chars spilled`);
  }
  if (Array.isArray(result?.hits)) {
    extras.push(`${result.hits.length} hits`);
  }
  return extras.length > 0 ? `${head} -> ok (${extras.join(", ")})` : `${head} -> ok`;
}

/**
 * Declarative registry of known local & provider-hosted tools (Open-Closed Principle):
 * adding a new ToolPack requires either supplying a `ProtocolToolSpec` or relying on
 * standard-field fallback without touching `runtime-openai`, `runtime-gemini`, `anatomy.ts`, or `folding.ts`.
 */
export const PROTOCOL_TOOL_SPECS: Readonly<Record<string, ProtocolToolSpec>> = {
  baka_tsuki: {
    name: "baka_tsuki",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseJsonObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const result = failed ? { ok: false, ...rawResult } : rawResult;
      const rawAction = typeof args?.action === "string" ? args.action.trim() : "";
      if (!rawAction && failed) {
        return `baka_tsuki() -> ${describeErrorOutcome(result)}`;
      }
      const action = rawAction || "read";

      if (action === "search") {
        const q = typeof args?.query === "string" ? clampInline(args.query, 40) : "";
        if (failed) {
          return `baka_tsuki.search(query=${JSON.stringify(q)}) -> ${describeErrorOutcome(result)}`;
        }
        const count = Array.isArray(result?.results) ? result.results.length : 0;
        return `baka_tsuki.search(query=${JSON.stringify(q)}) -> ${count} title matches`;
      }
      if (action === "index") {
        const page = typeof args?.page === "string" ? clampInline(args.page, 56) : "";
        if (failed) {
          return `baka_tsuki.index(page=${JSON.stringify(page)}) -> ${describeErrorOutcome(result)}`;
        }
        const subpages = Array.isArray(result?.subpages) ? result.subpages.length : 0;
        const sections = Array.isArray(result?.sections) ? result.sections.length : 0;
        return `baka_tsuki.index(page=${JSON.stringify(page)}) -> ${subpages} subpages, ${sections} sections`;
      }

      const pages = stringList(args?.pages);
      const queries = stringList(args?.queries);
      if (queries.length > 0) {
        const scope =
          pages.length === 1
            ? `baka_tsuki.read(page=${JSON.stringify(clampInline(pages[0]!, 56))}`
            : `baka_tsuki.read(pages=${pages.length}`;
        return summarizeSearchResultStub(scope, queries, result);
      }

      const canonicalTitle =
        result &&
        isJsonObject(result.document) &&
        typeof result.document.title === "string"
          ? result.document.title
          : (pages[0] ?? "");
      return `baka_tsuki.read(page=${JSON.stringify(clampInline(canonicalTitle, 64))}) -> ${summarizeReadSpanOutcome(args, result)}`;
    },
  },

  read_web: {
    name: "read_web",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseJsonObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const result = failed ? { ok: false, ...rawResult } : rawResult;
      const urls = stringList(args?.urls);
      const queries = stringList(args?.queries);
      if (queries.length > 0) {
        const scope =
          urls.length === 1
            ? `read_web(url=${JSON.stringify(clampInline(urls[0]!, 64))}`
            : `read_web(urls=${urls.length}`;
        return summarizeSearchResultStub(scope, queries, result);
      }
      const targetUrl = urls[0] ?? "";
      return `read_web(url=${JSON.stringify(clampInline(targetUrl, 72))}) -> ${summarizeReadSpanOutcome(args, result)}`;
    },
  },

  memory: {
    name: "memory",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseJsonObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const action = typeof args?.action === "string" ? args.action.trim() : "";
      if (action === "read" && typeof args?.path === "string") {
        return failed
          ? `memory.read(path=${JSON.stringify(args.path)}) -> ${describeErrorOutcome(rawResult)}`
          : `memory.read(path=${JSON.stringify(args.path)}) -> ${summarizeReadSpanOutcome(args, rawResult)}`;
      }
      if (action === "search") {
        const queries = stringList(args?.queries);
        const hits = Array.isArray(rawResult?.hits)
          ? rawResult.hits.length
          : Array.isArray(rawResult?.results)
            ? rawResult.results.length
            : 0;
        return failed
          ? `memory.search(queries=${JSON.stringify(queries.slice(0, 4))}) -> ${describeErrorOutcome(rawResult)}`
          : `memory.search(queries=${JSON.stringify(queries.slice(0, 4))}) -> ${hits} hits`;
      }
      if (action === "note") {
        const slug = typeof args?.slug === "string" ? args.slug : "";
        return failed
          ? `memory.note(slug=${JSON.stringify(slug)}) -> ${describeErrorOutcome(rawResult)}`
          : `memory.note(slug=${JSON.stringify(slug)}) -> appended`;
      }
      if (action === "index") {
        return failed
          ? `memory.index() -> ${describeErrorOutcome(rawResult)}`
          : "memory.index() -> ok";
      }
      return formatStandardFieldFallback("memory", args, rawResult, failed);
    },
  },

  board: {
    name: "board",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseJsonObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const action =
        typeof args?.action === "string" ? args.action.trim() : "patch";
      const rev =
        typeof rawResult?.revision === "number"
          ? `rev=${rawResult.revision}`
          : "ok";
      return failed
        ? `board.${action}() -> ${describeErrorOutcome(rawResult)}`
        : `board.${action}() -> ${rev}`;
    },
  },

  worker: {
    name: "worker",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseJsonObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const action =
        typeof args?.action === "string" ? args.action.trim() : "status";
      const jobId =
        (typeof rawResult?.job_id === "string" && rawResult.job_id) ||
        (typeof args?.job_id === "string" && args.job_id) ||
        "";
      const label = jobId ? `job=${JSON.stringify(jobId)}` : "";
      return failed
        ? `worker.${action}(${label}) -> ${describeErrorOutcome(rawResult)}`
        : `worker.${action}(${label}) -> ok`;
    },
  },

  recall: {
    name: "recall",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseJsonObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const ref = typeof args?.ref === "string" ? args.ref : "";
      const offsetClause =
        typeof args?.offset === "number" ? `, offset=${args.offset}` : "";
      if (failed) {
        return `recall(ref=${JSON.stringify(ref)}${offsetClause}) -> ${describeErrorOutcome(rawResult)}`;
      }
      const spilled =
        typeof rawResult?.spilled_chars === "number"
          ? rawResult.spilled_chars
          : 0;
      return spilled > 0
        ? `recall(ref=${JSON.stringify(ref)}${offsetClause}) -> ok (+${spilled} chars spilled)`
        : `recall(ref=${JSON.stringify(ref)}${offsetClause}) -> complete`;
    },
  },

  web_search: {
    name: "web_search",
    kind: "hosted",
    formatMechanicalStub(part) {
      const queries = [
        ...(part.descriptor.queries ?? []),
        ...(part.descriptor.query ? [part.descriptor.query] : []),
      ];
      return queries.length > 0
        ? `web_search(queries=${JSON.stringify(queries.slice(0, 3))})`
        : "web_search()";
    },
  },

  google_search: {
    name: "google_search",
    kind: "hosted",
    formatMechanicalStub(part) {
      const queries = part.descriptor.queries ?? [];
      return queries.length > 0
        ? `google_search(queries=${JSON.stringify(queries.slice(0, 3))})`
        : "google_search()";
    },
  },

  url_context: {
    name: "url_context",
    kind: "hosted",
    formatMechanicalStub(part) {
      const urls = stringList(part.arguments?.urls);
      return urls.length > 0
        ? `url_context(urls=${JSON.stringify(urls.slice(0, 2))})`
        : "url_context()";
    },
  },

  code_execution: {
    name: "code_execution",
    kind: "hosted",
    formatMechanicalStub: () => "code_execution() -> executed",
  },

  code_interpreter: {
    name: "code_interpreter",
    kind: "hosted",
    formatMechanicalStub: () => "code_interpreter() -> executed",
  },
};

export function formatToolMechanicalStub(
  part: Pick<
    ToolExchangeTurnPart,
    "arguments" | "descriptor" | "isError" | "origin" | "result" | "toolName"
  >,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): string {
  const spec =
    customSpecs?.[part.toolName] ?? PROTOCOL_TOOL_SPECS[part.toolName];
  if (spec) {
    return spec.formatMechanicalStub(part);
  }
  if (part.origin === "hosted") {
    return `${part.toolName}()`;
  }
  const rawResult = parseJsonObject(part.result);
  const failed = part.isError || rawResult?.ok === false;
  return formatStandardFieldFallback(
    part.toolName,
    part.arguments,
    rawResult,
    failed,
  );
}
