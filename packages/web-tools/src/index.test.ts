import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebTools, downloadPage, publicAddress } from "./index.js";

const roots: string[] = [];
async function directory() { const root = await mkdtemp(path.join(tmpdir(), "chatter-web-tools-")); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const table = `<html><meta charset="utf-8"><title>Script</title><body><div class="mw-parser-output"><p>Introduction</p><table>
<tr><th>Row</th><th>Japanese</th><th>English</th></tr>
${Array.from({ length: 797 }, (_, n) => `<tr><td>${n + 1}</td><td>原文${n + 1} &amp; 日本語</td><td>Translation ${n + 1}</td></tr>`).join("")}
</table><p>Actual tail</p><table><tr><td>1000</td><td>Navigation</td></tr><tr><td>7000</td><td>Navigation</td></tr></table></div><script>not source text</script></body></html>`;

describe("local webpage snapshots", () => {
  it("extracts all static table rows, retains source labels/cells, and reads the tail after restart", async () => {
    const root = await directory();
    const download = vi.fn(async () => ({ url: "https://example.com/script", contentType: "text/html", body: Buffer.from(table) }));
    const tools = createWebTools({ directory: root }, { download });
    const fetched = await tools.execute("fetch_page", { url: "https://example.com/script" }, "fetch-1");
    expect(fetched).toMatchObject({ ok: true, preview_only: true, document: { numbered_row_count: 797, first_row: "1", last_row: "797", complete_http_body: true } });
    expect((fetched.document as { tables: unknown[] }).tables).toHaveLength(2);
    const id = (fetched.document as { document_id: string }).document_id;
    const restarted = createWebTools({ directory: root }, { download });
    const matches = await restarted.execute("find_document", { document_id: id, query: "原文797" }, "find");
    expect(matches.matches).toEqual([expect.objectContaining({ row: "797", snippet: expect.stringContaining("Translation 797") })]);
    const line = (matches.matches as { line: number }[])[0]!.line;
    expect(await restarted.execute("read_document", { document_id: id, start_line: line, end_line: line + 1 }, "read"))
      .toMatchObject({ lines: [{ row: "797", text: "797 | 原文797 & 日本語 | Translation 797" }, { text: "Actual tail" }], has_more: false });
    await restarted.execute("fetch_page", { url: "https://example.com/script" }, "fetch-1");
    expect(download).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(await readFile(path.join(root, `${id}.json`), "utf8"));
    expect(Buffer.from(saved.raw_base64, "base64").toString()).toBe(table);
  });

  it("does not silently lose oversized lines; character cursors reconstruct them exactly", async () => {
    const root = await directory();
    const source = "日".repeat(50001) + "TAIL";
    const tools = createWebTools({ directory: root }, { download: async () => ({ url: "https://example.com/text", contentType: "text/plain; charset=utf-8", body: Buffer.from(source) }) });
    const fetched = await tools.execute("fetch_page", { url: "https://example.com/text" }, "fetch");
    const id = (fetched.document as { document_id: string }).document_id;
    let character = 0; let output = "";
    for (let i = 0; i < 3; i++) {
      const result = await tools.execute("read_document", { document_id: id, start_line: 1, end_line: 1, start_character: character }, `read-${i}`);
      output += (result.lines as { text: string }[])[0]!.text;
      expect(result.has_more).toBe(i < 2);
      character = result.next_character as number;
    }
    expect(output).toBe(source);
  });

  it("fetches from a local HTTP fixture through an injected transport without any model calls", async () => {
    const server = createServer((_request, response) => { response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); response.end(table); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      const tools = createWebTools({ directory: await directory() }, { download: async (url, signal) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/`, { signal });
        return { url: url.href, contentType: response.headers.get("content-type")!, body: Buffer.from(await response.arrayBuffer()) };
      } });
      expect(await tools.execute("fetch_page", { url: "https://fixture.example/script" }, "http-fixture"))
        .toMatchObject({ ok: true, document: { numbered_row_count: 797 } });
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });

  it("reports argument, missing-document, fetch and corrupt-snapshot failures as tool results", async () => {
    const root = await directory();
    const tools = createWebTools({ directory: root }, { download: async () => { throw new Error("secret response must not escape"); } });
    for (const [name, arguments_] of [["fetch_page", { url: "file:///etc/passwd" }], ["fetch_page", { url: "https://user:password@example.com/" }],
      ["read_document", { document_id: "../../etc/passwd", start_line: 1 }], ["unknown", {}], ["find_document", { document_id: "a".repeat(64), query: "" }]] as const)
      expect(await tools.execute(name, arguments_, "bad")).toMatchObject({ ok: false });
    expect(await tools.execute("fetch_page", { url: "https://example.com/" }, "network"))
      .toEqual({ ok: false, error: { code: "fetch_failed", message: "Could not read the requested document" } });
    expect(await tools.execute("read_document", { document_id: "a".repeat(64), start_line: 1 }, "missing"))
      .toMatchObject({ ok: false, error: { code: "document_not_found" } });
    await writeFile(path.join(root, `${"a".repeat(64)}.json`), JSON.stringify({ version: 1, lines: [] }));
    expect(await tools.execute("read_document", { document_id: "a".repeat(64), start_line: 1 }, "corrupt"))
      .toMatchObject({ ok: false, error: { code: "snapshot_invalid" } });
  });

  it("refuses private destinations before issuing a request and propagates cancellation", async () => {
    for (const address of ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fc00::1"])
      expect(publicAddress(address)).toBe(false);
    expect(publicAddress("8.8.8.8")).toBe(true);
    await expect(downloadPage(new URL("http://127.0.0.1/"), new AbortController().signal)).rejects.toMatchObject({ code: "private_address" });
    const abort = new AbortController(); abort.abort(new Error("stopped"));
    await expect(createWebTools({ directory: await directory() }).execute("fetch_page", { url: "https://example.com" }, "aborted", abort.signal)).rejects.toThrow("stopped");
  });
});
