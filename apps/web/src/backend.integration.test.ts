import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  RunJournalStore,
  SessionStore,
  StateStore,
} from "@mas-chat/storage";
import type { JsonObject } from "@mas-chat/protocol";
import { GeminiAssembler } from "../../../packages/runtime-gemini/src/reducer.js";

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
  SessionStore.closeAll();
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
        response.end(JSON.stringify({ error: { code: 404, status: "NOT_FOUND" } }));
        return;
      }
      const assembler = new GeminiAssembler();
      for (const event of customEvents ?? fixture.trim().split("\n").map((line) => JSON.parse(line) as JsonObject))
        assembler.accept(event, 0);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "interaction-1", status: cancelled ? "cancelled" : assembler.status, steps: assembler.output() }));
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
          response: { id: "openai-response", status: "completed", output },
        },
      ];
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const event of events)
        response.write(
          `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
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
  return new Promise<string>((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const match = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) resolve(match[1]!);
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      reject(new Error(`Web exited before readiness: ${code}`)),
    );
  });
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
}

describe("native SDK through application entry points", () => {
  it("switches peer backends in one service while preserving each session's native history and credentials", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const url = await startWeb(
      {
        ...context.env,
        MAS_CHAT_BACKEND: "",
        OPENAI_API_KEY: "fixture-openai",
        OPENAI_BASE_URL: endpoint.url + "/v1",
        OPENAI_MODEL: "fixture-openai-model",
      },
      context.cwd,
    );
    const post = (route: string, body: object) =>
      fetch(url + route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const health = (await (await fetch(url + "/api/health")).json()) as {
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
    expect((await post("/api/sessions", {})).status).toBe(400);
    const a = (await (
      await post("/api/sessions", { backend: "openai" })
    ).json()) as { sessionId: string };
    const b = (await (
      await post("/api/sessions", { backend: "gemini" })
    ).json()) as { sessionId: string };
    for (const session of [a, b, a, b]) {
      const result = await (
        await post(`/api/sessions/${session.sessionId}/turn`, {
          prompt: "Question",
        })
      ).text();
      expect(result).toContain('"status":"completed"');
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
    const store = new SessionStore(context.data);
    expect((await store.getMetadata(a.sessionId)).binding.provider).toBe(
      "openai",
    );
    expect((await store.getMetadata(b.sessionId)).binding.provider).toBe(
      "gemini",
    );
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
    await exec(
      process.execPath,
      [cliPath, "say", "argon", "Follow-up"],
      {
        ...context,
        env: {
          ...context.env,
          MAS_CHAT_BACKEND: "openai",
          GEMINI_MODEL: "different-default",
        },
      },
    );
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

  it("serves Gemini HTTP/SSE, projects history without signatures, and stops the current connection", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const url = await startWeb(context.env, context.cwd);
    const call = (route: string, body?: object) =>
      fetch(url + route, {
        method: body ? "POST" : "GET",
        ...(body
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      });
    const health = (await (await call("/api/health")).json()) as JsonObject;
    expect(health.selectedBackend).toBe("gemini");
    const created = (await (await call("/api/sessions", {})).json()) as {
      sessionId: string;
    };
    const session = `/api/sessions/${created.sessionId}`;
    const result = await (
      await call(session + "/turn", { prompt: "Question" })
    ).text();
    expect(result).toContain('"kind":"terminal"');
    expect(result).not.toContain("synthetic-thought-signature");
    const projected = await (await call(session)).text();
    expect(projected).toContain("The answer.");
    expect(projected).not.toContain("synthetic-");
    const view = JSON.parse(projected) as {
      messages: Array<{ role: string; citations?: object[] }>;
    };
    expect(
      view.messages.find((message) => message.role === "assistant")?.citations,
    ).toEqual([{ url: "https://example.com/source", title: "Source" }]);
    endpoint.setBehavior("hang");
    const stream = await call(session + "/turn", { prompt: "Wait" });
    const reader = stream.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    const cancelled = (await (
      await call(session + "/cancel", {})
    ).json()) as JsonObject;
    expect(cancelled).toMatchObject({ status: "cancelled" });
    await reader.cancel();
    const stopped = (await (await call(session)).json()) as JsonObject;
    expect(stopped.status).toBe("cancelled");
    expect(stopped.recovery).toBeUndefined();
    expect(stopped.canContinue).toBe(true);
  }, 20_000);

  it("runs code through the real SDK with search enabled and exposes only tool progress", async () => {
    const endpoint = await nativeEndpoint();
    const code = await readFile(new URL(
      "../../../packages/runtime-gemini/test/fixtures/code-execution.jsonl", import.meta.url,
    ), "utf8");
    endpoint.setEvents(code.trim().split("\n").map((line) => JSON.parse(line) as JsonObject));
    const context = await environment(endpoint.url);
    context.env.GEMINI_CODE_EXECUTION = "true";
    const url = await startWeb(context.env, context.cwd);
    const call = (route: string, body?: object) => fetch(url + route, {
      method: body ? "POST" : "GET",
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const created = await (await call("/api/sessions", {})).json() as { sessionId: string };
    const route = `/api/sessions/${created.sessionId}`;
    const stream = await (await call(route + "/turn", { prompt: "Calculate" })).text();
    expect(
      (endpoint.requests[0]!.body.tools as Array<{ name?: string; type: string }>).map(
        (tool) => tool.name ?? tool.type,
      ),
    ).toEqual([
      "read_web",
      "baka_tsuki",
      "memory",
      "board",
      "google_search",
      "code_execution",
    ]);
    expect(stream).toContain('"toolType":"code_execution_call"');
    expect(stream).toContain('"toolType":"code_execution_result","status":"failed"');
    expect(stream).toContain('"status":"completed"');
    expect(stream).not.toMatch(/synthetic-code|print\(|NameError/);
    const view = await (await call(route)).text();
    expect(view).toContain('"text":"55"');
    expect(view).not.toMatch(/synthetic-code|print\(|NameError/);
    await (await call(route + "/turn", { prompt: "Recall" })).text();
    const history = endpoint.requests[1]!.body.input as JsonObject[];
    expect(history.find((step) => step.type === "code_execution_call")).toMatchObject({
      id: "code-1", arguments: { code: "print(total)", language: "python" },
    });
    expect(history.find((step) => step.type === "code_execution_result")).toMatchObject({
      call_id: "code-1", is_error: true, result: "NameError: name 'total' is not defined\n",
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
    const text = await readFile(new URL(
      "../../../packages/runtime-gemini/test/fixtures/url-context.jsonl", import.meta.url,
    ), "utf8");
    endpoint.setEvents(text.trim().split("\n").map((line) => JSON.parse(line) as JsonObject));
    const context = await environment(endpoint.url);
    context.env.GEMINI_URL_CONTEXT = "true";
    context.env.GEMINI_CODE_EXECUTION = "true";
    const first = await exec(process.execPath, [cliPath, "say", "argon", "Read this URL"], context);
    expect(first.stdout.trim()).toBe("Read source.");
    expect(first.stderr).toContain("url_context_call");
    expect(first.stderr).toContain("[url_context_result: failed]");
    expect(first.stdout + first.stderr).not.toMatch(/synthetic-url|future_metadata|paywall/);
    await exec(process.execPath, [cliPath, "say", "argon", "Recall the source"], context);
    expect(
      (endpoint.requests[0]!.body.tools as Array<{ name?: string; type: string }>).map(
        (tool) => tool.name ?? tool.type,
      ),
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
    expect(history.find((step) => step.type === "url_context_call")).toMatchObject({
      id: "url-1", arguments: { urls: ["https://example.com/blocked"] },
      signature: "synthetic-url-call-1-signature",
    });
    expect(history.find((step) => step.type === "url_context_result")).toMatchObject({
      call_id: "url-1", is_error: true, result: [{ url: "https://example.com/blocked", status: "paywall" }],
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
    expect(endpoint.requests.filter((request) => request.url === "/v1beta/interactions")).toHaveLength(1);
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
        path.join(context.data, "bots", "argon", "epochs", epochId, "inflight.json"),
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
      new URL("../../cli/dist/gemini-smoke.js", import.meta.url),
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
      new URL("../../cli/dist/gemini-smoke.js", import.meta.url),
    );
    const result = await exec(process.execPath, [script], {
      ...context,
      env: { ...context.env, GEMINI_LIVE_TEST: "0" },
    });
    expect(result.stdout).toContain("skipped");
    expect(endpoint.requests).toHaveLength(0);
  });

  it("auto-titles untitled sessions asynchronously with GEMINI_TITLE_MODEL and supports manual rename", async () => {
    const endpoint = await nativeEndpoint();
    const context = await environment(endpoint.url);
    const url = await startWeb(
      { ...context.env, GEMINI_TITLE_MODEL: "gemini-4-hydrogen" },
      context.cwd,
    );
    const call = (route: string, body?: object) =>
      fetch(url + route, {
        method: body ? "POST" : "GET",
        ...(body
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      });
    const created = (await (await call("/api/sessions", {})).json()) as {
      sessionId: string;
    };
    const route = `/api/sessions/${created.sessionId}`;
    await (await call(route + "/turn", { prompt: "分析冬马曜子" })).text();

    let titled: { title?: string; titleSource?: string } | undefined;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const list = (await (await call("/api/sessions")).json()) as {
        sessions: Array<{
          sessionId: string;
          title?: string;
          titleSource?: string;
        }>;
      };
      titled = list.sessions.find((s) => s.sessionId === created.sessionId);
      if (titled?.title) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    expect(titled).toMatchObject({
      title: "The answer",
      titleSource: "auto",
    });
    const titleRequest = endpoint.requests.find(
      (req) => req.body.model === "gemini-4-hydrogen",
    );
    expect(titleRequest).toBeDefined();
    expect(titleRequest?.body).toMatchObject({
      model: "gemini-4-hydrogen",
      store: false,
      background: false,
      tools: [],
    });

    const renamed = (await (
      await call(route + "/title", { title: "冬马曜子与三年流放" })
    ).json()) as { title: string; titleSource: string };
    expect(renamed).toEqual({
      sessionId: created.sessionId,
      title: "冬马曜子与三年流放",
      titleSource: "user",
    });
  }, 20_000);
});
