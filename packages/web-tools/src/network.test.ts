import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockPool } from "undici";
import { downloadPage } from "./network.js";

const state = vi.hoisted(() => ({
  configure: undefined as undefined | ((pool: MockPool) => void),
}));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]),
}));
vi.mock("undici", async (original) => {
  const real = await original<typeof import("undici")>();
  return {
    ...real,
    EnvHttpProxyAgent: class {
      constructor() {
        const agent = new real.MockAgent();
        agent.disableNetConnect();
        Object.defineProperty(agent, "destroy", { value: () => agent.close() });
        state.configure!(agent.get("https://example.com"));
        return agent;
      }
    },
  };
});
beforeEach(() => {
  state.configure = undefined;
});
const signal = () => AbortSignal.timeout(1000);

describe("bounded public-web transport", () => {
  it("reads a complete response and follows a checked public redirect", async () => {
    state.configure = (pool) => {
      pool
        .intercept({ path: "/start" })
        .reply(302, "", { headers: { location: "/document" } });
      pool.intercept({ path: "/document" }).reply(200, "the full tail", {
        headers: { "content-type": "text/plain" },
      });
    };
    const result = await downloadPage(
      new URL("https://example.com/start"),
      signal(),
    );
    expect(result.url).toBe("https://example.com/document");
    expect(result.body.toString()).toBe("the full tail");
  });

  it("decompresses gzip responses and enforces the 8 MiB cap after decompression", async () => {
    const smallCompressed = gzipSync(Buffer.from("compressed novel chapter"));
    const bombCompressed = gzipSync(Buffer.alloc(9 * 1024 * 1024, 0x61));
    state.configure = (pool) => {
      pool.intercept({ path: "/gzip" }).reply(200, smallCompressed, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-encoding": "gzip",
        },
      });
      pool.intercept({ path: "/bomb" }).reply(200, bombCompressed, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip",
        },
      });
    };
    const ok = await downloadPage(
      new URL("https://example.com/gzip"),
      signal(),
    );
    expect(ok.body.toString("utf8")).toBe("compressed novel chapter");
    await expect(
      downloadPage(new URL("https://example.com/bomb"), signal()),
    ).rejects.toMatchObject({ code: "page_too_large" });
  });

  it("rejects redirects into private networks before connecting to them", async () => {
    state.configure = (pool) => {
      pool.intercept({ path: "/" }).reply(302, "", {
        headers: { location: "http://169.254.169.254/latest/" },
      });
    };
    await expect(
      downloadPage(new URL("https://example.com/"), signal()),
    ).rejects.toMatchObject({ code: "private_address" });
  });

  it("rejects unsupported bodies and advertised oversized responses", async () => {
    state.configure = (pool) => {
      pool.intercept({ path: "/binary" }).reply(200, "binary", {
        headers: { "content-type": "application/octet-stream" },
      });
      pool.intercept({ path: "/large" }).reply(200, "body", {
        headers: {
          "content-type": "text/html",
          "content-length": String(9 * 1024 * 1024),
        },
      });
    };
    await expect(
      downloadPage(new URL("https://example.com/binary"), signal()),
    ).rejects.toMatchObject({ code: "content_type" });
    await expect(
      downloadPage(new URL("https://example.com/large"), signal()),
    ).rejects.toMatchObject({ code: "page_too_large" });
  });

  it("bounds redirect loops and turns non-success status into explicit tool errors", async () => {
    state.configure = (pool) => {
      pool
        .intercept({ path: "/loop" })
        .reply(302, "", { headers: { location: "/loop" } });
      pool.intercept({ path: "/denied" }).reply(403, "private upstream details");
    };
    await expect(
      downloadPage(new URL("https://example.com/loop"), signal()),
    ).rejects.toMatchObject({ code: "redirect" });
    await expect(
      downloadPage(new URL("https://example.com/denied"), signal()),
    ).rejects.toMatchObject({
      code: "http_error",
      message: "Page returned HTTP 403",
    });
  });

  it("aborts waiting for headers instead of hanging after the deadline", async () => {
    state.configure = (pool) => {
      pool
        .intercept({ path: "/slow" })
        .reply(200, "body", { headers: { "content-type": "text/plain" } })
        .delay(100);
    };
    const abort = new AbortController();
    const request = downloadPage(
      new URL("https://example.com/slow"),
      abort.signal,
    );
    setTimeout(() => abort.abort(new Error("deadline")), 10);
    await expect(request).rejects.toThrow("deadline");
  });
});
