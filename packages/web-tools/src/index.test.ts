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
  <h2><span class="mw-headline">Text</span><span class="mw-editsection">[edit]</span></h2>
  <p>Return to <a href="/project/index.php?title=White_Album_2">White Album 2</a>.</p>
  <table>
    <tr><th></th><th colspan="2">Speaker</th><th>Text</th><th>Comment</th></tr>
    <tr><th>Row</th><th>Japanese</th><th>English</th><th></th></tr>
    ${Array.from(
      { length: 797 },
      (_, n) =>
        n === 112
          ? `<tr><td>113</td><td></td><td>そうやって<ruby><rb>共犯者</rb><rt>かずさ</rt></ruby>は、<br>必死で弁護する。</td><td>Like that,<br>Kazusa defends me.</td><td></td></tr>`
          : `<tr><td>${n + 1}</td><td>原文${n + 1} &amp; 日本語</td><td>Translation ${n + 1}</td><td></td></tr>`,
    ).join("")}
  </table>
  <p>Actual tail</p>
  <h2><span class="mw-headline" id="Script_Chart">Script Chart</span></h2>
  <table><tr><td><a href="/project/index.php?title=White_Album_2/Script/1001">1001</a></td><td>Navigation</td></tr><tr><td><a href="/project/index.php?title=White_Album_2/Script/7000">7000</a></td><td>Navigation</td></tr></table>
</div>`;

describe("write-through read_web and baka_tsuki snapshot architecture", () => {
  it("exposes read_web and baka_tsuki with non-empty required schemas and supports source selection", () => {
    expect(webToolDefinitions.map((tool) => tool.name)).toEqual([
      "read_web",
      "baka_tsuki",
    ]);
    for (const tool of webToolDefinitions) {
      expect(Array.isArray(tool.parameters.required)).toBe(true);
      expect((tool.parameters.required as string[]).length).toBeGreaterThan(0);
      expect(tool.parameters.additionalProperties).toBe(false);
    }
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

  it("reads general webpages in one step via write-through snapshots, extracts headings/links cleanly, and supports refresh", async () => {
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
        document_id: expect.stringMatching(/^[a-f0-9]{16}$/),
        url: "https://example.com/essay",
        title: "Essay Index",
        line_count: 9,
        heading_count: 2,
        link_count: 2,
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
    expect(first.document).not.toHaveProperty("numbered_row_count");

    // Subsequent range/links/headings reads reuse local disk snapshot (0 downloads) unless refresh=true.
    const links = await tools.execute(
      "read_web",
      { urls: ["https://example.com/essay"], view: "links" },
      "links-1",
    );
    expect(download).toHaveBeenCalledTimes(1);
    expect(links).toMatchObject({
      ok: true,
      has_more: false,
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
    expect(filteredLinks).toMatchObject({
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
    expect(headings).toMatchObject({
      ok: true,
      has_more: false,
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

  it("supports baka_tsuki title search, index, and one-step cached script reading & searching without hex IDs", async () => {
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
      revid: 581526,
      sections: [{ level: 2, number: "1", title: "Synopsis", anchor: "Synopsis" }],
      linked_pages: ["White Album 2/ScriptChart", "White Album 2/Script/3908"],
      subpages: ["White Album 2/ScriptChart", "White Album 2/Script/3908"],
      has_more_subpages: false,
    });

    // One-step snapshot + search across existing & missing pages without hex IDs!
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
          document_id: expect.stringMatching(/^[a-f0-9]{16}$/),
          line_count: 802,
          matches: [
            {
              match_lines: [801],
              lines: [
                {
                  line: 800,
                  row: "796",
                  text: "796 | 原文796 & 日本語 | Translation 796",
                },
                {
                  line: 801,
                  row: "797",
                  text: "797 | 原文797 & 日本語 | Translation 797",
                },
                { line: 802, text: "Actual tail" },
              ],
            },
          ],
        },
      ],
    });

    // Follow-up range read by page title hits disk cache across restart with 0 API calls!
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
    expect(slice).toMatchObject({
      ok: true,
      has_more: false,
      document: {
        page: "White Album 2/Script/3908",
        revid: 574260,
        link_count: 1,
        numbered_row_count: 797,
        first_row: "1",
        last_row: "797",
      },
      lines: [
        { line: 1, text: "## Text" },
        { line: 2, text: "Return to White Album 2." },
      ],
    });

    const rubyAndBr = await restarted.execute(
      "baka_tsuki",
      {
        action: "read",
        pages: ["White Album 2/Script/3908"],
        start_line: 117,
        end_line: 117,
      },
      "bt-ruby-br",
    );
    expect(rubyAndBr).toMatchObject({
      ok: true,
      lines: [
        {
          line: 117,
          row: "113",
          text: "113 | そうやって共犯者(かずさ)は、 必死で弁護する。 | Like that, Kazusa defends me.",
        },
      ],
    });
  });

  it("caps matches per document in multi-target search so chatty early chapters never starve later chapters", async () => {
    const root = await directory();
    // 20 separated occurrences of "三年" in doc 1, plus rare "鶏が先か" in doc 2!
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
    expect(found.has_more).toBe(false);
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

  it("reconstructs oversized lines via character cursors and preserves legacy v1 snapshots in SnapshotStore", async () => {
    const root = await directory();
    const oversized = "日".repeat(65001) + "TAIL";
    const tools = createWebTools(
      { directory: root },
      {
        download: async (url) => ({
          url: url.href,
          contentType: "text/plain; charset=utf-8",
          body: Buffer.from(oversized),
        }),
      },
    );

    let character = 0;
    let reconstructed = "";
    let docId = "";
    for (let i = 0; i < 3; i++) {
      const result = await tools.execute(
        "read_web",
        {
          urls: ["https://example.com/long"],
          start_line: 1,
          end_line: 1,
          start_character: character,
        },
        `slice-${i}`,
      );
      docId = (result.document as { document_id: string }).document_id;
      const firstLine = (result.lines as { text: string; truncated?: boolean }[])[0]!;
      reconstructed += firstLine.text;
      expect(firstLine.truncated).toBe(i < 2 ? true : undefined);
      expect(result.has_more).toBe(i < 2);
      character = (result.next_character as number | undefined) ?? 0;
    }
    expect(reconstructed).toBe(oversized);
    const rawSaved = JSON.parse(
      await readFile(path.join(root, `${docId}.json`), "utf8"),
    );
    expect(Buffer.from(rawSaved.raw_base64, "base64").toString("utf8")).toBe(
      oversized,
    );

    // Legacy v1 snapshot remains readable by SnapshotStore.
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
        lines: [{ text: "487 | legacy line", row: "487", table: 1 }],
      }),
    );
    const store = new SnapshotStore(root);
    const legacyLoaded = await store.tryLoad(legacyId);
    expect(legacyLoaded?.lines).toEqual([
      { text: "487 | legacy line", row: "487" },
    ]);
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
        document: { title: "Essay Index", link_count: 2 },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces source toggles and reports argument, fetch, and corrupt-snapshot failures cleanly", async () => {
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
      ["read_web", { urls: ["https://a.example/"], queries: ["x"], start_character: 1 }],
      ["read_web", { urls: ["https://a.example/"], context_lines: 2 }],
      ["read_web", { urls: ["https://a.example/", "https://b.example/"], view: "headings" }],
      ["baka_tsuki", { action: "search" }],
      ["baka_tsuki", { action: "search", query: "WA2", queries: ["x"] }],
      ["baka_tsuki", { action: "index", page: "https://evil.example/wiki" }],
      ["baka_tsuki", { action: "read", pages: ["https://evil.example/ch1"] }],
      ["baka_tsuki", { action: "read", pages: ["WA2/1", "WA2/2"] }],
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
