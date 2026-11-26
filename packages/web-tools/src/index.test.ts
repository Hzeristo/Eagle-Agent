import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@mas-chat/protocol";
import {
  createWebTools,
  downloadPage,
  publicAddress,
  resolveWebToolDefinitions,
  webToolDefinitions,
} from "./index.js";
import { snapshotId } from "./model.js";
import { SnapshotStore } from "./snapshot-store.js";

const roots: string[] = [];
async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-web-tools-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const generalHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Essay Index</title></head>
<body><main>
  <h1>Winter Notes</h1>
  <p>First stanza line<br>Second stanza line</p>
  <h2>Chapters</h2>
  <ul>
    <li><a href="#top">Jump Top</a></li>
    <li><a href="/chapters/1">Chapter 1: Snow</a></li>
    <li><a href="https://archive.example/interview">Author Interview</a></li>
  </ul>
  <table><tr><th>Year</th><th>Event</th></tr><tr><td>2012</td><td>Strasbourg</td></tr></table>
</main><script>ignored()</script></body></html>`;

const bakaTsukiScriptHtml = `<div class="mw-parser-output">
  <div id="toc" class="toc"><h2>Contents</h2></div>
  <p>Return to the main page <a href="/project/index.php?title=White_Album_2">here</a>.</p>
  <h2><span class="mw-headline">Translation</span></h2>
  <ul><li>TranslatorA</li></ul>
  <h2><span class="mw-headline">Editing</span></h2>
  <ul><li>EditorB</li></ul>
  <h2><span class="mw-headline">Translation Notes</span></h2>
  <p>This file covers spoken-only radio lines before the opening scene.</p>
  <h2><span class="mw-headline">Text</span><span class="mw-editsection">[edit]</span></h2>
  <table>
    <tr><th></th><th colspan="2">Speaker</th><th>Text</th><th>Comment</th></tr>
    <tr><th>Line #</th><th>JP</th><th>EN</th><th></th></tr>
    ${Array.from(
      { length: 797 },
      (_, n) =>
        n === 112
          ? `<tr><td>113</td><td></td><td>そうやって<ruby><rb>共犯者</rb><rt>かずさ</rt></ruby>は、<br>必死で弁護する。</td><td>Like that,<br>Kazusa defends me.</td><td></td></tr>`
          : `<tr><td>${n + 1}</td><td>原文${n + 1} &amp; 日本語</td><td>Translation ${n + 1}</td><td></td></tr>`,
    ).join("")}
  </table>
  <h2><span class="mw-headline" id="Script_Chart">Script Chart</span></h2>
  <table><tr><td><a href="/project/index.php?title=White_Album_2/Script/1001">1001</a></td><td>Navigation</td></tr><tr><td><a href="/project/index.php?title=White_Album_2/Script/7000">7000</a></td><td>Navigation</td></tr></table>
</div>`;

const bakaTsukiNovelHtml = `<div class="mw-parser-output">
  <h2><span class="mw-headline">Part 1</span></h2>
  <p>冬馬かずさは、空が嫌いだった。</p>
  <p>澄み切った春の青空だった。</p>
  <h2><span class="mw-headline">Part 2</span></h2>
  <p>彼女は目を閉じた。</p>
</div>`;

describe("write-through read_web and baka_tsuki single-track contract", () => {
  it("exposes clean schemas without start_character and includes natural-language usage landmarks", () => {
    expect(webToolDefinitions.map((tool) => tool.name)).toEqual([
      "read_web",
      "baka_tsuki",
    ]);
    for (const tool of webToolDefinitions) {
      expect(Array.isArray(tool.parameters.required)).toBe(true);
      expect((tool.parameters.required as string[]).length).toBeGreaterThan(0);
      expect(tool.parameters.additionalProperties).toBe(false);
      expect(
        tool.parameters.properties as Record<string, unknown>,
      ).not.toHaveProperty("start_character");
    }
    expect(webToolDefinitions[1]!.description).toContain("White Album 2");
    expect(
      resolveWebToolDefinitions({ generalWeb: true, bakaTsuki: false }).map(
        (t) => t.name,
      ),
    ).toEqual(["read_web"]);
    expect(
      resolveWebToolDefinitions({ generalWeb: false, bakaTsuki: true }).map(
        (t) => t.name,
      ),
    ).toEqual(["baka_tsuki"]);
    expect(
      resolveWebToolDefinitions({ generalWeb: false, bakaTsuki: false }),
    ).toEqual([]);
  });

  it("reads general webpages cleanly, preserves headings on partial line-1 reads, and signals has_more + continuation", async () => {
    const root = await directory();
    const download = vi.fn(async (url: URL) => ({
      url: url.href,
      contentType: "text/html; charset=utf-8",
      body: Buffer.from(generalHtml),
    }));
    const tools = createWebTools({ directory: root }, { download });

    const first = await tools.execute(
      "read_web",
      { urls: ["https://example.com/essay#section"] },
      "read-1",
    );
    expect(first).toEqual({
      ok: true,
      has_more: false,
      document: {
        url: "https://example.com/essay",
        title: "Essay Index",
        line_count: 9,
        headings: [
          { level: 1, line: 1, text: "Winter Notes" },
          { level: 2, line: 4, text: "Chapters" },
        ],
      },
      lines: [
        { line: 1, text: "# Winter Notes" },
        { line: 2, text: "First stanza line" },
        { line: 3, text: "Second stanza line" },
        { line: 4, text: "## Chapters" },
        { line: 5, text: "- Jump Top" },
        { line: 6, text: "- Chapter 1: Snow" },
        { line: 7, text: "- Author Interview" },
        { line: 8, text: "Year | Event" },
        { line: 9, text: "2012 | Strasbourg" },
      ],
    });
    expect(first.document).not.toHaveProperty("document_id");
    expect(first.document).not.toHaveProperty("numbered_row_count");

    // Partial read starting at line 1 still includes heading outline AND sets has_more: true + continuation!
    const partialFromTop = await tools.execute(
      "read_web",
      { urls: ["https://example.com/essay"], start_line: 1, end_line: 3 },
      "read-partial",
    );
    expect(partialFromTop).toEqual({
      ok: true,
      has_more: true,
      next_line: 4,
      continuation:
        "Returned lines 1–3 of 9. Call with start_line: 4 to read further.",
      document: {
        url: "https://example.com/essay",
        title: "Essay Index",
        line_count: 9,
        headings: [
          { level: 1, line: 1, text: "Winter Notes" },
          { level: 2, line: 4, text: "Chapters" },
        ],
      },
      lines: [
        { line: 1, text: "# Winter Notes" },
        { line: 2, text: "First stanza line" },
        { line: 3, text: "Second stanza line" },
      ],
    });

    // Subsequent range/links/headings reads reuse local disk snapshot (0 downloads) unless refresh=true.
    const links = await tools.execute(
      "read_web",
      { urls: ["https://example.com/essay"], view: "links" },
      "links-1",
    );
    expect(download).toHaveBeenCalledTimes(1);
    expect(links).toEqual({
      ok: true,
      has_more: false,
      document: {
        url: "https://example.com/essay",
        title: "Essay Index",
        line_count: 9,
        link_count: 2,
      },
      links: [
        {
          index: 1,
          text: "Chapter 1: Snow",
          url: "https://example.com/chapters/1",
          line: 6,
        },
        {
          index: 2,
          text: "Author Interview",
          url: "https://archive.example/interview",
          line: 7,
        },
      ],
    });

    const filteredLinks = await tools.execute(
      "read_web",
      {
        urls: ["https://example.com/essay"],
        view: "links",
        queries: ["interview"],
      },
      "links-filter",
    );
    expect(filteredLinks).toEqual({
      ok: true,
      scanned_count: 1,
      has_more: false,
      results: [
        {
          target: "https://example.com/essay",
          links: [
            {
              index: 2,
              text: "Author Interview",
              url: "https://archive.example/interview",
              line: 7,
            },
          ],
        },
      ],
    });

    const headings = await tools.execute(
      "read_web",
      { urls: ["https://example.com/essay"], view: "headings" },
      "headings-1",
    );
    expect(headings).toEqual({
      ok: true,
      has_more: false,
      document: {
        url: "https://example.com/essay",
        title: "Essay Index",
        line_count: 9,
        heading_count: 2,
      },
      headings: [
        { index: 1, level: 1, line: 1, text: "Winter Notes" },
        { index: 2, level: 2, line: 4, text: "Chapters" },
      ],
    });
    expect(download).toHaveBeenCalledTimes(1);

    await tools.execute(
      "read_web",
      { urls: ["https://example.com/essay"], refresh: true },
      "refresh-1",
    );
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("unifies Baka-Tsuki script line numbers 1:1 with script rows, surfaces translation notes on line 1, and leaves prose novels intact", async () => {
    const root = await directory();
    const download = vi.fn(async (url: URL) => {
      expect(url.hostname).toBe("www.baka-tsuki.org");
      expect(url.pathname).toBe("/project/api.php");
      const action = url.searchParams.get("action");
      if (action === "opensearch") {
        return {
          url: url.href,
          contentType: "application/json; charset=utf-8",
          body: Buffer.from(
            JSON.stringify([
              "White Album 2",
              ["White Album 2", "White Album 2/ScriptChart"],
              ["", ""],
              [
                "https://www.baka-tsuki.org/project/index.php?title=White_Album_2",
                "https://www.baka-tsuki.org/project/index.php?title=White_Album_2/ScriptChart",
              ],
            ]),
          ),
        };
      }
      if (action === "query" && url.searchParams.get("list") === "search") {
        expect(url.searchParams.get("srwhat")).toBe("title");
        return {
          url: url.href,
          contentType: "application/json; charset=utf-8",
          body: Buffer.from(
            JSON.stringify({
              query: {
                search: [
                  {
                    title: "White Album 2",
                    snippet:
                      'Click <span class="searchmatch">White</span> Album 2 guidelines.',
                  },
                ],
              },
            }),
          ),
        };
      }
      if (action === "query" && url.searchParams.get("list") === "allpages") {
        return {
          url: url.href,
          contentType: "application/json; charset=utf-8",
          body: Buffer.from(
            JSON.stringify({
              query: {
                allpages: [
                  { title: "White Album 2" },
                  { title: "White Album 2/ScriptChart" },
                  { title: "White Album 2/Script/3908" },
                ],
              },
            }),
          ),
        };
      }
      if (action === "parse") {
        const page = url.searchParams.get("page");
        if (page === "White Album 2") {
          return {
            url: url.href,
            contentType: "application/json; charset=utf-8",
            body: Buffer.from(
              JSON.stringify({
                parse: {
                  title: "White Album 2",
                  revid: 581526,
                  sections: [
                    { level: "2", number: "1", line: "Synopsis", anchor: "Synopsis" },
                  ],
                  links: [
                    { ns: 0, title: "White Album 2/ScriptChart", exists: true },
                    { ns: 0, title: "White Album 2/Script/3908", exists: true },
                    { ns: 0, title: "Missing Draft", exists: false },
                  ],
                },
              }),
            ),
          };
        }
        if (page === "White Album 2/Script/3908") {
          return {
            url: url.href,
            contentType: "application/json; charset=utf-8",
            body: Buffer.from(
              JSON.stringify({
                parse: {
                  title: "White Album 2/Script/3908",
                  revid: 574260,
                  text: bakaTsukiScriptHtml,
                  sections: [{ level: "2", number: "1", line: "Text", anchor: "Text" }],
                  links: [
                    { ns: 0, title: "White Album 2", exists: true },
                    { ns: 0, title: "White Album 2/Script/1001", exists: true },
                    { ns: 0, title: "White Album 2/Script/7000", exists: true },
                  ],
                },
              }),
            ),
          };
        }
        if (page === "White Album 2:雪が解け、そして雪が降るまで") {
          return {
            url: url.href,
            contentType: "application/json; charset=utf-8",
            body: Buffer.from(
              JSON.stringify({
                parse: {
                  title: "White Album 2:雪が解け、そして雪が降るまで",
                  revid: 600001,
                  text: bakaTsukiNovelHtml,
                  sections: [],
                  links: [],
                },
              }),
            ),
          };
        }
        return {
          url: url.href,
          contentType: "application/json; charset=utf-8",
          body: Buffer.from(
            JSON.stringify({
              error: { code: "missingtitle", info: "Doesn't exist" },
            }),
          ),
        };
      }
      throw new Error(`unexpected ${url.href}`);
    });

    const tools = createWebTools({ directory: root }, { download });

    const searched = await tools.execute(
      "baka_tsuki",
      { action: "search", query: "White Album 2" },
      "bt-search",
    );
    expect(searched).toEqual({
      ok: true,
      results: [
        {
          page: "White Album 2",
          url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2",
          snippet: "Click White Album 2 guidelines.",
        },
        {
          page: "White Album 2/ScriptChart",
          url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2%2FScriptChart",
        },
      ],
    });

    const indexed = await tools.execute(
      "baka_tsuki",
      {
        action: "index",
        page: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2",
      },
      "bt-index",
    );
    expect(indexed).toEqual({
      ok: true,
      page: "White Album 2",
      url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2",
      sections: [{ level: 2, number: "1", title: "Synopsis", anchor: "Synopsis" }],
      linked_pages: ["White Album 2/ScriptChart", "White Album 2/Script/3908"],
      subpages: ["White Album 2/ScriptChart", "White Album 2/Script/3908"],
      has_more: false,
    });

    // Multi-page search returns exact unified script line 797 (not offset 801) with zero row/document_id clutter!
    const found = await tools.execute(
      "baka_tsuki",
      {
        action: "read",
        pages: ["White_Album_2/Script/3908", "White_Album_2/Script/9999"],
        queries: ["原文797"],
        context_lines: 1,
      },
      "bt-read-search",
    );
    expect(found).toEqual({
      ok: true,
      scanned_count: 1,
      has_more: false,
      errors: [
        {
          target: "White Album 2/Script/9999",
          error: {
            code: "page_not_found",
            message: "Requested Baka-Tsuki page does not exist",
          },
        },
      ],
      results: [
        {
          target: "White Album 2/Script/3908",
          line_count: 797,
          matches: [
            {
              match_lines: [797],
              lines: [
                {
                  line: 796,
                  text: "原文796 & 日本語 | Translation 796",
                },
                {
                  line: 797,
                  text: "原文797 & 日本語 | Translation 797",
                },
              ],
            },
          ],
        },
      ],
    });

    // Follow-up range read from line 1 hits disk cache across restart, returns script line 1..2 directly,
    // includes Translation Notes on document.notes, and reports has_more: true + continuation!
    const callsBeforeRestart = download.mock.calls.length;
    const restarted = createWebTools({ directory: root }, { download });
    const slice = await restarted.execute(
      "baka_tsuki",
      {
        action: "read",
        pages: ["White Album 2/Script/3908"],
        start_line: 1,
        end_line: 2,
      },
      "bt-slice",
    );
    expect(download).toHaveBeenCalledTimes(callsBeforeRestart);
    expect(slice).toEqual({
      ok: true,
      has_more: true,
      next_line: 3,
      continuation:
        "Returned lines 1–2 of 797. Call with start_line: 3 to read further.",
      document: {
        page: "White Album 2/Script/3908",
        url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2%2FScript%2F3908",
        line_count: 797,
        notes: [
          "This file covers spoken-only radio lines before the opening scene.",
        ],
      },
      lines: [
        { line: 1, text: "原文1 & 日本語 | Translation 1" },
        { line: 2, text: "原文2 & 日本語 | Translation 2" },
      ],
    });

    // Line 113 is directly at start_line: 113 (no +4/+8 offset!), and omits notes when start_line > 1!
    const rubyAndBr = await restarted.execute(
      "baka_tsuki",
      {
        action: "read",
        pages: ["White Album 2/Script/3908"],
        start_line: 113,
        end_line: 113,
      },
      "bt-ruby-br",
    );
    expect(rubyAndBr).toEqual({
      ok: true,
      has_more: true,
      next_line: 114,
      continuation:
        "Returned lines 113–113 of 797. Call with start_line: 114 to read further.",
      document: {
        page: "White Album 2/Script/3908",
        url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2%2FScript%2F3908",
        line_count: 797,
      },
      lines: [
        {
          line: 113,
          text: "そうやって共犯者(かずさ)は、 必死で弁護する。 | Like that, Kazusa defends me.",
        },
      ],
    });

    // Prose side-novel page keeps headings and paragraphs intact!
    const novel = await restarted.execute(
      "baka_tsuki",
      {
        action: "read",
        pages: ["White Album 2:雪が解け、そして雪が降るまで"],
      },
      "bt-novel",
    );
    expect(novel).toEqual({
      ok: true,
      has_more: false,
      document: {
        page: "White Album 2:雪が解け、そして雪が降るまで",
        url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2%3A%E9%9B%AA%E3%81%8C%E8%A7%A3%E3%81%91%E3%80%81%E3%81%9D%E3%81%97%E3%81%A6%E9%9B%AA%E3%81%8C%E9%99%8D%E3%82%8B%E3%81%BE%E3%81%A7",
        line_count: 5,
        headings: [
          { level: 2, line: 1, text: "Part 1" },
          { level: 2, line: 4, text: "Part 2" },
        ],
      },
      lines: [
        { line: 1, text: "## Part 1" },
        { line: 2, text: "冬馬かずさは、空が嫌いだった。" },
        { line: 3, text: "澄み切った春の青空だった。" },
        { line: 4, text: "## Part 2" },
        { line: 5, text: "彼女は目を閉じた。" },
      ],
    });
  });

  it("caps matches per document in multi-target search and sets has_more: true with continuation guidance", async () => {
    const root = await directory();
    const chatty = Array.from(
      { length: 20 },
      (_, i) => `三年の歳月 ${i + 1}\nfiller A\nfiller B\nfiller C`,
    ).join("\n");
    const pages: Record<string, string> = {
      "https://example.com/2001": chatty,
      "https://example.com/2012":
        "intro\nIo speaks\n鶏が先か卵が先か\nHaruki replies\nchicken or the egg\nafterword",
    };
    const tools = createWebTools(
      { directory: root },
      {
        download: async (url) => ({
          url: url.href,
          contentType: "text/plain; charset=utf-8",
          body: Buffer.from(pages[url.href]!),
        }),
      },
    );

    const found = await tools.execute(
      "read_web",
      {
        urls: ["https://example.com/2001", "https://example.com/2012"],
        queries: ["三年", "鶏が先か", "chicken"],
        context_lines: 1,
      },
      "multi-cap",
    );
    expect(found.ok).toBe(true);
    expect(found.has_more).toBe(true);
    expect(String(found.continuation)).toContain("https://example.com/2001");
    expect(found.scanned_count).toBe(2);
    const results = found.results as JsonObject[];
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      target: "https://example.com/2001",
      more_in_document: true,
    });
    expect((results[0]!.matches as unknown[]).length).toBe(8);
    expect(results[1]).toMatchObject({
      target: "https://example.com/2012",
      matches: [
        {
          match_lines: [3, 5],
          lines: [
            { line: 2, text: "Io speaks" },
            { line: 3, text: "鶏が先か卵が先か" },
            { line: 4, text: "Haruki replies" },
            { line: 5, text: "chicken or the egg" },
            { line: 6, text: "afterword" },
          ],
        },
      ],
    });
  });

  it("paginates at whole-line boundaries on single-call readout budget and upgrades legacy v2 Baka-Tsuki snapshots offline", async () => {
    const root = await directory();
    const manyLines = Array.from(
      { length: 400 },
      (_, idx) => `Line ${idx + 1}: ${"雪".repeat(100)}`,
    ).join("\n");
    const tools = createWebTools(
      { directory: root },
      {
        download: async (url) => ({
          url: url.href,
          contentType: "text/plain; charset=utf-8",
          body: Buffer.from(manyLines),
        }),
      },
    );

    const page1 = await tools.execute(
      "read_web",
      { urls: ["https://example.com/snow"] },
      "budget-1",
    );
    expect(page1.has_more).toBe(true);
    const lines1 = page1.lines as Array<{ line: number; text: string; truncated?: boolean }>;
    expect(lines1.every((l) => l.truncated === undefined)).toBe(true);
    const nextLine = page1.next_line as number;
    expect(nextLine).toBe(lines1.at(-1)!.line + 1);
    expect(String(page1.continuation)).toContain(`start_line: ${nextLine}`);

    const page2 = await tools.execute(
      "read_web",
      { urls: ["https://example.com/snow"], start_line: nextLine },
      "budget-2",
    );
    expect(page2.has_more).toBe(false);
    expect(page2).not.toHaveProperty("continuation");
    expect((page2.lines as Array<{ line: number }>).at(-1)?.line).toBe(400);

    // Offline auto-upgrade of a v2 Baka-Tsuki snapshot from raw_base64 (0 network calls)!
    const pageTitle = "White Album 2/Script/3907";
    const btId = snapshotId(`bt:${pageTitle}`);
    await writeFile(
      path.join(root, `${btId}.json`),
      JSON.stringify({
        version: 2,
        source: "baka_tsuki",
        document_id: btId,
        source_url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2%2FScript%2F3907",
        final_url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2%2FScript%2F3907",
        fetched_at: "2026-11-23T00:00:00.000Z",
        content_type: "text/html; charset=utf-8",
        source_bytes: Buffer.byteLength(bakaTsukiScriptHtml),
        sha256: "a".repeat(64),
        title: pageTitle,
        headings: [{ level: 2, line: 1, text: "Text" }],
        links: [
          {
            text: "here",
            url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2",
            page: "White Album 2",
            line: 1,
          },
        ],
        source_meta: {
          page: pageTitle,
          revid: 574000,
          numbered_row_count: 797,
          first_row: "1",
          last_row: "797",
        },
        raw_base64: Buffer.from(bakaTsukiScriptHtml).toString("base64"),
        lines: [{ text: "Return to the main page here." }],
      }),
    );

    const failOnDownload = vi.fn(async () => {
      throw new Error("must not hit network");
    });
    const offlineTools = createWebTools(
      { directory: root },
      { download: failOnDownload },
    );
    const upgraded = await offlineTools.execute(
      "baka_tsuki",
      { action: "read", pages: [pageTitle], start_line: 797, end_line: 797 },
      "offline-upgrade",
    );
    expect(failOnDownload).not.toHaveBeenCalled();
    expect(upgraded).toEqual({
      ok: true,
      has_more: false,
      document: {
        page: pageTitle,
        url: "https://www.baka-tsuki.org/project/index.php?title=White_Album_2%2FScript%2F3907",
        line_count: 797,
      },
      lines: [{ line: 797, text: "原文797 & 日本語 | Translation 797" }],
    });
    const persistedUpgraded = JSON.parse(
      await readFile(path.join(root, `${btId}.json`), "utf8"),
    );
    expect(persistedUpgraded.version).toBe(3);
    expect(persistedUpgraded.document_id).toBe(btId);

    // Legacy v1 web snapshot remains readable by SnapshotStore without row clutter.
    const legacyId = "c".repeat(64);
    await writeFile(
      path.join(root, `${legacyId}.json`),
      JSON.stringify({
        version: 1,
        document_id: legacyId,
        source_url: "https://example.com/old",
        final_url: "https://example.com/old",
        fetched_at: "2026-10-29T00:00:00.000Z",
        content_type: "text/html",
        source_bytes: 12,
        sha256: "d".repeat(64),
        title: "Legacy",
        raw_base64: Buffer.from("legacy").toString("base64"),
        lines: [{ text: "legacy line", row: "487", table: 1 }],
      }),
    );
    const store = new SnapshotStore(root);
    const legacyLoaded = await store.tryLoad(legacyId);
    expect(legacyLoaded?.lines).toEqual([{ text: "legacy line" }]);
  });

  it("fetches from a local HTTP fixture through an injected transport without any model calls", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(generalHtml);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      const tools = createWebTools(
        { directory: await directory() },
        {
          download: async (url, signal) => {
            const response = await fetch(`http://127.0.0.1:${address.port}/`, {
              signal,
            });
            return {
              url: url.href,
              contentType: response.headers.get("content-type")!,
              body: Buffer.from(await response.arrayBuffer()),
            };
          },
        },
      );
      const result = await tools.execute(
        "read_web",
        { urls: ["https://fixture.example/essay"] },
        "http-fixture",
      );
      expect(result).toMatchObject({
        ok: true,
        document: { title: "Essay Index", line_count: 9 },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces source toggles, single-target range symmetry, and clean failure reporting", async () => {
    const root = await directory();
    const tools = createWebTools(
      { directory: root },
      {
        download: async () => {
          throw new Error("secret response must not escape");
        },
      },
    );
    const invalidCalls: Array<[string, JsonObject]> = [
      ["read_web", { urls: [] }],
      ["read_web", { urls: ["file:///etc/passwd"] }],
      ["read_web", { urls: ["https://user:password@example.com/"] }],
      ["read_web", { urls: ["https://a.example/", "https://b.example/"] }],
      ["read_web", { urls: ["https://a.example/"], queries: [""] }],
      ["read_web", { urls: ["https://a.example/"], start_character: 1 }],
      [
        "read_web",
        {
          urls: ["https://a.example/", "https://b.example/"],
          queries: ["x"],
          start_line: 10,
        },
      ],
      [
        "read_web",
        {
          urls: ["https://a.example/", "https://b.example/"],
          queries: ["x"],
          end_line: 50,
        },
      ],
      ["read_web", { urls: ["https://a.example/"], context_lines: 2 }],
      ["read_web", { urls: ["https://a.example/", "https://b.example/"], view: "headings" }],
      ["baka_tsuki", { action: "search" }],
      ["baka_tsuki", { action: "search", query: "WA2", queries: ["x"] }],
      ["baka_tsuki", { action: "index", page: "https://evil.example/wiki" }],
      ["baka_tsuki", { action: "read", pages: ["https://evil.example/ch1"] }],
      ["baka_tsuki", { action: "read", pages: ["WA2/1", "WA2/2"] }],
      [
        "baka_tsuki",
        {
          action: "read",
          pages: ["WA2/1", "WA2/2"],
          queries: ["x"],
          end_line: 100,
        },
      ],
      ["unknown", {}],
    ];
    for (const [name, arguments_] of invalidCalls) {
      expect(await tools.execute(name, arguments_, "bad")).toMatchObject({
        ok: false,
      });
    }

    const generalOnly = createWebTools({
      directory: root,
      generalWeb: true,
      bakaTsuki: false,
    });
    expect(
      await generalOnly.execute(
        "baka_tsuki",
        { action: "search", query: "WA2" },
        "disabled",
      ),
    ).toMatchObject({ ok: false, error: { code: "unknown_tool" } });

    expect(
      await tools.execute(
        "read_web",
        { urls: ["https://example.com/"] },
        "network",
      ),
    ).toMatchObject({
      ok: false,
      error: {
        code: "fetch_failed",
        message: "Could not read the requested document",
      },
    });
  });

  it("refuses private destinations before issuing a request and propagates cancellation", async () => {
    for (const address of [
      "127.0.0.1",
      "10.0.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "::ffff:127.0.0.1",
      "fc00::1",
    ]) {
      expect(publicAddress(address)).toBe(false);
    }
    expect(publicAddress("8.8.8.8")).toBe(true);
    await expect(
      downloadPage(new URL("http://127.0.0.1/"), new AbortController().signal),
    ).rejects.toMatchObject({ code: "private_address" });
    const abort = new AbortController();
    abort.abort(new Error("stopped"));
    await expect(
      createWebTools({ directory: await directory() }).execute(
        "read_web",
        { urls: ["https://example.com"] },
        "aborted",
        abort.signal,
      ),
    ).rejects.toThrow("stopped");
  });
});
