import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Effect, Stream } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mas-chat/config";
import {
  ProviderFrame,
  type BackendProvider,
  type JsonObject,
  type NativeItem,
  type ProviderAdapter,
  type ProviderFunctionCall,
  type RunConfigurationSnapshot,
} from "@mas-chat/protocol";
import { parseDaemonCliArgs } from "./cli-args.js";
import { DaemonLeaseError } from "./lease.js";
import { startDaemonServer, type DaemonServerHandle } from "./server.js";
import { SleepWakeMonitor } from "./sleep-monitor.js";

function makeFakeConfig(provider: BackendProvider, instructions?: string): RunConfigurationSnapshot {
  return {
    model: provider === "openai" ? "gpt-5.4" : "gemini-3.1-pro-preview",
    background: true,
    store: provider === "gemini",
    stream: true,
    tools: [],
    ...(instructions !== undefined ? { instructions } : {}),
  };
}

function makeFakeAdapter(
  provider: BackendProvider,
  replyText: (prompt: string) => string,
): ProviderAdapter {
  let seq = 0;
  return {
    provider,
    promptInput: (prompt) =>
      provider === "gemini"
        ? [{ type: "user_input", content: prompt }]
        : [{ type: "message", role: "user", content: prompt }],
    countVisibleChars: (items) => JSON.stringify(items).length,
    formatErrorDiagnostic: (err) => ({
      code: "fake_error",
      message: err instanceof Error ? err.message : String(err),
    }),
    formatToolResultItem: (call: ProviderFunctionCall, result: JsonObject): NativeItem => ({
      type: "function_call_output",
      call_id: call.callId,
      output: JSON.stringify(result),
    }),
    isToolBudgetExceededItem: () => false,
    isTransientContinuationCreateError: () => false,
    parseToolCallArguments: (call) => ({
      ok: true,
      args:
        typeof call.rawArguments === "string"
          ? (JSON.parse(call.rawArguments) as JsonObject)
          : ((call.rawArguments ?? {}) as JsonObject),
    }),
    prepareInitialStep: (input) => ({
      background: true,
      baseInput: [...input.inputItems],
      configuration: makeFakeConfig(provider, input.developerPrompt ?? undefined),
      supportsForegroundFallback: false,
    }),
    prepareContinuationStep: (input) => ({
      background: input.background,
      baseInput: [...input.baseInput],
      configuration: input.configuration,
      supportsForegroundFallback: false,
    }),
    restoreStepFromInflight: (input) => ({
      background: true,
      baseInput: [...input.inflight.inputItems],
      configuration: input.inflight.configuration,
      pendingCalls: [],
      reducedItems: [...input.inflight.reducedItems],
      stepItems: [...input.inflight.reducedItems],
    }),
    openStep: (input) => {
      seq += 1;
      const responseId = `resp_${provider}_${seq}`;
      const rawPrompt = String((input.baseInput[0] as Record<string, unknown>)?.content ?? "");
      const text = replyText(rawPrompt);
      const item: NativeItem =
        provider === "gemini"
          ? { id: `msg_${seq}`, type: "model_output", content: [{ type: "text", text }] }
          : {
              id: `msg_${seq}`,
              type: "message",
              role: "assistant",
              phase: "final_answer",
              content: [{ type: "output_text", text }],
            };
      return Stream.make(
        ProviderFrame.Created({ status: "in_progress", responseId }),
        ProviderFrame.TextDelta({
          itemId: `msg_${seq}`,
          phase: "final_answer",
          delta: text,
          responseId,
        }),
        ProviderFrame.StepCompleted({
          status: "completed",
          responseId,
          items: [item],
          usage: {
            inputTokens: 100,
            cachedInputTokens: 20,
            reasoningTokens: 10,
            visibleOutputTokens: 25,
            toolUseTokens: 0,
            totalTokens: 135,
          },
        }),
      );
    },
    resumeStep: () => Stream.empty,
    cancelStep: () => Effect.succeed({ status: "cancelled" as const }),
  };
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe("apps/daemon Schema v5 Pure CQRS Integration", () => {
  const tempDirs: string[] = [];
  const handles: DaemonServerHandle[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function bootDaemon(replyText: (prompt: string) => string = (p) => `Echo: ${p}`) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mas-chat-v5-daemon-"));
    tempDirs.push(dir);
    const config = loadConfig({
      cwd: dir,
      envFileName: ".env.test-missing",
      env: {
        OPENAI_API_KEY: "sk-test-fake",
        GEMINI_API_KEY: "gem-test-fake",
        MAS_CHAT_DATA_DIR: dir,
      },
    });
    const handle = await startDaemonServer(config, {
      host: "127.0.0.1",
      port: 0,
      enableFsWatcher: false,
      adapterFactories: {
        openai: () => makeFakeAdapter("openai", replyText),
        gemini: () => makeFakeAdapter("gemini", replyText),
      },
    });
    handles.push(handle);
    return { dir, config, handle };
  }

  function authedFetch(handle: DaemonServerHandle, pathname: string, init: RequestInit = {}) {
    return fetch(`${handle.endpoint.baseUrl}${pathname}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${handle.endpoint.token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  it("validates CLI flags fail-closed, enforces loopback zero-trust perimeter, and prevents dual daemon instances", async () => {
    expect(
      parseDaemonCliArgs(["--host=127.0.0.1", "--port", "4321", "--data-dir", "/tmp/d"]),
    ).toEqual({ daemonHost: "127.0.0.1", daemonPort: 4321, dataDir: "/tmp/d" });
    expect(() => parseDaemonCliArgs(["--unknown"])).toThrow(/Unknown daemon CLI flag/);

    const { config, handle } = await bootDaemon();

    // Missing auth -> 401
    const unauth = await fetch(`${handle.endpoint.baseUrl}/api/ping`);
    expect(unauth.status).toBe(401);

    // Non-loopback Origin -> 403
    const badOrigin = await authedFetch(handle, "/api/ping", {
      headers: { Origin: "https://evil.example" },
    });
    expect(badOrigin.status).toBe(403);

    // Second daemon on same dataDir -> DaemonLeaseError(daemon_already_running)
    await expect(
      startDaemonServer(config, { host: "127.0.0.1", port: 0, enableFsWatcher: false }),
    ).rejects.toMatchObject({
      code: "daemon_already_running",
    } satisfies Partial<DaemonLeaseError>);

    // Retired v4 endpoints must 404
    for (const retired of [
      "/api/bots",
      "/api/jobs",
      "/api/signals",
      "/api/tools/catalog",
    ]) {
      const r = await authedFetch(handle, retired);
      expect(r.status).toBe(404);
    }
    const rRec = await authedFetch(handle, "/api/reconcile", { method: "POST", body: "{}" });
    expect(rRec.status).toBe(404);
  });

  it("serves pure CQRS /api/threads/:id/commands (202), sole /api/events WorkspaceEvent SSE, inspect/search/usage/recall, and managed board/memory", async () => {
    const { handle } = await bootDaemon(() => "Confirmed pure CQRS reply referencing board#working-board.");

    // 1. Open SSE stream with handshake
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${handle.endpoint.baseUrl}/api/events?handshake=1`, {
      headers: { Authorization: `Bearer ${handle.endpoint.token}` },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("x-mas-boot-id")).toBeTruthy();

    const receivedFrames: Array<{ event: string; data: Record<string, unknown> }> = [];
    const ssePump = (async () => {
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let eventName = "message";
            let dataLine = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              if (line.startsWith("data:")) dataLine += line.slice(5).trim();
            }
            if (dataLine) {
              receivedFrames.push({
                event: eventName,
                data: JSON.parse(dataLine) as Record<string, unknown>,
              });
            }
          }
        }
      } catch {
        // Expected on abort
      }
    })();

    // 2. Create root Thread & dispatch Submit via 202 Accepted CQRS command
    const createRes = await authedFetch(handle, "/api/threads", {
      method: "POST",
      body: JSON.stringify({ title: "CQRS Integration Thread", backend: "openai" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { thread: { threadId: string } };
    const threadId = created.thread.threadId;

    const cmdRes = await authedFetch(handle, `/api/threads/${threadId}/commands`, {
      method: "POST",
      body: JSON.stringify({
        _tag: "Submit",
        prompt: "Test pure CQRS pipeline",
        source: "user",
        busyPolicy: "queue",
      }),
    });
    expect(cmdRes.status).toBe(202);
    const cmdJson = (await cmdRes.json()) as { ok: boolean; decision: string };
    expect(cmdJson.ok).toBe(true);
    expect(cmdJson.decision).toBe("StartTurn");

    // Reject malformed command fail-closed (400)
    const badCmd = await authedFetch(handle, `/api/threads/${threadId}/commands`, {
      method: "POST",
      body: JSON.stringify({ _tag: "Bogus" }),
    });
    expect(badCmd.status).toBe(400);

    // Wait for TurnCommitted over SSE
    await waitUntil(() => receivedFrames.some((f) => f.event === "TurnCommitted"));

    // 3. Query detail, inspect, search, usage, status
    const detail = (await (await authedFetch(handle, `/api/threads/${threadId}`)).json()) as {
      turns: Array<{ turnId: string }>;
    };
    expect(detail.turns.length).toBe(1);

    const inspect = await authedFetch(handle, `/api/inspect/${threadId}`);
    expect(inspect.status).toBe(200);

    const search = (await (await authedFetch(handle, "/api/search?q=CQRS")).json()) as {
      hits: Array<{ threadId: string }>;
    };
    expect(search.hits.some((h) => h.threadId === threadId)).toBe(true);

    const usage = (await (await authedFetch(handle, "/api/usage")).json()) as {
      usage: { totalCalls: number };
    };
    expect(usage.usage.totalCalls).toBe(1);

    const status = (await (await authedFetch(handle, "/api/status")).json()) as {
      activeFibers: number;
      threads: unknown[];
    };
    expect(status.threads.length).toBe(1);

    // 4. Managed board/memory routes emit WorkspaceResourceChanged & /api/dream returns explicit 501
    const patchRes = await authedFetch(handle, "/api/board/patch", {
      method: "POST",
      body: JSON.stringify({ section: "Current Goals", sectionContent: "Verify Batch C" }),
    });
    expect(patchRes.status).toBe(200);

    const noteRes = await authedFetch(handle, "/api/memory/note", {
      method: "POST",
      body: JSON.stringify({
        category: "project",
        slug: "batch-c-note",
        content: "Pure CQRS daemon verified.",
      }),
    });
    expect(noteRes.status).toBe(200);

    const recallRes = await authedFetch(handle, "/api/recall", {
      method: "POST",
      body: JSON.stringify({ ref: `thread:${threadId}` }),
    });
    expect(recallRes.status).toBe(200);

    const dreamRes = await authedFetch(handle, "/api/dream", { method: "POST", body: "{}" });
    expect(dreamRes.status).toBe(501);

    await waitUntil(() =>
      receivedFrames.some((f) => f.event === "WorkspaceResourceChanged"),
    );

    const eventNames = new Set(receivedFrames.map((f) => f.event));
    expect(eventNames.has("stream_handshake")).toBe(true);
    expect(eventNames.has("ThreadStateChanged")).toBe(true);
    expect(eventNames.has("TurnStreamDelta")).toBe(true);
    expect(eventNames.has("TurnCommitted")).toBe(true);
    expect(eventNames.has("WorkspaceResourceChanged")).toBe(true);

    sseAbort.abort();
    await ssePump;
  });

  it("detects OS sleep drift in SleepWakeMonitor", async () => {
    let wakeDrifts: number[] = [];
    let now = 1_000;
    const monitor = new SleepWakeMonitor({
      intervalMs: 5_000,
      driftThresholdMs: 15_000,
      nowMs: () => now,
      onWakeDetected: (drift) => {
        wakeDrifts.push(drift);
      },
    });
    now += 5_100;
    expect(await monitor.tickOnce()).toBe(false);
    now += 30_000;
    expect(await monitor.tickOnce()).toBe(true);
    expect(wakeDrifts.length).toBe(1);
    await monitor.stop();
  });
});
