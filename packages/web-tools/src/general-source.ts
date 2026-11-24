import { loadBuffer } from "cheerio";
import type { JsonObject } from "@mas-chat/protocol";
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

  const lines: Line[] = [];
  const headings: Heading[] = [];
  const links: PageLink[] = [];
  let title = "";

  if (/^text\/plain(?:;|$)/i.test(download.contentType)) {
    const text = decodePlainText(download);
    for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
      lines.push({ text: rawLine });
    }
  } else {
    const $ = loadBuffer(download.body);
    title = compactText($("title").first().text());
    $("script,style,noscript,template,svg,iframe").remove();

    const seenLinks = new Set<string>();
    const recordLink = (el: Parameters<typeof $>[0], lineHint: number) => {
      const href = $(el).attr("href");
      if (!href) return;
      const normalized = normalizeLinkUrl(href, download.url);
      if (!normalized || seenLinks.has(normalized)) return;
      seenLinks.add(normalized);
      const text = compactText($(el).text()) || normalized;
      links.push({ text, url: normalized, line: Math.max(1, lineHint) });
    };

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
    const main = $("main");
    const article = $("article");
    const root: DomNode | undefined =
      (main.length === 1 ? main.get(0) : undefined) ??
      (article.length === 1 ? article.get(0) : undefined) ??
      $("body").get(0) ??
      docRoot;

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
            .each((_idx, a) => recordLink(a, targetLine));
          if (headingText) {
            lines.push({ text: `${"#".repeat(level)} ${headingText}` });
            headings.push({ level, line: lines.length, text: headingText });
          }
          return;
        }
        if (tag === "pre") {
          flush();
          const raw = $(node).text().replace(/\r\n?/g, "\n");
          for (const codeLine of raw.split("\n")) {
            lines.push({ text: codeLine.trimEnd() });
          }
          return;
        }
        if (tag === "table") {
          flush();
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
                .each((_aIdx, a) => recordLink(a, rowLine));
              lines.push({ text: cells.join(" | ") });
            });
          return;
        }
        if (tag === "a") {
          recordLink(node, lines.length + 1);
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
          /^(?:p|div|section|article|header|footer|nav|aside|ul|ol|dl|dt|dd|blockquote|figure|figcaption)$/.test(
            tag,
          );
        if (isBlock) flush();
        for (const child of node.children) walk(child);
        if (isBlock) flush();
      };
      walk(root);
      flush();
    }

    if (lines.length > 0) {
      for (const link of links) {
        if (link.line !== undefined && link.line > lines.length) {
          link.line = lines.length;
        }
      }
    }
  }

  return {
    version: 2,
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

function formatFetchError(error: unknown, signal: AbortSignal): JsonObject {
  if (error instanceof WebToolError) {
    return { code: error.code, message: error.message };
  }
  if (signal.aborted) {
    return { code: "timeout", message: "Web tool exceeded 30 seconds" };
  }
  return {
    code: "fetch_failed",
    message: "Could not read the requested document",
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
  const outcomes = await mapConcurrent(
    urls,
    MAX_FETCH_CONCURRENCY,
    async (
      url,
    ): Promise<
      { ok: true; doc: CachedDocument } | { ok: false; entry: JsonObject }
    > => {
      try {
        signal.throwIfAborted();
        const id = snapshotId(`web:${url.href}`);
        const doc = await store.loadOrCreate(
          id,
          async () =>
            extractGeneralDocument(await download(url, signal), url.href, id),
          { refresh },
        );
        return { ok: true, doc };
      } catch (error) {
        if (parentSignal?.aborted) throw parentSignal.reason;
        return {
          ok: false,
          entry: {
            target: url.href,
            error: formatFetchError(error, signal),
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
