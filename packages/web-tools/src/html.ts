import type { CheerioAPI } from "cheerio";
import type { JsonObject } from "@mas-chat/protocol";
import {
  compactText,
  type CachedDocument,
  type Heading,
  type Line,
  type PageLink,
} from "./model.js";
import {
  mapConcurrent,
  MAX_FETCH_CONCURRENCY,
  WebToolError,
} from "./network.js";
import type { TargetLoadBatch } from "./reader.js";

const SCRIPT_ROW_PATTERN = /^\d+(?:[a-z]|[-.]\d+)?$/i;
const BLOCK_TAG_PATTERN =
  /^(?:p|div|section|article|header|footer|nav|aside|ul|ol|dl|dt|dd|blockquote|figure|figcaption)$/;

export interface ScriptTableStats {
  numberedRowCount: number;
  firstRow: string | null;
  lastRow: string | null;
}

export interface WalkDomOptions {
  readonly $: CheerioAPI;
  readonly rootSelector?: string;
  readonly preferMainArticle?: boolean;
  readonly trackScriptRows?: boolean;
  readonly onLink: (
    href: string | undefined,
    label: string,
    lineHint: number,
  ) => void;
}

export interface WalkDomResult {
  readonly lines: Line[];
  readonly headings: Heading[];
  readonly primaryScriptTable?: ScriptTableStats;
}

export function walkHtmlDocument(options: WalkDomOptions): WalkDomResult {
  const {
    $,
    rootSelector,
    preferMainArticle = false,
    trackScriptRows = false,
    onLink,
  } = options;
  const docRoot = $.root().get(0);
  type DomNode =
    | NonNullable<typeof docRoot>
    | NonNullable<typeof docRoot>["children"][number];

  const inlineNodeText = (node: DomNode): string => {
    if (node.type === "text") return node.data;
    if (node.type !== "tag" || !("children" in node)) return "";
    if (node.name.toLowerCase() === "br") return " ";
    let out = "";
    for (const child of node.children) out += inlineNodeText(child);
    return out;
  };

  let root: DomNode | undefined;
  if (rootSelector) {
    root = $(rootSelector).first().get(0) ?? docRoot;
  } else if (preferMainArticle) {
    const main = $("main");
    const article = $("article");
    root =
      (main.length === 1 ? main.get(0) : undefined) ??
      (article.length === 1 ? article.get(0) : undefined) ??
      $("body").get(0) ??
      docRoot;
  } else {
    root = docRoot;
  }

  const lines: Line[] = [];
  const headings: Heading[] = [];
  const tableStats: ScriptTableStats[] = [];

  if (!root) return { lines, headings };
  $(root)
    .find("ruby")
    .each((_idx, ruby) => {
      if ($(ruby).find("rp").length > 0) return;
      $(ruby)
        .find("rt")
        .each((_rtIdx, rt) => {
          const reading = compactText($(rt).text());
          $(rt).text(reading ? `(${reading})` : "");
        });
    });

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
      const headingText = compactText(inlineNodeText(node));
      const targetLine = lines.length + 1;
      $(node)
        .find("a[href]")
        .each((_idx, a) =>
          onLink($(a).attr("href"), compactText(inlineNodeText(a)), targetLine),
        );
      if (headingText) {
        lines.push({ text: `${"#".repeat(level)} ${headingText}` });
        headings.push({ level, line: lines.length, text: headingText });
      }
      return;
    }
    if (tag === "pre") {
      flush();
      for (const rawLine of $(node).text().replace(/\r\n?/g, "\n").split("\n")) {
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
          const cellElements = $(tr).children("th,td").toArray();
          const rawCells = cellElements.map((cell) =>
            compactText(inlineNodeText(cell)),
          );
          const nonEmptyCells = rawCells.filter(Boolean);
          if (nonEmptyCells.length === 0) return;

          const rowLine = lines.length + 1;
          $(tr)
            .find("a[href]")
            .each((_aIdx, a) =>
              onLink(
                $(a).attr("href"),
                compactText(inlineNodeText(a)),
                rowLine,
              ),
            );

          const firstLabel = rawCells[0];
          const firstCellHasLink =
            cellElements[0] !== undefined &&
            $(cellElements[0]).find("a[href]").length > 0;
          const isNumbered =
            trackScriptRows &&
            !firstCellHasLink &&
            nonEmptyCells.length >= 2 &&
            Boolean(firstLabel && SCRIPT_ROW_PATTERN.test(firstLabel));

          if (isNumbered && firstLabel) {
            stats.numberedRowCount += 1;
            stats.firstRow ??= firstLabel;
            stats.lastRow = firstLabel;
          }
          lines.push({
            text: nonEmptyCells.join(" | "),
            ...(isNumbered && firstLabel ? { row: firstLabel } : {}),
          });
        });
      if (stats.numberedRowCount > 0) tableStats.push(stats);
      return;
    }
    if (tag === "a") {
      onLink(
        $(node).attr("href"),
        compactText(inlineNodeText(node)),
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

    const isBlock = BLOCK_TAG_PATTERN.test(tag);
    if (isBlock) flush();
    for (const child of node.children) walk(child);
    if (isBlock) flush();
  };

  walk(root);
  flush();

  const primaryScriptTable = [...tableStats].sort(
    (left, right) => right.numberedRowCount - left.numberedRowCount,
  )[0];

  return {
    lines,
    headings,
    ...(primaryScriptTable ? { primaryScriptTable } : {}),
  };
}

export function clampLinkLines(links: PageLink[], lineCount: number): void {
  if (lineCount === 0) return;
  for (const link of links) {
    if (link.line !== undefined && link.line > lineCount) {
      link.line = lineCount;
    }
  }
}

export function formatToolError(
  error: unknown,
  signal: AbortSignal,
  fallbackMessage: string,
): JsonObject {
  if (error instanceof WebToolError) {
    return { code: error.code, message: error.message };
  }
  if (signal.aborted) {
    return { code: "timeout", message: "Web tool exceeded 30 seconds" };
  }
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
    return {
      code: "document_not_found",
      message: fallbackMessage,
    };
  }
  return { code: "fetch_failed", message: fallbackMessage };
}

export async function collectLoadBatch<T>(
  targets: readonly T[],
  formatTarget: (target: T) => string,
  loadOne: (target: T) => Promise<CachedDocument>,
  fallbackMessage: string,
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
        return { ok: true, doc: await loadOne(target) };
      } catch (error) {
        if (parentSignal?.aborted) throw parentSignal.reason;
        return {
          ok: false,
          entry: {
            target: formatTarget(target),
            error: formatToolError(error, signal, fallbackMessage),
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
