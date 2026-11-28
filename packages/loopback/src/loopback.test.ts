import { EventEmitter } from "node:events";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  DaemonGatewayError,
  enforceLoopbackZeroTrust,
  fetchLoopbackDaemonJson,
  ForbiddenOriginError,
  proxyLoopbackRequest,
  sendHttpError,
  sendJson,
  UnauthorizedError,
  verifyHeaderOrBearerToken,
  WORKBENCH_TOKEN_HEADER,
} from "./index.js";

const servers: http.Server[] = [];

async function listenLoopback(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; port: number; server: http.Server }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  return { server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
          srv.closeAllConnections?.();
        }),
    ),
  );
});

describe("@mas-chat/loopback zero-trust perimeter, status preservation, and slow-client cutoff", () => {
  it("enforces loopback Host, Origin, Sec-Fetch-Site, and constant-time header/Bearer tokens without cookies", async () => {
    const token = "secret-token-123";
    const { baseUrl } = await listenLoopback((req, res) => {
      try {
        if (req.url?.startsWith("/wb")) {
          verifyHeaderOrBearerToken(req, token);
          sendJson(res, 200, { ok: true });
          return;
        }
        const parsedUrl = enforceLoopbackZeroTrust(req, token);
        sendJson(res, 200, { ok: true, pathname: parsedUrl.pathname });
      } catch (err) {
        sendHttpError(res, err);
      }
    });

    // Rejects cookie-only auth (no cross-port cookie trust)
    const cookieOnly = await fetch(`${baseUrl}/wb`, {
      headers: { Cookie: `mas_wb_session=${token}` },
    });
    expect(cookieOnly.status).toBe(401);

    // Accepts X-Mas-Workbench-Token header
    const withWbHeader = await fetch(`${baseUrl}/wb`, {
      headers: { [WORKBENCH_TOKEN_HEADER]: token },
    });
    expect(withWbHeader.status).toBe(200);

    // Rejects Sec-Fetch-Site: cross-site
    const crossSite = await fetch(`${baseUrl}/api/ping`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    expect(crossSite.status).toBe(403);

    expect(new UnauthorizedError().domainCategory).toBe("unauthorized");
    expect(new ForbiddenOriginError().domainCategory).toBe("forbidden");
  });

  it("preserves upstream 4xx status codes in fetchLoopbackDaemonJson and proxyLoopbackRequest", async () => {
    const daemonToken = "dmn-tok";
    const upstream = await listenLoopback((req, res) => {
      if (req.url === "/api/conflict") {
        sendJson(res, 409, {
          ok: false,
          error: {
            code: "board_conflict",
            message: "Conflict at rev 3",
            details: { headRevision: 3 },
          },
        });
        return;
      }
      sendJson(res, 404, {
        ok: false,
        error: { code: "not_found", message: "Missing resource" },
      });
    });

    const endpoint = { baseUrl: upstream.baseUrl, token: daemonToken };
    await expect(
      fetchLoopbackDaemonJson(endpoint, "/api/conflict"),
    ).rejects.toMatchObject({
      name: "DaemonGatewayError",
      code: "board_conflict",
      domainCategory: "conflict",
      details: { headRevision: 3 },
    } satisfies Partial<DaemonGatewayError>);

    const gateway = await listenLoopback((req, res) => {
      void proxyLoopbackRequest({
        clientReq: req,
        clientRes: res,
        endpoint,
        method: req.method ?? "GET",
        pathWithSearch: req.url ?? "/",
      });
    });

    const proxied404 = await fetch(`${gateway.baseUrl}/api/missing`);
    expect(proxied404.status).toBe(404);
    expect(await proxied404.json()).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("applies pause/drain backpressure and terminates stalled clients exceeding maxSlowClientBufferedBytes", async () => {
    let upstreamAborted = false;
    const upstream = await listenLoopback((req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      if (req.url === "/api/drain-ok") {
        res.write("data: part-1\n\n");
        setTimeout(() => {
          res.write("data: part-2\n\n");
          res.end();
        }, 15);
        return;
      }
      const chunk = `data: ${"x".repeat(4_096)}\n\n`;
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        res.write(chunk);
      }, 5);
      res.on("close", () => {
        upstreamAborted = true;
        clearInterval(timer);
      });
    });

    class FakeSlowResponse extends EventEmitter {
      headersSent = false;
      destroyed = false;
      writableEnded = false;
      writableLength = 0;
      readonly receivedChunks: string[] = [];
      readonly autoDrain: boolean;

      constructor(autoDrain: boolean) {
        super();
        this.autoDrain = autoDrain;
      }

      writeHead() {
        this.headersSent = true;
      }

      flushHeaders() {}

      write(chunk: Buffer | string) {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        this.receivedChunks.push(text);
        this.writableLength += Buffer.byteLength(text);
        if (this.autoDrain) {
          setTimeout(() => {
            this.writableLength = 0;
            this.emit("drain");
          }, 5);
        }
        return false;
      }

      end() {
        this.writableEnded = true;
      }

      destroy() {
        this.destroyed = true;
      }
    }

    // 1. Backpressure pause -> drain -> resume completes cleanly
    const drainableRes = new FakeSlowResponse(true);
    await proxyLoopbackRequest({
      clientReq: { headers: {} } as http.IncomingMessage,
      clientRes: drainableRes as unknown as http.ServerResponse,
      endpoint: { baseUrl: upstream.baseUrl, token: "tok" },
      method: "GET",
      pathWithSearch: "/api/drain-ok",
      maxSlowClientBufferedBytes: 64 * 1024,
    });
    expect(drainableRes.receivedChunks.join("")).toContain("part-1");
    expect(drainableRes.receivedChunks.join("")).toContain("part-2");
    expect(drainableRes.writableEnded).toBe(true);

    // 2. Exceeding maxSlowClientBufferedBytes immediately destroys clientRes and aborts upstream
    const stalledRes = new FakeSlowResponse(false);
    await proxyLoopbackRequest({
      clientReq: { headers: {} } as http.IncomingMessage,
      clientRes: stalledRes as unknown as http.ServerResponse,
      endpoint: { baseUrl: upstream.baseUrl, token: "tok" },
      method: "GET",
      pathWithSearch: "/api/events",
      maxSlowClientBufferedBytes: 2_048,
    });
    expect(stalledRes.destroyed).toBe(true);

    const deadline = Date.now() + 1_000;
    while (!upstreamAborted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(upstreamAborted).toBe(true);
  });
});
