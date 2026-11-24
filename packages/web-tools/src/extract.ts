import { createHash } from "node:crypto";
import { loadBuffer } from "cheerio";
import type { JsonObject } from "@mas-chat/protocol";
import type { Download } from "./network.js";

export interface Line {
  text: string;
  row?: string;
  table?: number;
}

export interface Document {
  version: 1;
  document_id: string;
  source_url: string;
  final_url: string;
  fetched_at: string;
  content_type: string;
  source_bytes: number;
  sha256: string;
  title: string;
  raw_base64: string;
  lines: Line[];
}

export interface CachedDocument {
  readonly document_id: string;
  readonly lines: readonly Line[];
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function compact(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** Extract static DOM in order. Table cells remain separate and retain row labels. */
export function extractDocument(
  download: Download,
  sourceUrl: string,
  documentId: string,
): Document {
  const lines: Line[] = [];
  let title = "";
  if (/text\/plain/i.test(download.contentType)) {
    const encoding =
      /charset\s*=\s*["']?([^;\s"']+)/i.exec(download.contentType)?.[1] ??
      "utf-8";
    const text = new TextDecoder(encoding, { fatal: true }).decode(
      download.body,
    );
    for (const textLine of text.replace(/\r\n?/g, "\n").split("\n")) {
      lines.push({ text: textLine });
    }
  } else {
    const $ = loadBuffer(download.body);
    title = compact($("title").first().text());
    $("script,style,noscript,template").remove();
    $("br").replaceWith("\n");
    let table = 0;
    let pending = "";
    const flush = () => {
      const text = compact(pending);
      if (text) lines.push({ text });
      pending = "";
    };
    const root =
      $(".mw-parser-output").first().get(0) ??
      $("main").first().get(0) ??
      $("body").get(0) ??
      $.root().get(0);
    if (root) {
      const walk = (node: typeof root | (typeof root.children)[number]): void => {
        if (node.type === "text") {
          pending += node.data;
          return;
        }
        if (!("children" in node)) return;
        const tag = "name" in node ? node.name : "";
        if (tag === "table") {
          flush();
          table++;
          const tableIndex = table;
          $(node)
            .find("tr")
            .each((_index, tr) => {
              if ($(tr).closest("table").get(0) !== node) return;
              const cells = $(tr)
                .children("th,td")
                .toArray()
                .map((cell) => compact($(cell).text()));
              if (!cells.length) return;
              const label = cells[0];
              lines.push({
                text: cells.join(" | "),
                table: tableIndex,
                ...(label && /^\d+(?:[a-z]|[-.]\d+)?$/i.test(label)
                  ? { row: label }
                  : {}),
              });
            });
          return;
        }
        const block =
          /^(?:p|div|section|article|h[1-6]|li|ul|ol|br|pre|blockquote|hr)$/.test(
            tag,
          );
        if (block) flush();
        for (const child of node.children) walk(child);
        if (block) flush();
      };
      walk(root);
      flush();
    }
  }
  const sha256 = sha256Hex(download.body);
  return {
    version: 1,
    document_id: documentId,
    source_url: sourceUrl,
    final_url: download.url,
    fetched_at: new Date().toISOString(),
    content_type: download.contentType,
    source_bytes: download.body.length,
    sha256,
    title,
    raw_base64: download.body.toString("base64"),
    lines,
  };
}

export function documentMetadata(document: Document): JsonObject {
  const tables = new Map<
    number,
    {
      table: number;
      first_line: number;
      last_line: number;
      row_count: number;
      numbered_row_count: number;
      first_row: string | null;
      last_row: string | null;
    }
  >();
  document.lines.forEach((line, index) => {
    if (line.table === undefined) return;
    const table = tables.get(line.table) ?? {
      table: line.table,
      first_line: index + 1,
      last_line: index + 1,
      row_count: 0,
      numbered_row_count: 0,
      first_row: null,
      last_row: null,
    };
    table.row_count++;
    table.last_line = index + 1;
    if (line.row !== undefined) {
      table.numbered_row_count++;
      table.first_row ??= line.row;
      table.last_row = line.row;
    }
    tables.set(line.table, table);
  });
  const primary = [...tables.values()].sort(
    (left, right) => right.numbered_row_count - left.numbered_row_count,
  )[0];
  return {
    document_id: document.document_id,
    source_url: document.source_url,
    final_url: document.final_url,
    title: document.title,
    fetched_at: document.fetched_at,
    source_bytes: document.source_bytes,
    sha256: document.sha256,
    line_count: document.lines.length,
    complete_http_body: true,
    extraction: /text\/plain/i.test(document.content_type)
      ? "plain_text"
      : "static_dom",
    primary_table: primary?.table ?? null,
    tables: [...tables.values()],
    numbered_row_count: primary?.numbered_row_count ?? 0,
    first_row: primary?.first_row ?? null,
    last_row: primary?.last_row ?? null,
  };
}
