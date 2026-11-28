import { describe, expect, it } from "vitest";
import {
  isAllowedUrlAttribute,
  parseRichMarkdownHtml,
} from "./client/markdown.js";

describe("client markdown math scanner & URL allowlisting", () => {
  it("tokenizes inline and block LaTeX formulas while leaving plain currency untouched", () => {
    const html = parseRichMarkdownHtml(
      [
        "Inline $E = mc^{2}$ and \\(a_{i + 1}\\) here.",
        "",
        "$$",
        "\\int_{0}^{\\infty} e^{-x} \\, dx = 1",
        "$$",
        "",
        "\\[",
        "x^2 + y^2 = z^2",
        "\\]",
        "",
        "Price is $ 5 or $10 with spaces $ around.",
      ].join("\n"),
    );

    expect(html).toContain(
      '<span class="rendered-math" data-latex="E = mc^{2}" data-display="false"></span>',
    );
    expect(html).toContain(
      '<span class="rendered-math" data-latex="a_{i + 1}" data-display="false"></span>',
    );
    expect(html).toContain(
      'data-latex="\n\\int_{0}^{\\infty} e^{-x} \\, dx = 1\n" data-display="true"',
    );
    expect(html).toContain(
      'data-latex="\nx^2 + y^2 = z^2\n" data-display="true"',
    );
    expect(html).toContain("Price is $ 5 or $10 with spaces $ around.");
  });

  it("enforces strict URL protocol allowlisting and rejects dangerous or protocol-relative schemes", () => {
    expect(isAllowedUrlAttribute("href", "https://example.com/doc")).toBe(true);
    expect(isAllowedUrlAttribute("href", "http://127.0.0.1:8787/x")).toBe(true);
    expect(isAllowedUrlAttribute("href", "mailto:user@example.com")).toBe(true);
    expect(isAllowedUrlAttribute("href", "#section-1")).toBe(true);
    expect(isAllowedUrlAttribute("href", "/relative/path")).toBe(true);

    expect(isAllowedUrlAttribute("href", "javascript:alert(1)")).toBe(false);
    expect(isAllowedUrlAttribute("href", "JaVaScRiPt\t:alert(1)")).toBe(false);
    expect(isAllowedUrlAttribute("href", "data:text/html,<script>")).toBe(
      false,
    );
    expect(isAllowedUrlAttribute("href", "vbscript:msgbox(1)")).toBe(false);
    expect(isAllowedUrlAttribute("href", "//evil.example/rebind")).toBe(false);
    expect(isAllowedUrlAttribute("src", "mailto:user@example.com")).toBe(false);
    expect(isAllowedUrlAttribute("src", "https://example.com/img.png")).toBe(
      true,
    );
  });
});
