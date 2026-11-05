import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { loadBuffer } from "cheerio";
import type { JsonObject } from "@mas-chat/protocol";
import { downloadPage, WebToolError, type Download, type Downloader } from "./network.js";
export { publicAddress, downloadPage } from "./network.js";

export interface LocalWebTools {
  execute(name: string, arguments_: JsonObject, invocationId: string, signal?: AbortSignal): Promise<JsonObject>;
}
export interface WebToolsSettings { readonly directory: string }
const idPattern = /^[a-f0-9]{64}$/;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const schema = (properties: JsonObject, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
export const webToolDefinitions = [
  { name: "fetch_page", description: "Fetch a public static HTML/text page and save a complete immutable snapshot. Returns document_id, line_count, table row numbers and a short preview. Use read_document/find_document for the rest; a preview is not the whole page.",
    parameters: schema({ url: { type: "string" } }, ["url"]) },
  { name: "read_document", description: "Read exact lines of a saved webpage snapshot. Lines are stable extraction lines, distinct from original table row labels. Follow next_line/next_character until has_more is false for the requested range.",
    parameters: schema({ document_id: { type: "string" }, start_line: { type: "integer" }, end_line: { type: "integer" }, start_character: { type: "integer" } }, ["document_id", "start_line"]) },
  { name: "find_document", description: "Find literal text in a saved webpage snapshot. Returns matching stable line numbers, original table row labels and short snippets. Use read_document to inspect full context.",
    parameters: schema({ document_id: { type: "string" }, query: { type: "string" }, start_line: { type: "integer" } }, ["document_id", "query"]) },
] as const;

interface Line { text: string; row?: string; table?: number }
interface Document {
  version: 1; document_id: string; source_url: string; final_url: string; fetched_at: string;
  content_type: string; source_bytes: number; sha256: string; title: string;
  raw_base64: string; lines: Line[];
}
function compact(text: string): string { return text.replace(/\s+/gu, " ").trim(); }

/** Extract static DOM in order. Table cells remain separate and retain row labels. */
export function extractDocument(download: Download, sourceUrl: string, documentId?: string): Document {
  const lines: Line[] = [];
  let title = "";
  if (/text\/plain/i.test(download.contentType)) {
    const encoding = /charset\s*=\s*["']?([^;\s"']+)/i.exec(download.contentType)?.[1] ?? "utf-8";
    const text = new TextDecoder(encoding, { fatal: true }).decode(download.body);
    for (const textLine of text.replace(/\r\n?/g, "\n").split("\n")) lines.push({ text: textLine });
  } else {
    const $ = loadBuffer(download.body);
    title = compact($("title").first().text());
    $("script,style,noscript,template").remove();
    $("br").replaceWith("\n");
    let table = 0;
    let pending = "";
    const flush = () => { const text = compact(pending); if (text) lines.push({ text }); pending = ""; };
    const root = $(".mw-parser-output").first().get(0) ?? $("main").first().get(0) ?? $("body").get(0)!;
    const walk = (node: typeof root | (typeof root.children)[number]): void => {
      if (node.type === "text") { pending += node.data; return; }
      if (!("children" in node)) return;
      const tag = "name" in node ? node.name : "";
      if (tag === "table") {
        flush(); table++;
        const tableIndex = table;
        $(node).find("tr").each((_index, tr) => {
          if ($(tr).closest("table").get(0) !== node) return;
          const cells = $(tr).children("th,td").toArray().map((cell) => compact($(cell).text()));
          if (!cells.length) return;
          const label = cells[0];
          lines.push({ text: cells.join(" | "), table: tableIndex,
            ...(label && /^\d+(?:[a-z]|[-.]\d+)?$/i.test(label) ? { row: label } : {}) });
        });
        return;
      }
      const block = /^(?:p|div|section|article|h[1-6]|li|ul|ol|br|pre|blockquote|hr)$/.test(tag);
      if (block) flush();
      for (const child of node.children) walk(child);
      if (block) flush();
    };
    walk(root); flush();
  }
  const sha256 = hash(download.body);
  return { version: 1, document_id: documentId ?? hash(`${download.url}\n${sha256}`), source_url: sourceUrl,
    final_url: download.url, fetched_at: new Date().toISOString(), content_type: download.contentType,
    source_bytes: download.body.length, sha256, title, raw_base64: download.body.toString("base64"), lines };
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify(value) + "\n"); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, file);
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseDocument(text: string): Document {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new WebToolError("snapshot_invalid", "Saved document is not valid JSON"); }
  if (!object(value) || value.version !== 1 || typeof value.document_id !== "string" || !idPattern.test(value.document_id) ||
    !["source_url", "final_url", "fetched_at", "content_type", "sha256", "title", "raw_base64"].every((key) => typeof value[key] === "string") ||
    typeof value.source_bytes !== "number" || !Array.isArray(value.lines) ||
    !value.lines.every((line) => object(line) && typeof line.text === "string" &&
      (line.row === undefined || typeof line.row === "string") && (line.table === undefined || Number.isSafeInteger(line.table))))
    throw new WebToolError("snapshot_invalid", "Saved document is invalid");
  return value as unknown as Document;
}
function metadata(document: Document): JsonObject {
  const tables = new Map<number, { table: number; first_line: number; last_line: number; row_count: number; numbered_row_count: number; first_row: string | null; last_row: string | null }>();
  document.lines.forEach((line, index) => {
    if (line.table === undefined) return;
    const table = tables.get(line.table) ?? { table: line.table, first_line: index + 1, last_line: index + 1,
      row_count: 0, numbered_row_count: 0, first_row: null, last_row: null };
    table.row_count++;
    table.last_line = index + 1;
    if (line.row !== undefined) { table.numbered_row_count++; table.first_row ??= line.row; table.last_row = line.row; }
    tables.set(line.table, table);
  });
  const primary = [...tables.values()].sort((left, right) => right.numbered_row_count - left.numbered_row_count)[0];
  return { document_id: document.document_id, source_url: document.source_url, final_url: document.final_url,
    title: document.title, fetched_at: document.fetched_at, source_bytes: document.source_bytes,
    sha256: document.sha256, line_count: document.lines.length, complete_http_body: true,
    extraction: /text\/plain/i.test(document.content_type) ? "plain_text" : "static_dom",
    primary_table: primary?.table ?? null, tables: [...tables.values()],
    numbered_row_count: primary?.numbered_row_count ?? 0,
    first_row: primary?.first_row ?? null, last_row: primary?.last_row ?? null };
}
type Command = { name: "fetch_page"; url: URL } |
  { name: "read_document"; id: string; start: number; end: number; character: number } |
  { name: "find_document"; id: string; query: string; start: number };

/** The sole validation boundary for model-controlled tool arguments. */
function parseCommand(name: string, value: JsonObject): Command {
  if (name === "fetch_page") {
    if (typeof value.url !== "string" || value.url.length > 8192) throw new WebToolError("arguments", "url must be a string of at most 8192 characters");
    let url: URL;
    try { url = new URL(value.url); } catch { throw new WebToolError("arguments", "url must be absolute"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new WebToolError("arguments", "Use a public HTTP(S) URL without credentials");
    url.hash = "";
    return { name, url };
  }
  if (name !== "read_document" && name !== "find_document") throw new WebToolError("unknown_tool", "Unknown local web tool");
  if (typeof value.document_id !== "string" || !idPattern.test(value.document_id)) throw new WebToolError("arguments", "Invalid document_id");
  const start = value.start_line ?? 1;
  if (!Number.isSafeInteger(start) || (start as number) < 1) throw new WebToolError("arguments", "start_line must be a positive integer");
  if (name === "find_document") {
    if (typeof value.query !== "string" || !value.query || value.query.length > 1000) throw new WebToolError("arguments", "query must contain 1 to 1000 characters");
    return { name, id: value.document_id, query: value.query, start: start as number };
  }
  const end = value.end_line ?? (start as number) + 39;
  const character = value.start_character ?? 0;
  if (!Number.isSafeInteger(end) || (end as number) < (start as number) || (end as number) - (start as number) >= 120 ||
    !Number.isSafeInteger(character) || (character as number) < 0)
    throw new WebToolError("arguments", "Read 1 to 120 lines; start_character must be nonnegative");
  return { name, id: value.document_id, start: start as number, end: end as number, character: character as number };
}

export function createWebTools(settings: WebToolsSettings, dependencies: { download?: Downloader } = {}): LocalWebTools {
  const directory = settings.directory;
  const documents = new Map<string, Document>();
  const get = async (id: string) => {
    let document = documents.get(id);
    if (!document) {
      document = parseDocument(await readFile(path.join(directory, `${id}.json`), "utf8"));
      if (document.document_id !== id) throw new WebToolError("snapshot_invalid", "Document ID does not match its snapshot");
      documents.set(id, document);
    }
    return document;
  };
  return {
    async execute(name, arguments_, invocationId, parentSignal) {
      const signal = parentSignal ? AbortSignal.any([parentSignal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
      try {
        const command = parseCommand(name, arguments_);
        signal.throwIfAborted();
        if (command.name === "fetch_page") {
          await mkdir(directory, { recursive: true });
          const id = hash(invocationId);
          let document: Document;
          try {
            document = await get(id);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            const download = await (dependencies.download ?? downloadPage)(command.url, signal);
            document = extractDocument(download, command.url.href, id);
            await atomicJson(path.join(directory, `${document.document_id}.json`), document);
            documents.set(document.document_id, document);
          }
          return { ok: true, document: metadata(document), preview: document.lines.slice(0, 5).map((line, i) => ({ line: i + 1, text: line.text.slice(0, 500) })),
            preview_only: true, next_line: Math.min(6, document.lines.length + 1) };
        }
        const document = await get(command.id);
        if (command.start > document.lines.length) throw new WebToolError("range", `Document has ${document.lines.length} lines`);
        if (command.name === "find_document") {
          const matches: JsonObject[] = [];
          let next = command.start;
          const query = command.query.toLocaleLowerCase();
          for (; next <= document.lines.length; next++) {
            const line = document.lines[next - 1]!;
            const offset = line.text.toLocaleLowerCase().indexOf(query);
            if (offset >= 0) matches.push({ line: next, ...(line.row ? { row: line.row, table: line.table! } : {}),
              snippet: line.text.slice(Math.max(0, offset - 100), offset + query.length + 150) });
            if (matches.length >= 40) { next++; break; }
          }
          return { ok: true, document: metadata(document), matches, has_more: next <= document.lines.length, next_line: next };
        }
        const selected: JsonObject[] = [];
        const end = Math.min(command.end, document.lines.length);
        let remaining = 24000;
        let next = command.start;
        let character = command.character;
        for (; next <= end; next++) {
          const line = document.lines[next - 1]!;
          if (character > line.text.length) throw new WebToolError("range", "start_character exceeds this line's length");
          const text = line.text.slice(character, character + remaining);
          const complete = character + text.length === line.text.length;
          selected.push({ line: next, text, text_complete: complete,
            ...(line.row ? { row: line.row, table: line.table! } : {}) });
          remaining -= text.length;
          if (!complete) { character += text.length; break; }
          character = 0;
          if (remaining === 0) { next++; break; }
        }
        return { ok: true, document: metadata(document), lines: selected, has_more: next <= end,
          next_line: next, next_character: character, more_document_lines: next <= document.lines.length };
      } catch (error) {
        if (parentSignal?.aborted) throw parentSignal.reason;
        const known = error instanceof WebToolError;
        const code = known ? error.code : signal.aborted ? "timeout" : (error as NodeJS.ErrnoException).code === "ENOENT" ? "document_not_found" : "fetch_failed";
        return { ok: false, error: { code, message: known ? error.message : code === "timeout" ? "Web tool exceeded 30 seconds" : "Could not read the requested document" } };
      }
    },
  };
}
