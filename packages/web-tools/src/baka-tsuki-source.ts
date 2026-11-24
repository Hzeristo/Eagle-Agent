import { load } from "cheerio";
import { isJsonObject, type JsonObject } from "@mas-chat/protocol";
import {
  compactText,
  sha256Hex,
  snapshotId,
  type CachedDocument,
  type Document,
  type Heading,
  type Line,
  type PageLink,
} from "./model.js";
import {
  assertPublicHttpUrl,
  mapConcurrent,
  MAX_FETCH_CONCURRENCY,
  WebToolError,
  type Downloader,
} from "./network.js";
import type { TargetLoadBatch } from "./reader.js";
import type { SnapshotStore } from "./snapshot-store.js";

const BAKA_TSUKI_API = "https://www.baka-tsuki.org/project/api.php";
const BAKA_TSUKI_INDEX = "https://www.baka-tsuki.org/project/index.php";
const MAX_SEARCH_RESULTS = 20;
const MAX_INDEX_LINKS = 300;
const SCRIPT_ROW_PATTERN = /^\d+(?:[a-z]|[-.]\d+)?$/i;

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

interface ParsedWikiPage {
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
  return {
    ok: true,
    page: parsed.title,
    url: bakaTsukiPageUrl(parsed.title),
    revid: parsed.revid,
    sections: parsed.sections,
    linked_pages: linkedPages,
    ...(parsed.wikiLinks.length > MAX_INDEX_LINKS
      ? { has_more_links: true }
      : {}),
    subpages,
    has_more_subpages: hasMoreSubpages,
  };
}

interface ScriptTableStats {
  numberedRowCount: number;
  firstRow: string | null;
  lastRow: string | null;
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

  const lines: Line[] = [];
  const headings: Heading[] = [];
  const links: PageLink[] = [];
  const seenLinkUrls = new Set<string>();
  const existingSet = new Set(parsed.wikiLinks);

  const recordWikiOrExternalLink = (
    href: string | undefined,
    label: string,
    lineHint: number,
  ) => {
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
      let wikiPage: string | undefined;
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
  };

  const tableStats: ScriptTableStats[] = [];
  let pending = "";
  let listPrefix = "";
  const flush = () => {
    const text = compactText(pending);
    if (text) {
      lines.push({ text: `${listPrefix}${text}` });
      listPrefix = "";
    }
    pending = "";
  };

  const docRoot = $.root().get(0);
  type DomNode =
    | NonNullable<typeof docRoot>
    | NonNullable<typeof docRoot>["children"][number];
  const root: DomNode | undefined =
    $(".mw-parser-output").first().get(0) ?? docRoot;

  if (root) {
    const walk = (node: DomNode): void => {
      if (node.type === "text") {
        pending += node.data;
        return;
      }
      if (node.type !== "tag" || !("children" in node)) return;
      const tag = node.name.toLowerCase();

      if (tag === "br" || tag === "hr") {
        flush();
        return;
      }
      if (/^h[1-6]$/.test(tag)) {
        flush();
        const level = Number(tag[1]);
        const headingText = compactText($(node).text());
        const targetLine = lines.length + 1;
        $(node)
          .find("a[href]")
          .each((_idx, a) =>
            recordWikiOrExternalLink(
              $(a).attr("href"),
              compactText($(a).text()),
              targetLine,
            ),
          );
        if (headingText) {
          lines.push({ text: `${"#".repeat(level)} ${headingText}` });
          headings.push({ level, line: lines.length, text: headingText });
        }
        return;
      }
      if (tag === "pre") {
        flush();
        for (const rawLine of $(node)
          .text()
          .replace(/\r\n?/g, "\n")
          .split("\n")) {
          lines.push({ text: rawLine.trimEnd() });
        }
        return;
      }
      if (tag === "table") {
        flush();
        const stats: ScriptTableStats = {
          numberedRowCount: 0,
          firstRow: null,
          lastRow: null,
        };
        $(node)
          .find("tr")
          .each((_idx, tr) => {
            if ($(tr).closest("table").get(0) !== node) return;
            const cells = $(tr)
              .children("th,td")
              .toArray()
              .map((cell) => compactText($(cell).text()));
            if (!cells.some(Boolean)) return;
            const rowLine = lines.length + 1;
            $(tr)
              .find("a[href]")
              .each((_aIdx, a) =>
                recordWikiOrExternalLink(
                  $(a).attr("href"),
                  compactText($(a).text()),
                  rowLine,
                ),
              );
            const label = cells[0];
            const isNumbered = Boolean(label && SCRIPT_ROW_PATTERN.test(label));
            if (isNumbered && label) {
              stats.numberedRowCount += 1;
              stats.firstRow ??= label;
              stats.lastRow = label;
            }
            lines.push({
              text: cells.join(" | "),
              ...(isNumbered && label ? { row: label } : {}),
            });
          });
        if (stats.numberedRowCount > 0) tableStats.push(stats);
        return;
      }
      if (tag === "a") {
        recordWikiOrExternalLink(
          $(node).attr("href"),
          compactText($(node).text()),
          lines.length + 1,
        );
        for (const child of node.children) walk(child);
        return;
      }
      if (tag === "li") {
        flush();
        listPrefix = "- ";
        for (const child of node.children) walk(child);
        flush();
        listPrefix = "";
        return;
      }

      const isBlock =
        /^(?:p|div|section|article|ul|ol|dl|dt|dd|blockquote|figure|figcaption)$/.test(
          tag,
        );
      if (isBlock) flush();
      for (const child of node.children) walk(child);
      if (isBlock) flush();
    };
    walk(root);
    flush();
  }

  for (const wikiTitle of parsed.wikiLinks) {
    const linkUrl = bakaTsukiPageUrl(wikiTitle);
    if (!seenLinkUrls.has(linkUrl)) {
      seenLinkUrls.add(linkUrl);
      links.push({ text: wikiTitle, url: linkUrl, page: wikiTitle });
    }
  }

  if (lines.length > 0) {
    for (const link of links) {
      if (link.line !== undefined && link.line > lines.length) {
        link.line = lines.length;
      }
    }
  }

  const primaryScriptTable = [...tableStats].sort(
    (left, right) => right.numberedRowCount - left.numberedRowCount,
  )[0];
  const rawBuffer = Buffer.from(html, "utf8");
  const sourceMeta: JsonObject = {
    page: parsed.title,
    revid: parsed.revid,
    ...(primaryScriptTable
      ? {
          numbered_row_count: primaryScriptTable.numberedRowCount,
          first_row: primaryScriptTable.firstRow,
          last_row: primaryScriptTable.lastRow,
        }
      : {}),
  };

  return {
    version: 2,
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
    source_meta: sourceMeta,
    raw_base64: rawBuffer.toString("base64"),
    lines,
  };
}

function formatBakaTsukiError(error: unknown, signal: AbortSignal): JsonObject {
  if (error instanceof WebToolError) {
    return { code: error.code, message: error.message };
  }
  if (signal.aborted) {
    return { code: "timeout", message: "Web tool exceeded 30 seconds" };
  }
  return {
    code: "fetch_failed",
    message: "Could not read the requested Baka-Tsuki page",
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
  const outcomes = await mapConcurrent(
    targets,
    MAX_FETCH_CONCURRENCY,
    async (
      target,
    ): Promise<
      { ok: true; doc: CachedDocument } | { ok: false; entry: JsonObject }
    > => {
      try {
        signal.throwIfAborted();
        if (!refresh) {
          const cached = await store.tryLoad(snapshotId(`bt:${target}`));
          if (cached) return { ok: true, doc: cached };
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
          if (existingCanonical) return { ok: true, doc: existingCanonical };
        }
        const saved = await store.save(
          extractBakaTsukiDocument(parsed, canonicalId),
        );
        return { ok: true, doc: saved };
      } catch (error) {
        if (parentSignal?.aborted) throw parentSignal.reason;
        return {
          ok: false,
          entry: {
            target,
            error: formatBakaTsukiError(error, signal),
          },
        };
      }
    },
  );

  const documents: CachedDocument[] = [];
  const errors: JsonObject[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) documents.push(outcome.doc);
    else errors.push(outcome.entry);
  }
  return { documents, errors };
}
