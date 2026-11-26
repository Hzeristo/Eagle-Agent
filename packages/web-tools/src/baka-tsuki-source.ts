import { load, type CheerioAPI } from "cheerio";
import { isJsonObject, type JsonObject } from "@mas-chat/protocol";
import {
  clampLinkLines,
  collectLoadBatch,
  walkHtmlDocument,
} from "./html.js";
import {
  compactText,
  DOCUMENT_SCHEMA_VERSION,
  sha256Hex,
  snapshotId,
  type Document,
  type Heading,
  type Line,
  type PageLink,
} from "./model.js";
import {
  assertPublicHttpUrl,
  WebToolError,
  type Downloader,
} from "./network.js";
import type { TargetLoadBatch } from "./reader.js";
import type { LegacySnapshot, SnapshotStore } from "./snapshot-store.js";

const BAKA_TSUKI_API = "https://www.baka-tsuki.org/project/api.php";
const BAKA_TSUKI_INDEX = "https://www.baka-tsuki.org/project/index.php";
const MAX_SEARCH_RESULTS = 20;
const MAX_INDEX_LINKS = 300;
const SCRIPT_CREDIT_SECTION_PATTERN = /^(?:translation|editing|credits?|staff)$/i;
const SCRIPT_RETURN_LINE_PATTERN = /^return to (?:the )?main page\b|^return to white album\b/i;

export function bakaTsukiPageUrl(title: string): string {
  const url = new URL(BAKA_TSUKI_INDEX);
  url.searchParams.set("title", title.replace(/ /g, "_"));
  return url.href;
}

export function normalizeBakaTsukiPage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) {
    throw new WebToolError(
      "arguments",
      "Baka-Tsuki page reference must be 1 to 500 characters",
    );
  }
  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new WebToolError("arguments", "Invalid Baka-Tsuki URL");
    }
    const host = url.hostname.toLowerCase();
    if (host !== "www.baka-tsuki.org" && host !== "baka-tsuki.org") {
      throw new WebToolError(
        "arguments",
        "baka_tsuki only accepts Baka-Tsuki page titles or baka-tsuki.org URLs",
      );
    }
    const fromQuery = url.searchParams.get("title");
    if (fromQuery) {
      candidate = fromQuery;
    } else {
      const prefixMatch = /^\/(?:project\/index\.php|wiki)\/(.+)$/i.exec(
        url.pathname,
      );
      if (!prefixMatch?.[1]) {
        throw new WebToolError(
          "arguments",
          "Baka-Tsuki URL does not contain a page title",
        );
      }
      try {
        candidate = decodeURIComponent(prefixMatch[1]);
      } catch {
        throw new WebToolError("arguments", "Malformed percent-encoded title");
      }
    }
  }
  const withoutHash = candidate.split("#")[0] ?? "";
  const normalized = compactText(withoutHash.replace(/_/g, " "));
  if (!normalized) {
    throw new WebToolError("arguments", "Specify a Baka-Tsuki page title");
  }
  return normalized;
}

async function callMediaWikiApi(
  params: Record<string, string>,
  download: Downloader,
  signal: AbortSignal,
): Promise<unknown> {
  const url = new URL(BAKA_TSUKI_API);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  url.searchParams.set("format", "json");
  const response = await download(url, signal);
  if (!/^application\/json(?:;|$)/i.test(response.contentType)) {
    throw new WebToolError(
      "content_type",
      "Baka-Tsuki API did not return JSON",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body.toString("utf8"));
  } catch {
    throw new WebToolError(
      "upstream_api",
      "Baka-Tsuki API returned invalid JSON",
    );
  }
  if (isJsonObject(parsed) && isJsonObject(parsed.error)) {
    const code = parsed.error.code;
    if (code === "missingtitle") {
      throw new WebToolError(
        "page_not_found",
        "Requested Baka-Tsuki page does not exist",
      );
    }
    throw new WebToolError(
      "upstream_api",
      "Baka-Tsuki API rejected the request",
    );
  }
  return parsed;
}

function stripSnippetHtml(html: string): string {
  return compactText(load(`<div>${html}</div>`).text());
}

export async function searchBakaTsuki(
  query: string,
  download: Downloader,
  signal: AbortSignal,
): Promise<JsonObject> {
  const [openSearchRaw, fullSearchRaw] = await Promise.all([
    callMediaWikiApi(
      {
        action: "opensearch",
        search: query,
        namespace: "0",
        limit: "15",
        redirects: "resolve",
      },
      download,
      signal,
    ),
    callMediaWikiApi(
      {
        action: "query",
        list: "search",
        srsearch: query,
        srwhat: "title",
        srnamespace: "0",
        srlimit: "15",
        formatversion: "2",
      },
      download,
      signal,
    ),
  ]);

  const byTitle = new Map<
    string,
    { page: string; url: string; snippet?: string }
  >();

  if (Array.isArray(openSearchRaw) && Array.isArray(openSearchRaw[1])) {
    for (const item of openSearchRaw[1]) {
      if (typeof item !== "string" || !item) continue;
      byTitle.set(item, { page: item, url: bakaTsukiPageUrl(item) });
    }
  }

  if (
    isJsonObject(fullSearchRaw) &&
    isJsonObject(fullSearchRaw.query) &&
    Array.isArray(fullSearchRaw.query.search)
  ) {
    for (const hit of fullSearchRaw.query.search) {
      if (!isJsonObject(hit) || typeof hit.title !== "string" || !hit.title) {
        continue;
      }
      const snippet =
        typeof hit.snippet === "string"
          ? stripSnippetHtml(hit.snippet)
          : undefined;
      const existing = byTitle.get(hit.title);
      if (existing) {
        if (snippet && !existing.snippet) existing.snippet = snippet;
      } else if (byTitle.size < MAX_SEARCH_RESULTS) {
        byTitle.set(hit.title, {
          page: hit.title,
          url: bakaTsukiPageUrl(hit.title),
          ...(snippet ? { snippet } : {}),
        });
      }
    }
  }

  return {
    ok: true,
    results: [...byTitle.values()].slice(0, MAX_SEARCH_RESULTS),
  };
}

export interface ParsedWikiPage {
  title: string;
  revid: number | null;
  html?: string;
  sections: JsonObject[];
  wikiLinks: string[];
}

function parseWikiResponse(raw: unknown): ParsedWikiPage {
  if (!isJsonObject(raw) || !isJsonObject(raw.parse)) {
    throw new WebToolError(
      "upstream_api",
      "Unexpected Baka-Tsuki parse payload",
    );
  }
  const parse = raw.parse;
  const title = typeof parse.title === "string" ? parse.title : "";
  if (!title) {
    throw new WebToolError(
      "upstream_api",
      "Baka-Tsuki parse payload lacked a title",
    );
  }
  const revid = typeof parse.revid === "number" ? parse.revid : null;
  const html = typeof parse.text === "string" ? parse.text : undefined;
  const sections: JsonObject[] = [];
  if (Array.isArray(parse.sections)) {
    for (const sec of parse.sections) {
      if (!isJsonObject(sec) || typeof sec.line !== "string") continue;
      sections.push({
        level: Number(sec.level) || 2,
        number: typeof sec.number === "string" ? sec.number : "",
        title: stripSnippetHtml(sec.line),
        ...(typeof sec.anchor === "string" ? { anchor: sec.anchor } : {}),
      });
    }
  }
  const wikiLinks: string[] = [];
  if (Array.isArray(parse.links)) {
    for (const link of parse.links) {
      if (
        isJsonObject(link) &&
        link.ns === 0 &&
        link.exists === true &&
        typeof link.title === "string" &&
        link.title &&
        link.title !== title
      ) {
        wikiLinks.push(link.title);
      }
    }
  }
  return {
    title,
    revid,
    ...(html !== undefined ? { html } : {}),
    sections,
    wikiLinks,
  };
}

export async function indexBakaTsukiPage(
  targetPage: string,
  download: Downloader,
  signal: AbortSignal,
): Promise<JsonObject> {
  const parsed = parseWikiResponse(
    await callMediaWikiApi(
      {
        action: "parse",
        page: targetPage,
        prop: "sections|links|displaytitle|revid",
        redirects: "1",
        formatversion: "2",
      },
      download,
      signal,
    ),
  );

  const allPagesRaw = await callMediaWikiApi(
    {
      action: "query",
      list: "allpages",
      apprefix: parsed.title,
      apnamespace: "0",
      aplimit: "200",
      formatversion: "2",
    },
    download,
    signal,
  );

  const subpages: string[] = [];
  let hasMoreSubpages = false;
  if (isJsonObject(allPagesRaw)) {
    hasMoreSubpages = isJsonObject(allPagesRaw.continue);
    if (
      isJsonObject(allPagesRaw.query) &&
      Array.isArray(allPagesRaw.query.allpages)
    ) {
      for (const entry of allPagesRaw.query.allpages) {
        if (!isJsonObject(entry) || typeof entry.title !== "string") continue;
        if (
          entry.title !== parsed.title &&
          (entry.title.startsWith(`${parsed.title}/`) ||
            entry.title.startsWith(`${parsed.title}:`))
        ) {
          subpages.push(entry.title);
        }
      }
    }
  }

  const linkedPages = parsed.wikiLinks.slice(0, MAX_INDEX_LINKS);
  const hasMoreLinks = parsed.wikiLinks.length > MAX_INDEX_LINKS;
  const hasMore = hasMoreLinks || hasMoreSubpages;
  return {
    ok: true,
    page: parsed.title,
    url: bakaTsukiPageUrl(parsed.title),
    sections: parsed.sections,
    linked_pages: linkedPages,
    subpages,
    has_more: hasMore,
    ...(hasMore
      ? {
          continuation:
            "Directory output was capped (up to 300 linked pages and 200 subpages). Inspect a more specific index page (e.g. a ScriptChart page) or use action='search' with a title prefix to find additional subpages.",
        }
      : {}),
  };
}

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
        text: entry.rawRow === String(unifiedLine) ? body : `${entry.rawRow} | ${body}`,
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
    version: DOCUMENT_SCHEMA_VERSION,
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
    raw_base64: rawBuffer.toString("base64"),
    lines,
  };
}

function upgradeLegacyBakaTsukiSnapshot(legacy: LegacySnapshot): Document {
  const title =
    typeof legacy.source_meta?.page === "string"
      ? legacy.source_meta.page
      : legacy.title;
  const revid =
    typeof legacy.source_meta?.revid === "number"
      ? legacy.source_meta.revid
      : null;
  const wikiLinks = legacy.links
    .map((link) => link.page)
    .filter((page): page is string => typeof page === "string" && page.length > 0);
  const rebuilt = extractBakaTsukiDocument(
    {
      title,
      revid,
      html: Buffer.from(legacy.raw_base64, "base64").toString("utf8"),
      sections: [],
      wikiLinks,
    },
    legacy.document_id,
  );
  return {
    ...rebuilt,
    fetched_at: legacy.fetched_at,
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
        const cached = await store.tryLoad(snapshotId(`bt:${target}`), {
          upgradeBakaTsuki: upgradeLegacyBakaTsukiSnapshot,
        });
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
        const existingCanonical = await store.tryLoad(canonicalId, {
          upgradeBakaTsuki: upgradeLegacyBakaTsukiSnapshot,
        });
        if (existingCanonical) return existingCanonical;
      }
      return store.save(extractBakaTsukiDocument(parsed, canonicalId));
    },
    "Could not read the requested Baka-Tsuki page",
    signal,
    parentSignal,
  );
}
