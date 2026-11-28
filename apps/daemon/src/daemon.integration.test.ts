import { execFile } from "node:child_process";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mas-chat/config";
import { parseSseStream, type JsonObject } from "@mas-chat/protocol";
import { createGeminiBackend } from "@mas-chat/runtime-gemini";
import { createOpenAIBackend } from "@mas-chat/runtime-openai";
import { SessionStore } from "@mas-chat/storage";
import {
  DAEMON_LOCK_FILE,
  DaemonLeaseError,
  type DaemonEndpointMetadata,
} from "./lease.js";
import { startDaemonServer, type DaemonServerHandle } from "./server.js";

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
    const v3Store = new SessionStore(dataDir);
    await v3Store.ensureFormat();
    const legacySid = "s-legacy-v3";
    await v3Store.createSession(legacySid, {
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
    });
    await v3Store.beginTurn(
      legacySid,
      "t-v3-1",
      [{ role: "user", content: "v3 历史问题" }],
      {
        model: "gpt-6-astra",
        stream: true,
        store: false,
        background: true,
        tools: [],
      },
    );
    await v3Store.recordTurnOutput(legacySid, "t-v3-1", {
      status: "completed",
      items: [
        {
          id: "m1",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          status: "completed",
          content: [{ type: "output_text", text: "v3 历史回答", annotations: [] }],
        },
      ],
    });
    v3Store.close();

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

    // Unauthenticated /api/ping works, while /api/status rejects missing/wrong token (401), evil Origin (403), and DNS-rebinding Host (403)
    const pingRes = await fetch(`${daemon.endpoint.baseUrl}/api/ping`);
    expect(pingRes.status).toBe(200);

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

    // Malformed URI, unsafe IDs, invalid enums, and empty `say` prompts fail cleanly with 4xx without mutating SQLite!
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
    await daemon.kernel.botSupervisor.flushSidecars();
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
  });
});
