import { load, type CheerioAPI } from "cheerio";
import type { JsonObject } from "@mas-chat/protocol";
import {
  bakaTsukiPageUrl,
  callMediaWikiApi,
  normalizeBakaTsukiPage,
  parseWikiResponse,
  type ParsedWikiPage,
} from "./baka-tsuki-api.js";
import {
  clampLinkLines,
  collectLoadBatch,
  walkHtmlDocument,
} from "./html.js";
import {
  sha256Hex,
  snapshotId,
  type Document,
  type Heading,
  type Line,
  type PageLink,
} from "./model.js";
import { assertPublicHttpUrl, type Downloader } from "./network.js";
import type { TargetLoadBatch } from "./reader.js";
import type { SnapshotStore } from "./snapshot-store.js";

export {
  bakaTsukiPageUrl,
  indexBakaTsukiPage,
  normalizeBakaTsukiPage,
  searchBakaTsuki,
  type ParsedWikiPage,
} from "./baka-tsuki-api.js";

const SCRIPT_CREDIT_SECTION_PATTERN = /^(?:translation|editing|credits?|staff)$/i;
const SCRIPT_RETURN_LINE_PATTERN = /^return to (?:the )?main page\b|^return to white album\b/i;

function removeSectionByAnchor($: CheerioAPI, anchorId: string): void {
  const heading = $(`[id="${anchorId}"]`)
    .closest("h1,h2,h3,h4,h5,h6")
    .first()
    .get(0);
  if (!heading || heading.type !== "tag") return;
  const level = Number(heading.name[1]);
  let cursor = heading.nextSibling;
  $(heading).remove();
  while (cursor) {
    const next = cursor.nextSibling;
    if (cursor.type === "tag" && /^h[1-6]$/i.test(cursor.name)) {
      if (Number(cursor.name[1]) <= level) break;
    }
    $(cursor).remove();
    cursor = next;
  }
}

export function extractBakaTsukiDocument(
  parsed: ParsedWikiPage,
  documentId: string,
): Document {
  const html = parsed.html ?? "";
  const canonicalUrl = bakaTsukiPageUrl(parsed.title);
  const $ = load(html);
  $(
    "script,style,noscript,template,svg,iframe,#toc,.toc,.mw-editsection,.navbox,.printfooter,.mw-empty-elt",
  ).remove();

  if (parsed.title.includes("/") && !/\/scriptchart$/i.test(parsed.title)) {
    removeSectionByAnchor($, "Script_Chart");
  }

  const links: PageLink[] = [];
  const seenLinkUrls = new Set<string>();
  const existingSet = new Set(parsed.wikiLinks);

  const walked = walkHtmlDocument({
    $,
    rootSelector: ".mw-parser-output",
    trackScriptRows: true,
    onLink: (href, label, lineHint) => {
      if (!href) return;
      let resolved: URL;
      try {
        resolved = new URL(href, canonicalUrl);
        assertPublicHttpUrl(resolved, "invalid_url");
      } catch {
        return;
      }
      resolved.hash = "";
      if (resolved.href === canonicalUrl || seenLinkUrls.has(resolved.href)) {
        return;
      }
      const host = resolved.hostname.toLowerCase();
      if (host === "www.baka-tsuki.org" || host === "baka-tsuki.org") {
        if (resolved.searchParams.get("action") === "edit") return;
        let wikiPage: string;
        try {
          wikiPage = normalizeBakaTsukiPage(resolved.href);
        } catch {
          return;
        }
        if (parsed.wikiLinks.length > 0 && !existingSet.has(wikiPage)) return;
        const canonicalLinkUrl = bakaTsukiPageUrl(wikiPage);
        if (seenLinkUrls.has(canonicalLinkUrl)) return;
        seenLinkUrls.add(canonicalLinkUrl);
        links.push({
          text: label || wikiPage,
          url: canonicalLinkUrl,
          page: wikiPage,
          line: Math.max(1, lineHint),
        });
        return;
      }
      seenLinkUrls.add(resolved.href);
      links.push({
        text: label || resolved.href,
        url: resolved.href,
        line: Math.max(1, lineHint),
      });
    },
  });

  const scriptIndices: number[] = [];
  const nonScriptProseIndices: number[] = [];
  walked.entries.forEach((entry, idx) => {
    if (entry.rawRow !== undefined) {
      scriptIndices.push(idx);
    } else if (!entry.isHeading && !entry.isTableHeader) {
      nonScriptProseIndices.push(idx);
    }
  });

  let lines: Line[];
  let headings: Heading[];
  let notes: string[] | undefined;

  if (
    scriptIndices.length >= 5 &&
    scriptIndices.length > nonScriptProseIndices.length
  ) {
    const oldToUnifiedLine = new Map<number, number>();
    lines = scriptIndices.map((entryIndex, idx) => {
      const entry = walked.entries[entryIndex]!;
      const unifiedLine = idx + 1;
      oldToUnifiedLine.set(entryIndex + 1, unifiedLine);
      const body = entry.bodyText ?? entry.text;
      return {
        text:
          entry.rawRow === String(unifiedLine)
            ? body
            : `${entry.rawRow} | ${body}`,
      };
    });
    headings = [];

    const extractedNotes: string[] = [];
    for (const entryIndex of nonScriptProseIndices) {
      const entry = walked.entries[entryIndex]!;
      if (SCRIPT_RETURN_LINE_PATTERN.test(entry.text)) continue;
      if (
        entry.sectionHeading &&
        SCRIPT_CREDIT_SECTION_PATTERN.test(entry.sectionHeading)
      ) {
        continue;
      }
      extractedNotes.push(entry.text);
    }
    if (extractedNotes.length > 0) {
      notes = extractedNotes;
    }

    for (const link of links) {
      if (link.line === undefined) continue;
      const mapped = oldToUnifiedLine.get(link.line);
      if (mapped !== undefined) {
        link.line = mapped;
      } else {
        delete link.line;
      }
    }
  } else {
    lines = walked.lines;
    headings = walked.headings;
    clampLinkLines(links, lines.length);
  }

  const rawBuffer = Buffer.from(html, "utf8");
  const sourceMeta: JsonObject = {
    page: parsed.title,
    revid: parsed.revid,
  };

  return {
    source: "baka_tsuki",
    document_id: documentId,
    source_url: canonicalUrl,
    final_url: canonicalUrl,
    fetched_at: new Date().toISOString(),
    content_type: "text/html; charset=utf-8",
    source_bytes: rawBuffer.length,
    sha256: sha256Hex(rawBuffer),
    title: parsed.title,
    headings,
    links,
    ...(notes ? { notes } : {}),
    source_meta: sourceMeta,
    lines,
  };
}

export async function loadBakaTsukiPages(
  targets: readonly string[],
  refresh: boolean,
  store: SnapshotStore,
  download: Downloader,
  signal: AbortSignal,
  parentSignal?: AbortSignal,
): Promise<TargetLoadBatch> {
  return collectLoadBatch(
    targets,
    (target) => target,
    async (target) => {
      if (!refresh) {
        const cached = await store.tryLoad(snapshotId(`bt:${target}`));
        if (cached) return cached;
      }
      const parsed = parseWikiResponse(
        await callMediaWikiApi(
          {
            action: "parse",
            page: target,
            prop: "text|sections|links|displaytitle|revid",
            redirects: "1",
            formatversion: "2",
          },
          download,
          signal,
        ),
      );
      const canonicalId = snapshotId(`bt:${parsed.title}`);
      if (!refresh && parsed.title !== target) {
        const existingCanonical = await store.tryLoad(canonicalId);
        if (existingCanonical) return existingCanonical;
      }
      return store.save(extractBakaTsukiDocument(parsed, canonicalId));
    },
    "Could not read the requested Baka-Tsuki page",
    signal,
    parentSignal,
  );
}
