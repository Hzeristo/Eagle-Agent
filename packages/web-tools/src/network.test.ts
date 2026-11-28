import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockPool } from "undici";
import {
  createPinnedLookup,
  downloadPage,
  isPrivateAddress,
  publicAddress,
} from "./network.js";

const state = vi.hoisted(() => ({
  configure: undefined as undefined | ((pool: MockPool) => void),
  dnsQueue: [] as Array<Array<{ address: string; family: number }>>,
  lastAgentOptions: undefined as undefined | Record<string, unknown>,
  lookupCalls: 0,
}));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => {
    state.lookupCalls += 1;
    return state.dnsQueue.shift() ?? [{ address: "8.8.8.8", family: 4 }];
  }),
}));
vi.mock("undici", async (original) => {
  const real = await original<typeof import("undici")>();
  return {
    ...real,
    EnvHttpProxyAgent: class {
      constructor(opts?: Record<string, unknown>) {
        state.lastAgentOptions = opts;
        const agent = new real.MockAgent();
        agent.disableNetConnect();
        Object.defineProperty(agent, "destroy", { value: () => agent.close() });
        state.configure?.(agent.get("https://example.com"));
        return agent;
      }
    },
  };
});
beforeEach(() => {
  state.configure = undefined;
  state.dnsQueue.length = 0;
  state.lastAgentOptions = undefined;
  state.lookupCalls = 0;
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

  it("blocks special/transition IPv4 and IPv6 ranges (CGNAT, benchmarking, multicast, NAT64, 6to4, Teredo, translated)", async () => {
    const blockedRanges = [
      // IPv4 CGNAT (100.64.0.0/10), benchmarking (198.18.0.0/15), multicast & reserved (224.0.0.0/4+)
      "100.64.0.1",
      "100.127.255.254",
      "192.88.99.1",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      // IPv6 NAT64 (64:ff9b::/96, 64:ff9b:1::/48)
      "64:ff9b::127.0.0.1",
      "64:ff9b::8.8.8.8",
      "64:ff9b:1::1",
      // IPv6 6to4 (2002::/16)
      "2002:7f00:1::1",
      "2002:0a00:1::1",
      "2002:0808:0808::1",
      // IPv6 Teredo (2001:0000::/32), benchmarking (2001:2::/48), documentation (2001:db8::/32)
      "2001::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1",
      "2001:2:0:0::abcd",
      "2001:db8::dead:beef",
      // IPv6 multicast (ff00::/8) & discard (100::/64)
      "ff02::1",
      "ff05::2",
      "100::1",
      // IPv4-compatible (::/96), IPv4-mapped (::ffff:0:0/96), SIIT IPv4-translated (::ffff:0:0:0/96)
      "::",
      "::1",
      "::127.0.0.1",
      "::7f00:1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:100.64.0.1",
      "::ffff:0:127.0.0.1",
      "::ffff:0:7f00:1",
      // Malformed / zone-scoped strings
      "fe80::1%lo0",
      "not-an-ip",
    ];
    for (const addr of blockedRanges) {
      expect(isPrivateAddress(addr), `expected ${addr} to be private`).toBe(true);
      expect(publicAddress(addr), `expected ${addr} not to be public`).toBe(false);
    }

    const publicRanges = [
      "1.1.1.1",
      "8.8.8.8",
      "100.63.255.254",
      "100.128.0.1",
      "198.17.255.254",
      "198.20.0.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
    ];
    for (const addr of publicRanges) {
      expect(isPrivateAddress(addr), `expected ${addr} not to be private`).toBe(false);
      expect(publicAddress(addr), `expected ${addr} to be public`).toBe(true);
    }

    state.dnsQueue.push([{ address: "64:ff9b::127.0.0.1", family: 6 }]);
    await expect(
      downloadPage(new URL("https://example.com/nat64"), signal()),
    ).rejects.toMatchObject({ code: "private_address" });
  });

  it("pins SNI servername and validated publicAddress even when lookup receives _host !== hostname", async () => {
    state.dnsQueue.push(
      [{ address: "93.184.216.34", family: 4 }],
      [{ address: "127.0.0.1", family: 4 }],
    );

    state.configure = (pool) => {
      pool.intercept({ path: "/pinned" }).reply(200, "pinned-ok", {
        headers: { "content-type": "text/plain" },
      });
    };

    const res = await downloadPage(
      new URL("https://example.com/pinned"),
      signal(),
    );
    expect(res.body.toString("utf8")).toBe("pinned-ok");
    expect(state.lookupCalls).toBe(1);

    const connectOpts = state.lastAgentOptions?.connect as {
      lookup: ReturnType<typeof createPinnedLookup>;
      servername?: string;
    };
    expect(connectOpts.servername).toBe("example.com");

    // Even if `_host` differs from `hostname`, pinned lookup never falls back to OS DNS:
    let singleResult: { address: string; family: number | undefined } | undefined;
    connectOpts.lookup(
      "rebind-other-host.internal",
      { all: false },
      (err, address, family) => {
        expect(err).toBeNull();
        singleResult = { address: address as string, family };
      },
    );
    expect(singleResult).toEqual({ address: "93.184.216.34", family: 4 });

    let allResult: unknown;
    connectOpts.lookup(
      "EXAMPLE.COM.",
      { all: true },
      (err, addresses) => {
        expect(err).toBeNull();
        allResult = addresses;
      },
    );
    expect(allResult).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(state.lookupCalls).toBe(1);
  });
});
