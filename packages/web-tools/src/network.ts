import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { EnvHttpProxyAgent, fetch } from "undici";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_FETCH_CONCURRENCY = 6;

const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["192.0.2.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked4.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32],
] as const) {
  blocked6.addSubnet(address, prefix, "ipv6");
}

export class WebToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function assertPublicHttpUrl(url: URL, code: string): void {
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password
  ) {
    throw new WebToolError(
      code,
      "Use a public HTTP(S) URL without credentials",
    );
  }
}

export function publicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4
    ? !blocked4.check(address, "ipv4")
    : family === 6 && !blocked6.check(address, "ipv6");
}

export interface Download {
  url: string;
  contentType: string;
  body: Buffer;
}

export type Downloader = (url: URL, signal: AbortSignal) => Promise<Download>;

async function resolve(hostname: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([lookup(hostname, { all: true }), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

/** GET only, bounded post-decompression body, explicit redirects; pin checked DNS on direct connections. */
export const downloadPage: Downloader = async (initial, signal) => {
  let url = initial;
  for (let redirect = 0; redirect <= 5; redirect++) {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await resolve(hostname, signal);
    if (
      !addresses.length ||
      addresses.some(({ address }) => !publicAddress(address))
    ) {
      throw new WebToolError(
        "private_address",
        "Only public internet addresses are allowed",
      );
    }
    signal.throwIfAborted();
    // Undici honors HTTP(S)_PROXY/NO_PROXY and avoids node:https CONNECT-agent hangs.
    // A configured proxy is trusted to enforce routing for its CONNECT destination.
    const dispatcher = new EnvHttpProxyAgent({
      connect: {
        lookup: (_host, options, callback) => {
          if (_host === hostname) {
            if (options.all) callback(null, addresses);
            else callback(null, addresses[0]!.address, addresses[0]!.family);
          } else {
            void resolve(_host, signal).then(
              (found) => {
                if (options.all) callback(null, found);
                else callback(null, found[0]!.address, found[0]!.family);
              },
              (error: Error) => callback(error, "", 4),
            );
          }
        },
      },
    });
    try {
      const response = await fetch(url, {
        signal,
        redirect: "manual",
        dispatcher,
        headers: {
          "User-Agent": "Chatter-WebReader/2.0",
          Accept:
            "text/html, application/xhtml+xml, text/plain;q=0.9, application/json;q=0.8",
          "Accept-Encoding": "gzip, deflate, br",
        },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location || redirect === 5) {
          throw new WebToolError(
            "redirect",
            "Redirect limit or missing destination",
          );
        }
        url = new URL(location, url);
        assertPublicHttpUrl(url, "invalid_url");
        continue;
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok) {
        await response.body?.cancel();
        throw new WebToolError(
          "http_error",
          `Page returned HTTP ${response.status}`,
        );
      }
      if (
        !/^(text\/(html|plain)|application\/(xhtml\+xml|json))(?:;|$)/i.test(
          contentType,
        )
      ) {
        await response.body?.cancel();
        throw new WebToolError(
          "content_type",
          "Only static HTML, plain text, and JSON API documents are supported",
        );
      }
      if (Number(response.headers.get("content-length")) > MAX_BODY_BYTES) {
        await response.body?.cancel();
        throw new WebToolError(
          "page_too_large",
          "Page exceeds the 8 MiB limit; no complete snapshot was created",
        );
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      if (!response.body) {
        throw new WebToolError("incomplete_body", "Page has no HTTP body");
      }
      for await (const chunk of response.body) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > MAX_BODY_BYTES) {
          throw new WebToolError(
            "page_too_large",
            "Page exceeds the 8 MiB limit; no complete snapshot was created",
          );
        }
        chunks.push(buffer);
      }
      return { url: url.href, contentType, body: Buffer.concat(chunks) };
    } finally {
      await dispatcher.destroy();
    }
  }
  throw new WebToolError("redirect", "Redirect limit reached");
};

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index]!, index);
      }
    },
  );
  await Promise.all(runners);
  return results;
}
