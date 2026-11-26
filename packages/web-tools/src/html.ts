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
const JP_HEADER_PATTERN = /^(?:jp|ja|jpn|japanese|raw|原文|日本語)$/i;
const EN_HEADER_PATTERN = /^(?:en|eng|english|tl|trans|translation|英訳)$/i;
const BLOCK_TAG_PATTERN =
  /^(?:p|div|section|article|header|footer|nav|aside|ul|ol|dl|dt|dd|blockquote|figure|figcaption)$/;

export interface WalkedEntry {
  readonly text: string;
  readonly rawRow?: string;
  readonly bodyText?: string;
  readonly isHeading?: boolean;
  readonly isTableHeader?: boolean;
  readonly sectionHeading?: string;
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
  readonly entries: WalkedEntry[];
  readonly headings: Heading[];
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

  const entries: WalkedEntry[] = [];
  const headings: Heading[] = [];

  if (!root) return { lines: [], entries, headings };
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
  let currentSection: string | undefined;

  const pushEntry = (entry: WalkedEntry) => {
    entries.push({
      ...entry,
      ...(currentSection !== undefined && entry.sectionHeading === undefined
        ? { sectionHeading: currentSection }
        : {}),
    });
  };

  const flush = () => {
    const text = compactText(pending);
    if (text) {
      pushEntry({ text: `${listPrefix}${text}` });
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
      const targetLine = entries.length + 1;
      $(node)
        .find("a[href]")
        .each((_idx, a) =>
          onLink($(a).attr("href"), compactText(inlineNodeText(a)), targetLine),
        );
      if (headingText) {
        currentSection = headingText;
        pushEntry({
          text: `${"#".repeat(level)} ${headingText}`,
          isHeading: true,
          sectionHeading: headingText,
        });
        headings.push({ level, line: entries.length, text: headingText });
      }
      return;
    }
    if (tag === "pre") {
      flush();
      for (const rawLine of $(node).text().replace(/\r\n?/g, "\n").split("\n")) {
        pushEntry({ text: rawLine.trimEnd() });
      }
      return;
    }
    if (tag === "table") {
      flush();
      let bilingualJpCols: number[] | undefined;

      const expandLogicalCells = (cells: DomNode[]): string[] => {
        const logical: string[] = [];
        for (const cell of cells) {
          const text = compactText(inlineNodeText(cell));
          const rawSpan =
            cell.type === "tag" ? Number(cell.attribs?.colspan ?? 1) : 1;
          const span =
            Number.isSafeInteger(rawSpan) && rawSpan >= 1 && rawSpan <= 12
              ? rawSpan
              : 1;
          logical.push(text);
          for (let s = 1; s < span; s++) logical.push("");
        }
        return logical;
      };

      $(node)
        .find("tr")
        .each((_idx, tr) => {
          if ($(tr).closest("table").get(0) !== node) return;
          const cellElements = $(tr).children("th,td").toArray();
          const tdCount = $(tr).children("td").length;
          const logicalCells = expandLogicalCells(cellElements);
          const nonEmptyCells = logicalCells.filter(Boolean);
          if (nonEmptyCells.length === 0) return;

          if (trackScriptRows && tdCount === 0 && bilingualJpCols === undefined) {
            const jpCols: number[] = [];
            const enCols: number[] = [];
            logicalCells.forEach((label, colIdx) => {
              if (colIdx === 0) return;
              if (JP_HEADER_PATTERN.test(label)) jpCols.push(colIdx);
              else if (EN_HEADER_PATTERN.test(label)) enCols.push(colIdx);
            });
            if (jpCols.length > 0 && enCols.length > 0) {
              bilingualJpCols = jpCols;
            }
          }

          const rowLine = entries.length + 1;
          $(tr)
            .find("a[href]")
            .each((_aIdx, a) =>
              onLink(
                $(a).attr("href"),
                compactText(inlineNodeText(a)),
                rowLine,
              ),
            );

          const firstLabel = logicalCells[0];
          const firstCellHasLink =
            cellElements[0] !== undefined &&
            $(cellElements[0]).find("a[href]").length > 0;
          const isNumbered =
            trackScriptRows &&
            tdCount > 0 &&
            !firstCellHasLink &&
            nonEmptyCells.length >= 2 &&
            Boolean(firstLabel && SCRIPT_ROW_PATTERN.test(firstLabel));

          let bodyCells = logicalCells.slice(1).filter(Boolean);
          if (isNumbered && bilingualJpCols !== undefined) {
            const jpOnly = bilingualJpCols
              .map((colIdx) => logicalCells[colIdx] ?? "")
              .filter(Boolean);
            if (jpOnly.length > 0) {
              bodyCells = jpOnly;
            }
          }

          pushEntry({
            text: nonEmptyCells.join(" | "),
            ...(tdCount === 0 ? { isTableHeader: true } : {}),
            ...(isNumbered && firstLabel
              ? { rawRow: firstLabel, bodyText: bodyCells.join(" | ") }
              : {}),
          });
        });
      return;
    }
    if (tag === "a") {
      onLink(
        $(node).attr("href"),
        compactText(inlineNodeText(node)),
        entries.length + 1,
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

  return {
    lines: entries.map((entry) => ({ text: entry.text })),
    entries,
    headings,
  };
}

export function clampLinkLines(links: PageLink[], lineCount: number): void {
  if (lineCount === 0) {
    for (const link of links) delete link.line;
    return;
  }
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
