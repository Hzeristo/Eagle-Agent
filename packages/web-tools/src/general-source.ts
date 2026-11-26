import { loadBuffer } from "cheerio";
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
  type Download,
  type Downloader,
} from "./network.js";
import type { TargetLoadBatch } from "./reader.js";
import type { SnapshotStore } from "./snapshot-store.js";

function decodePlainText(download: Download): string {
  const requested =
    /charset\s*=\s*["']?([^;\s"']+)/i.exec(download.contentType)?.[1] ??
    "utf-8";
  try {
    return new TextDecoder(requested, { fatal: true }).decode(download.body);
  } catch (error) {
    if (error instanceof RangeError) {
      return new TextDecoder("utf-8", { fatal: false }).decode(download.body);
    }
    throw error;
  }
}

function normalizeLinkUrl(href: string, baseUrl: string): string | undefined {
  let resolved: URL;
  try {
    resolved = new URL(href, baseUrl);
    assertPublicHttpUrl(resolved, "invalid_url");
  } catch {
    return undefined;
  }
  const base = new URL(baseUrl);
  base.hash = "";
  resolved.hash = "";
  if (resolved.href === base.href) return undefined;
  return resolved.href;
}

/** Pure W3C semantic HTML / plain-text extraction with zero site-specific selectors. */
export function extractGeneralDocument(
  download: Download,
  sourceUrl: string,
  documentId: string,
): Document {
  if (
    !/^(text\/(html|plain)|application\/xhtml\+xml)(?:;|$)/i.test(
      download.contentType,
    )
  ) {
    throw new WebToolError(
      "content_type",
      "Only static HTML and plain text documents are supported",
    );
  }

  let lines: Line[] = [];
  let headings: Heading[] = [];
  const links: PageLink[] = [];
  let title = "";

  if (/^text\/plain(?:;|$)/i.test(download.contentType)) {
    const text = decodePlainText(download);
    lines = text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((rawLine) => ({ text: rawLine }));
  } else {
    const $ = loadBuffer(download.body);
    title = compactText($("title").first().text());
    $("script,style,noscript,template,svg,iframe").remove();

    const seenLinks = new Set<string>();
    const walked = walkHtmlDocument({
      $,
      preferMainArticle: true,
      onLink: (href, label, lineHint) => {
        if (!href) return;
        const normalized = normalizeLinkUrl(href, download.url);
        if (!normalized || seenLinks.has(normalized)) return;
        seenLinks.add(normalized);
        links.push({
          text: label || normalized,
          url: normalized,
          line: Math.max(1, lineHint),
        });
      },
    });
    lines = walked.lines;
    headings = walked.headings;
    clampLinkLines(links, lines.length);
  }

  return {
    version: DOCUMENT_SCHEMA_VERSION,
    source: "web",
    document_id: documentId,
    source_url: sourceUrl,
    final_url: download.url,
    fetched_at: new Date().toISOString(),
    content_type: download.contentType,
    source_bytes: download.body.length,
    sha256: sha256Hex(download.body),
    title,
    headings,
    links,
    raw_base64: download.body.toString("base64"),
    lines,
  };
}

export async function loadGeneralUrls(
  urls: readonly URL[],
  refresh: boolean,
  store: SnapshotStore,
  download: Downloader,
  signal: AbortSignal,
  parentSignal?: AbortSignal,
): Promise<TargetLoadBatch> {
  return collectLoadBatch(
    urls,
    (url) => url.href,
    (url) => {
      const id = snapshotId(`web:${url.href}`);
      return store.loadOrCreate(
        id,
        async () =>
          extractGeneralDocument(await download(url, signal), url.href, id),
        { refresh },
      );
    },
    "Could not read the requested document",
    signal,
    parentSignal,
  );
}
