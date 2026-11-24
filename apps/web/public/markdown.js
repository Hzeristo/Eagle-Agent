import katex from "katex";
import splitAtDelimiters from "katex/contrib/auto-render/splitAtDelimiters.ts";
import { Marked } from "marked";
import { createIcon } from "./icons.js";

const MATH_DELIMITERS = [
  { left: "$$", right: "$$", display: true },
  { left: "\\[", right: "\\]", display: true },
  { left: "\\(", right: "\\)", display: false },
  { left: "$", right: "$", display: false },
];

const BLOCKED_TAGS = new Set([
  "SCRIPT",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "STYLE",
  "LINK",
]);

function escapeHtml(source) {
  return source
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function createMathExtension(level) {
  const name = level === "block" ? "blockMath" : "inlineMath";
  return {
    name,
    level,
    start(source) {
      const pattern = level === "block" ? /^ {0,3}(?:\$\$|\\\[)/m : /\$|\\[([]/;
      const index = source.search(pattern);
      return index < 0 ? undefined : index;
    },
    tokenizer(source) {
      const indentation =
        level === "block" ? source.match(/^ {0,3}/)[0].length : 0;
      const mathSource = source.slice(indentation);
      const delimiter = MATH_DELIMITERS.find((entry) =>
        mathSource.startsWith(entry.left),
      );
      if (!delimiter || (level === "block" && !delimiter.display)) return;
      const [formula] = splitAtDelimiters(mathSource, [delimiter]);
      if (formula?.type !== "math" || !formula.data.trim()) return;
      if (delimiter.left === "$" && /\n|^\s|\s$/.test(formula.data)) return;
      if (
        level === "block" &&
        !/^[ \t]*(?:\n|$)/.test(mathSource.slice(formula.rawData.length))
      ) {
        return;
      }
      return {
        type: name,
        raw: source.slice(0, indentation + formula.rawData.length),
        text: formula.data,
        display: formula.display,
      };
    },
    renderer(token) {
      const tag = level === "block" ? "div" : "span";
      return `<${tag} class="rendered-math" data-latex="${escapeHtml(token.text)}" data-display="${token.display}"></${tag}>`;
    },
  };
}

const richTextMarkdown = new Marked({
  breaks: true,
  gfm: true,
  renderer: { html: ({ text }) => escapeHtml(text) },
  extensions: [createMathExtension("block"), createMathExtension("inline")],
});

function sanitizeFragment(fragment) {
  for (const element of fragment.querySelectorAll("*")) {
    if (BLOCKED_TAGS.has(element.tagName)) {
      element.remove();
      continue;
    }
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim();
      if (name.startsWith("on")) {
        element.removeAttribute(attribute.name);
      } else if (
        (name === "href" || name === "src") &&
        /^(?:javascript|vbscript|data):/i.test(value)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
    if (element.tagName === "A" && element.hasAttribute("href")) {
      element.setAttribute("target", "_blank");
      element.setAttribute("rel", "noreferrer noopener");
    }
  }
}

export function renderRichText(element, source) {
  const template = document.createElement("template");
  template.innerHTML = richTextMarkdown.parse(source);
  sanitizeFragment(template.content);
  element.replaceChildren(template.content.cloneNode(true));
  for (const math of element.querySelectorAll(".rendered-math")) {
    katex.render(math.dataset.latex, math, {
      displayMode: math.dataset.display === "true",
      output: "htmlAndMathml",
      throwOnError: false,
      trust: false,
    });
  }
  if (element.classList?.contains("message-bubble")) {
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
