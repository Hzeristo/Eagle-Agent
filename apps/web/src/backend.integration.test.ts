import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mas-chat/config";
import { startWorkbenchServer, type WorkbenchServerHandle } from "./server.js";
import { WORKBENCH_TOKEN_HEADER } from "./workbench-client.js";

describe("apps/web Loopback Gateway & Perimeter Integration (Schema v5)", () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];
  const handles: WorkbenchServerHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close();
    }
    while (servers.length > 0) {
      const s = servers.pop()!;
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function bootFakeDaemonAndWeb() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mas-chat-v5-web-"));
    tempDirs.push(dir);
    const daemonToken = "fake-daemon-token-v5";

    const fakeDaemon = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${daemonToken}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "unauthorized" } }));
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/ping") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, pid: process.pid, dataDirectory: dir }));
        return;
      }
      if (url.pathname === "/api/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            pid: process.pid,
            dataDirectory: dir,
            threads: [],
            cursor: { bootId: "fake_boot", latestSeq: 0, oldestReplaySeq: null },
          }),
        );
        return;
      }
      if (url.pathname === "/api/threads") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, threads: [] }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "not_found" } }));
    });
    servers.push(fakeDaemon);
    await new Promise<void>((resolve) => fakeDaemon.listen(0, "127.0.0.1", resolve));
    const addr = fakeDaemon.address() as { port: number };
    const daemonBaseUrl = `http://127.0.0.1:${addr.port}`;

    await writeFile(
      path.join(dir, "daemon.json"),
      JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port: addr.port,
        baseUrl: daemonBaseUrl,
        startedAt: new Date().toISOString(),
        dataDirectory: dir,
        token: daemonToken,
      }),
      "utf8",
    );

    const config = loadConfig({
      cwd: dir,
      envFileName: ".env.test-missing",
      env: {
        OPENAI_API_KEY: "sk-test-fake",
        GEMINI_API_KEY: "gem-test-fake",
        MAS_CHAT_DATA_DIR: dir,
      },
    });
    const publicDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../public",
    );
    const handle = await startWorkbenchServer({
      config,
      host: "127.0.0.1",
      port: 0,
      publicDirectory: publicDir,
    });
    handles.push(handle);
    return { dir, handle };
  }

  it("enforces workbench token + loopback Origin perimeter, bootstraps Schema v5 status, proxies /api/threads, and rejects removed /api/workbench/migrate", async () => {
    const { handle } = await bootFakeDaemonAndWeb();

    // Unauthenticated API request -> 401
    const unauth = await fetch(`${handle.baseUrl}/api/health`);
    expect(unauth.status).toBe(401);

    // Cross-origin request -> 403
    const badOrigin = await fetch(`${handle.baseUrl}/api/health`, {
      headers: {
        [WORKBENCH_TOKEN_HEADER]: handle.workbenchToken,
        Origin: "https://evil.example",
      },
    });
    expect(badOrigin.status).toBe(403);

    // Authenticated bootstrap returns Schema v5 fields without migrationRequired
    const bootRes = await fetch(`${handle.baseUrl}/api/workbench/bootstrap`, {
      headers: { [WORKBENCH_TOKEN_HEADER]: handle.workbenchToken },
    });
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as Record<string, unknown>;
    expect(bootJson.ok).toBe(true);
    expect("migrationRequired" in bootJson).toBe(false);
    expect(bootJson.subagentPromptVersion).toBeTruthy();

    // Proxied /api/threads succeeds
    const threadsRes = await fetch(`${handle.baseUrl}/api/threads`, {
      headers: { [WORKBENCH_TOKEN_HEADER]: handle.workbenchToken },
    });
    expect(threadsRes.status).toBe(200);

    // Removed /api/workbench/migrate is proxied and returns 404
    const migRes = await fetch(`${handle.baseUrl}/api/workbench/migrate`, {
      method: "POST",
      headers: { [WORKBENCH_TOKEN_HEADER]: handle.workbenchToken },
    });
    expect(migRes.status).toBe(404);

    // Static index.html injects workbench token meta tag
    const htmlRes = await fetch(`${handle.baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('meta name="mas-wb-token"');
    expect(html).toContain("new-thread-btn");
  });
});
