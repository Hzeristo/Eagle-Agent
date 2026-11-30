import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mas-chat/config";
import { DaemonKernelError } from "@mas-chat/daemon-core";
import {
  JOURNAL_SCHEMA_VERSION,
  parseSseStream,
  type JsonObject,
} from "@mas-chat/protocol";
import { createGeminiBackend } from "@mas-chat/runtime-gemini";
import { createOpenAIBackend } from "@mas-chat/runtime-openai";
import { statusForDaemonError } from "./http-utils.js";
import { parseDaemonCliArgs } from "./cli-args.js";
import {
  DAEMON_LOCK_FILE,
  DaemonLeaseError,
  type DaemonEndpointMetadata,
} from "./lease.js";
import { startDaemonServer, type DaemonServerHandle } from "./server.js";
import { runScopedSseEffect } from "./turn-stream.js";

const exec = promisify(execFile);
const cliPath = fileURLToPath(
  new URL("../../cli/dist/index.js", import.meta.url),
);

const tempDirs: string[] = [];
const activeDaemons: DaemonServerHandle[] = [];

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const handle = activeDaemons.pop()!;
    await handle.close();
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function openAITextStream(responseId: string, text: string) {
  const item = {
    id: `msg_${responseId}`,
    type: "message",
    role: "assistant",
    phase: "final_answer",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return (async function* () {
    yield {
      type: "response.created",
      sequence_number: 0,
      response: { id: responseId, status: "in_progress", output: [] },
    };
    yield {
      type: "response.output_item.added",
      sequence_number: 1,
      output_index: 0,
      item: { ...item, content: [] },
    };
    yield {
      type: "response.output_text.delta",
      sequence_number: 2,
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    };
    yield {
      type: "response.completed",
      sequence_number: 3,
      response: {
        id: responseId,
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 80,
          input_tokens_details: { cached_tokens: 40 },
          output_tokens: 20,
          output_tokens_details: { reasoning_tokens: 5 },
          total_tokens: 100,
        },
      },
    };
  })();
}

function createTestDaemonClient(endpoint: DaemonEndpointMetadata) {
  return {
    async requestJson(method: "GET" | "POST", route: string, body?: JsonObject) {
      const res = await fetch(`${endpoint.baseUrl}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const json = (await res.json()) as JsonObject;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
      }
      return json;
    },
    async *streamSse(
      route: string,
      options?: { lastEventId?: number; signal?: AbortSignal },
    ) {
      const res = await fetch(`${endpoint.baseUrl}${route}`, {
        headers: {
          Authorization: `Bearer ${endpoint.token}`,
          Accept: "text/event-stream",
          ...(options?.lastEventId !== undefined
            ? { "Last-Event-ID": String(options.lastEventId) }
            : {}),
        },
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }
      for await (const frame of parseSseStream(res.body)) {
        yield frame;
      }
    },
  };
}

async function makeWorkspace(envOverrides: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "mas-chat-daemon-test-"));
  tempDirs.push(root);
  const dataDir = path.join(root, ".chat-runtime-v2");
  const env: Record<string, string> = {
    MAS_CHAT_DATA_DIR: dataDir,
    MAS_CHAT_DAEMON_HOST: "127.0.0.1",
    MAS_CHAT_DAEMON_PORT: "0",
    MAS_CHAT_BACKEND: "openai",
    OPENAI_API_KEY: "test-oa-key",
    GEMINI_API_KEY: "test-gm-key",
    OPENAI_TITLE_MODEL: "off",
    GEMINI_TITLE_MODEL: "off",
    ...envOverrides,
  };
  const config = loadConfig({
    cwd: root,
    envFileName: ".none.env",
    env,
  });
  return { root, dataDir, env, config };
}

describe("Slice 4 — apps/daemon single-writer server & lock-free apps/cli", () => {
  it("enforces single-instance daemon.lock, refuses silent v3 overwrite until explicit `mas-chat migrate`, and guards bearer auth & Origin", async () => {
    const { root, dataDir, env, config } = await makeWorkspace();

    // 1. Seed a legacy v3 session directory without v4 format.json
    const legacySid = "s-legacy-v3";
    const legacyAt = "2026-11-27T00:00:00.000Z";
    const legacyDir = path.join(dataDir, "sessions", legacySid);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      path.join(dataDir, "format.json"),
      JSON.stringify({ schemaVersion: 3 }),
      "utf8",
    );
    await writeFile(
      path.join(legacyDir, "turns.jsonl"),
      `${[
        JSON.stringify({
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          kind: "session.created",
          sessionId: legacySid,
          at: legacyAt,
          binding: {
            provider: "openai",
            api: "responses",
            model: "gpt-6-astra",
          },
        }),
        JSON.stringify({
          schemaVersion: JOURNAL_SCHEMA_VERSION,
          kind: "turn.committed",
          sessionId: legacySid,
          turnId: "t-v3-1",
          startedAt: legacyAt,
          at: legacyAt,
          lineage: { parentTurnId: null },
          configuration: {
            model: "gpt-6-astra",
            stream: true,
            store: false,
            background: true,
            tools: [],
          },
          inputItems: [{ role: "user", content: "v3 历史问题" }],
          status: "completed",
          outputItems: [
            {
              id: "m1",
              type: "message",
              role: "assistant",
              phase: "final_answer",
              status: "completed",
              content: [
                { type: "output_text", text: "v3 历史回答", annotations: [] },
              ],
            },
          ],
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    // Daemon MUST refuse to silently overwrite unmarked/legacy v3 directory!
    await expect(startDaemonServer(config)).rejects.toMatchObject({
      name: "DaemonLeaseError",
      code: "legacy_v3_migration_required",
    } satisfies Partial<DaemonLeaseError>);

    // Run explicit `mas-chat migrate` via CLI child process
    const migOut = await exec(
      process.execPath,
      [cliPath, "migrate", "--json"],
      { cwd: root, env: { ...process.env, ...env } },
    );
    const migJson = JSON.parse(migOut.stdout) as {
      createdBotIds: string[];
      migratedEpochs: number;
    };
    expect(migJson.createdBotIds).toEqual(["astra"]);
    expect(migJson.migratedEpochs).toBe(1);

    // Non-loopback bind host MUST be rejected at entry before acquiring lease or listening!
    await expect(
      startDaemonServer(config, { host: "0.0.0.0" }),
    ).rejects.toMatchObject({
      name: "ForbiddenOriginError",
    });

    // Now daemon starts cleanly on the migrated v4 directory!
    const daemon = await startDaemonServer(config);
    activeDaemons.push(daemon);

    // Second daemon on the same dataDirectory is rejected immediately via daemon.lock!
    await expect(startDaemonServer(config)).rejects.toMatchObject({
      code: "daemon_already_running",
    });

    // Even if OS sleep ages `daemon.lock`'s mtime past 15s while the owning PID is still alive,
    // a contender MUST NOT steal the lock or cause dual-writer split-brain!
    const aged = new Date(Date.now() - 120_000);
    await utimes(path.join(dataDir, DAEMON_LOCK_FILE), aged, aged);
    await expect(startDaemonServer(config)).rejects.toMatchObject({
      code: "daemon_already_running",
    });

    // Line-1 enforceLoopbackZeroTrust: /api/ping without Bearer returns 401, with Bearer returns 200 + dataDirectory!
    const unauthPingRes = await fetch(`${daemon.endpoint.baseUrl}/api/ping`);
    expect(unauthPingRes.status).toBe(401);

    const authPingRes = await fetch(`${daemon.endpoint.baseUrl}/api/ping`, {
      headers: { Authorization: `Bearer ${daemon.endpoint.token}` },
    });
    expect(authPingRes.status).toBe(200);
    const pingJson = (await authPingRes.json()) as {
      dataDirectory: string;
      ok: boolean;
      pid: number;
    };
    expect(pingJson).toMatchObject({
      ok: true,
      pid: process.pid,
      dataDirectory: config.dataDirectory,
    });

    const noAuthRes = await fetch(`${daemon.endpoint.baseUrl}/api/status`);
    expect(noAuthRes.status).toBe(401);

    const badTokenRes = await fetch(`${daemon.endpoint.baseUrl}/api/status`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badTokenRes.status).toBe(401);

    const evilOriginRes = await fetch(`${daemon.endpoint.baseUrl}/api/status`, {
      headers: {
        Authorization: `Bearer ${daemon.endpoint.token}`,
        Origin: "https://evil.example.com",
      },
    });
    expect(evilOriginRes.status).toBe(403);

    const rebindStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${daemon.endpoint.baseUrl}/api/status`,
        {
          method: "GET",
          headers: {
            Host: `evil.rebind.example:${daemon.endpoint.port}`,
            Authorization: `Bearer ${daemon.endpoint.token}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once("error", reject);
      req.end();
    });
    expect(rebindStatus).toBe(403);

    const credentialHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${daemon.endpoint.baseUrl}/api/ping`,
        {
          method: "GET",
          headers: {
            Host: `user:pass@127.0.0.1:${daemon.endpoint.port}`,
            Authorization: `Bearer ${daemon.endpoint.token}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once("error", reject);
      req.end();
    });
    expect(credentialHostStatus).toBe(403);

    // Malformed URI, unsafe IDs, invalid enums, invalid ?stream=, oversized payloads, and empty `say` prompts fail cleanly!
    const authHeaders = {
      Authorization: `Bearer ${daemon.endpoint.token}`,
      "Content-Type": "application/json",
    };
    const badUriRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/bots/%E0%A4%A`,
      { headers: authHeaders },
    );
    expect(badUriRes.status).toBe(400);

    const unsafeInspectRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/inspect/$bad-id`,
      { headers: authHeaders },
    );
    expect(unsafeInspectRes.status).toBe(400);

    const unknownSignalRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/signals/999999/promote`,
      { method: "POST", headers: authHeaders, body: "{}" },
    );
    expect(unknownSignalRes.status).toBe(404);

    const badEnumSignalsRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/bots/astra/signals?status=delivered`,
      { headers: authHeaders },
    );
    expect(badEnumSignalsRes.status).toBe(400);

    const badStreamParamRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/bots/ghost-bot/say?stream=invalid`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "有效提问" }),
      },
    );
    expect(badStreamParamRes.status).toBe(400);
    expect(daemon.kernel.stateStore.getBot("ghost-bot")).toBeUndefined();

    const oversizedBodyRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/board/patch`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ content: "x".repeat(270 * 1024) }),
      },
    );
    expect(oversizedBodyRes.status).toBe(413);

    const emptySayRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/bots/ghost-bot/say?stream=0`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "   " }),
      },
    );
    expect(emptySayRes.status).toBe(400);
    expect(daemon.kernel.stateStore.getBot("ghost-bot")).toBeUndefined();
  });

  it("streams multiplexed SSE with Last-Event-ID reconnect (zero lost or duplicate events) and self-heals orphaned runs on OS sleep-wake drift", async () => {
    const { config } = await makeWorkspace();
    let seq = 0;
    const resumedResponseIds: string[] = [];

    const daemon = await startDaemonServer(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create() {
                return openAITextStream(`resp_sse_${++seq}`, `回复 #${seq}`);
              },
              async resume(responseId) {
                resumedResponseIds.push(responseId);
                return openAITextStream(responseId, "休眠唤醒后续传成功");
              },
              async cancel(responseId) {
                return { id: responseId, status: "cancelled", output: [] };
              },
            },
          }),
        gemini: createGeminiBackend,
      },
    });
    activeDaemons.push(daemon);

    const client = createTestDaemonClient(daemon.endpoint);
    await client.requestJson("POST", "/api/bots", {
      botId: "astra",
      backend: "openai",
    });

    // 1. Open SSE stream 1, receive events during Turn 1, then forcibly disconnect!
    const receivedSeqs1: number[] = [];
    const abortSse1 = new AbortController();
    const sse1Task = (async () => {
      try {
        for await (const frame of client.streamSse("/api/events?afterSeq=0", {
          signal: abortSse1.signal,
        })) {
          const parsed = JSON.parse(frame.data) as { seq: number };
          receivedSeqs1.push(parsed.seq);
          if (receivedSeqs1.length >= 2) {
            abortSse1.abort();
            break;
          }
        }
      } catch {
        // Expected abort on forced client disconnect
      }
    })();

    await client.requestJson("POST", "/api/bots/astra/say?stream=0", {
      prompt: "第一轮消息",
    });
    await sse1Task;
    expect(receivedSeqs1.length).toBeGreaterThanOrEqual(2);
    const lastSeenSeq = receivedSeqs1.at(-1)!;

    // While client is disconnected, patch BOARD.md AND run Turn 2 so multiple events buffer in ring!
    await client.requestJson("POST", "/api/board/patch", {
      section: "断线期间更新",
      sectionContent: "- [user] 离线写入事项",
    });
    await client.requestJson("POST", "/api/bots/astra/say?stream=0", {
      prompt: "第二轮消息",
    });

    const targetLatestSeq = daemon.kernel.eventBus.latestSeq;
    expect(targetLatestSeq).toBeGreaterThan(lastSeenSeq);

    // 2. Reconnect SSE with `Last-Event-ID: <lastSeenSeq>` -> receives every missed event in exact monotonic order with ZERO duplicates!
    const reconnectedSeqs: number[] = [];
    const abortSse2 = new AbortController();
    try {
      for await (const frame of client.streamSse("/api/events", {
        lastEventId: lastSeenSeq,
        signal: abortSse2.signal,
      })) {
        const parsed = JSON.parse(frame.data) as { seq: number };
        reconnectedSeqs.push(parsed.seq);
        if (parsed.seq >= targetLatestSeq) {
          abortSse2.abort();
          break;
        }
      }
    } catch {
      // Expected AbortError when closing live SSE stream after receiving targetLatestSeq
    }

    const expectedMissing = Array.from(
      { length: targetLatestSeq - lastSeenSeq },
      (_, idx) => lastSeenSeq + idx + 1,
    );
    expect(reconnectedSeqs).toEqual(expectedMissing);

    // 3. Simulate an orphaned background epoch left in-flight across laptop lid-close sleep, then trigger SleepWakeMonitor drift!
    const activeEpochId = daemon.kernel.stateStore.getBot("astra")!.activeEpochId!;
    await daemon.kernel.journalStore.beginTurn(
      activeEpochId,
      "turn-sleep-orphan",
      [{ role: "user", content: "休眠前发出的长任务" }],
      {
        model: "gpt-6-astra",
        stream: true,
        store: false,
        background: true,
        tools: [],
      },
    );
    await daemon.kernel.journalStore.checkpointTurn(
      activeEpochId,
      "turn-sleep-orphan",
      {
        responseId: "resp-sleep-77",
        sequenceNumber: 0,
        status: "in_progress",
        flush: true,
      },
    );

    const woke = await daemon.sleepMonitor.tickOnce(Date.now() + 60_000);
    expect(woke).toBe(true);
    await daemon.kernel.cells.flushSidecars();
    expect(resumedResponseIds).toEqual(["resp-sleep-77"]);
    const postWakeMeta = await daemon.kernel.journalStore.getMetadata(activeEpochId);
    expect(postWakeMeta.status).toBe("completed");
  });

  it("drives all lock-free CLI subcommands (bot, say, steer, review, job, board, memory, dream, recall, inspect, search) concurrently against one daemon", async () => {
    const { root, env, config } = await makeWorkspace();
    let reqSeq = 0;
    let holdSteerTurn!: () => void;
    const steerGate = new Promise<void>((r) => {
      holdSteerTurn = r;
    });
    let steerTurnStarted!: () => void;
    const steerReady = new Promise<void>((r) => {
      steerTurnStarted = r;
    });

    const daemon = await startDaemonServer(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const id = `resp_cli_${++reqSeq}`;
                const instructions = String(req.instructions ?? "");
                const inputStr = JSON.stringify(req.input);

                if (instructions.includes("Cascading State Adjudication")) {
                  return openAITextStream(id, "Dream 整理完成。");
                }
                if (inputStr.includes("需要空中纠偏的长问题") && !inputStr.includes("补充约束")) {
                  return (async function* () {
                    yield {
                      type: "response.created",
                      sequence_number: 0,
                      response: { id, status: "in_progress", output: [] },
                    };
                    steerTurnStarted();
                    await steerGate;
                    yield {
                      type: "response.output_item.added",
                      sequence_number: 1,
                      output_index: 0,
                      item: {
                        id: `fc_${id}`,
                        type: "function_call",
                        call_id: `call_${id}`,
                        name: "board",
                        arguments: '{"action":"read"}',
                        status: "completed",
                      },
                    };
                    yield {
                      type: "response.completed",
                      sequence_number: 2,
                      response: {
                        id,
                        status: "completed",
                        output: [
                          {
                            id: `fc_${id}`,
                            type: "function_call",
                            call_id: `call_${id}`,
                            name: "board",
                            arguments: '{"action":"read"}',
                            status: "completed",
                          },
                        ],
                      },
                    };
                  })();
                }
                if (inputStr.includes("<neutral_review_packet")) {
                  return openAITextStream(id, "独立二审结论：证据扎实。");
                }
                if (instructions.includes("<job_brief")) {
                  return openAITextStream(
                    id,
                    "后台核查结论：已完成全量数据比对，引用 board#focus。",
                  );
                }
                return openAITextStream(id, `主脑答复 #${reqSeq}`);
              },
              async resume() {
                throw new Error("unused");
              },
              async cancel(responseId) {
                return { id: responseId, status: "cancelled", output: [] };
              },
            },
          }),
        gemini: createGeminiBackend,
      },
    });
    activeDaemons.push(daemon);

    const cliEnv = {
      ...process.env,
      ...env,
      MAS_CHAT_DAEMON_URL: daemon.endpoint.baseUrl,
      MAS_CHAT_DAEMON_TOKEN: daemon.endpoint.token,
    };
    const runCli = (...args: string[]) =>
      exec(process.execPath, [cliPath, ...args], { cwd: root, env: cliEnv });

    // 1. daemon status + bot ensure/list
    const statusOut = JSON.parse((await runCli("daemon", "status", "--json")).stdout) as JsonObject;
    expect(statusOut.running).toBe(true);

    await runCli("bot", "ensure", "astra", "--backend", "openai");
    await runCli("bot", "ensure", "reviewer", "--backend", "openai");
    const botsList = JSON.parse((await runCli("bot", "list", "--json")).stdout) as unknown[];
    expect(botsList).toHaveLength(2);

    // 2. board patch/show + memory note/index/read/search
    await runCli(
      "board",
      "patch",
      "--section",
      "Focus",
      "--content",
      "- [user] 核查 Q4 指标",
    );
    const boardShow = await runCli("board", "show");
    expect(boardShow.stdout).toContain("核查 Q4 指标");

    await runCli(
      "memory",
      "note",
      "--category",
      "feedback",
      "--slug",
      "concise-style",
      "保持平实白描，不写套话。",
    );
    const memIdx = JSON.parse((await runCli("memory", "index")).stdout) as {
      inbox: unknown[];
      topics: unknown[];
    };
    expect(memIdx.inbox).toHaveLength(1);
    expect(memIdx.topics.length).toBeGreaterThanOrEqual(1);

    const memRead = await runCli("memory", "read", "topics/reading-craft.md", "--start", "1", "--end", "5");
    expect(memRead.stdout).toContain("rubric");

    // 3. Full-duplex CLI `say` + concurrent `steer` from a second lock-free CLI process!
    const sayPromise = runCli("say", "astra", "需要空中纠偏的长问题");
    await steerReady;
    const steerRes = JSON.parse(
      (await runCli("steer", "astra", "补充约束：重点对比同比口径")).stdout,
    ) as { accepted: boolean };
    expect(steerRes.accepted).toBe(true);
    holdSteerTurn();
    const sayDone = await sayPromise;
    expect(sayDone.stdout.trim()).toContain("主脑答复");

    // 4. Worker job spawn (`stage_silent` + `--wait`), promote staged signal, and disposition!
    const spawnedJob = JSON.parse(
      (
        await runCli(
          "job",
          "spawn",
          "对比 Q4 报表",
          "--bot",
          "astra",
          "--policy",
          "stage_silent",
          "--ref",
          "board#focus",
          "--wait",
          "--json",
        )
      ).stdout,
    ) as { jobId: string; status: string };
    expect(spawnedJob.status).toBe("completed");

    const stagedSignals = JSON.parse(
      (await runCli("bot", "signals", "astra", "--status", "staged", "--json")).stdout,
    ) as Array<{ signalId: number }>;
    expect(stagedSignals).toHaveLength(1);

    await runCli("bot", "promote", String(stagedSignals[0]!.signalId));
    // Re-promoting an already-pending signal must fail with 409 Conflict instead of re-waking the bot!
    await expect(
      runCli("bot", "promote", String(stagedSignals[0]!.signalId)),
    ).rejects.toThrow();

    const adoptedJob = JSON.parse(
      (await runCli("job", "disposition", spawnedJob.jobId, "adopted", "--json")).stdout,
    ) as { disposition: string };
    expect(adoptedJob.disposition).toBe("adopted");

    // 5. Cross-bot neutral review, recall, inspect, search, board archive & manual dream!
    const reviewOut = await runCli(
      "review",
      "reviewer",
      "--question",
      "复核后台结论是否严密",
      "--ref",
      `job:${spawnedJob.jobId}`,
      "--group",
      "audit-1",
    );
    expect(reviewOut.stdout.trim()).toBe("独立二审结论：证据扎实。");

    const recalled = await runCli("recall", `job:${spawnedJob.jobId}`);
    expect(recalled.stdout).toContain("后台核查结论");

    const inspected = await runCli("inspect", "astra");
    expect(inspected.stdout).toContain("Totals:");

    const searchHits = JSON.parse(
      (await runCli("search", "空中纠偏", "--json")).stdout,
    ) as unknown[];
    expect(searchHits.length).toBeGreaterThanOrEqual(1);

    await runCli("board", "archive", "--section", "Focus", "--summary", "Q4 已结案");
    const dreamRes = JSON.parse((await runCli("dream", "--json")).stdout) as {
      ok: boolean;
    };
    expect(dreamRes.ok).toBe(true);

    // 6. Verify detached auto-start + `daemon stop` lifecycle on a fresh workspace (even when a stale MAS_CHAT_DAEMON_URL is set)!
    const fresh = await makeWorkspace({
      OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
    });
    const startedInfo = JSON.parse(
      (
        await exec(process.execPath, [cliPath, "daemon", "start", "--json"], {
          cwd: fresh.root,
          env: {
            ...process.env,
            ...fresh.env,
            MAS_CHAT_DAEMON_URL: "http://127.0.0.1:9",
            MAS_CHAT_DAEMON_TOKEN: "stale-dead-token",
          },
        })
      ).stdout,
    ) as { baseUrl: string; pid: number };
    expect(startedInfo.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(startedInfo.baseUrl).not.toBe("http://127.0.0.1:9");

    const stopOut = await exec(process.execPath, [cliPath, "daemon", "stop"], {
      cwd: fresh.root,
      env: { ...process.env, ...fresh.env },
    });
    expect(stopOut.stdout).toContain("Daemon stopped.");
  }, 30_000);

  it("enforces CodedDomainError status mapping, `{ model }` without `{ backend }`, strict array/boolean boundary decoding, and slow-SSE eviction", async () => {
    const { config } = await makeWorkspace();
    const observedModels: string[] = [];
    let reqCounter = 0;

    const daemon = await startDaemonServer(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                observedModels.push(String(req.model));
                return openAITextStream(`resp_p45_${++reqCounter}`, "OK");
              },
              async resume() {
                throw new Error("unused");
              },
              async cancel(responseId) {
                return { id: responseId, status: "cancelled", output: [] };
              },
            },
          }),
        gemini: createGeminiBackend,
      },
    });
    activeDaemons.push(daemon);

    const authHeaders = {
      Authorization: `Bearer ${daemon.endpoint.token}`,
      "Content-Type": "application/json",
    };

    // 1. Direct CodedDomainError HTTP status classification (`ref_not_authorized -> 403`, `unknown_epoch -> 404`)
    expect(
      statusForDaemonError(
        new DaemonKernelError("ref_not_authorized", "Forbidden entity ref"),
      ),
    ).toBe(403);
    expect(
      statusForDaemonError(
        new DaemonKernelError("unknown_epoch", "Epoch does not exist"),
      ),
    ).toBe(404);

    // 2. `{ model }` provided WITHOUT `{ backend }` applies `model` across bots, jobs, and dream (`P1-6`)
    const botRes = await fetch(`${daemon.endpoint.baseUrl}/api/bots`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ botId: "model-only-bot", model: "gpt-6-custom-bot" }),
    });
    expect(botRes.status).toBe(200);
    const botPayload = (await botRes.json()) as {
      bot: { binding: { model: string; provider: string } };
    };
    expect(botPayload.bot.binding).toEqual({
      provider: "openai",
      api: "responses",
      model: "gpt-6-custom-bot",
    });

    const jobRes = await fetch(`${daemon.endpoint.baseUrl}/api/jobs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        objective: "验证无 backend 的自定义 worker 模型",
        model: "gpt-6-custom-worker",
        wait: true,
      }),
    });
    expect(jobRes.status).toBe(200);
    const jobPayload = (await jobRes.json()) as {
      job: { binding: { model: string; provider: string }; status: string };
    };
    expect(jobPayload.job.binding.model).toBe("gpt-6-custom-worker");
    expect(observedModels).toContain("gpt-6-custom-worker");

    const dreamRes = await fetch(`${daemon.endpoint.baseUrl}/api/dream`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ model: "gpt-6-custom-dream", force: true }),
    });
    expect(dreamRes.status).toBe(200);
    expect(observedModels).toContain("gpt-6-custom-dream");

    // 3. Strict BoundaryDecoders: non-string array elements in `refs` / `queries` and non-boolean `wait`/`force` return 400!
    const badRefsJobRes = await fetch(`${daemon.endpoint.baseUrl}/api/jobs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        objective: "非法 refs 元素类型",
        refs: ["board#focus", 123],
      }),
    });
    expect(badRefsJobRes.status).toBe(400);

    const badWaitJobRes = await fetch(`${daemon.endpoint.baseUrl}/api/jobs`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        objective: "非法 wait 布尔类型",
        wait: "yes",
      }),
    });
    expect(badWaitJobRes.status).toBe(400);

    const badQueriesRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/memory/search`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ queries: [42] }),
      },
    );
    expect(badQueriesRes.status).toBe(400);

    const badEventKindsRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/events?kinds=unknown_kind`,
      { headers: authHeaders },
    );
    expect(badEventKindsRes.status).toBe(400);

    // 4. `board_conflict` returns 409 on both `/api/board/patch` and `/api/board/archive`!
    const p1 = await fetch(`${daemon.endpoint.baseUrl}/api/board/patch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ section: "Roadmap", sectionContent: "- v1" }),
    });
    expect(p1.status).toBe(200);
    const rev1 = ((await p1.json()) as { revision: number }).revision;

    const p2 = await fetch(`${daemon.endpoint.baseUrl}/api/board/patch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        baseRevision: rev1,
        section: "Roadmap",
        sectionContent: "- v2-head",
      }),
    });
    expect(p2.status).toBe(200);

    const stalePatch = await fetch(
      `${daemon.endpoint.baseUrl}/api/board/patch`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          baseRevision: rev1,
          section: "Roadmap",
          sectionContent: "- v2-conflicting",
        }),
      },
    );
    expect(stalePatch.status).toBe(409);

    const staleArchive = await fetch(
      `${daemon.endpoint.baseUrl}/api/board/archive`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          baseRevision: rev1,
          section: "Roadmap",
        }),
      },
    );
    expect(staleArchive.status).toBe(409);
    const staleArchiveBody = (await staleArchive.json()) as {
      conflicts?: unknown[];
      headContent?: string;
      headRevision?: number;
      ok: boolean;
    };
    expect(staleArchiveBody.ok).toBe(false);
    expect(staleArchiveBody.headRevision).toBeGreaterThan(rev1);
    expect(staleArchiveBody.headContent).toContain("- v2-head");
    expect(Array.isArray(staleArchiveBody.conflicts)).toBe(true);

    // 4b. `GET /api/memory/file` returns raw unnumbered/untruncated content & `GET /api/memory/read` records 0 recall_hit!
    const longTopicBody = [
      "---",
      "kind: topic",
      "summary: Long raw editor topic",
      "updatedAt: 2026-11-28",
      "---",
      "# Long Topic",
      ...Array.from({ length: 240 }, (_, idx) => `Line ${idx + 1}`),
    ].join("\n");
    const writeMemRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/memory/write`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          path: "topics/long-editor.md",
          content: longTopicBody,
        }),
      },
    );
    expect(writeMemRes.status).toBe(200);

    const rawFileRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/memory/file?path=${encodeURIComponent("topics/long-editor.md")}`,
      { headers: authHeaders },
    );
    expect(rawFileRes.status).toBe(200);
    const rawFileJson = (await rawFileRes.json()) as {
      content: string;
      lineCount: number;
      ok: boolean;
      path: string;
    };
    expect(rawFileJson.ok).toBe(true);
    expect(rawFileJson.path).toBe("topics/long-editor.md");
    expect(rawFileJson.lineCount).toBeGreaterThan(240);
    expect(rawFileJson.content).toBe(`${longTopicBody}\n`);
    expect(rawFileJson.content).not.toMatch(/^1\t/);

    const userSpanRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/memory/read?path=${encodeURIComponent("topics/long-editor.md")}&startLine=1&endLine=5`,
      { headers: authHeaders },
    );
    expect(userSpanRes.status).toBe(200);
    expect(daemon.kernel.stateStore.getRecallHitCounts().size).toBe(0);

    // 4c. Validate-before-mutate on `POST /api/bots/:id/say`: blank prompt returns 400 without creating bot!
    const blankSayRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/bots/ghost-blank-bot/say`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ prompt: "   ", backend: "openai" }),
      },
    );
    expect(blankSayRes.status).toBe(400);
    expect(daemon.kernel.stateStore.getBot("ghost-blank-bot")).toBeUndefined();

    // 4d. `GET /api/events?handshake=1` exposes `X-Mas-Boot-Id` + `stream_handshake` first frame!
    const hsAbort = new AbortController();
    const hsRes = await fetch(
      `${daemon.endpoint.baseUrl}/api/events?afterSeq=999999&handshake=1`,
      {
        headers: {
          Authorization: `Bearer ${daemon.endpoint.token}`,
          Accept: "text/event-stream",
        },
        signal: hsAbort.signal,
      },
    );
    expect(hsRes.status).toBe(200);
    expect(hsRes.headers.get("x-mas-boot-id")).toBe(daemon.kernel.eventBus.bootId);
    for await (const frame of parseSseStream(hsRes.body!)) {
      expect(frame.event).toBe("stream_handshake");
      const hsData = JSON.parse(frame.data) as {
        bootId: string;
        resetRequired: boolean;
      };
      expect(hsData.bootId).toBe(daemon.kernel.eventBus.bootId);
      expect(hsData.resetRequired).toBe(true);
      break;
    }
    hsAbort.abort();

    // 4e. Fail-closed `parseDaemonCliArgs`
    expect(
      parseDaemonCliArgs([
        "--data-dir",
        "/tmp/custom-mas",
        "--host=127.0.0.1",
        "--port",
        "4319",
      ]),
    ).toEqual({
      dataDir: "/tmp/custom-mas",
      daemonHost: "127.0.0.1",
      daemonPort: 4319,
    });
    expect(() => parseDaemonCliArgs(["--unknown"])).toThrow();
    expect(() => parseDaemonCliArgs(["--port", "abc"])).toThrow();
    expect(() => parseDaemonCliArgs(["--host", "0.0.0.0"])).toThrow();

    // 5. `/api/recall` maps `not_found` / missing epoch/turn -> 404 and invalid ref -> 400
    const missingEpochRecall = await fetch(
      `${daemon.endpoint.baseUrl}/api/recall`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ref: "epoch:missing-epoch-999" }),
      },
    );
    expect(missingEpochRecall.status).toBe(404);

    const badRefRecall = await fetch(`${daemon.endpoint.baseUrl}/api/recall`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ ref: "not-a-valid-ref" }),
    });
    expect(badRefRecall.status).toBe(400);

    // 6. `runScopedSseEffect` evicts slow consumers exceeding `maxBufferedBytes`
    let closeReason: string | undefined;
    let destroyed = false;
    let wroteOk = true;
    const rawFakeRes = {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      writeHead() {
        rawFakeRes.headersSent = true;
      },
      flushHeaders() {},
      write(chunk: string) {
        rawFakeRes.writableLength += Buffer.byteLength(chunk);
        return false;
      },
      end() {
        rawFakeRes.writableEnded = true;
      },
      destroy() {
        rawFakeRes.destroyed = true;
        destroyed = true;
      },
      once() {},
      off() {},
    };
    const fakeRes = rawFakeRes as unknown as http.ServerResponse;

    const reason = await daemon.runtime.runPromise(
      runScopedSseEffect(
        {
          res: fakeRes,
          keepaliveMs: 0,
          maxBufferedBytes: 64,
          onClose: (r) => {
            closeReason = r;
          },
        },
        (writer) => {
          wroteOk = writer.writeFrame({
            event: "bot_turn_event",
            data: { payload: "x".repeat(128) },
          });
          return daemon.kernel.resetTransportsEffect();
        },
      ),
    );
    expect(wroteOk).toBe(false);
    expect(reason).toBe("evicted");
    expect(destroyed).toBe(true);
    expect(closeReason).toBe("evicted");
  });
});
