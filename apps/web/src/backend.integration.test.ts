import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  RunJournalStore,
  StateStore,
} from "@mas-chat/storage";
import {
  isJsonObject,
  JOURNAL_SCHEMA_VERSION,
  type JsonObject,
} from "@mas-chat/protocol";
import { WORKBENCH_TOKEN_HEADER } from "./workbench-client.js";

function appendMockTextPart(
  step: JsonObject,
  field: "content" | "summary",
  text: string,
): void {
  const list = Array.isArray(step[field]) ? (step[field] as JsonObject[]) : [];
  const last = list.at(-1);
  if (last && last.type === "text" && typeof last.text === "string") {
    last.text += text;
  } else {
    list.push({ type: "text", text });
  }
  step[field] = list;
}

function foldMockGeminiEvents(events: readonly JsonObject[]): {
  status: string;
  steps: JsonObject[];
} {
  let status = "in_progress";
  const steps = new Map<number, JsonObject>();
  for (const event of events) {
    if (
      isJsonObject(event.interaction) &&
      typeof event.interaction.status === "string"
    ) {
      status = event.interaction.status;
    }
    if (
      event.event_type === "step.start" &&
      typeof event.index === "number" &&
      isJsonObject(event.step)
    ) {
      steps.set(event.index, structuredClone(event.step));
      continue;
    }
    if (
      event.event_type === "step.delta" &&
      typeof event.index === "number" &&
      isJsonObject(event.delta)
    ) {
      const step = steps.get(event.index);
      if (!step) continue;
      const delta = event.delta;
      if (
        delta.type === "thought_summary" &&
        isJsonObject(delta.content) &&
        typeof delta.content.text === "string"
      ) {
        appendMockTextPart(step, "summary", delta.content.text);
      } else if (
        delta.type === "thought_signature" &&
        typeof delta.signature === "string"
      ) {
        step.signature = delta.signature;
      } else if (delta.type === "text" && typeof delta.text === "string") {
        appendMockTextPart(step, "content", delta.text);
      } else if (
        delta.type === "text_annotation_delta" &&
        Array.isArray(delta.annotations)
      ) {
        const list = Array.isArray(step.content)
          ? (step.content as JsonObject[])
          : [];
        const last = list.at(-1);
        if (last) {
          last.annotations = structuredClone(delta.annotations);
        }
      } else if (delta.type === step.type) {
        for (const [k, v] of Object.entries(delta)) {
          if (k !== "type" && v !== undefined) {
            step[k] = structuredClone(v);
          }
        }
      }
    }
  }
  return {
    status,
    steps: [...steps.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, step]) => step),
  };
}

const exec = promisify(execFile);
const cliPath = fileURLToPath(
  new URL("../../cli/dist/index.js", import.meta.url),
);
const webPath = fileURLToPath(new URL("../dist/server.js", import.meta.url));
const fixture = await readFile(
  new URL(
    "../../../packages/runtime-gemini/test/fixtures/search.jsonl",
    import.meta.url,
  ),
  "utf8",
);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  StateStore.closeAll();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function nativeEndpoint() {
  const requests: Array<{
    url: string;
    body: JsonObject;
    key: string | undefined;
    authorization: string | undefined;
  }> = [];
  let behavior: "complete" | "hang" | "fail" = "complete";
  let customEvents: JsonObject[] | undefined;
  let cancelled = false;
  let received!: () => void;
  const requestReceived = new Promise<void>((resolve) => {
    received = resolve;
  });
  const server = createServer((request, response) => {
    void serve(request, response);
  });
  async function serve(request: IncomingMessage, response: ServerResponse) {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({
      url: request.url!,
      body: JSON.parse(Buffer.concat(chunks).toString() || "{}") as JsonObject,
      key: request.headers["x-goog-api-key"] as string | undefined,
      authorization: request.headers.authorization,
    });
    received();
    const route = new URL(request.url!, "http://localhost");
    if (route.pathname.startsWith("/v1beta/interactions/")) {
      if (route.pathname.endsWith("/cancel")) cancelled = true;
      if (behavior === "hang" && !cancelled) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ error: { code: 404, status: "NOT_FOUND" } }),
        );
        return;
      }
      const folded = foldMockGeminiEvents(
        customEvents ??
          fixture
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as JsonObject),
      );
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "interaction-1",
          status: cancelled ? "cancelled" : folded.status,
          steps: folded.steps,
        }),
      );
      return;
    }
    cancelled = false;
    if (behavior === "fail") {
      response.writeHead(429);
      response.end(
        JSON.stringify({
          error: {
            code: 429,
            status: "RESOURCE_EXHAUSTED",
            message: "fixture-key should never appear in diagnostics",
          },
        }),
      );
      return;
    }
    if (request.url === "/v1/responses") {
      const output = [
        {
          type: "message",
          id: "openai-message",
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [
            { type: "output_text", text: "OpenAI answer.", annotations: [] },
          ],
        },
      ];
      const events = [
        {
          type: "response.created",
          sequence_number: 0,
          response: {
            id: "openai-response",
            status: "in_progress",
            output: [],
          },
        },
        {
          type: "response.output_item.added",
          sequence_number: 1,
          output_index: 0,
          item: { ...output[0], content: [] },
        },
        {
          type: "response.output_text.delta",
          sequence_number: 2,
          item_id: "openai-message",
          output_index: 0,
          content_index: 0,
          delta: "OpenAI answer.",
        },
        {
          type: "response.completed",
          sequence_number: 3,
          response: {
            id: "openai-response",
            status: "completed",
            output,
            usage: {
              input_tokens: 120,
              input_tokens_details: { cached_tokens: 60 },
              output_tokens: 24,
              output_tokens_details: { reasoning_tokens: 0 },
              total_tokens: 144,
            },
          },
        },
      ];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const event of events) {
        response.write(
          `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
      }
      response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const events =
      customEvents ??
      fixture
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as JsonObject);
    for (const [index, event] of events.entries()) {
      if (behavior === "hang" && index > 13) break;
      response.write(
        `event: ${String(event.event_type)}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    }
    if (behavior !== "hang") response.end("event: done\ndata: [DONE]\n\n");
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    requestReceived,
    setEvents(events: JsonObject[]) {
      customEvents = events;
    },
    setBehavior(value: typeof behavior) {
      behavior = value;
    },
  };
}

async function environment(baseURL: string) {
  const cwd = await mkdtemp(
    path.join(tmpdir(), "chatter-backend-integration-"),
  );
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  const data = path.join(cwd, "state");
  const env = {
    ...process.env,
    MAS_CHAT_BACKEND: "gemini",
    GEMINI_API_KEY: "fixture-key",
    OPENAI_API_KEY: "",
    GEMINI_BASE_URL: baseURL,
    GEMINI_MODEL: "gemini-4-argon",
    GEMINI_TITLE_MODEL: "off",
    GEMINI_THINKING_LEVEL: "medium",
    GEMINI_MAX_OUTPUT_TOKENS: "2048",
    GEMINI_CODE_EXECUTION: "false",
    GEMINI_URL_CONTEXT: "false",
    MAS_CHAT_DATA_DIR: data,
    MAS_CHAT_DAEMON_PORT: "0",
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  cleanup.push(async () => {
    await exec(process.execPath, [cliPath, "daemon", "stop"], {
      cwd,
      env,
    }).catch(() => undefined);
  });
  return { cwd, data, env };
}

async function startWeb(env: NodeJS.ProcessEnv, cwd: string) {
  const child = spawn(process.execPath, ["--use-env-proxy", webPath], {
    cwd,
    env: { ...env, MAS_CHAT_WEB_PORT: "0", MAS_CHAT_WEB_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanup.push(() => stop(child));
  const baseUrl = await new Promise<string>((resolve, reject) => {
    let output = "";
    let errOut = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const match = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) resolve(match[1]!);
    });
    child.stderr.on("data", (chunk) => {
      errOut += String(chunk);
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      reject(new Error(`Web exited before readiness: ${code} (${errOut})`)),
    );
  });

  const indexRes = await fetch(`${baseUrl}/`);
  const html = await indexRes.text();
  const tokenMatch = /<meta\s+name="mas-wb-token"\s+content="([^"]+)"/.exec(
    html,
  );
  if (!tokenMatch?.[1]) {
    throw new Error("Index HTML did not include mas-wb-token meta tag");
  }
  const wbToken = tokenMatch[1];

  const call = (
    route: string,
    body?: object,
    extraHeaders?: Record<string, string>,
  ) =>
    fetch(baseUrl + route, {
      method: body ? "POST" : "GET",
      headers: {
        [WORKBENCH_TOKEN_HEADER]: wbToken,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  return { url: baseUrl, wbToken, call };
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
}

function sendRawHttpRequest(options: {
  headers?: Record<string, string>;
  method: string;
  path: string;
  port: number;
}): Promise<{ body: string; statusCode: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", reject);
    req.end();
  });
}

describe("native SDK through v4 daemon, web workbench, and CLI entry points", () => {
  it("enforces loopback Host, Origin, Sec-Fetch-Site, and constant-time workbench token on /api/*", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const web = await startWeb(context.env, context.cwd);
    const port = Number(new URL(web.url).port);

    // 1. Missing token on /api/* -> 401
    const unauth = await fetch(`${web.url}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "argon", backend: "gemini" }),
    });
    expect(unauth.status).toBe(401);

    // 2. DNS rebinding Host header -> 403 even on GET /
    const rebound = await sendRawHttpRequest({
      port,
      method: "GET",
      path: "/",
      headers: { Host: `evil.rebind.example:${port}` },
    });
    expect(rebound.statusCode).toBe(403);

    // 3. Cross-origin Origin header -> 403
    const crossOrigin = await sendRawHttpRequest({
      port,
      method: "POST",
      path: "/api/bots",
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: "https://evil.example",
        [WORKBENCH_TOKEN_HEADER]: web.wbToken,
      },
    });
    expect(crossOrigin.statusCode).toBe(403);

    // 4. Browser Sec-Fetch-Site: cross-site -> 403
    const crossSite = await sendRawHttpRequest({
      port,
      method: "GET",
      path: "/api/status",
      headers: {
        Host: `127.0.0.1:${port}`,
        "Sec-Fetch-Site": "cross-site",
        [WORKBENCH_TOKEN_HEADER]: web.wbToken,
      },
    });
    expect(crossSite.statusCode).toBe(403);
  }, 20_000);

  it("switches peer Resident Bots in one daemon while preserving each bot's native history and credentials", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const web = await startWeb(
      {
        ...context.env,
        MAS_CHAT_BACKEND: "",
        OPENAI_API_KEY: "fixture-openai",
        OPENAI_BASE_URL: endpoint.url + "/v1",
        OPENAI_MODEL: "fixture-openai-model",
      },
      context.cwd,
    );

    const health = (await (await web.call("/api/health")).json()) as {
      selectedBackend: null;
      providers: { openai: object; gemini: object };
    };
    expect(health.selectedBackend).toBeNull();
    expect(health.providers.openai).toMatchObject({
      provider: "openai",
      model: "fixture-openai-model",
      apiKeyConfigured: true,
    });
    expect(health.providers.gemini).toMatchObject({
      provider: "gemini",
      model: "gemini-4-argon",
      apiKeyConfigured: true,
    });
    expect(JSON.stringify(health)).not.toMatch(/fixture-openai"|fixture-key/);

    // Omitting backend when MAS_CHAT_BACKEND is unset fails closed with 400
    expect((await web.call("/api/bots", { botId: "ambiguous" })).status).toBe(
      400,
    );

    await web.call("/api/bots", { botId: "astra", backend: "openai" });
    await web.call("/api/bots", { botId: "argon", backend: "gemini" });

    for (const botId of ["astra", "argon", "astra", "argon"]) {
      const res = await web.call(
        `/api/bots/${botId}/say`,
        { prompt: "Question" },
        { Accept: "text/event-stream" },
      );
      const streamText = await res.text();
      expect(streamText).toContain('"status":"completed"');
    }

    expect(endpoint.requests.map((request) => request.url)).toEqual([
      "/v1/responses",
      "/v1beta/interactions",
      "/v1/responses",
      "/v1beta/interactions",
    ]);
    for (const request of endpoint.requests.filter(
      (request) => request.url === "/v1/responses",
    )) {
      expect(request.authorization).toBe("Bearer fixture-openai");
      expect(request.key).toBeUndefined();
      expect(request.body.model).toBe("fixture-openai-model");
      expect(request.body).not.toHaveProperty("generation_config");
      expect(
        (request.body.input as JsonObject[]).some((item) =>
          ["thought", "user_input", "model_output"].includes(String(item.type)),
        ),
      ).toBe(false);
    }
    for (const request of endpoint.requests.filter(
      (request) => request.url === "/v1beta/interactions",
    )) {
      expect(request.key).toBe("fixture-key");
      expect(request.authorization).toBeUndefined();
      expect(request.body.model).toBe("gemini-4-argon");
      expect(request.body).not.toHaveProperty("reasoning");
    }

    await exec(process.execPath, [cliPath, "daemon", "stop"], {
      cwd: context.cwd,
      env: context.env,
    });
    const stateStore = new StateStore(context.data);
    await stateStore.initialize();
    expect(stateStore.getBot("astra")?.binding.provider).toBe("openai");
    expect(stateStore.getBot("argon")?.binding.provider).toBe("gemini");
    stateStore.close();
  }, 20_000);

  it("gates legacy Schema v3 workspaces behind explicit one-click migration in the web workbench", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);

    // Seed a legacy Schema v3 session before starting web
    const sid = "legacy-v3-session";
    const v3At = "2026-11-27T00:00:00.000Z";
    const v3SessionDir = path.join(context.data, "sessions", sid);
    await mkdir(v3SessionDir, { recursive: true });
    await writeFile(
      path.join(context.data, "format.json"),
      JSON.stringify({ schemaVersion: 3 }),
      "utf8",
    );
    await writeFile(
      path.join(v3SessionDir, "turns.jsonl"),
      `${[
        JSON.stringify({
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          kind: "session.created",
          sessionId: sid,
          at: v3At,
          binding: {
            provider: "gemini",
            api: "interactions",
            model: "gemini-4-argon",
          },
        }),
        JSON.stringify({
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          kind: "turn.committed",
          sessionId: sid,
          turnId: "v3-turn-1",
          startedAt: v3At,
          at: v3At,
          lineage: { parentTurnId: null },
          configuration: {
            model: "gemini-4-argon",
            background: true,
            stream: true,
            store: true,
            tools: [],
          },
          inputItems: [
            {
              type: "user_input",
              content: [{ type: "text", text: "Legacy v3 question" }],
            },
          ],
          status: "completed",
          outputItems: [
            {
              type: "model_output",
              content: [{ type: "text", text: "Legacy v3 answer" }],
            },
          ],
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    const web = await startWeb(context.env, context.cwd);
    const boot = (await (
      await web.call("/api/workbench/bootstrap")
    ).json()) as JsonObject;
    expect(boot.migrationRequired).toBe(true);

    // Mutating daemon routes fail closed with 409 before explicit migration
    expect(
      (await web.call("/api/bots", { botId: "argon", backend: "gemini" }))
        .status,
    ).toBe(409);

    // Explicit migration upgrades to Schema v4 and wakes the daemon seamlessly
    const migrated = (await (
      await web.call("/api/workbench/migrate", {})
    ).json()) as {
      migration: { createdBotIds: string[]; migratedTurns: number };
    };
    expect(migrated.migration.migratedTurns).toBe(1);
    const botId = migrated.migration.createdBotIds[0]!;
    const timeline = await (
      await web.call(`/api/bots/${encodeURIComponent(botId)}/timeline`)
    ).text();
    expect(timeline).toContain("Legacy v3 question");
    expect(timeline).toContain("Legacy v3 answer");
  }, 20_000);

  it("drives the 3-pane workbench endpoints: BOARD.md 3-way merge + conflict, Worker dispatch/disposition, recall, and 180k context inspect", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const web = await startWeb(
      {
        ...context.env,
        MAS_CHAT_BACKEND: "openai",
        OPENAI_API_KEY: "fixture-openai",
        OPENAI_BASE_URL: endpoint.url + "/v1",
        OPENAI_MODEL: "gpt-6-astra",
      },
      context.cwd,
    );

    await web.call("/api/bots", { botId: "astra", backend: "openai" });

    // 1. BOARD.md patch + <live_state> read + 409 conflict detection
    const initialBoard = (await (await web.call("/api/board")).json()) as {
      board: { revision: number };
      liveStateXml: string;
    };
    expect(initialBoard.liveStateXml).toContain('<bot id="astra"');

    const patched = (await (
      await web.call("/api/board/patch", {
        baseRevision: initialBoard.board.revision,
        content: "# 工作白板\n\n## 当前焦点\n- 细读终章台本\n",
      })
    ).json()) as { revision: number };
    expect(patched.revision).toBe(initialBoard.board.revision + 1);

    const patchedRev2 = (await (
      await web.call("/api/board/patch", {
        baseRevision: patched.revision,
        content: "# 工作白板\n\n## 当前焦点\n- 细读终章台本（已确认第 108 行）\n",
      })
    ).json()) as { revision: number };
    expect(patchedRev2.revision).toBe(patched.revision + 1);

    // Concurrent edit against stale baseRevision=patched.revision rewriting the same line -> 409 conflict
    const conflictRes = await web.call("/api/board/patch", {
      baseRevision: patched.revision,
      content: "# 工作白板\n\n## 当前焦点\n- 改为优先核对雪菜线分支\n",
    });
    expect(conflictRes.status).toBe(409);

    // 2. Direct Worker dispatch + includeTurns projection + disposition + recall
    const dispatched = (await (
      await web.call("/api/jobs", {
        objective: "核查终章线索",
        ownerBotId: "astra",
        deliveryPolicy: "stage_silent",
        wait: true,
      })
    ).json()) as { job: { jobId: string; status: string } };
    expect(dispatched.job.status).toBe("completed");

    const jobDetail = (await (
      await web.call(`/api/jobs/${dispatched.job.jobId}?includeTurns=1`)
    ).json()) as { turns: unknown[]; deliverable: JsonObject };
    expect(jobDetail.turns.length).toBeGreaterThanOrEqual(1);
    expect(jobDetail.deliverable).toBeDefined();

    const disposed = (await (
      await web.call(`/api/jobs/${dispatched.job.jobId}/disposition`, {
        disposition: "adopted",
      })
    ).json()) as { job: { disposition: string } };
    expect(disposed.job.disposition).toBe("adopted");

    const recalled = (await (
      await web.call("/api/recall", { ref: `job:${dispatched.job.jobId}` })
    ).json()) as JsonObject;
    expect(recalled.ok).toBe(true);

    // 3. Staged signal promotion + 3D billing status + 180k context inspection
    const signalsRes = (await (
      await web.call("/api/bots/astra/signals?status=staged")
    ).json()) as { signals: Array<{ signalId: number }> };
    expect(signalsRes.signals.length).toBeGreaterThanOrEqual(1);
    const promoted = await web.call(
      `/api/signals/${signalsRes.signals[0]!.signalId}/promote`,
      {},
    );
    expect(promoted.status).toBe(200);

    const inspectRes = (await (
      await web.call(`/api/inspect/${dispatched.job.jobId}`)
    ).json()) as { report: { totals: { turnCount: number } } };
    expect(inspectRes.report.totals.turnCount).toBe(1);

    const statusRes = (await (await web.call("/api/status")).json()) as {
      usageByRole: Array<{ role: string }>;
      botSignalCounts: Record<string, { pending: number; staged: number }>;
    };
    expect(statusRes.usageByRole.some((r) => r.role === "worker")).toBe(true);
    expect(statusRes.botSignalCounts.astra?.pending).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it("allows explicit CLI selection with no configured default and prints peer configuration without keys", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const env = { ...context.env, MAS_CHAT_BACKEND: "" };
    const summary = await exec(process.execPath, [cliPath, "config"], {
      ...context,
      env,
    });
    const safe = JSON.parse(summary.stdout) as {
      selectedBackend: null;
      providers: object;
    };
    expect(safe.selectedBackend).toBeNull();
    expect(Object.keys(safe.providers)).toEqual(["openai", "gemini"]);
    expect(summary.stdout).not.toContain("fixture-key");
    await expect(
      exec(process.execPath, [cliPath, "say", "argon", "Question"], {
        ...context,
        env,
      }),
    ).rejects.toThrow();
    expect(endpoint.requests).toHaveLength(0);
    expect(
      (
        await exec(
          process.execPath,
          [cliPath, "say", "--backend", "gemini", "argon", "Question"],
          { ...context, env },
        )
      ).stdout.trim(),
    ).toBe("The answer.");
  });

  it("replays ID-less stateless native history across CLI processes", async () => {
    const endpoint = await nativeEndpoint();
    const events = (
      await readFile(
        new URL(
          "../../../packages/runtime-gemini/test/fixtures/stateless-no-id.jsonl",
          import.meta.url,
        ),
        "utf8",
      )
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JsonObject);
    endpoint.setEvents(events);
    const context = await environment(endpoint.url);
    const first = await exec(
      process.execPath,
      [cliPath, "say", "argon", "Question"],
      context,
    );
    const epochId = /epoch ([^\s\]]+)/.exec(first.stderr)![1]!;
    expect(first.stdout.trim()).toBe("OK");
    expect(
      (
        await exec(
          process.execPath,
          [cliPath, "say", "argon", "Again"],
          context,
        )
      ).stdout.trim(),
    ).toBe("OK");
    await exec(process.execPath, [cliPath, "daemon", "stop"], context);
    const stateStore = new StateStore(context.data);
    await stateStore.initialize();
    const journalStore = new RunJournalStore({ stateStore });
    expect((await journalStore.getMetadata(epochId)).responseId).toBeUndefined();
    stateStore.close();
    expect(
      (endpoint.requests[1]!.body.input as JsonObject[]).map(
        (step) => step.type,
      ),
    ).toEqual(["user_input", "thought", "model_output", "user_input"]);
  });

  it("runs CLI say and rollover while preserving bound bot model and native steps across CLI invocations", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const first = await exec(
      process.execPath,
      ["--use-env-proxy", cliPath, "say", "argon", "Question"],
      context,
    );
    expect(first.stdout.trim()).toBe("The answer.");
    await exec(process.execPath, [cliPath, "say", "argon", "Follow-up"], {
      ...context,
      env: {
        ...context.env,
        MAS_CHAT_BACKEND: "openai",
        GEMINI_MODEL: "different-default",
      },
    });
    expect(endpoint.requests[1]!.body.model).toBe("gemini-4-argon");
    const stepTypes = (endpoint.requests[1]!.body.input as JsonObject[]).map(
      (step) => step.type,
    );
    expect(stepTypes).toEqual([
      "user_input",
      "thought",
      "google_search_call",
      "google_search_result",
      "model_output",
      "user_input",
    ]);
    const rolled = await exec(
      process.execPath,
      [cliPath, "bot", "rollover", "argon", "--json"],
      context,
    );
    expect(JSON.parse(rolled.stdout)).toMatchObject({ seq: 2 });
    await exec(
      process.execPath,
      [cliPath, "say", "argon", "After rollover"],
      context,
    );
    expect(
      endpoint.requests.every(
        (request) =>
          request.url === "/v1beta/interactions" &&
          request.key === "fixture-key" &&
          request.body.store === true &&
          request.body.background === true,
      ),
    ).toBe(true);
    await exec(process.execPath, [cliPath, "daemon", "stop"], context);
    const stateStore = new StateStore(context.data);
    await stateStore.initialize();
    expect(stateStore.listEpochs("argon")).toHaveLength(2);
    stateStore.close();
  }, 20_000);

  it("serves Gemini HTTP/SSE through web gateway, projects timeline without signatures, and aborts active turn via Gear 4", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const web = await startWeb(context.env, context.cwd);

    const health = (await (await web.call("/api/health")).json()) as JsonObject;
    expect(health.selectedBackend).toBe("gemini");

    await web.call("/api/bots", { botId: "argon", backend: "gemini" });
    const sayRes = await web.call(
      "/api/bots/argon/say",
      { prompt: "Question" },
      { Accept: "text/event-stream" },
    );
    const result = await sayRes.text();
    expect(result).toContain('"kind":"terminal"');
    expect(result).not.toContain("synthetic-thought-signature");

    const projected = await (
      await web.call("/api/bots/argon/timeline")
    ).text();
    expect(projected).toContain("The answer.");
    expect(projected).not.toContain("synthetic-");
    const timelineJson = JSON.parse(projected) as {
      epochs: Array<{
        turns: Array<{
          parts: Array<{ kind: string; citations?: object[] }>;
        }>;
      }>;
    };
    const finalPart = timelineJson.epochs[0]?.turns[0]?.parts.find(
      (p) => p.kind === "final_answer",
    );
    expect(finalPart?.citations).toEqual([
      { url: "https://example.com/source", title: "Source" },
    ]);

    endpoint.setBehavior("hang");
    const stream = await web.call(
      "/api/bots/argon/say",
      { prompt: "Wait" },
      { Accept: "text/event-stream" },
    );
    const reader = stream.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    const aborted = (await (
      await web.call("/api/bots/argon/interrupt", { kind: "abort_turn" })
    ).json()) as { outcome: { status: string } };
    expect(aborted.outcome.status).toBe("cancelled");
    await reader.cancel();

    const afterStop = (await (
      await web.call("/api/bots/argon/timeline")
    ).json()) as {
      isRunning: boolean;
      epochs: Array<{ turns: Array<{ status: string }> }>;
    };
    expect(afterStop.isRunning).toBe(false);
    expect(afterStop.epochs[0]?.turns.at(-1)?.status).toBe("cancelled");
  }, 20_000);

  it("runs Gemini code_execution through web gateway and exposes only sanitized tool descriptors (zero raw code/tracebacks)", async () => {
    const endpoint = await nativeEndpoint();
    const code = await readFile(
      new URL(
        "../../../packages/runtime-gemini/test/fixtures/code-execution.jsonl",
        import.meta.url,
      ),
      "utf8",
    );
    endpoint.setEvents(
      code
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as JsonObject),
    );
    const context = await environment(endpoint.url);
    context.env.GEMINI_CODE_EXECUTION = "true";
    const web = await startWeb(context.env, context.cwd);

    await web.call("/api/bots", { botId: "argon", backend: "gemini" });
    const stream = await (
      await web.call(
        "/api/bots/argon/say",
        { prompt: "Calculate" },
        { Accept: "text/event-stream" },
      )
    ).text();

    expect(
      (
        endpoint.requests[0]!.body.tools as Array<{
          name?: string;
          type: string;
        }>
      ).map((tool) => tool.name ?? tool.type),
    ).toEqual([
      "read_web",
      "baka_tsuki",
      "memory",
      "board",
      "recall",
      "worker",
      "google_search",
      "code_execution",
    ]);
    expect(stream).toContain('"toolType":"code_execution_call"');
    expect(stream).toContain(
      '"toolType":"code_execution_result","status":"failed"',
    );
    expect(stream).toContain('"status":"completed"');
    expect(stream).not.toMatch(/synthetic-code|print\(|NameError/);

    const timeline = await (await web.call("/api/bots/argon/timeline")).text();
    expect(timeline).toContain('"text":"55"');
    expect(timeline).not.toMatch(/synthetic-code|print\(|NameError/);

    await (
      await web.call(
        "/api/bots/argon/say",
        { prompt: "Recall" },
        { Accept: "text/event-stream" },
      )
    ).text();
    const history = endpoint.requests[1]!.body.input as JsonObject[];
    expect(
      history.find((step) => step.type === "code_execution_call"),
    ).toMatchObject({
      id: "code-1",
      arguments: { code: "print(total)", language: "python" },
    });
    expect(
      history.find((step) => step.type === "code_execution_result"),
    ).toMatchObject({
      call_id: "code-1",
      is_error: true,
      result: "NameError: name 'total' is not defined\n",
    });
  }, 20_000);

  it("does not automatically retry a failed native generation", async () => {
    const endpoint = await nativeEndpoint();
    endpoint.setBehavior("fail");
    const context = await environment(endpoint.url);
    await expect(
      exec(process.execPath, [cliPath, "say", "argon", "Question"], context),
    ).rejects.toThrow();
    expect(endpoint.requests).toHaveLength(1);
    await exec(process.execPath, [cliPath, "daemon", "stop"], context);
    const stateStore = new StateStore(context.data);
    await stateStore.initialize();
    const journalStore = new RunJournalStore({ stateStore });
    const epochId = stateStore.getBot("argon")!.activeEpochId!;
    expect((await journalStore.getMetadata(epochId)).status).toBe("failed");
    stateStore.close();
  });

  it("sends URL Context through the official SDK and replays URL results across CLI processes", async () => {
    const endpoint = await nativeEndpoint();
    const text = await readFile(
      new URL(
        "../../../packages/runtime-gemini/test/fixtures/url-context.jsonl",
        import.meta.url,
      ),
      "utf8",
    );
    endpoint.setEvents(
      text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as JsonObject),
    );
    const context = await environment(endpoint.url);
    context.env.GEMINI_URL_CONTEXT = "true";
    context.env.GEMINI_CODE_EXECUTION = "true";
    const first = await exec(
      process.execPath,
      [cliPath, "say", "argon", "Read this URL"],
      context,
    );
    expect(first.stdout.trim()).toBe("Read source.");
    expect(first.stderr).toContain("url_context_call");
    expect(first.stderr).toContain("[url_context_result: failed]");
    expect(first.stdout + first.stderr).not.toMatch(
      /synthetic-url|future_metadata|paywall/,
    );
    await exec(
      process.execPath,
      [cliPath, "say", "argon", "Recall the source"],
      context,
    );
    expect(
      (
        endpoint.requests[0]!.body.tools as Array<{
          name?: string;
          type: string;
        }>
      ).map((tool) => tool.name ?? tool.type),
    ).toEqual([
      "read_web",
      "baka_tsuki",
      "memory",
      "board",
      "recall",
      "worker",
      "google_search",
      "code_execution",
      "url_context",
    ]);
    const history = endpoint.requests[1]!.body.input as JsonObject[];
    expect(
      history.find((step) => step.type === "url_context_call"),
    ).toMatchObject({
      id: "url-1",
      arguments: { urls: ["https://example.com/blocked"] },
      signature: "synthetic-url-call-1-signature",
    });
    expect(
      history.find((step) => step.type === "url_context_result"),
    ).toMatchObject({
      call_id: "url-1",
      is_error: true,
      result: [{ url: "https://example.com/blocked", status: "paywall" }],
    });
  }, 20_000);

  it("accepts sideband metadata through the real SDK and persists authoritative terminal fields", async () => {
    const endpoint = await nativeEndpoint();
    const events = fixture
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JsonObject);
    const complete = [
      {
        type: "thought",
        signature: "canonical-signature",
        summary: [{ type: "text", text: "Check the source." }],
      },
      {
        type: "google_search_call",
        id: "search-1",
        arguments: { queries: ["official source"] },
        signature: "canonical-tool",
      },
      {
        type: "google_search_result",
        call_id: "search-1",
        result: [{ search_suggestions: "result" }],
        signature: "canonical-result",
      },
      {
        type: "model_output",
        content: [
          {
            type: "text",
            text: "The answer.",
            annotations: [
              {
                type: "url_citation",
                url: "https://example.com/final",
                title: "Final",
              },
            ],
          },
        ],
      },
    ];
    events[events.length - 1] = {
      event_type: "interaction.completed",
      interaction: {
        id: "interaction-1",
        status: "completed",
        steps: complete,
      },
    };
    endpoint.setEvents([
      { event_type: "provider.metadata", event_id: "pre-id" },
      ...events,
    ]);
    const context = await environment(endpoint.url);
    const first = await exec(
      process.execPath,
      [cliPath, "say", "argon", "Question"],
      context,
    );
    expect(first.stdout.trim()).toBe("The answer.");
    await exec(
      process.execPath,
      [cliPath, "say", "argon", "Again"],
      context,
    );
    expect(
      (endpoint.requests[1]!.body.input as JsonObject[]).slice(1, 5),
    ).toEqual(complete);
  });

  it("preserves a stalled background task when reading cannot recover", async () => {
    const endpoint = await nativeEndpoint();
    endpoint.setBehavior("hang");
    const context = await environment(endpoint.url);
    let stderr = "";
    try {
      await exec(process.execPath, [cliPath, "say", "argon", "Question"], {
        ...context,
        env: { ...context.env, GEMINI_IDLE_TIMEOUT_MS: "300" },
      });
    } catch (error) {
      stderr = (error as { stderr: string }).stderr;
    }
    expect(stderr).toContain("task remains available");
    expect(stderr).toContain("[stream");
    expect(
      endpoint.requests.filter(
        (request) => request.url === "/v1beta/interactions",
      ),
    ).toHaveLength(1);
    const statusJson = JSON.parse(
      (
        await exec(process.execPath, [cliPath, "bot", "show", "argon"], {
          ...context,
          env: { ...context.env, GEMINI_IDLE_TIMEOUT_MS: "300" },
        })
      ).stdout,
    ) as { bot: { activeEpochId: string } };
    const epochId = statusJson.bot.activeEpochId;
    const inflightRaw = JSON.parse(
      await readFile(
        path.join(
          context.data,
          "bots",
          "argon",
          "epochs",
          epochId,
          "inflight.json",
        ),
        "utf8",
      ),
    ) as { responseId: string; status: string; turnId: string };
    expect(inflightRaw.status).toBe("in_progress");
    expect(inflightRaw.turnId).toBeDefined();
    expect(inflightRaw.responseId).toBe("interaction-1");
  });

  it("prints structured live-smoke diagnostics without provider-echoed credentials", async () => {
    const endpoint = await nativeEndpoint();
    endpoint.setBehavior("fail");
    const context = await environment(endpoint.url);
    const script = fileURLToPath(
      new URL("../../daemon/dist/gemini-smoke.js", import.meta.url),
    );
    let stderr = "";
    try {
      await exec(process.execPath, [script], {
        ...context,
        env: { ...context.env, GEMINI_LIVE_TEST: "1" },
      });
    } catch (error) {
      stderr = (error as { stderr: string }).stderr;
    }
    const diagnostic = JSON.parse(stderr) as JsonObject;
    expect(diagnostic).toMatchObject({
      event: "gemini.smoke.failed",
      category: "rate_limit",
      status: 429,
      code: "RESOURCE_EXHAUSTED",
      stage: "request",
    });
    expect(stderr).not.toContain("fixture-key");
    expect(endpoint.requests).toHaveLength(1);
    cleanup.push(() =>
      rm(String(diagnostic.dataDirectory), { recursive: true, force: true }),
    );
  });

  it.skipIf(process.platform === "win32")(
    "records local cancellation when the CLI receives SIGINT",
    async () => {
      const endpoint = await nativeEndpoint();
      endpoint.setBehavior("hang");
      const context = await environment(endpoint.url);
      const child = spawn(
        process.execPath,
        [cliPath, "say", "argon", "Question"],
        {
          cwd: context.cwd,
          env: context.env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      cleanup.push(() => stop(child));
      child.stdout.resume();
      child.stderr.resume();
      const exited = new Promise<void>((resolve, reject) => {
        child.once("exit", () => resolve());
        child.once("error", reject);
      });
      await endpoint.requestReceived;
      child.kill("SIGINT");
      await exited;
      await exec(process.execPath, [cliPath, "daemon", "stop"], context);
      const stateStore = new StateStore(context.data);
      await stateStore.initialize();
      const journalStore = new RunJournalStore({ stateStore });
      const epochId = stateStore.getBot("argon")!.activeEpochId!;
      expect((await journalStore.getMetadata(epochId)).status).toBe("cancelled");
      stateStore.close();
    },
  );

  it("skips live smoke without an explicit opt-in even when a key is configured", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const script = fileURLToPath(
      new URL("../../daemon/dist/gemini-smoke.js", import.meta.url),
    );
    const result = await exec(process.execPath, [script], {
      ...context,
      env: { ...context.env, GEMINI_LIVE_TEST: "0" },
    });
    expect(result.stdout).toContain("skipped");
    expect(endpoint.requests).toHaveLength(0);
  });
});
