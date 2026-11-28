import { load } from "cheerio";
import { isJsonObject, type JsonObject } from "@mas-chat/protocol";
import { compactText } from "./model.js";
import { WebToolError, type Downloader } from "./network.js";

const BAKA_TSUKI_API = "https://www.baka-tsuki.org/project/api.php";
const BAKA_TSUKI_INDEX = "https://www.baka-tsuki.org/project/index.php";
const MAX_SEARCH_RESULTS = 20;
const MAX_INDEX_LINKS = 300;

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

export async function callMediaWikiApi(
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

export function parseWikiResponse(raw: unknown): ParsedWikiPage {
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
      const parsedLevel = Math.trunc(Number(sec.level));
      sections.push({
        level: Number.isSafeInteger(parsedLevel) && parsedLevel >= 1 ? parsedLevel : 2,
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
