import katex from "katex";
import { Marked, type TokenizerAndRendererExtension } from "marked";
import { createIcon } from "./icons.js";

interface MathDelimiterSpec {
  readonly display: boolean;
  readonly left: string;
  readonly right: string;
}

interface MathToken {
  readonly display: boolean;
  readonly raw: string;
  readonly text: string;
  readonly type: string;
}

const MATH_DELIMITERS: readonly MathDelimiterSpec[] = [
  { left: "$$", right: "$$", display: true },
  { left: "\\[", right: "\\]", display: true },
  { left: "\\(", right: "\\)", display: false },
  { left: "$", right: "$", display: false },
];

const BLOCKED_TAGS: ReadonlySet<string> = new Set([
  "SCRIPT",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "STYLE",
  "LINK",
]);

const ALLOWED_HREF_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "mailto:",
]);

const ALLOWED_SRC_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

function escapeHtml(source: string): string {
  return source
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Pure TypeScript brace-aware LaTeX delimiter scanner (replaces unexported
 * `katex/contrib/auto-render/splitAtDelimiters.ts`).
 */
function findEndOfMath(
  rightDelimiter: string,
  text: string,
  startIndex: number,
): number {
  let index = startIndex;
  let braceLevel = 0;

  while (index < text.length) {
    if (braceLevel <= 0 && text.startsWith(rightDelimiter, index)) {
      return index;
    }
    const ch = text[index]!;
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "{") {
      braceLevel += 1;
    } else if (ch === "}") {
      braceLevel = Math.max(0, braceLevel - 1);
    }
    index += 1;
  }
  return -1;
}

function scanLeadingMathFormula(
  mathSource: string,
  delimiter: MathDelimiterSpec,
): { readonly data: string; readonly display: boolean; readonly rawData: string } | undefined {
  if (!mathSource.startsWith(delimiter.left)) return undefined;
  const endIdx = findEndOfMath(
    delimiter.right,
    mathSource,
    delimiter.left.length,
  );
  if (endIdx < 0) return undefined;
  const data = mathSource.slice(delimiter.left.length, endIdx);
  const rawData = mathSource.slice(0, endIdx + delimiter.right.length);
  return { data, rawData, display: delimiter.display };
}

function createMathExtension(
  level: "block" | "inline",
): TokenizerAndRendererExtension {
  const name = level === "block" ? "blockMath" : "inlineMath";
  return {
    name,
    level,
    start(source: string): number | undefined {
      const pattern = level === "block" ? /^ {0,3}(?:\$\$|\\\[)/m : /\$|\\[([]/;
      const index = source.search(pattern);
      return index < 0 ? undefined : index;
    },
    tokenizer(source: string): MathToken | undefined {
      const indentMatch = level === "block" ? /^ {0,3}/.exec(source) : null;
      const indentation = indentMatch ? indentMatch[0].length : 0;
      const mathSource = source.slice(indentation);
      const delimiter = MATH_DELIMITERS.find((entry) =>
        mathSource.startsWith(entry.left),
      );
      if (!delimiter || (level === "block" && !delimiter.display)) {
        return undefined;
      }
      const formula = scanLeadingMathFormula(mathSource, delimiter);
      if (!formula || !formula.data.trim()) return undefined;
      if (delimiter.left === "$" && /\n|^\s|\s$/.test(formula.data)) {
        return undefined;
      }
      if (
        level === "block" &&
        !/^[ \t]*(?:\n|$)/.test(mathSource.slice(formula.rawData.length))
      ) {
        return undefined;
      }
      return {
        type: name,
        raw: source.slice(0, indentation + formula.rawData.length),
        text: formula.data,
        display: formula.display,
      };
    },
    renderer(token): string {
      const mathToken = token as unknown as MathToken;
      const tag = level === "block" ? "div" : "span";
      return `<${tag} class="rendered-math" data-latex="${escapeHtml(mathToken.text)}" data-display="${String(mathToken.display)}"></${tag}>`;
    },
  };
}

const richTextMarkdown = new Marked({
  breaks: true,
  gfm: true,
  renderer: { html: ({ text }) => escapeHtml(text) },
  extensions: [createMathExtension("block"), createMathExtension("inline")],
});

export function parseRichMarkdownHtml(source: string): string {
  return richTextMarkdown.parse(source, { async: false });
}

export function isAllowedUrlAttribute(
  attrName: "href" | "src",
  rawValue: string,
): boolean {
  const cleaned = rawValue.replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  if (!cleaned) return false;
  if (attrName === "href" && cleaned.startsWith("#")) {
    return true;
  }
  if (cleaned.startsWith("//")) {
    return false;
  }
  if (cleaned.startsWith("/") || cleaned.startsWith("./") || cleaned.startsWith("../")) {
    return true;
  }
  try {
    const parsed = new URL(cleaned, "http://127.0.0.1");
    return attrName === "href"
      ? ALLOWED_HREF_PROTOCOLS.has(parsed.protocol)
      : ALLOWED_SRC_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

function sanitizeFragment(fragment: DocumentFragment): void {
  for (const element of fragment.querySelectorAll("*")) {
    if (BLOCKED_TAGS.has(element.tagName)) {
      element.remove();
      continue;
    }
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on")) {
        element.removeAttribute(attribute.name);
      } else if (name === "href" || name === "src") {
        if (!isAllowedUrlAttribute(name, attribute.value)) {
          element.removeAttribute(attribute.name);
        }
      }
    }
    if (element.tagName === "A" && element.hasAttribute("href")) {
      element.setAttribute("target", "_blank");
      element.setAttribute("rel", "noreferrer noopener");
    }
  }
}

export function renderRichText(element: HTMLElement, source: string): void {
  const template = document.createElement("template");
  template.innerHTML = richTextMarkdown.parse(source, { async: false });
  sanitizeFragment(template.content);
  element.replaceChildren(template.content.cloneNode(true));
  for (const math of element.querySelectorAll<HTMLElement>(".rendered-math")) {
    katex.render(math.dataset.latex ?? "", math, {
      displayMode: math.dataset.display === "true",
      output: "htmlAndMathml",
      throwOnError: false,
      trust: false,
    });
  }
  if (element.classList.contains("message-bubble")) {
    for (const pre of [...element.querySelectorAll("pre")]) {
      if (pre.parentElement?.classList.contains("code-block-wrap")) continue;
      const wrap = document.createElement("div");
      wrap.className = "code-block-wrap";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "message-icon-btn copy-morph-btn code-copy-btn";
      copyBtn.dataset.action = "copy-code";
      copyBtn.setAttribute("aria-label", "复制代码");
      copyBtn.dataset.tooltip = "复制代码";
      copyBtn.append(
        createIcon("copy", "ui-icon icon-copy"),
        createIcon("check", "ui-icon icon-check"),
      );
      pre.replaceWith(wrap);
      wrap.append(copyBtn, pre);
    }
  }
}
