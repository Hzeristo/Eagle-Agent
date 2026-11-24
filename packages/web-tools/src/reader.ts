import type { JsonObject } from "@mas-chat/protocol";
import type { ReadFacetOptions } from "./commands.js";
import {
  summarizeDocument,
  type CachedDocument,
  type Line,
  type PageLink,
} from "./model.js";
import { WebToolError } from "./network.js";

const READ_CHAR_BUDGET = 24000;
export const MAX_MATCHES_PER_DOC = 8;
export const MAX_TOTAL_MATCHES = 48;
const SEARCH_LINE_CLIP = 500;

export interface TargetLoadBatch {
  readonly documents: readonly CachedDocument[];
  readonly errors: readonly JsonObject[];
}

interface FormattedLine {
  readonly entry: JsonObject;
  readonly chars: number;
}

function findFirstQueryMatch(
  haystackLower: string,
  queriesLower: readonly string[],
): { offset: number; length: number } | undefined {
  let best: { offset: number; length: number } | undefined;
  for (const query of queriesLower) {
    const offset = haystackLower.indexOf(query);
    if (offset < 0) continue;
    if (
      !best ||
      offset < best.offset ||
      (offset === best.offset && query.length > best.length)
    ) {
      best = { offset, length: query.length };
    }
  }
  return best;
}

function formatSearchLine(
  lineNumber: number,
  line: Line,
  matchOffset?: number,
  queryLength = 0,
): FormattedLine {
  if (line.text.length <= SEARCH_LINE_CLIP) {
    return {
      entry: {
        line: lineNumber,
        ...(line.row ? { row: line.row } : {}),
        text: line.text,
      },
      chars: line.text.length,
    };
  }
  const sliceStart =
    matchOffset !== undefined ? Math.max(0, matchOffset - 150) : 0;
  const sliceEnd =
    matchOffset !== undefined
      ? Math.min(
          line.text.length,
          Math.max(
            sliceStart + SEARCH_LINE_CLIP,
            matchOffset + queryLength + 150,
          ),
        )
      : SEARCH_LINE_CLIP;
  const text = line.text.slice(sliceStart, sliceEnd);
  return {
    entry: {
      line: lineNumber,
      ...(line.row ? { row: line.row } : {}),
      text,
      truncated: true,
    },
    chars: text.length,
  };
}

function readContentRange(
  document: CachedDocument,
  start: number,
  endArg: number | undefined,
  startCharacter: number,
): JsonObject {
  const includeOutline =
    start === 1 && endArg === undefined && startCharacter === 0;
  const docSummary = summarizeDocument(document, includeOutline);

  if (document.lines.length === 0) {
    if (start > 1 || startCharacter > 0) {
      throw new WebToolError("range", "Document has 0 lines");
    }
    return { ok: true, document: docSummary, lines: [], has_more: false };
  }
  if (start > document.lines.length) {
    throw new WebToolError(
      "range",
      `Document has ${document.lines.length} lines`,
    );
  }
  const selected: JsonObject[] = [];
  const end = Math.min(
    endArg ?? document.lines.length,
    document.lines.length,
  );
  let remaining = READ_CHAR_BUDGET;
  let next = start;
  let character = startCharacter;
  for (; next <= end; next++) {
    const line = document.lines[next - 1]!;
    if (character > line.text.length) {
      throw new WebToolError(
        "range",
        "start_character exceeds this line's length",
      );
    }
    const text = line.text.slice(character, character + remaining);
    const complete = character + text.length === line.text.length;
    selected.push({
      line: next,
      ...(line.row ? { row: line.row } : {}),
      text,
      ...(complete ? {} : { truncated: true }),
    });
    remaining -= text.length;
    if (!complete) {
      character += text.length;
      break;
    }
    character = 0;
    if (remaining === 0) {
      next++;
      break;
    }
  }
  const hasMore = next <= end;
  return {
    ok: true,
    document: docSummary,
    lines: selected,
    has_more: hasMore,
    ...(hasMore ? { next_line: next } : {}),
    ...(character > 0 ? { next_character: character } : {}),
  };
}

function searchContent(
  documents: readonly CachedDocument[],
  queriesRaw: readonly string[],
  start: number,
  endArg: number | undefined,
  contextLines: number,
  errors: readonly JsonObject[],
): JsonObject {
  const queries = queriesRaw.map((query) => query.toLocaleLowerCase());
  const perDocCap =
    documents.length > 1 ? MAX_MATCHES_PER_DOC : MAX_TOTAL_MATCHES;
  let remaining = READ_CHAR_BUDGET;
  let totalMatches = 0;
  let hasMore = false;
  let nextTarget: string | undefined;
  let nextLine: number | undefined;
  const results: JsonObject[] = [];

  for (let docIndex = 0; docIndex < documents.length; docIndex++) {
    const document = documents[docIndex]!;
    const docStart = docIndex === 0 ? start : 1;
    if (
      documents.length === 1 &&
      document.lines.length > 0 &&
      docStart > document.lines.length
    ) {
      throw new WebToolError(
        "range",
        `Document has ${document.lines.length} lines`,
      );
    }
    if (docStart > document.lines.length) continue;

    const scanEnd = Math.min(
      endArg ?? document.lines.length,
      document.lines.length,
    );
    const blocks: Array<{
      end: number;
      matchLines: number[];
      lines: Map<number, FormattedLine>;
    }> = [];
    let docMatches = 0;
    let moreInDocument = false;
    let nextLineInDocument: number | undefined;

    for (let lineNo = docStart; lineNo <= scanEnd; lineNo++) {
      const line = document.lines[lineNo - 1]!;
      const hit = findFirstQueryMatch(line.text.toLocaleLowerCase(), queries);
      if (!hit) continue;

      if (docMatches >= perDocCap) {
        moreInDocument = true;
        nextLineInDocument = lineNo;
        break;
      }

      const winStart = Math.max(1, lineNo - contextLines);
      const winEnd = Math.min(document.lines.length, lineNo + contextLines);
      const prev = blocks.at(-1);
      const merges = prev !== undefined && winStart <= prev.end + 1;
      const from = merges ? prev.end + 1 : winStart;

      const additions: Array<[number, FormattedLine]> = [];
      let addedChars = 0;
      let replacement: FormattedLine | undefined;
      if (merges && prev.lines.has(lineNo)) {
        replacement = formatSearchLine(lineNo, line, hit.offset, hit.length);
        addedChars += replacement.chars - prev.lines.get(lineNo)!.chars;
      }
      for (let n = from; n <= winEnd; n++) {
        const formatted = formatSearchLine(
          n,
          document.lines[n - 1]!,
          n === lineNo ? hit.offset : undefined,
          hit.length,
        );
        additions.push([n, formatted]);
        addedChars += formatted.chars;
      }

      if (
        totalMatches > 0 &&
        (totalMatches >= MAX_TOTAL_MATCHES || remaining - addedChars < 0)
      ) {
        hasMore = true;
        nextTarget = document.target;
        nextLine = lineNo;
        break;
      }

      remaining -= addedChars;
      totalMatches += 1;
      docMatches += 1;
      if (merges) {
        prev.matchLines.push(lineNo);
        prev.end = Math.max(prev.end, winEnd);
        if (replacement) prev.lines.set(lineNo, replacement);
        for (const [n, formatted] of additions) prev.lines.set(n, formatted);
      } else {
        blocks.push({
          end: winEnd,
          matchLines: [lineNo],
          lines: new Map(additions),
        });
      }
    }

    if (blocks.length > 0) {
      results.push({
        target: document.target,
        document_id: document.document_id,
        line_count: document.lines.length,
        matches: blocks.map((block) => ({
          match_lines: block.matchLines,
          lines: [...block.lines.values()].map((item) => item.entry),
        })),
        ...(moreInDocument
          ? {
              more_in_document: true,
              next_line_in_document: nextLineInDocument!,
            }
          : {}),
      });
    }
    if (hasMore) break;
  }

  return {
    ok: true,
    scanned_count: documents.length,
    results,
    has_more: hasMore,
    ...(hasMore ? { next_target: nextTarget!, next_line: nextLine! } : {}),
    ...(errors.length > 0 ? { errors: [...errors] } : {}),
  };
}

function formatLinkEntry(index: number, link: PageLink): FormattedLine {
  const entry: JsonObject = {
    index,
    text: link.text,
    url: link.url,
    ...(link.page ? { page: link.page } : {}),
    ...(link.line !== undefined ? { line: link.line } : {}),
  };
  return {
    entry,
    chars: link.text.length + link.url.length + (link.page?.length ?? 0),
  };
}

function readLinksRange(
  document: CachedDocument,
  start: number,
  endArg: number | undefined,
): JsonObject {
  const docSummary = summarizeDocument(document, false);
  if (document.links.length === 0) {
    if (start > 1) throw new WebToolError("range", "Document has 0 links");
    return { ok: true, document: docSummary, links: [], has_more: false };
  }
  if (start > document.links.length) {
    throw new WebToolError(
      "range",
      `Document has ${document.links.length} links`,
    );
  }
  const end = Math.min(
    endArg ?? document.links.length,
    document.links.length,
  );
  const selected: JsonObject[] = [];
  let remaining = READ_CHAR_BUDGET;
  let next = start;
  for (; next <= end; next++) {
    const formatted = formatLinkEntry(next, document.links[next - 1]!);
    if (selected.length > 0 && remaining - formatted.chars < 0) break;
    selected.push(formatted.entry);
    remaining -= formatted.chars;
  }
  const hasMore = next <= end;
  return {
    ok: true,
    document: docSummary,
    links: selected,
    has_more: hasMore,
    ...(hasMore ? { next_line: next } : {}),
  };
}

function searchLinksBatch(
  documents: readonly CachedDocument[],
  queriesRaw: readonly string[],
  start: number,
  endArg: number | undefined,
  errors: readonly JsonObject[],
): JsonObject {
  const queries = queriesRaw.map((query) => query.toLocaleLowerCase());
  const perDocCap =
    documents.length > 1 ? MAX_MATCHES_PER_DOC * 2 : MAX_TOTAL_MATCHES * 2;
  let remaining = READ_CHAR_BUDGET;
  let totalMatches = 0;
  let hasMore = false;
  let nextTarget: string | undefined;
  let nextLine: number | undefined;
  const results: JsonObject[] = [];

  for (let docIndex = 0; docIndex < documents.length; docIndex++) {
    const document = documents[docIndex]!;
    const docStart = docIndex === 0 ? start : 1;
    if (
      documents.length === 1 &&
      document.links.length > 0 &&
      docStart > document.links.length
    ) {
      throw new WebToolError(
        "range",
        `Document has ${document.links.length} links`,
      );
    }
    const scanEnd = Math.min(
      endArg ?? document.links.length,
      document.links.length,
    );
    const matched: JsonObject[] = [];
    let moreInDocument = false;
    let nextLineInDocument: number | undefined;

    for (let i = docStart; i <= scanEnd; i++) {
      const link = document.links[i - 1]!;
      const haystack = `${link.text}\n${link.page ?? ""}\n${link.url}`.toLocaleLowerCase();
      if (!findFirstQueryMatch(haystack, queries)) continue;
      if (matched.length >= perDocCap) {
        moreInDocument = true;
        nextLineInDocument = i;
        break;
      }
      const formatted = formatLinkEntry(i, link);
      if (
        totalMatches > 0 &&
        (totalMatches >= MAX_TOTAL_MATCHES * 2 ||
          remaining - formatted.chars < 0)
      ) {
        hasMore = true;
        nextTarget = document.target;
        nextLine = i;
        break;
      }
      matched.push(formatted.entry);
      remaining -= formatted.chars;
      totalMatches += 1;
    }
    if (matched.length > 0) {
      results.push({
        target: document.target,
        document_id: document.document_id,
        links: matched,
        ...(moreInDocument
          ? {
              more_in_document: true,
              next_line_in_document: nextLineInDocument!,
            }
          : {}),
      });
    }
    if (hasMore) break;
  }

  return {
    ok: true,
    scanned_count: documents.length,
    results,
    has_more: hasMore,
    ...(hasMore ? { next_target: nextTarget!, next_line: nextLine! } : {}),
    ...(errors.length > 0 ? { errors: [...errors] } : {}),
  };
}

function readHeadingsRange(
  document: CachedDocument,
  start: number,
  endArg: number | undefined,
): JsonObject {
  const docSummary = summarizeDocument(document, false);
  if (document.headings.length === 0) {
    if (start > 1) throw new WebToolError("range", "Document has 0 headings");
    return { ok: true, document: docSummary, headings: [], has_more: false };
  }
  if (start > document.headings.length) {
    throw new WebToolError(
      "range",
      `Document has ${document.headings.length} headings`,
    );
  }
  const end = Math.min(
    endArg ?? document.headings.length,
    document.headings.length,
  );
  const selected: JsonObject[] = [];
  let remaining = READ_CHAR_BUDGET;
  let next = start;
  for (; next <= end; next++) {
    const heading = document.headings[next - 1]!;
    if (selected.length > 0 && remaining - heading.text.length < 0) break;
    selected.push({
      index: next,
      level: heading.level,
      line: heading.line,
      text: heading.text,
    });
    remaining -= heading.text.length;
  }
  const hasMore = next <= end;
  return {
    ok: true,
    document: docSummary,
    headings: selected,
    has_more: hasMore,
    ...(hasMore ? { next_line: next } : {}),
  };
}

export function executeReadBatch(
  batch: TargetLoadBatch,
  options: ReadFacetOptions,
): JsonObject {
  if (batch.documents.length === 0) {
    const firstError = (batch.errors[0] as { error?: JsonObject } | undefined)
      ?.error ?? {
      code: "fetch_failed",
      message: "Could not read the requested document",
    };
    return {
      ok: false,
      error: firstError,
      ...(batch.errors.length > 0 ? { errors: [...batch.errors] } : {}),
    };
  }

  if (options.view === "headings") {
    return readHeadingsRange(batch.documents[0]!, options.start, options.end);
  }
  if (options.view === "links") {
    if (options.queries) {
      return searchLinksBatch(
        batch.documents,
        options.queries,
        options.start,
        options.end,
        batch.errors,
      );
    }
    return readLinksRange(batch.documents[0]!, options.start, options.end);
  }
  if (options.queries) {
    return searchContent(
      batch.documents,
      options.queries,
      options.start,
      options.end,
      options.contextLines,
      batch.errors,
    );
  }
  return readContentRange(
    batch.documents[0]!,
    options.start,
    options.end,
    options.character,
  );
}
