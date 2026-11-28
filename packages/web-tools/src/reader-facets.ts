import type { JsonObject } from "@mas-chat/protocol";
import {
  summarizeDocument,
  type CachedDocument,
  type PageLink,
} from "./model.js";
import { WebToolError } from "./network.js";

export const READ_CHAR_BUDGET = 48000;
export const MAX_MATCHES_PER_DOC = 8;
export const MAX_TOTAL_MATCHES = 48;

interface FormattedObjectEntry {
  readonly entry: JsonObject;
  readonly chars: number;
}

export function findFirstQueryMatch(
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

export function readLinksRange(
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

export function searchLinksBatch(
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

export function readHeadingsRange(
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
