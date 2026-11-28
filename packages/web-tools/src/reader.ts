import type { JsonObject } from "@mas-chat/protocol";
import type { ReadFacetOptions } from "./commands.js";
import {
  summarizeDocument,
  type CachedDocument,
  type Line,
  type PageLink,
} from "./model.js";
import { WebToolError } from "./network.js";

export const MAX_MATCHES_PER_DOC = 8;
export const MAX_TOTAL_MATCHES = 48;

const READ_CHAR_BUDGET = 48000;
const SEARCH_LINE_CLIP = 500;

export interface TargetLoadBatch {
  readonly documents: readonly CachedDocument[];
  readonly errors: readonly JsonObject[];
}

interface FormattedObjectEntry {
  readonly entry: JsonObject;
  readonly chars: number;
}

interface FormattedTextLine {
  readonly rendered: string;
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

function formatLinkEntry(index: number, link: PageLink): FormattedObjectEntry {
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
  const totalLinks = document.links.length;
  const docSummary: JsonObject = {
    ...summarizeDocument(document, false),
    link_count: totalLinks,
  };
  if (totalLinks === 0) {
    if (start > 1) throw new WebToolError("range", "Document has 0 links");
    return { ok: true, document: docSummary, links: [], has_more: false };
  }
  if (start > totalLinks) {
    throw new WebToolError("range", `Document has ${totalLinks} links`);
  }
  const requestedEnd = Math.min(endArg ?? totalLinks, totalLinks);
  const selected: JsonObject[] = [];
  let remaining = READ_CHAR_BUDGET;
  let next = start;
  for (; next <= requestedEnd; next++) {
    const formatted = formatLinkEntry(next, document.links[next - 1]!);
    if (selected.length > 0 && remaining - formatted.chars < 0) break;
    selected.push(formatted.entry);
    remaining -= formatted.chars;
  }
  const lastReturned = selected.at(-1)!.index as number;
  const hasMore = lastReturned < totalLinks;
  return {
    ok: true,
    document: docSummary,
    links: selected,
    has_more: hasMore,
    ...(hasMore
      ? {
          next_line: lastReturned + 1,
          continuation: `Returned links ${start}–${lastReturned} of ${totalLinks}. Call with view: 'links', start_line: ${lastReturned + 1} to continue.`,
        }
      : {}),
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
  let batchCapped = false;
  let nextTarget: string | undefined;
  let nextLine: number | undefined;
  const docCappedTargets: string[] = [];
  const results: JsonObject[] = [];

  for (let docIndex = 0; docIndex < documents.length; docIndex++) {
    const document = documents[docIndex]!;
    const docStart = documents.length === 1 ? start : 1;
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
    const scanEnd =
      documents.length === 1
        ? Math.min(endArg ?? document.links.length, document.links.length)
        : document.links.length;
    const matched: JsonObject[] = [];
    let moreInDocument = false;
    let nextLineInDocument: number | undefined;

    for (let i = docStart; i <= scanEnd; i++) {
      const link = document.links[i - 1]!;
      const haystack =
        `${link.text}\n${link.page ?? ""}\n${link.url}`.toLocaleLowerCase();
      if (!findFirstQueryMatch(haystack, queries)) continue;
      if (matched.length >= perDocCap) {
        moreInDocument = true;
        nextLineInDocument = i;
        docCappedTargets.push(document.target);
        break;
      }
      const formatted = formatLinkEntry(i, link);
      if (
        totalMatches > 0 &&
        (totalMatches >= MAX_TOTAL_MATCHES * 2 ||
          remaining - formatted.chars < 0)
      ) {
        batchCapped = true;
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
        ref: `doc:${document.document_id}`,
        links: matched,
        ...(moreInDocument
          ? {
              more_in_document: true,
              next_line_in_document: nextLineInDocument!,
            }
          : {}),
      });
    }
    if (batchCapped) break;
  }

  const hasMore = batchCapped || docCappedTargets.length > 0;
  return {
    ok: true,
    scanned_count: documents.length,
    results,
    has_more: hasMore,
    ...(batchCapped ? { next_target: nextTarget!, next_line: nextLine! } : {}),
    ...(hasMore
      ? {
          continuation: batchCapped
            ? `Link search stopped at '${nextTarget}' link ${nextLine}. Narrow queries or search that target with start_line: ${nextLine}.`
            : `Link matches reached per-page preview cap in ${docCappedTargets.slice(0, 4).join(", ")}.`,
        }
      : {}),
    ...(errors.length > 0 ? { errors: [...errors] } : {}),
  };
}

function readHeadingsRange(
  document: CachedDocument,
  start: number,
  endArg: number | undefined,
): JsonObject {
  const totalHeadings = document.headings.length;
  const docSummary: JsonObject = {
    ...summarizeDocument(document, false),
    heading_count: totalHeadings,
  };
  if (totalHeadings === 0) {
    if (start > 1) throw new WebToolError("range", "Document has 0 headings");
    return { ok: true, document: docSummary, headings: [], has_more: false };
  }
  if (start > totalHeadings) {
    throw new WebToolError("range", `Document has ${totalHeadings} headings`);
  }
  const requestedEnd = Math.min(endArg ?? totalHeadings, totalHeadings);
  const selected: JsonObject[] = [];
  let remaining = READ_CHAR_BUDGET;
  let next = start;
  for (; next <= requestedEnd; next++) {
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
  const lastReturned = selected.at(-1)!.index as number;
  const hasMore = lastReturned < totalHeadings;
  return {
    ok: true,
    document: docSummary,
    headings: selected,
    has_more: hasMore,
    ...(hasMore
      ? {
          next_line: lastReturned + 1,
          continuation: `Returned headings ${start}–${lastReturned} of ${totalHeadings}. Call with view: 'headings', start_line: ${lastReturned + 1} to continue.`,
        }
      : {}),
  };
}

function formatNumberedLine(lineNumber: number, text: string): string {
  return `${lineNumber}: ${text}`;
}

function formatSearchLine(
  lineNumber: number,
  line: Line,
  matchOffset?: number,
  queryLength = 0,
): FormattedTextLine {
  if (line.text.length <= SEARCH_LINE_CLIP) {
    const rendered = formatNumberedLine(lineNumber, line.text);
    return {
      rendered,
      chars: rendered.length + 1,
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
  const prefix = sliceStart > 0 ? "…" : "";
  const suffix = sliceEnd < line.text.length ? "…" : "";
  const rendered = formatNumberedLine(
    lineNumber,
    `${prefix}${line.text.slice(sliceStart, sliceEnd)}${suffix}`,
  );
  return {
    rendered,
    chars: rendered.length + 1,
  };
}

function readContentRange(
  document: CachedDocument,
  start: number,
  endArg: number | undefined,
): JsonObject {
  const docSummary = summarizeDocument(document, start === 1);
  const totalLines = document.lines.length;

  if (totalLines === 0) {
    if (start > 1) {
      throw new WebToolError("range", "Document has 0 lines");
    }
    return {
      ok: true,
      document: docSummary,
      content: "",
      has_more: false,
    };
  }
  if (start > totalLines) {
    throw new WebToolError("range", `Document has ${totalLines} lines`);
  }

  const renderedLines: string[] = [];
  const requestedEnd = Math.min(endArg ?? totalLines, totalLines);
  let remaining = READ_CHAR_BUDGET;
  let next = start;
  let lastReturned = start;

  for (; next <= requestedEnd; next++) {
    const line = document.lines[next - 1]!;
    const fullLine = formatNumberedLine(next, line.text);
    const cost =
      renderedLines.length > 0 ? fullLine.length + 1 : fullLine.length;

    if (renderedLines.length > 0 && remaining - cost < 0) {
      break;
    }
    if (fullLine.length > READ_CHAR_BUDGET) {
      renderedLines.push(`${fullLine.slice(0, READ_CHAR_BUDGET)}…`);
      lastReturned = next;
      next++;
      break;
    }
    renderedLines.push(fullLine);
    lastReturned = next;
    remaining -= cost;
  }

  const hasMore = lastReturned < totalLines;
  const hitBudget = next <= requestedEnd;

  return {
    ok: true,
    document: docSummary,
    start_line: start,
    end_line: lastReturned,
    has_more: hasMore,
    ...(hasMore
      ? {
          next_line: lastReturned + 1,
          continuation: hitBudget
            ? `Stopped at line ${lastReturned} of ${totalLines} (single-call readout limit). Call again with start_line: ${lastReturned + 1} to continue reading.`
            : `Returned lines ${start}–${lastReturned} of ${totalLines}. Call with start_line: ${lastReturned + 1} to read further.`,
        }
      : {}),
    content: renderedLines.join("\n"),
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
  let batchCapped = false;
  let nextTarget: string | undefined;
  let nextLine: number | undefined;
  const docCappedTargets: string[] = [];
  const results: JsonObject[] = [];

  for (let docIndex = 0; docIndex < documents.length; docIndex++) {
    const document = documents[docIndex]!;
    const docStart = documents.length === 1 ? start : 1;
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

    const scanEnd =
      documents.length === 1
        ? Math.min(endArg ?? document.lines.length, document.lines.length)
        : document.lines.length;

    const blocks: Array<{
      end: number;
      matchLines: number[];
      lines: Map<number, FormattedTextLine>;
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
        docCappedTargets.push(document.target);
        break;
      }

      const winStart = Math.max(1, lineNo - contextLines);
      const winEnd = Math.min(document.lines.length, lineNo + contextLines);
      const prev = blocks.at(-1);
      const merges = prev !== undefined && winStart <= prev.end + 1;
      const from = merges ? prev.end + 1 : winStart;

      const additions: Array<[number, FormattedTextLine]> = [];
      let addedChars = 0;
      let replacement: FormattedTextLine | undefined;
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
        batchCapped = true;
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
        ref: `doc:${document.document_id}`,
        line_count: document.lines.length,
        matches: blocks.map((block) => ({
          match_lines: block.matchLines,
          content: [...block.lines.values()]
            .map((item) => item.rendered)
            .join("\n"),
        })),
        ...(moreInDocument
          ? {
              more_in_document: true,
              next_line_in_document: nextLineInDocument!,
            }
          : {}),
      });
    }
    if (batchCapped) break;
  }

  const singleRangePartial =
    documents.length === 1 &&
    !batchCapped &&
    docCappedTargets.length === 0 &&
    endArg !== undefined &&
    endArg < documents[0]!.lines.length;
  const hasMore =
    batchCapped || docCappedTargets.length > 0 || singleRangePartial;

  let continuation: string | undefined;
  if (batchCapped) {
    continuation = `Search stopped at '${nextTarget}' line ${nextLine} (single-call match limit). Search that target with start_line: ${nextLine} or omit queries on a single page to read scenes sequentially.`;
  } else if (docCappedTargets.length > 0) {
    continuation = `Capped at ${perDocCap} matches per page in ${docCappedTargets.slice(0, 4).join(", ")}${docCappedTargets.length > 4 ? ` (+${docCappedTargets.length - 4} more)` : ""}. Search a single page with start_line: next_line_in_document for later hits, or omit queries to read around matched line numbers in full.`;
  } else if (singleRangePartial) {
    continuation = `Searched lines ${start}–${endArg!} of ${documents[0]!.lines.length}. Call with start_line: ${endArg! + 1} to search the rest of the page.`;
  }

  return {
    ok: true,
    scanned_count: documents.length,
    results,
    has_more: hasMore,
    ...(batchCapped ? { next_target: nextTarget!, next_line: nextLine! } : {}),
    ...(singleRangePartial ? { next_line: endArg! + 1 } : {}),
    ...(continuation ? { continuation } : {}),
    ...(errors.length > 0 ? { errors: [...errors] } : {}),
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
  return readContentRange(batch.documents[0]!, options.start, options.end);
}
