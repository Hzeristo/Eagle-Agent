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
  webToolDefinitions,
} from "./index.js";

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

const table = `<html><meta charset="utf-8"><title>Script</title><body><div class="mw-parser-output"><p>Introduction</p><table>
<tr><th>Row</th><th>Japanese</th><th>English</th></tr>
${Array.from({ length: 797 }, (_, n) => `<tr><td>${n + 1}</td><td>原文${n + 1} &amp; 日本語</td><td>Translation ${n + 1}</td></tr>`).join("")}
</table><p>Actual tail</p><table><tr><td>1000</td><td>Navigation</td></tr><tr><td>7000</td><td>Navigation</td></tr></table></div><script>not source text</script></body></html>`;

describe("local webpage snapshots", () => {
  it("exposes unified fetch_page and read_document tool schemas", () => {
    expect(webToolDefinitions.map((tool) => tool.name)).toEqual([
      "fetch_page",
      "read_document",
    ]);
    expect(webToolDefinitions[1].parameters.required).toEqual(["document_ids"]);
  });

  it("extracts all static table rows, searches with context, and reads >120 lines without metadata bloat", async () => {
    const root = await directory();
    const download = vi.fn(async () => ({
      url: "https://example.com/script",
      contentType: "text/html",
      body: Buffer.from(table),
    }));
    const tools = createWebTools({ directory: root }, { download });
    const fetched = await tools.execute(
      "fetch_page",
      { url: "https://example.com/script" },
      "fetch-1",
    );
    expect(fetched).toMatchObject({
      ok: true,
      preview_only: true,
      next_line: 6,
      document: {
        numbered_row_count: 797,
        first_row: "1",
        last_row: "797",
        complete_http_body: true,
      },
    });
    expect((fetched.document as { tables: unknown[] }).tables).toHaveLength(2);
    const id = (fetched.document as { document_id: string }).document_id;
    const restarted = createWebTools({ directory: root }, { download });

    const search = await restarted.execute(
      "read_document",
      { document_ids: [id], query: "原文797", context_lines: 1 },
      "search",
    );
    expect(search).toEqual({
      ok: true,
      has_more: false,
      results: [
        {
          document_id: id,
          matches: [
            {
              match_lines: [799],
              lines: [
                {
                  line: 798,
                  row: "796",
                  text: "796 | 原文796 & 日本語 | Translation 796",
                },
                {
                  line: 799,
                  row: "797",
                  text: "797 | 原文797 & 日本語 | Translation 797",
                },
                { line: 800, text: "Actual tail" },
              ],
            },
          ],
        },
      ],
    });

    const wide = await restarted.execute(
      "read_document",
      { document_ids: [id], start_line: 1, end_line: 250 },
      "read-wide",
    );
    expect(wide).toMatchObject({ ok: true, has_more: false });
    expect((wide.lines as unknown[]).length).toBe(250);

    const tail = await restarted.execute(
      "read_document",
      { document_ids: [id], start_line: 799, end_line: 800 },
      "read-tail",
    );
    expect(tail).toEqual({
      ok: true,
      lines: [
        {
          line: 799,
          row: "797",
          text: "797 | 原文797 & 日本語 | Translation 797",
        },
        { line: 800, text: "Actual tail" },
      ],
      has_more: false,
    });

    await restarted.execute(
      "fetch_page",
      { url: "https://example.com/script" },
      "fetch-1",
    );
    expect(download).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(await readFile(path.join(root, `${id}.json`), "utf8"));
    expect(Buffer.from(saved.raw_base64, "base64").toString()).toBe(table);
  });

  it("does not mark short complete pages as preview_only or emit out-of-range next_line", async () => {
    const root = await directory();
    const tools = createWebTools(
      { directory: root },
      {
        download: async () => ({
          url: "https://example.com/short",
          contentType: "text/plain; charset=utf-8",
          body: Buffer.from("line 1\nline 2\nline 3"),
        }),
      },
    );
    const fetched = await tools.execute(
      "fetch_page",
      { url: "https://example.com/short" },
      "short-1",
    );
    expect(fetched).toMatchObject({
      ok: true,
      preview_only: false,
      preview: [
        { line: 1, text: "line 1" },
        { line: 2, text: "line 2" },
        { line: 3, text: "line 3" },
      ],
    });
    expect(fetched).not.toHaveProperty("next_line");
  });

  it("searches across multiple snapshots in one call, merges overlapping context, and resumes subsequent docs from line 1", async () => {
    const root = await directory();
    const pages: Record<string, string> = {
      "https://example.com/2001": "line A\nline B\nline C",
      "https://example.com/2012":
        "intro\nIo speaks\n鶏が先か卵が先か\nHaruki replies\nまた鶏が先かの話\nafterword",
      "https://example.com/2019": "鶏が先かの雪\nchristmas",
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
    const ids: string[] = [];
    for (const [index, url] of Object.keys(pages).entries()) {
      const fetched = await tools.execute("fetch_page", { url }, `f-${index}`);
      ids.push((fetched.document as { document_id: string }).document_id);
    }

    const found = await tools.execute(
      "read_document",
      { document_ids: ids, query: "鶏が先か", context_lines: 1 },
      "multi-search",
    );
    expect(found).toEqual({
      ok: true,
      results: [
        {
          document_id: ids[1],
          matches: [
            {
              match_lines: [3, 5],
              lines: [
                { line: 2, text: "Io speaks" },
                { line: 3, text: "鶏が先か卵が先か" },
                { line: 4, text: "Haruki replies" },
                { line: 5, text: "また鶏が先かの話" },
                { line: 6, text: "afterword" },
              ],
            },
          ],
        },
        {
          document_id: ids[2],
          matches: [
            {
              match_lines: [1],
              lines: [
                { line: 1, text: "鶏が先かの雪" },
                { line: 2, text: "christmas" },
              ],
            },
          ],
        },
      ],
      has_more: false,
    });

    // Resuming from line 4 of ids[1] must still match line 1 of ids[2].
    const resumed = await tools.execute(
      "read_document",
      {
        document_ids: [ids[1]!, ids[2]!],
        query: "鶏が先か",
        start_line: 4,
        context_lines: 0,
      },
      "multi-resume",
    );
    expect(resumed).toEqual({
      ok: true,
      results: [
        {
          document_id: ids[1],
          matches: [
            { match_lines: [5], lines: [{ line: 5, text: "また鶏が先かの話" }] },
          ],
        },
        {
          document_id: ids[2],
          matches: [
            { match_lines: [1], lines: [{ line: 1, text: "鶏が先かの雪" }] },
          ],
        },
      ],
      has_more: false,
    });
  });

  it("does not silently lose oversized lines; character cursors reconstruct them exactly", async () => {
    const root = await directory();
    const source = "日".repeat(50001) + "TAIL";
    const tools = createWebTools(
      { directory: root },
      {
        download: async () => ({
          url: "https://example.com/text",
          contentType: "text/plain; charset=utf-8",
          body: Buffer.from(source),
        }),
      },
    );
    const fetched = await tools.execute(
      "fetch_page",
      { url: "https://example.com/text" },
      "fetch",
    );
    expect(fetched).toMatchObject({ ok: true, preview_only: true });
    expect(fetched).not.toHaveProperty("next_line");
    const id = (fetched.document as { document_id: string }).document_id;
    let character = 0;
    let output = "";
    for (let i = 0; i < 3; i++) {
      const result = await tools.execute(
        "read_document",
        {
          document_ids: [id],
          start_line: 1,
          end_line: 1,
          start_character: character,
        },
        `read-${i}`,
      );
      const firstLine = (result.lines as { text: string; truncated?: boolean }[])[0]!;
      output += firstLine.text;
      expect(firstLine.truncated).toBe(i < 2 ? true : undefined);
      expect(result.has_more).toBe(i < 2);
      character = (result.next_character as number | undefined) ?? 0;
    }
    expect(output).toBe(source);
  });

  it("fetches from a local HTTP fixture through an injected transport without any model calls", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(table);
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
      expect(
        await tools.execute(
          "fetch_page",
          { url: "https://fixture.example/script" },
          "http-fixture",
        ),
      ).toMatchObject({ ok: true, document: { numbered_row_count: 797 } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports argument, missing-document, fetch and corrupt-snapshot failures as tool results", async () => {
    const root = await directory();
    const validId = "a".repeat(64);
    const otherId = "b".repeat(64);
    const tools = createWebTools(
      { directory: root },
      {
        download: async () => {
          throw new Error("secret response must not escape");
        },
      },
    );
    const invalidCalls: Array<[string, JsonObject]> = [
      ["fetch_page", { url: "file:///etc/passwd" }],
      ["fetch_page", { url: "https://user:password@example.com/" }],
      ["read_document", { document_ids: ["../../etc/passwd"], start_line: 1 }],
      ["read_document", { document_ids: [] }],
      ["read_document", { start_line: 1 }],
      ["read_document", { document_ids: [validId], query: "" }],
      ["read_document", { document_ids: [validId, otherId] }],
      ["read_document", { document_ids: [validId], query: "x", start_character: 1 }],
      ["read_document", { document_ids: [validId], context_lines: 2 }],
      ["unknown", {}],
    ];
    for (const [name, arguments_] of invalidCalls) {
      expect(await tools.execute(name, arguments_, "bad")).toMatchObject({
        ok: false,
      });
    }
    expect(
      await tools.execute("fetch_page", { url: "https://example.com/" }, "network"),
    ).toEqual({
      ok: false,
      error: {
        code: "fetch_failed",
        message: "Could not read the requested document",
      },
    });
    expect(
      await tools.execute(
        "read_document",
        { document_ids: [validId], start_line: 1 },
        "missing",
      ),
    ).toMatchObject({ ok: false, error: { code: "document_not_found" } });
    await writeFile(
      path.join(root, `${validId}.json`),
      JSON.stringify({ version: 1, lines: [] }),
    );
    expect(
      await tools.execute(
        "read_document",
        { document_ids: [validId], start_line: 1 },
        "corrupt",
      ),
    ).toMatchObject({ ok: false, error: { code: "snapshot_invalid" } });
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
        "fetch_page",
        { url: "https://example.com" },
        "aborted",
        abort.signal,
      ),
    ).rejects.toThrow("stopped");
  });
});
