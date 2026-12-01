import type { ToolExchangeTurnPart } from "./anatomy.js";
import {
  extractToolActivityDescriptor,
  resolveCanonicalToolName,
  stringListFromJson,
} from "./tool-descriptor.js";
import type { JsonObject } from "./types.js";
import { isJsonObject } from "./utils.js";

export {
  extractToolActivityDescriptor,
  resolveCanonicalToolName,
  stringListFromJson,
};

export interface ProtocolToolSpec {
  /** Optional cold-turn recovery hint surfaced dynamically inside `<folded_tool_trace>`. */
  readonly foldHint?: string;
  readonly kind: "local" | "hosted";
  readonly name: string;
  formatMechanicalStub(
    part: Pick<
      ToolExchangeTurnPart,
      "arguments" | "descriptor" | "isError" | "result" | "toolName"
    >,
  ): string;
}

export function clampInlineStubText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function parseToolResultObject(raw: unknown): JsonObject | undefined {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function describeToolErrorOutcome(
  result: JsonObject | undefined,
): string {
  const errObj = result && isJsonObject(result.error) ? result.error : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "error";
  const message =
    typeof errObj?.message === "string"
      ? clampInlineStubText(errObj.message, 64)
      : "";
  return message ? `FAILED (${code}: ${message})` : `FAILED (${code})`;
}

export function summarizeSearchResultStub(
  scopeLabel: string,
  queries: readonly string[],
  result: JsonObject | undefined,
): string {
  const qText = queries
    .slice(0, 4)
    .map((q) => JSON.stringify(clampInlineStubText(q, 24)))
    .join(", ");
  const queryClause =
    queries.length > 4 ? `[${qText}, +${queries.length - 4}]` : `[${qText}]`;

  if (!result || result.ok === false) {
    return `${scopeLabel}, queries=${queryClause}) -> ${describeToolErrorOutcome(result)}`;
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
    docSummaries.push(`${clampInlineStubText(label, 48)}${lineText}`);
  }
  const extra = docs.length > 6 ? `, +${docs.length - 6} more docs` : "";
  return `${scopeLabel}, queries=${queryClause}) -> hits in ${docSummaries.join("; ")}${extra}`;
}

export function summarizeReadSpanOutcome(
  args: JsonObject | undefined,
  result: JsonObject | undefined,
): string {
  if (!result || result.ok === false) {
    return describeToolErrorOutcome(result);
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

export function formatStandardFieldFallback(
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
  for (const key of ["ref", "path", "thread_id", "query", "slug"] as const) {
    const val = args?.[key];
    if (typeof val === "string" && val.trim()) {
      kv.push(`${key}=${JSON.stringify(clampInlineStubText(val, 56))}`);
    }
  }
  const pages = stringListFromJson(args?.pages);
  if (pages.length === 1) {
    kv.push(`page=${JSON.stringify(clampInlineStubText(pages[0]!, 56))}`);
  } else if (pages.length > 1) {
    kv.push(`pages=${pages.length}`);
  }
  const urls = stringListFromJson(args?.urls);
  if (urls.length === 1) {
    kv.push(`url=${JSON.stringify(clampInlineStubText(urls[0]!, 64))}`);
  } else if (urls.length > 1) {
    kv.push(`urls=${urls.length}`);
  }
  const queries = stringListFromJson(args?.queries);
  if (queries.length > 0 && Array.isArray(result?.results)) {
    const scopePrefix =
      kv.length > 0
        ? `${toolName}${action}(${kv.join(", ")}`
        : `${toolName}${action}(scope="*"`;
    return summarizeSearchResultStub(scopePrefix, queries, result);
  }
  if (queries.length > 0) {
    kv.push(`queries=${JSON.stringify(queries.slice(0, 3))}`);
  }
  if (typeof args?.offset === "number") kv.push(`offset=${args.offset}`);

  const head =
    kv.length > 0
      ? `${toolName}${action}(${kv.join(", ")})`
      : args && Object.keys(args).length > 0
        ? `${toolName}(${clampInlineStubText(JSON.stringify(args), 72)})`
        : `${toolName}${action}()`;

  if (failed) {
    const partialNote =
      typeof result?.captured_stdout === "string" &&
      result.captured_stdout.trim()
        ? " [partial stdout preserved]"
        : "";
    return `${head} -> ${describeToolErrorOutcome(result)}${partialNote}`;
  }

  if (
    typeof result?.start_line === "number" &&
    typeof result?.end_line === "number"
  ) {
    return `${head} -> ${summarizeReadSpanOutcome(args, result)}`;
  }

  const extras: string[] = [];
  if (typeof result?.bridge_calls === "number" && result.bridge_calls > 0) {
    extras.push(`${result.bridge_calls} bridge calls`);
  }
  const artifacts = stringListFromJson(result?.artifacts);
  if (artifacts.length > 0) {
    extras.push(`artifacts=${JSON.stringify(artifacts.slice(0, 4))}`);
  }
  const wsFiles = stringListFromJson(result?.workspace_files);
  if (wsFiles.length > 0) extras.push(`files=${JSON.stringify(wsFiles.slice(0, 4))}`);
  const spilled =
    typeof result?.spilled_chars === "number" ? result.spilled_chars : 0;
  if (spilled > 0) extras.push(`+${spilled} chars spilled`);
  if (Array.isArray(result?.hits)) extras.push(`${result.hits.length} hits`);
  return extras.length > 0
    ? `${head} -> ok (${extras.join(", ")})`
    : `${head} -> ok`;
}

/**
 * Layer 0 provider-hosted tool registry ONLY.
 * Domain/local tools register their own `ProtocolToolSpec`s via `ToolPack.specs` (IoC).
 */
export const PROTOCOL_TOOL_SPECS: Readonly<Record<string, ProtocolToolSpec>> = {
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
      const urls = stringListFromJson(part.arguments?.urls);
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
  if (spec) return spec.formatMechanicalStub(part);
  if (part.origin === "hosted") return `${part.toolName}()`;
  const rawResult = parseToolResultObject(part.result);
  const failed = part.isError || rawResult?.ok === false;
  return formatStandardFieldFallback(
    part.toolName,
    part.arguments,
    rawResult,
    failed,
  );
}
