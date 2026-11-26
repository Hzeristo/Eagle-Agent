import { createHash } from "node:crypto";
import type { JsonObject } from "@mas-chat/protocol";

export const DOCUMENT_SCHEMA_VERSION = 4;
export const MAX_HEADING_OUTLINE = 40;

export type DocumentSource = "web" | "baka_tsuki";

export interface Line {
  text: string;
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
  version: typeof DOCUMENT_SCHEMA_VERSION;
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
  notes?: string[];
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
  readonly notes?: readonly string[];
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
  includeFrontmatter: boolean,
): JsonObject {
  const outline =
    includeFrontmatter && document.headings.length > 0
      ? document.headings.slice(0, MAX_HEADING_OUTLINE).map((heading) => ({
          level: heading.level,
          line: heading.line,
          text: heading.text,
        }))
      : undefined;
  const notes =
    includeFrontmatter && document.notes && document.notes.length > 0
      ? [...document.notes]
      : undefined;

  if (document.source === "baka_tsuki") {
    return {
      page: document.target,
      url: document.final_url,
      line_count: document.lines.length,
      ...(notes !== undefined ? { notes } : {}),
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

  return {
    url: document.final_url,
    title: document.title,
    line_count: document.lines.length,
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
