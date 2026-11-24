import { createHash } from "node:crypto";
import type { JsonObject } from "@mas-chat/protocol";

export const MAX_HEADING_OUTLINE = 40;

export type DocumentSource = "web" | "baka_tsuki";

export interface Line {
  text: string;
  row?: string;
}

export interface Heading {
  level: number;
  line: number;
  text: string;
}

export interface PageLink {
  text: string;
  url: string;
  page?: string;
  line?: number;
}

export interface Document {
  version: 2;
  source: DocumentSource;
  document_id: string;
  source_url: string;
  final_url: string;
  fetched_at: string;
  content_type: string;
  source_bytes: number;
  sha256: string;
  title: string;
  headings: Heading[];
  links: PageLink[];
  source_meta?: JsonObject;
  raw_base64: string;
  lines: Line[];
}

export interface CachedDocument {
  readonly document_id: string;
  readonly source: DocumentSource;
  readonly target: string;
  readonly source_url: string;
  readonly final_url: string;
  readonly title: string;
  readonly lines: readonly Line[];
  readonly headings: readonly Heading[];
  readonly links: readonly PageLink[];
  readonly source_meta?: JsonObject;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function snapshotId(canonicalKey: string): string {
  return sha256Hex(canonicalKey).slice(0, 16);
}

export function compactText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

export function summarizeDocument(
  document: CachedDocument,
  includeOutline: boolean,
): JsonObject {
  const meta = document.source_meta ?? {};
  const outline = includeOutline
    ? document.headings.slice(0, MAX_HEADING_OUTLINE).map((heading) => ({
        level: heading.level,
        line: heading.line,
        text: heading.text,
      }))
    : undefined;

  if (document.source === "baka_tsuki") {
    return {
      document_id: document.document_id,
      page: document.target,
      url: document.final_url,
      revid: typeof meta.revid === "number" ? meta.revid : null,
      line_count: document.lines.length,
      heading_count: document.headings.length,
      link_count: document.links.length,
      ...(outline !== undefined
        ? {
            headings: outline,
            ...(document.headings.length > MAX_HEADING_OUTLINE
              ? { headings_truncated: true }
              : {}),
          }
        : {}),
      ...(typeof meta.numbered_row_count === "number"
        ? {
            numbered_row_count: meta.numbered_row_count,
            first_row: meta.first_row ?? null,
            last_row: meta.last_row ?? null,
          }
        : {}),
    };
  }

  return {
    document_id: document.document_id,
    url: document.final_url,
    title: document.title,
    line_count: document.lines.length,
    heading_count: document.headings.length,
    link_count: document.links.length,
    ...(outline !== undefined
      ? {
          headings: outline,
          ...(document.headings.length > MAX_HEADING_OUTLINE
            ? { headings_truncated: true }
            : {}),
        }
      : {}),
  };
}
