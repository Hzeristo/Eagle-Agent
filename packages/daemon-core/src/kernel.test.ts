import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mas-chat/config";
import {
  composeLocalToolHost,
  isCodedDomainError,
  type JsonObject,
  type NormalizedEvent,
} from "@mas-chat/protocol";
import { createOpenAIBackend } from "@mas-chat/runtime-openai";
import { createGeminiBackend } from "@mas-chat/runtime-gemini";
import { StateStore } from "@mas-chat/storage";
import { createWebToolPack } from "@mas-chat/web-tools";
import {
  createRecallToolPack,
  createWorkerToolPack,
  DAEMON_KERNEL_ERROR_CODES,
  DaemonKernel,
  DaemonKernelError,
  KERNEL_EVENT_KINDS,
  KernelEventBus,
} from "./index.js";

const tempDirs: string[] = [];
const activeKernels: DaemonKernel[] = [];

async function makeWorkspace(
  envOverrides: Record<string, string> = {},
): Promise<{ dir: string; config: ReturnType<typeof loadConfig> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "mas-chat-daemon-core-"));
  tempDirs.push(dir);
  const config = loadConfig({
    cwd: dir,
    envFileName: ".nonexistent.env",
    env: {
      MAS_CHAT_DATA_DIR: path.join(dir, ".chat-runtime-v2"),
      OPENAI_API_KEY: "test-openai-key",
      GEMINI_API_KEY: "test-gemini-key",
      OPENAI_TITLE_MODEL: "off",
      GEMINI_TITLE_MODEL: "off",
      ...envOverrides,
    },
  });
  return { dir, config };
}

async function drainEvents(
  events: AsyncIterable<NormalizedEvent>,
): Promise<NormalizedEvent[]> {
  const collected: NormalizedEvent[] = [];
  for await (const ev of events) {
    collected.push(ev);
  }
  return collected;
}

function extractUserTexts(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input
    .map((item) =>
      item &&
      typeof item === "object" &&
      typeof (item as { content?: unknown }).content === "string"
        ? ((item as { content: string }).content)
        : "",
    )
    .filter((s) => s.length > 0)
    .join("\n");
}

function openAITextEvents(
  responseId: string,
  text: string,
  usage = {
    input_tokens: 400,
    input_tokens_details: { cached_tokens: 200 },
    output_tokens: 80,
    output_tokens_details: { reasoning_tokens: 20 },
    total_tokens: 480,
  },
): JsonObject[] {
  const msg = {
    id: `msg_${responseId}`,
    type: "message",
    role: "assistant",
    phase: "final_answer",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return [
    {
      type: "response.created",
      sequence_number: 0,
      response: { id: responseId, status: "in_progress", output: [] },
    },
    {
      type: "response.output_text.delta",
      sequence_number: 1,
      output_index: 0,
      item_id: `msg_${responseId}`,
      delta: text,
    },
    {
      type: "response.output_item.done",
      sequence_number: 2,
      output_index: 0,
      item: msg,
    },
    {
      type: "response.completed",
      sequence_number: 3,
      response: {
        id: responseId,
        status: "completed",
        output: [msg],
        usage,
      },
    },
  ];
}

function openAIFunctionCallEvents(
  responseId: string,
  calls: ReadonlyArray<{ args: JsonObject; callId: string; name: string }>,
  usage?: JsonObject,
): JsonObject[] {
  const items = calls.map((c, idx) => ({
    id: `fc_${responseId}_${idx}`,
    type: "function_call",
    call_id: c.callId,
    name: c.name,
    arguments: JSON.stringify(c.args),
    status: "completed",
  }));
  return [
    {
      type: "response.created",
      sequence_number: 0,
      response: { id: responseId, status: "in_progress", output: [] },
    },
    ...items.map((item, idx) => ({
      type: "response.output_item.done",
      sequence_number: idx + 1,
      output_index: idx,
      item,
    })),
    {
      type: "response.completed",
      sequence_number: items.length + 1,
      response: {
        id: responseId,
        status: "completed",
        output: items,
        ...(usage ? { usage } : {}),
      },
    },
  ];
}

afterEach(async () => {
  for (const k of activeKernels.splice(0)) {
    await k.close();
  }
  StateStore.closeAll();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("@mas-chat/daemon-core Resident Multi-Bot & Event-Driven Kernel (Slice 3)", () => {
  it("keeps inspectStatus CQS-pure before init, freezes Epoch top-level instructions across turns, injects <board_delta>, and rolls over idle epochs", async () => {
    let clockMs = Date.parse("2026-11-27T08:00:00.000Z");
    const { config } = await makeWorkspace({
      MAS_CHAT_EPOCH_IDLE_ROLLOVER_MS: "3600000", // 1h
    });

    const capturedRequests: JsonObject[] = [];
    let reqSeq = 0;

    const kernel = new DaemonKernel(config, {
      now: () => new Date(clockMs),
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                capturedRequests.push(req as unknown as JsonObject);
                const id = `resp_${++reqSeq}`;
                return (async function* () {
                  for (const ev of openAITextEvents(id, `回复 #${reqSeq}`)) {
                    yield ev;
                  }
                })();
              },
              async resume() {
                throw new Error("unused");
              },
              async cancel() {
                throw new Error("unused");
              },
            },
          }),
        gemini: createGeminiBackend,
      },
    });
    activeKernels.push(kernel);

    // Pure CQS check: inspectStatus before initialize() creates zero files/directories!
    expect(kernel.inspectStatus()).toEqual({
      bootId: expect.any(String),
      boardRevision: 0,
      bots: [],
      jobs: [],
      dailyBackgroundCostUsd: 0,
      usageByRole: [],
      latestEventSeq: 0,
      oldestBufferedSeq: 1,
    });
    expect(existsSync(config.dataDirectory)).toBe(false);

    await kernel.initialize();
    await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });

    // Turn 1 of Epoch 1: freezes instructions at board rev="0"
    const turn1 = await kernel.botSupervisor.say("astra", "第一轮设定");
    await drainEvents(turn1.events);
    const epoch1Instructions = capturedRequests[0]!.instructions as string;
    expect(epoch1Instructions).toContain('<working_board rev="0">');
    expect(epoch1Instructions).toContain("<memory_index>");

    // User updates BOARD.md -> records `board_user_override` friction + advances board to rev=1
    await kernel.boardStore.patch({
      author: "user",
      section: "研究假设",
      sectionContent: "- [user] 改用双盲对照核验引文",
    });
    expect(
      kernel.stateStore
        .listUnconsumedFrictionEvents()
        .some((f) => f.kind === "board_user_override"),
    ).toBe(true);

    // Turn 2 (5 minutes later, same Epoch 1): top-level `instructions` is 100% byte-identical,
    // while `<board_delta rev="0->1">` arrives on the input tail!
    clockMs += 5 * 60 * 1000;
    const turn2 = await kernel.botSupervisor.say("astra", "继续推进第二轮");
    expect(turn2.epochId).toBe(turn1.epochId);
    await drainEvents(turn2.events);
    expect(capturedRequests[1]!.instructions).toBe(epoch1Instructions);
    const turn2UserText = (
      capturedRequests[1]!.input as Array<{ content?: unknown; role?: string }>
    )
      .filter((i) => i.role === "user" && typeof i.content === "string")
      .map((i) => i.content as string)
      .join("\n");
    expect(turn2UserText).toContain('<board_delta rev="0->1">');
    expect(turn2UserText).toContain("改用双盲对照核验引文");

    // Advance 2 hours + board edit -> triggers automatic Idle Epoch Rollover (`epoch_2`)!
    clockMs += 2 * 60 * 60 * 1000;
    await kernel.boardStore.patch({
      author: "user",
      section: "研究假设",
      sectionContent: "- [user] 改用双盲对照核验引文\n- [user] 新增第 3908 节核查",
    });

    const turn3 = await kernel.botSupervisor.say("astra", "两小时后回来继续");
    expect(turn3.epochId).not.toBe(turn1.epochId);
    await drainEvents(turn3.events);

    // Epoch 2 refreshed frozen top-level instructions to rev="2" and carried over prior turn cushion!
    expect(capturedRequests[2]!.instructions).toContain(
      '<working_board rev="2">',
    );
    expect(extractUserTexts(capturedRequests[2]!.input)).toContain(
      `<prior_epoch_cushion ref="epoch:${turn1.epochId}">`,
    );
  });

  it("enforces Bot maxToolRounds=6, Worker depth=1 & refs∪rubricRefs recall closure, and Inline & Spill deliverables", async () => {
    const { config } = await makeWorkspace();
    const capturedToolNamesByRole = new Map<"bot" | "worker", string[]>();
    let stepCounter = 0;

    const kernel = new DaemonKernel(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const rawTools = (req.tools ?? []) as Array<{
                  name?: string;
                  type: string;
                }>;
                const fnNames = rawTools
                  .filter((t) => t.type === "function" && t.name)
                  .map((t) => t.name!);
                const isWorkerReq = String(req.instructions ?? "").includes(
                  "<job_brief",
                );
                capturedToolNamesByRole.set(
                  isWorkerReq ? "worker" : "bot",
                  fnNames,
                );

                const inputStr = JSON.stringify(req.input);
                const userTexts = extractUserTexts(req.input);
                const id = `resp_w_${++stepCounter}`;

                // Worker behavior:
                if (isWorkerReq) {
                  // Round 1: Worker attempts unauthorized `mem:user.md`, authorized rubric `mem:topics/reading-craft.md`, and authorized `doc:snap3907#L1-L2`!
                  if (!inputStr.includes("function_call_output")) {
                    const events = openAIFunctionCallEvents(id, [
                      {
                        callId: "c_unauth",
                        name: "recall",
                        args: { ref: "mem:user.md" },
                      },
                      {
                        callId: "c_rubric",
                        name: "recall",
                        args: { ref: "mem:topics/reading-craft.md", limit: 400 },
                      },
                      {
                        callId: "c_doc",
                        name: "recall",
                        args: { ref: "doc:snap3907#L1-L2" },
                      },
                    ]);
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }

                  // Verify Worker received ref_not_authorized on user.md and succeeded on rubric + doc!
                  expect(inputStr).toContain("ref_not_authorized");
                  expect(inputStr).toContain("冬馬かずさは雪原を歩いた");

                  const longReport = `核查结论：第 3907 节第 1-2 行证实了雪原独行 [verified: doc:snap3907#L1-L2]。\n\n${"详细逐行对照证据段落。\n".repeat(300)}`;
                  const events = openAITextEvents(id, longReport);
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Follow-up Bot turn: recalls spilled job tail!
                if (userTexts.includes("<trigger_batch")) {
                  if (!inputStr.includes('"call_id":"c_recall_spill"')) {
                    const match = /recall\("(job:[^"]+)", offset=(\d+)\)/.exec(
                      userTexts,
                    );
                    expect(match).not.toBeNull();
                    const events = openAIFunctionCallEvents(id, [
                      {
                        callId: "c_recall_spill",
                        name: "recall",
                        args: {
                          ref: match![1]!,
                          offset: Number(match![2]!),
                        },
                      },
                    ]);
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }
                  const events = openAITextEvents(
                    id,
                    "已审阅完整后台报告并收口。",
                  );
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Resident Bot Turn 1: spawns Worker
                if (userTexts.includes("请派后台任务核查")) {
                  if (!inputStr.includes("function_call_output")) {
                    const events = openAIFunctionCallEvents(id, [
                      {
                        callId: "c_spawn",
                        name: "worker",
                        args: {
                          action: "spawn",
                          objective: "核查 doc:snap3907 雪原台词",
                          refs: ["doc:snap3907"],
                          rubric_refs: ["mem:topics/reading-craft.md"],
                        },
                      },
                    ]);
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }
                  const events = openAITextEvents(id, "已派发后台核查任务。");
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                const events = openAITextEvents(id, "已审阅完整后台报告并收口。");
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
              },
              async resume() {
                throw new Error("unused");
              },
              async cancel() {
                throw new Error("unused");
              },
            },
          }),
        gemini: createGeminiBackend,
      },
    });
    activeKernels.push(kernel);
    await kernel.initialize();

    // Seed a cached document in `web-documents` (`doc:snap3907`) and sensitive personal `user.md`
    await kernel.snapshotStore.save({
      document_id: "snap3907",
      source: "baka_tsuki",
      source_url: "https://www.baka-tsuki.org/project/index.php?title=WA2/3907",
      final_url: "https://www.baka-tsuki.org/project/index.php?title=WA2/3907",
      fetched_at: "2026-11-27T08:00:00.000Z",
      content_type: "text/html",
      source_bytes: 512,
      sha256: "abc",
      title: "WA2 Script 3907",
      headings: [],
      links: [],
      lines: [
        { text: "冬馬かずさは雪原を歩いた。" },
        { text: "白い息が空に溶けていく。" },
      ],
    });
    await kernel.memoryStore.writeManagedFile(
      "user.md",
      "# User Profile\n- Private preference that Workers must NEVER see.\n",
    );

    // Reject smuggling `mem:user.md` as a `rubricRef`!
    await expect(
      kernel.workerPool.dispatchJob({
        objective: "Attempt invalid rubric",
        refs: [],
        rubricRefs: ["mem:user.md"],
      }),
    ).rejects.toMatchObject({ code: "invalid_brief" });

    const bot = await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });
    expect(bot.maxToolRounds).toBe(6);

    // Bot Turn 1 spawns Worker
    const t1 = await kernel.botSupervisor.say("astra", "请派后台任务核查");
    await drainEvents(t1.events);

    await kernel.workerPool.waitForAllSettled();
    const jobs = kernel.stateStore.listJobs({ limit: 20 });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe("completed");
    expect(jobs[0]!.deliverableSpilledChars).toBeGreaterThan(0);

    // Verify Worker tool host NEVER exposed `worker`, `memory`, or `board` (depth = 1), whereas Bot gets all 6!
    expect(capturedToolNamesByRole.get("worker")).toEqual([
      "read_web",
      "baka_tsuki",
      "recall",
    ]);
    expect(capturedToolNamesByRole.get("bot")).toEqual(
      expect.arrayContaining([
        "read_web",
        "baka_tsuki",
        "memory",
        "board",
        "recall",
        "worker",
      ]),
    );

    // Verify `recall_hit` telemetry recorded across both `mem:*` and `doc:*` without double-counting!
    expect(
      kernel.stateStore.getRecallHitCounts().get("mem:topics/reading-craft.md"),
    ).toBe(1);
    expect(kernel.stateStore.getRecallHitCounts().get("doc:snap3907")).toBe(1);

    // Before Bot drains `<trigger_batch>`, no fake `delivers_to` edge exists yet!
    const jobRef = `job:${jobs[0]!.jobId}` as const;
    expect(
      kernel.stateStore
        .getOneHopRelatedRefs(jobRef)
        .filter((r) => r.startsWith("turn:")),
    ).toEqual([`turn:astra/${t1.turnId}`]);

    // Bot Turn 2 receives `<trigger_batch>` with Inline & Spill `<worker_deliverable>` and recalls spilled offset!
    const t2 = await kernel.botSupervisor.say("astra", "查看刚才的核查交付");
    await drainEvents(t2.events);

    // Verify `delivers_to` now points strictly to the REAL consuming Bot turn `turn:astra/${t2.turnId}`, and `job:*` recall_hit incremented!
    expect(kernel.stateStore.getOneHopRelatedRefs(jobRef)).toEqual(
      expect.arrayContaining([
        `turn:astra/${t1.turnId}`,
        `turn:astra/${t2.turnId}`,
      ]),
    );
    expect(kernel.stateStore.getRecallHitCounts().get(jobRef)).toBe(1);
  });

  it("routes M:N board#<slug> updates fast-path to running Workers, isolates double-blind twin jobs, and escalates [BLOCKED]", async () => {
    const { config } = await makeWorkspace();
    let releaseWorkerStep1!: () => void;
    const workerStep1Blocked = new Promise<void>((r) => {
      releaseWorkerStep1 = r;
    });
    let workerStarted!: () => void;
    const workerStartedPromise = new Promise<void>((r) => {
      workerStarted = r;
    });
    const workerContinuationInputs: string[] = [];
    const twinLiveStates: string[] = [];
    let callSeq = 0;

    const kernel = new DaemonKernel(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const id = `resp_m_${++callSeq}`;
                const inputJson = JSON.stringify(req.input);
                const userTexts = extractUserTexts(req.input);

                // Double-blind twin job check
                if (userTexts.includes("双盲核验任务")) {
                  twinLiveStates.push(userTexts);
                  const events = openAITextEvents(id, "双盲独立结论。");
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Blocked job check
                if (userTexts.includes("超出授权范围的任务")) {
                  const events = openAITextEvents(
                    id,
                    "[BLOCKED: 缺少 vault:lit/unpublished.pdf 挂载权限]",
                  );
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Subscribed running worker: Round 1 calls recall, pauses so board#focus mutates mid-step!
                if (!inputJson.includes("function_call_output")) {
                  workerStarted();
                  const events = openAIFunctionCallEvents(id, [
                    {
                      callId: "c_wait",
                      name: "recall",
                      args: { ref: "board#focus" },
                    },
                  ]);
                  return (async function* () {
                    yield events[0]!;
                    await workerStep1Blocked;
                    for (const ev of events.slice(1)) yield ev;
                  })();
                }

                workerContinuationInputs.push(userTexts);
                const events = openAITextEvents(id, "已对齐新前提完成核查。");
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();
    await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });

    await kernel.boardStore.patch({
      author: "astra",
      section: "Focus",
      sectionContent: "- [hypothesis: @astra] 初始假设 A",
    });

    const subscribedJob = await kernel.workerPool.dispatchJob({
      ownerBotId: "astra",
      objective: "依据 board#focus 推进查证",
      refs: ["board#focus"],
    });
    await workerStartedPromise;

    // Mutate `board#focus` while Worker is in-flight -> Fast-Path SubscriptionRouter injects `<scope_event scope="board#focus">` directly into Worker without waking Bot!
    await kernel.boardStore.patch({
      author: "user",
      section: "Focus",
      sectionContent: "- [user] 推翻假设 A，改为核查方向 B",
    });
    releaseWorkerStep1();

    const finishedSubJob = await kernel.workerPool.waitForJob(
      subscribedJob.jobId,
    );
    expect(finishedSubJob.status).toBe("completed");
    expect(workerContinuationInputs[0]).toContain('scope="board#focus"');
    expect(workerContinuationInputs[0]).toContain("改为核查方向 B");

    // Blocked escalation test
    const blockedJob = await kernel.workerPool.dispatchJob({
      ownerBotId: "astra",
      objective: "超出授权范围的任务",
      refs: [],
    });
    const finishedBlocked = await kernel.workerPool.waitForJob(
      blockedJob.jobId,
    );
    expect(finishedBlocked.status).toBe("blocked");
    expect(finishedBlocked.blockedReason).toContain("unpublished.pdf");
    expect(
      kernel.stateStore
        .listSignals({ targetKind: "bot", targetId: "astra", status: "pending" })
        .some((s) => s.kind === "worker_blocked"),
    ).toBe(true);

    // Double-blind `groupId` + `visibility: "isolated"` twin jobs
    const [twinA, twinB] = await Promise.all([
      kernel.workerPool.dispatchJob({
        jobId: "twin-a",
        objective: "双盲核验任务",
        groupId: "blind-pair-1",
        visibility: "isolated",
        refs: [],
      }),
      kernel.workerPool.dispatchJob({
        jobId: "twin-b",
        objective: "双盲核验任务",
        groupId: "blind-pair-1",
        visibility: "isolated",
        refs: [],
      }),
    ]);
    await Promise.all([
      kernel.workerPool.waitForJob(twinA.jobId),
      kernel.workerPool.waitForJob(twinB.jobId),
    ]);
    expect(twinLiveStates).toHaveLength(2);
    const stateA = twinLiveStates.find((s) => s.includes('job="twin-a"'))!;
    const stateB = twinLiveStates.find((s) => s.includes('job="twin-b"'))!;
    expect(stateA).toContain('<live_state mode="isolated" job="twin-a" />');
    expect(stateA).not.toContain("twin-b");
    expect(stateB).toContain('<live_state mode="isolated" job="twin-b" />');
    expect(stateB).not.toContain("twin-a");
  });

  it("enforces triple Worker circuit breakers (uncached tokens, loop breaker, daily USD cap + UTC midnight reset) and Watchdog orphan recovery", async () => {
    let clockMs = Date.parse("2026-11-27T23:50:00.000Z");
    const { config } = await makeWorkspace({
      MAS_CHAT_DAILY_WORKER_BUDGET_USD: "0.05",
    });
    let seq = 0;

    const cancelMock = vi.fn(async (responseId: string) => ({
      id: responseId,
      status: "cancelled",
      output: [],
    }));

    const kernel = new DaemonKernel(config, {
      now: () => new Date(clockMs),
      customRates: {
        "gpt-6-astra": {
          uncachedInputPerMillionUsd: 100.0, // high test rate so small tokens trip $0.05 cleanly
          cachedInputPerMillionUsd: 0.0,
          outputPerMillionUsd: 0.0,
        },
      },
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const id = `resp_cb_${++seq}`;
                const inputJson = JSON.stringify(req.input);

                // 1. Loop-breaker test: repeats identical recall call 4 times!
                if (inputJson.includes("死循环测试任务")) {
                  const events = openAIFunctionCallEvents(
                    id,
                    [
                      {
                        callId: `loop_${seq}`,
                        name: "recall",
                        args: { ref: "board#missing" },
                      },
                    ],
                    { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                  );
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // 2. Uncached token budget test: reports 600 uncached input tokens > 500 budget!
                if (inputJson.includes("超额未缓存预算任务")) {
                  if (!inputJson.includes("Uncached input token budget reached")) {
                    const events = openAIFunctionCallEvents(
                      id,
                      [
                        {
                          callId: `tok_${seq}`,
                          name: "recall",
                          args: { ref: "board#missing" },
                        },
                      ],
                      {
                        input_tokens: 600,
                        input_tokens_details: { cached_tokens: 0 },
                        output_tokens: 20,
                        total_tokens: 620,
                      },
                    );
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }
                  const events = openAITextEvents(
                    id,
                    "阶段性交付：未缓存预算触顶后收束总结。",
                    {
                      input_tokens: 50,
                      input_tokens_details: { cached_tokens: 0 },
                      output_tokens: 10,
                      output_tokens_details: { reasoning_tokens: 0 },
                      total_tokens: 60,
                    },
                  );
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                const events = openAITextEvents(id, "前台常驻回答正常。", {
                  input_tokens: 50,
                  input_tokens_details: { cached_tokens: 0 },
                  output_tokens: 10,
                  output_tokens_details: { reasoning_tokens: 0 },
                  total_tokens: 60,
                });
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
              },
              async resume() {
                throw new Error("unused");
              },
              cancel: cancelMock,
            },
          }),
        gemini: createGeminiBackend,
      },
    });
    activeKernels.push(kernel);
    await kernel.initialize();
    await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });

    // 1. Identical tool-call loop breaker aborts at streak === 4!
    const loopJob = await kernel.workerPool.dispatchJob({
      objective: "死循环测试任务",
      refs: ["board#missing"],
    });
    const settledLoop = await kernel.workerPool.waitForJob(loopJob.jobId);
    expect(settledLoop.status).toBe("cancelled");

    // 2. Uncached token budget ceiling seals job as `incomplete` AND spends $0.06 >= $0.05 daily cap!
    const heavyJob = await kernel.workerPool.dispatchJob({
      objective: "超额未缓存预算任务",
      refs: ["board#missing"],
      uncachedTokenBudget: 500,
    });
    const settledHeavy = await kernel.workerPool.waitForJob(heavyJob.jobId);
    expect(settledHeavy.status).toBe("incomplete");

    // 3. Daily background spend circuit breaker trips on next Worker dispatch, while foreground Bot still works!
    await expect(
      kernel.workerPool.dispatchJob({
        objective: "超日预算的新任务",
        refs: [],
      }),
    ).rejects.toThrow(DaemonKernelError);

    // Advance simulated clock across UTC midnight -> daily Worker budget resets deterministically!
    clockMs = Date.parse("2026-11-28T00:05:00.000Z");
    const nextDayJob = await kernel.workerPool.dispatchJob({
      objective: "跨 UTC 零点后的新任务",
      refs: [],
    });
    const settledNextDay = await kernel.workerPool.waitForJob(nextDayJob.jobId);
    expect(settledNextDay.status).toBe("completed");

    const fgTurn = await kernel.botSupervisor.say("astra", "前台仍然可用吗？");
    const fgEvents = await drainEvents(fgTurn.events);
    expect(fgEvents.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });

    // 4. Cold-start orphan reconciliation (`cancelOrphaned` + `failTurnIfActive`)
    const activeEpochId = kernel.stateStore.getBot("astra")!.activeEpochId!;
    await kernel.journalStore.beginTurn(
      activeEpochId,
      "orphan-bg-turn",
      [{ role: "user", content: "crashed mid-stream" }],
      {
        model: "gpt-6-astra",
        stream: true,
        store: false,
        background: true,
        tools: [],
      },
    );
    await kernel.journalStore.checkpointTurn(activeEpochId, "orphan-bg-turn", {
      responseId: "resp-orphan-99",
      status: "in_progress",
      flush: true,
    });

    const reconciled = await kernel.reconcileOrphans("cancel_all");
    expect(reconciled.cancelledBackgroundRuns).toEqual([activeEpochId]);
    expect(cancelMock).toHaveBeenCalledWith("resp-orphan-99");
  });

  it("captures Gear 1/3 friction events, consolidates via manual DreamRunner, and rolls back snapshot on Dream failure", async () => {
    const { config } = await makeWorkspace();
    let holdPhase0!: () => void;
    const phase0Gate = new Promise<void>((r) => {
      holdPhase0 = r;
    });
    let createdPhase0!: () => void;
    const phase0Ready = new Promise<void>((r) => {
      createdPhase0 = r;
    });
    let dreamShouldFail = false;
    let callIdx = 0;

    const kernel = new DaemonKernel(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req, signal) {
                const id = `resp_d_${++callIdx}`;
                const instructions = String(req.instructions ?? "");
                const inputJson = JSON.stringify(req.input);

                // Dream maintenance run
                if (instructions.includes("Cascading State Adjudication")) {
                  expect(inputJson).toContain("turn_coalesced");
                  if (dreamShouldFail) {
                    if (!inputJson.includes("function_call_output")) {
                      const events = openAIFunctionCallEvents(id, [
                        {
                          callId: "d_corrupt",
                          name: "write_memory_file",
                          args: {
                            path: "user.md",
                            content: "# Mutated Before Crash\n- Temporary edit\n",
                          },
                        },
                      ]);
                      return (async function* () {
                        for (const ev of events) yield ev;
                      })();
                    }
                    throw new Error("Simulated provider failure mid-Dream");
                  }

                  if (!inputJson.includes("function_call_output")) {
                    // Extract inbox note path from Dream brief
                    const inboxMatch = /- (inbox\/[^\s[]+\.md)/.exec(inputJson);
                    const calls: Array<{
                      args: JsonObject;
                      callId: string;
                      name: string;
                    }> = [
                      {
                        callId: "d_user",
                        name: "write_memory_file",
                        args: {
                          path: "user.md",
                          content:
                            "# User Profile\n\n- 偏好平实白描，2026-11-27 明确排斥心理学套话标签。\n",
                        },
                      },
                      {
                        callId: "d_router",
                        name: "write_memory_file",
                        args: {
                          path: "MEMORY.md",
                          content:
                            "# Memory Router\n\n- `topics/reading-craft.md`: 文本顺读核查与白描标尺。\n- `user.md`: 长期协作边界索引。\n",
                        },
                      },
                    ];
                    if (inboxMatch) {
                      calls.push({
                        callId: "d_rm_inbox",
                        name: "remove_inbox_note",
                        args: { path: inboxMatch[1]! },
                      });
                    }
                    const events = openAIFunctionCallEvents(id, calls);
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }

                  const events = openAITextEvents(id, "Dream consolidation completed.");
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Foreground Bot: first attempt blocks at Phase 0 (visibleChars === 0) so Gear 1 coalesce fires!
                if (
                  inputJson.includes("初始未想好提问") &&
                  !inputJson.includes("补充：请用平实白描")
                ) {
                  return (async function* () {
                    yield {
                      type: "response.created",
                      sequence_number: 0,
                      response: { id, status: "queued", output: [] },
                    };
                    createdPhase0();
                    await new Promise<void>((resolve, reject) => {
                      signal?.addEventListener(
                        "abort",
                        () => reject(new Error("aborted")),
                        { once: true },
                      );
                      void phase0Gate.then(resolve);
                    });
                  })();
                }

                const events = openAITextEvents(id, "合流后的精准回答。");
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();
    await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });

    // Append an inbox note + trigger Gear 1 `coalesce` on live Bot!
    await kernel.memoryStore.appendInboxNote({
      category: "feedback",
      slug: "no-psych-jargon",
      content: "不要贴依恋类型标签。",
      sourceSessionId: "astra",
      sourceTurnId: "t-prev",
    });

    const liveSay = await kernel.botSupervisor.say("astra", "初始未想好提问");
    const consuming = drainEvents(liveSay.events);
    await phase0Ready;

    const coalesceOutcome = await kernel.botSupervisor.interrupt("astra", {
      kind: "coalesce",
      mergedPrompt: "初始未想好提问（补充：请用平实白描）",
    });
    holdPhase0();
    expect(coalesceOutcome.kind).toBe("coalesced");
    await consuming;

    expect(
      kernel.stateStore
        .listUnconsumedFrictionEvents()
        .some((f) => f.kind === "turn_coalesced"),
    ).toBe(true);

    // 1. Test snapshot rollback when Dream fails mid-flight after mutating `user.md`!
    const originalUserMd = (await kernel.memoryStore.readSpan("user.md")).content;
    dreamShouldFail = true;
    await expect(
      kernel.dreamRunner.runDream({
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
      }),
    ).rejects.toThrow("Simulated provider failure");
    expect((await kernel.memoryStore.readSpan("user.md")).content).toBe(
      originalUserMd,
    );
    // Friction events remain unconsumed after rollback!
    expect(
      kernel.stateStore.listUnconsumedFrictionEvents().length,
    ).toBeGreaterThan(0);

    // 2. Successful manual Dream run consolidates inbox, updates user.md + MEMORY.md, consumes friction, & writes ledger.jsonl!
    dreamShouldFail = false;
    const dreamOutcome = await kernel.dreamRunner.runDream({
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });
    expect(dreamOutcome.modifiedFiles).toEqual(
      expect.arrayContaining(["user.md", "MEMORY.md"]),
    );
    expect(dreamOutcome.removedInboxNotes).toHaveLength(1);
    expect(dreamOutcome.consumedFrictionCount).toBeGreaterThanOrEqual(1);
    expect((await kernel.memoryStore.inspectIndex()).inbox).toEqual([]);
    expect(kernel.stateStore.listUnconsumedFrictionEvents()).toEqual([]);

    const ledgerRaw = await readFile(
      path.join(kernel.memoryStore.memoryRoot, ".dream", "ledger.jsonl"),
      "utf8",
    );
    expect(JSON.parse(ledgerRaw.trim())).toMatchObject({
      dreamId: dreamOutcome.dreamId,
      snapshotId: dreamOutcome.snapshotId,
    });
  });

  it("injects <trigger_batch> and <board_delta> mid-turn at STEP_BOUNDARY and harvests board/archive/*.md during Dream", async () => {
    const clock = () => new Date("2026-11-27T12:00:00.000Z");
    const { config } = await makeWorkspace();
    let releaseBotStep1!: () => void;
    const botStep1Gate = new Promise<void>((r) => {
      releaseBotStep1 = r;
    });
    let botStep1Started!: () => void;
    const botStep1Ready = new Promise<void>((r) => {
      botStep1Started = r;
    });
    const botContinuationUserTexts: string[] = [];
    const dreamInputs: string[] = [];
    let reqIdx = 0;

    const kernel = new DaemonKernel(config, {
      now: clock,
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const id = `resp_mid_${++reqIdx}`;
                const instructions = String(req.instructions ?? "");
                const inputJson = JSON.stringify(req.input);
                const userTexts = extractUserTexts(req.input);

                // Dream run inspecting archived board section via `read_board_archive`
                if (instructions.includes("Cascading State Adjudication")) {
                  dreamInputs.push(userTexts);
                  if (!inputJson.includes("function_call_output")) {
                    const events = openAIFunctionCallEvents(id, [
                      {
                        callId: "d_arch",
                        name: "read_board_archive",
                        args: { month: "2026-11" },
                      },
                    ]);
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }
                  expect(inputJson).toContain("阶段一已完成归档");
                  const events = openAITextEvents(id, "Archived board reviewed.");
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Resident Bot multi-step turn: pauses during Round 1 tool step so mid-turn steers arrive!
                if (!inputJson.includes("function_call_output")) {
                  const events = openAIFunctionCallEvents(id, [
                    {
                      callId: "b_idx",
                      name: "memory",
                      args: { action: "index" },
                    },
                  ]);
                  return (async function* () {
                    yield events[0]!;
                    botStep1Started();
                    await botStep1Gate;
                    for (const ev of events.slice(1)) yield ev;
                  })();
                }

                botContinuationUserTexts.push(userTexts);
                const events = openAITextEvents(
                  id,
                  "已在步间合并最新白板与后台通知。",
                );
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();
    await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });

    const liveTurn = await kernel.botSupervisor.say("astra", "执行多步检视");
    const draining = drainEvents(liveTurn.events);
    await botStep1Ready;

    // While Astra is mid-turn: (1) enqueue a `notify` worker signal, (2) patch BOARD.md!
    kernel.triggerBatcher.enqueueBotSignal({
      source: "worker",
      kind: "worker_deliverable",
      targetBotId: "astra",
      deliveryPolicy: "notify",
      ref: "job:mid-flight-1",
      payload: {
        jobId: "mid-flight-1",
        formattedBlock:
          '<worker_deliverable job="mid-flight-1" status="completed">中途送达结论</worker_deliverable>',
      },
    });
    await kernel.boardStore.patch({
      author: "user",
      section: "阶段结论",
      sectionContent: "- [user] 阶段一已完成归档",
    });

    releaseBotStep1();
    await draining;

    // Both `<trigger_batch>` and `<board_delta>` landed mid-turn at STEP_BOUNDARY, and `delivers_to` bound to `liveTurn.turnId`!
    expect(botContinuationUserTexts).toHaveLength(1);
    expect(botContinuationUserTexts[0]).toContain("<trigger_batch");
    expect(botContinuationUserTexts[0]).toContain("中途送达结论");
    expect(botContinuationUserTexts[0]).toContain("<board_delta");
    expect(botContinuationUserTexts[0]).toContain("阶段一已完成归档");
    expect(kernel.stateStore.getOneHopRelatedRefs("job:mid-flight-1")).toContain(
      `turn:astra/${liveTurn.turnId}`,
    );
    expect(
      kernel.stateStore.getEpoch(liveTurn.epochId)?.seenBoardRev,
    ).toBe(kernel.stateStore.getCurrentBoardRevision());

    // Archive the board section and verify Dream harvests `board/archive/2026-11.md` without creating any v3 `index.sqlite`!
    await kernel.boardStore.archiveSection({
      section: "阶段结论",
      author: "astra",
      now: clock(),
    });
    await kernel.dreamRunner.runDream({
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });
    expect(dreamInputs[0]).toContain("archive:2026-11");
    expect(dreamInputs[0]).toContain("阶段结论");
    expect(existsSync(path.join(config.dataDirectory, "index.sqlite"))).toBe(
      false,
    );
  });

  it("exposes transparent Tool Hub catalogs/stubs, authorizes run-minted doc: refs dynamically, and recalls artifact: slices", async () => {
    const { config } = await makeWorkspace({ MAS_CHAT_BACKEND: "openai" });
    const webDocsDir = path.join(config.dataDirectory, "web-documents");
    const mockWebPack = createWebToolPack(
      { directory: webDocsDir },
      {
        download: async (url) => ({
          url: url.href,
          contentType: "text/plain; charset=utf-8",
          body: Buffer.from("Metric Alpha: 98.4%\nMetric Beta: 41.2%\nNote: verified"),
        }),
      },
    );

    let stepSeq = 0;
    let capturedRound2Outputs = "";

    const kernel = new DaemonKernel(config, {
      extraToolPacks: [mockWebPack],
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const id = `resp_hub_${++stepSeq}`;
                const inputJson = JSON.stringify(req.input);

                // Round 1: Worker fetches URL via `read_web` (no `doc:*` was in initial JobBrief.refs!)
                if (!inputJson.includes("function_call_output")) {
                  const events = openAIFunctionCallEvents(id, [
                    {
                      callId: "w_fetch_1",
                      name: "read_web",
                      args: { urls: ["https://example.com/metrics"] },
                    },
                  ]);
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Round 2: Extract `doc:<id>` from Round 1 output, then recall:
                // (a) newly minted `doc:<id>#L1-L2`, (b) authorized `artifact:job-mint-1/summary.csv#L1-L2`,
                // and (c) unauthorized `mem:user.md` (must remain blocked!)
                if (!inputJson.includes("recall_minted_doc")) {
                  const docRefMatch = /doc:[0-9a-f]{16}/.exec(inputJson);
                  expect(docRefMatch).not.toBeNull();
                  const mintedDocRef = docRefMatch![0]!;
                  const events = openAIFunctionCallEvents(id, [
                    {
                      callId: "recall_minted_doc",
                      name: "recall",
                      args: { ref: `${mintedDocRef}#L1-L2` },
                    },
                    {
                      callId: "recall_artifact",
                      name: "recall",
                      args: { ref: "artifact:job-mint-1/summary.csv#L1-L2" },
                    },
                    {
                      callId: "recall_forbidden_mem",
                      name: "recall",
                      args: { ref: "mem:user.md" },
                    },
                  ]);
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                capturedRound2Outputs = inputJson;
                const events = openAITextEvents(
                  id,
                  "核查闭环：已联合复核 doc 快照与 artifact:job-mint-1/summary.csv。",
                );
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();

    // 1. Inspect CQS-pure Tool Hub catalogs & compiled Python stubs for Bot vs Worker!
    const botCatalog = kernel.backends.describeToolCatalogForRole({
      provider: "openai",
      actor: "bot",
    });
    expect(botCatalog.sdkOperations.map((op) => op.id)).toEqual(
      expect.arrayContaining([
        "read_web",
        "baka_tsuki_search",
        "baka_tsuki_index",
        "baka_tsuki_read",
        "memory_index",
        "memory_read",
        "memory_search",
        "board_read",
        "worker_status",
        "recall",
      ]),
    );
    expect(botCatalog.sdkOperations.map((op) => op.id)).not.toEqual(
      expect.arrayContaining(["memory_note", "board_patch", "worker_spawn"]),
    );

    const workerPyStubs = kernel.backends.compileSdkStubsForRole(
      {
        provider: "openai",
        actor: "worker",
        exposureOverrides: { baka_tsuki: "sdk_only" },
      },
      "python",
    );
    expect(workerPyStubs).toContain("def read_web(");
    expect(workerPyStubs).toContain("def baka_tsuki_read(");
    expect(workerPyStubs).toContain("def recall(");
    expect(workerPyStubs).not.toContain("memory_read");
    expect(workerPyStubs).not.toContain("board_read");

    // 2. Stage an artifact file under `<dataDirectory>/artifacts/job-mint-1/summary.csv`
    const artifactDir = path.join(config.dataDirectory, "artifacts", "job-mint-1");
    await mkdir(artifactDir, { recursive: true });
    await writeFile(
      path.join(artifactDir, "summary.csv"),
      "col,val\nalpha,98.4\nbeta,41.2\n",
      "utf8",
    );

    // Objective `sandbox_artifact` capability is permitted on Workers, while `personal_memory` is forbidden!
    await expect(
      kernel.workerPool.dispatchJob({
        objective: "非法请求个人记忆权限",
        allowedCapabilities: ["public_web", "personal_memory"],
      }),
    ).rejects.toThrow(DaemonKernelError);

    const job = await kernel.workerPool.dispatchJob({
      jobId: "job-mint-1",
      objective: "抓取指标页并与产物表格对勘",
      allowedCapabilities: ["public_web", "graph_recall", "sandbox_artifact"],
      refs: ["artifact:job-mint-1/summary.csv"],
    });
    const settled = await kernel.workerPool.waitForJob(job.jobId);
    expect(settled.status).toBe("completed");

    // Both run-minted `doc:<id>#L1-L2` AND `artifact:job-mint-1/summary.csv#L1-L2` succeeded, while `mem:user.md` was denied!
    expect(capturedRound2Outputs).toContain("Metric Alpha: 98.4%");
    expect(capturedRound2Outputs).toContain("1: col,val");
    expect(capturedRound2Outputs).toContain("2: alpha,98.4");
    expect(capturedRound2Outputs).toContain("ref_not_authorized");

    // Run-minted `doc:<id>` was automatically recorded in `entity_edges` under `job:job-mint-1`!
    const jobNeighbors = kernel.stateStore.getOneHopRelatedRefs("job:job-mint-1");
    expect(jobNeighbors.some((r) => r.startsWith("doc:"))).toBe(true);
    expect(jobNeighbors).toContain("artifact:job-mint-1/summary.csv");
  });

  it("self-classifies all DaemonKernelError codes via CodedDomainError and bounds KernelEventBus as an O(1) circular ring", () => {
    const expectedCategories: Record<
      (typeof DAEMON_KERNEL_ERROR_CODES)[number],
      string
    > = {
      unknown_bot: "not_found",
      unknown_job: "not_found",
      unknown_epoch: "not_found",
      ref_not_authorized: "forbidden",
      bot_busy: "conflict",
      job_not_active: "conflict",
      dream_locked: "conflict",
      daily_budget_exceeded: "rate_limited",
      invalid_brief: "bad_request",
      invalid_arguments: "bad_request",
      dream_disabled: "bad_request",
    };

    for (const code of DAEMON_KERNEL_ERROR_CODES) {
      const err = new DaemonKernelError(code, `test ${code}`);
      expect(isCodedDomainError(err)).toBe(true);
      expect(err.domainCategory).toBe(expectedCategories[code]);
    }

    expect(KERNEL_EVENT_KINDS).toHaveLength(7);
    const bus = new KernelEventBus({ maxRetained: 3 });
    for (let i = 1; i <= 5; i += 1) {
      bus.publish({ kind: "board_updated", payload: { step: i } });
    }
    expect(bus.latestSeq).toBe(5);
    expect(bus.replayAfter(0).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(bus.replayAfter(3).map((e) => e.seq)).toEqual([4, 5]);
  });

  it("drains BotSupervisor.say() eagerly when .events is unconsumed (P0-5), guards PreparedBotTurn preflight (P1-8), and rolls over idle binding changes", async () => {
    const { config } = await makeWorkspace({
      GEMINI_API_KEY: "",
    });
    let callSeq = 0;

    const kernel = new DaemonKernel(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create() {
                const id = `resp_unconsumed_${++callSeq}`;
                const events = openAITextEvents(id, `回答 #${callSeq}`);
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();

    const bot = await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });
    const firstEpochId = bot.activeEpochId!;

    // Call `say()` WITHOUT ever iterating `.events` -> background pump MUST still seal `turns.jsonl` and clear `bot_busy`!
    const unconsumed = await kernel.botSupervisor.say("astra", "unconsumed");
    expect(unconsumed.epochId).toBe(firstEpochId);

    await vi.waitFor(() => {
      expect(kernel.botSupervisor.isBotRunning("astra")).toBe(false);
    });
    expect(kernel.stateStore.getEpoch(firstEpochId)?.turnCount).toBe(1);

    // Subsequent `say("astra", "second")` MUST succeed cleanly without `bot_busy`!
    const second = await kernel.botSupervisor.say("astra", "second");
    const secondEvents = await drainEvents(second.events);
    expect(secondEvents.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(kernel.stateStore.getEpoch(firstEpochId)?.turnCount).toBe(2);

    // Idle `ensureBot` with changed binding rolls over active epoch to a fresh epoch!
    const rebound = await kernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: {
        provider: "gemini",
        api: "interactions",
        model: "gemini-4-argon",
      },
    });
    expect(rebound.activeEpochId).not.toBe(firstEpochId);
    expect(kernel.stateStore.getEpoch(firstEpochId)?.status).toBe("rolled_over");

    // `PreparedBotTurn` preflight checks missing GEMINI_API_KEY BEFORE draining pending signals!
    kernel.triggerBatcher.enqueueBotSignal({
      source: "worker",
      kind: "worker_deliverable",
      targetBotId: "astra",
      deliveryPolicy: "notify",
      ref: "job:keep-pending",
      payload: { message: "must not be lost on preflight failure" },
    });
    await expect(
      kernel.botSupervisor.say("astra", "will fail credential check"),
    ).rejects.toThrow();
    const pendingAfterFailedPreflight = kernel.stateStore.listSignals({
      targetKind: "bot",
      targetId: "astra",
      status: "pending",
    });
    expect(pendingAfterFailedPreflight).toHaveLength(1);
  });

  it("distinguishes paginated recall offsets without false watchdog kills while stopping 4x identical recall loops (P0-1)", async () => {
    const { config } = await makeWorkspace({ MAS_CHAT_BACKEND: "openai" });
    let reqIdx = 0;

    const kernel = new DaemonKernel(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const id = `resp_wd_${++reqIdx}`;
                const inputStr = JSON.stringify(req.input);

                // Case 1: Worker paginates 5 distinct `offset` slices (`0, 200, 400, 600, 800`)!
                if (inputStr.includes("分页顺读任务")) {
                  const offsets = [0, 200, 400, 600, 800];
                  const doneCount = offsets.filter((off) =>
                    inputStr.includes(`"call_id":"page_${off}"`),
                  ).length;
                  if (doneCount < offsets.length) {
                    const nextOff = offsets[doneCount]!;
                    const events = openAIFunctionCallEvents(id, [
                      {
                        callId: `page_${nextOff}`,
                        name: "recall",
                        args: {
                          ref: "doc:long-doc",
                          offset: nextOff,
                          limit: 200,
                        },
                      },
                    ]);
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }
                  const events = openAITextEvents(
                    id,
                    "已完成全部 5 段分页顺读核查。",
                  );
                  return (async function* () {
                    for (const ev of events) yield ev;
                  })();
                }

                // Case 2: Worker repeats exact same `recall({ ref: "board#focus" })` 4 times!
                const events = openAIFunctionCallEvents(id, [
                  {
                    callId: `dup_${reqIdx}`,
                    name: "recall",
                    args: { ref: "board#focus" },
                  },
                ]);
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();

    await kernel.snapshotStore.save({
      document_id: "long-doc",
      source: "baka_tsuki",
      source_url: "https://example.com/long",
      final_url: "https://example.com/long",
      fetched_at: "2026-11-28T00:00:00.000Z",
      content_type: "text/plain",
      source_bytes: 2_048,
      sha256: "longhash",
      title: "Long Document",
      headings: [],
      links: [],
      lines: Array.from({ length: 60 }, (_, idx) => ({
        text: `Line ${idx + 1}: ${"content ".repeat(6)}`,
      })),
    });
    await kernel.boardStore.patch({
      author: "user",
      section: "Focus",
      sectionContent: "- 聚焦核查条目",
    });

    // ① 5 paginated `recall` calls with distinct offsets complete with 0 false kills!
    const paginatedJob = await kernel.workerPool.dispatchJob({
      objective: "分页顺读任务",
      refs: ["doc:long-doc"],
    });
    const settledPaginated = await kernel.workerPool.waitForJob(
      paginatedJob.jobId,
    );
    expect(settledPaginated.status).toBe("completed");
    expect(settledPaginated.deliverableSummary).toContain("5 段分页顺读");

    // ② 4 identical `recall({ ref: "board#focus" })` calls are deterministically stopped by watchdog!
    const loopingJob = await kernel.workerPool.dispatchJob({
      objective: "重复读取同一锚点",
      refs: ["board#focus"],
    });
    const settledLooping = await kernel.workerPool.waitForJob(loopingJob.jobId);
    expect(settledLooping.status).toBe("cancelled");
  });

  it("closes the Worker inspectRun cancellation gap (P0-4), validates recall/worker schemas with validateReturns=true, and fails closed on #bad anchors", async () => {
    const { config } = await makeWorkspace({ MAS_CHAT_BACKEND: "openai" });
    let backendStartCount = 0;

    const kernel = new DaemonKernel(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create() {
                backendStartCount += 1;
                const events = openAITextEvents("resp_z", "done");
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();

    // Pause `journalStore.inspectRun` for `gap-job-1` to force `cancelJob` into the pre-`backend.start` window!
    const origInspect = kernel.journalStore.inspectRun.bind(kernel.journalStore);
    let enteredInspect!: () => void;
    const enteredInspectPromise = new Promise<void>((r) => {
      enteredInspect = r;
    });
    let releaseInspect!: () => void;
    const releaseInspectPromise = new Promise<void>((r) => {
      releaseInspect = r;
    });
    const inspectSpy = vi
      .spyOn(kernel.journalStore, "inspectRun")
      .mockImplementation(async (runId: string) => {
        if (runId === "gap-job-1") {
          enteredInspect();
          await releaseInspectPromise;
        }
        return origInspect(runId);
      });

    const dispatched = await kernel.workerPool.dispatchJob({
      jobId: "gap-job-1",
      objective: "测试 inspectRun 期间零盲窗取消",
      refs: [],
    });
    expect(dispatched.jobId).toBe("gap-job-1");
    await enteredInspectPromise;

    const cancelPromise = kernel.workerPool.cancelJob("gap-job-1");
    releaseInspect();
    const cancelled = await cancelPromise;
    inspectSpy.mockRestore();

    expect(cancelled.status).toBe("cancelled");
    expect(backendStartCount).toBe(0);

    // Validate `recall` and `worker` tool packs under `validateReturns: true` + fail-closed `#bad` anchors!
    await kernel.snapshotStore.save({
      document_id: "snapvalid",
      source: "baka_tsuki",
      source_url: "https://example.com/v",
      final_url: "https://example.com/v",
      fetched_at: "2026-11-28T00:00:00.000Z",
      content_type: "text/plain",
      source_bytes: 64,
      sha256: "vhash",
      title: "Valid Doc",
      headings: [],
      links: [],
      lines: [{ text: "Alpha" }, { text: "Beta" }],
    });
    const artDir = path.join(config.dataDirectory, "artifacts", "owner-1");
    await mkdir(artDir, { recursive: true });
    await writeFile(path.join(artDir, "out.txt"), "Row1\nRow2\n", "utf8");

    const strictHost = composeLocalToolHost(
      [
        createRecallToolPack({
          dataDirectory: config.dataDirectory,
          stateStore: kernel.stateStore,
          journalStore: kernel.journalStore,
          memoryStore: kernel.memoryStore,
          boardStore: kernel.boardStore,
          snapshotStore: kernel.snapshotStore,
        }),
        createWorkerToolPack(kernel.workerPool, kernel.stateStore),
      ],
      { validateReturns: true },
    );

    const okDoc = await strictHost.execute(
      "recall",
      { ref: "doc:snapvalid#L1-L2" },
      "inv-1",
    );
    expect(okDoc.ok).toBe(true);

    const badDocAnchor = await strictHost.execute(
      "recall",
      { ref: "doc:snapvalid#bad" },
      "inv-2",
    );
    expect(badDocAnchor).toMatchObject({ ok: false });

    const badArtifactAnchor = await strictHost.execute(
      "recall",
      { ref: "artifact:owner-1/out.txt#L5-L2" },
      "inv-3",
    );
    expect(badArtifactAnchor).toMatchObject({ ok: false });

    const spawned = await strictHost.execute(
      "worker",
      { action: "spawn", objective: "验证返回契约" },
      "inv-4",
    );
    expect(spawned.ok).toBe(true);
    await kernel.workerPool.waitForJob(String(spawned.job_id));

    const singleStatus = await strictHost.execute(
      "worker",
      { action: "status", job_id: String(spawned.job_id) },
      "inv-5",
    );
    expect(singleStatus.ok).toBe(true);

    const listStatus = await strictHost.execute(
      "worker",
      { action: "status" },
      "inv-6",
    );
    expect(listStatus.ok).toBe(true);

    // Idempotent `recordDeliverableDisposition` only records friction once!
    const beforeDispFriction = kernel.stateStore
      .listUnconsumedFrictionEvents()
      .filter((f) => f.kind === "deliverable_disposition").length;
    kernel.workerPool.recordDeliverableDisposition(
      String(spawned.job_id),
      "adopted",
    );
    kernel.workerPool.recordDeliverableDisposition(
      String(spawned.job_id),
      "adopted",
    );
    const afterDispFriction = kernel.stateStore
      .listUnconsumedFrictionEvents()
      .filter((f) => f.kind === "deliverable_disposition").length;
    expect(afterDispFriction - beforeDispFriction).toBe(1);
  });

  it("slices CJK board archives by UTF-8 bytes, consumes only <=200 prompted friction events, and protects concurrent inbox notes on Dream rollback (P0-3)", async () => {
    const clock = () => new Date("2026-11-28T06:00:00.000Z");
    const { config } = await makeWorkspace();
    const dreamPrompts: string[] = [];
    let failDreamWithConcurrentInbox = false;
    let concurrentRemoveAttemptResult = "";
    let callCounter = 0;

    const kernel = new DaemonKernel(config, {
      now: clock,
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create(req) {
                const id = `resp_p03_${++callCounter}`;
                const inputStr = JSON.stringify(req.input);
                const userTexts = extractUserTexts(req.input);
                dreamPrompts.push(userTexts);

                if (failDreamWithConcurrentInbox) {
                  if (!inputStr.includes("function_call_output")) {
                    // Concurrent note arrives AFTER Dream took its pre-write snapshot!
                    const liveNote = await kernel.memoryStore.appendInboxNote({
                      category: "project",
                      slug: "concurrent-live-note",
                      content: "Dream 运行期间并发写入的新鲜笔记，严禁被回滚抹除。",
                      now: clock(),
                    });
                    const preNoteMatch = /- (inbox\/[^\s[]*pre-existing[^\s[]*\.md)/.exec(
                      userTexts,
                    );
                    expect(preNoteMatch).not.toBeNull();
                    const events = openAIFunctionCallEvents(id, [
                      {
                        callId: "rm_concurrent",
                        name: "remove_inbox_note",
                        args: { path: liveNote.path },
                      },
                      {
                        callId: "rm_pre",
                        name: "remove_inbox_note",
                        args: { path: preNoteMatch![1]! },
                      },
                      {
                        callId: "mut_user",
                        name: "write_memory_file",
                        args: {
                          path: "user.md",
                          content: "# Corrupted Mid-Dream\n- temporary\n",
                        },
                      },
                    ]);
                    return (async function* () {
                      for (const ev of events) yield ev;
                    })();
                  }
                  concurrentRemoveAttemptResult = inputStr;
                  throw new Error("Simulated mid-Dream crash");
                }

                const events = openAITextEvents(id, "Dream pass ok.");
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(kernel);
    await kernel.initialize();

    // 1. Archive CJK Section 1 + record 230 non-recall_hit friction events!
    await kernel.boardStore.patch({
      author: "astra",
      section: "雪原第一考证",
      sectionContent: "- 冬马和纱在斯特拉斯堡机场的台词逐字比对完成。",
    });
    await kernel.boardStore.archiveSection({
      section: "雪原第一考证",
      author: "astra",
      now: clock(),
    });

    for (let i = 1; i <= 230; i += 1) {
      kernel.stateStore.recordFrictionEvent({
        kind: "step_preempted",
        actorId: "astra",
        detail: { idx: i },
      });
    }

    const dream1 = await kernel.dreamRunner.runDream({
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });
    // Exactly 200 prompted events consumed; overflow 30 remain unconsumed!
    expect(dream1.consumedFrictionCount).toBe(200);
    expect(kernel.stateStore.listUnconsumedFrictionEvents(500)).toHaveLength(30);
    expect(dreamPrompts[0]).toContain("雪原第一考证");

    // 2. Append CJK Section 2 to the SAME monthly archive file (`2026-11.md`) -> UTF-8 byte tail must capture Section 2!
    await kernel.boardStore.patch({
      author: "astra",
      section: "春希视角盲区补考",
      sectionContent: "- 北原春希独白与实际行动的时间线错位核实。",
    });
    await kernel.boardStore.archiveSection({
      section: "春希视角盲区补考",
      author: "astra",
      now: clock(),
    });

    const dream2 = await kernel.dreamRunner.runDream({
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });
    expect(dream2.consumedFrictionCount).toBe(30);
    expect(kernel.stateStore.listUnconsumedFrictionEvents(500)).toHaveLength(0);
    expect(dreamPrompts[1]).toContain("春希视角盲区补考");

    // 3. Pre-existing inbox note + concurrent inbox note during failed Dream run:
    const baselineUserMd = (await kernel.memoryStore.readSpan("user.md")).content;
    const preNote = await kernel.memoryStore.appendInboxNote({
      category: "feedback",
      slug: "pre-existing-note",
      content: "快照前已存在的待整合笔记。",
      now: clock(),
    });

    failDreamWithConcurrentInbox = true;
    await expect(
      kernel.dreamRunner.runDream({
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
      }),
    ).rejects.toThrow("Simulated mid-Dream crash");

    expect(concurrentRemoveAttemptResult).toContain("inbox_note_not_in_snapshot");
    expect((await kernel.memoryStore.readSpan("user.md")).content).toBe(
      baselineUserMd,
    );
    const inboxPathsAfterRollback = (
      await kernel.memoryStore.inspectIndex()
    ).inbox.map((n) => n.path);
    expect(inboxPathsAfterRollback).toContain(preNote.path);
    expect(
      inboxPathsAfterRollback.some((p) => p.includes("concurrent-live-note")),
    ).toBe(true);
  });

  it("reconciles leftover inflight.json with null activeTurnId, sweeps orphaned job subscriptions, and resumes queued jobs on initialize()", async () => {
    const { config } = await makeWorkspace();

    // Kernel 1 stages a queued job + an epoch with leftover `inflight.json` whose `activeTurnId` was cleared in SQLite
    const seedKernel = new DaemonKernel(config);
    await seedKernel.initialize();
    const bot = await seedKernel.botSupervisor.ensureBot({
      botId: "astra",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    });
    const epochId = bot.activeEpochId!;
    await seedKernel.journalStore.beginTurn(
      epochId,
      "dangling-fg-turn",
      [{ role: "user", content: "dangling" }],
      {
        model: "gpt-6-astra",
        stream: true,
        store: false,
        background: false,
        tools: [],
      },
    );
    seedKernel.stateStore.updateEpoch(epochId, { activeTurnId: null });

    // Seed a queued job on disk + SQLite without pumping it yet, plus an orphaned job subscription
    const queuedDir = seedKernel.journalStore.jobDirectory("queued-on-boot");
    await mkdir(queuedDir, { recursive: true });
    await seedKernel.journalStore.createRunJournal(
      "queued-on-boot",
      { provider: "openai", api: "responses", model: "gpt-6-astra" },
      { directory: queuedDir },
    );
    seedKernel.stateStore.createJob({
      jobId: "queued-on-boot",
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
      brief: { objective: "启动后自动恢复执行队列任务", refs: [] },
      seenBoardRev: 0,
    });
    seedKernel.stateStore.addSubscriptions("job", "ghost-job", ["board#focus"]);
    await seedKernel.close();

    // Kernel 2 boots on the same directory -> reconciles dangling inflight.json, sweeps ghost-job subscription, AND executes `queued-on-boot`!
    const bootedKernel = new DaemonKernel(config, {
      backends: {
        openai: (oaCfg, deps) =>
          createOpenAIBackend(oaCfg, {
            ...deps,
            transport: {
              async create() {
                const events = openAITextEvents(
                  "resp_resumed",
                  "重启后自动消费队列完成。",
                );
                return (async function* () {
                  for (const ev of events) yield ev;
                })();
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
    activeKernels.push(bootedKernel);

    const summary = await bootedKernel.initialize();
    expect(summary.failedUnrecoverableRuns).toContain(epochId);
    expect(
      bootedKernel.stateStore.listSubscribersForScope("board#focus"),
    ).toEqual([]);

    const resumed = await bootedKernel.workerPool.waitForJob("queued-on-boot");
    expect(resumed.status).toBe("completed");
    expect(resumed.deliverableSummary).toContain("重启后自动消费队列完成");
  });

  it("enforces symmetric ambient provider resolution, gates recall_hit strictly to bot|worker, seals orphans without credentials, and tracks bootId/oldestBufferedSeq/signal counts", async () => {
    // 1. Ambiguous dual-key workspace with 0 bots fails closed instead of implicitly picking openai!
    const { config: ambiguousCfg } = await makeWorkspace();
    const ambiguousKernel = new DaemonKernel(ambiguousCfg);
    activeKernels.push(ambiguousKernel);
    await ambiguousKernel.initialize();
    await expect(
      ambiguousKernel.workerPool.dispatchJob({
        objective: "Ambiguous ownerless worker",
        refs: [],
      }),
    ).rejects.toThrow(/Select openai or gemini explicitly/i);

    // 2. Gemini-only workspace dispatches ownerless Worker & Dream on gemini, and user/dream reads record 0 recall_hit!
    const { config: geminiOnlyCfg, dir: geminiDir } = await makeWorkspace({
      OPENAI_API_KEY: "",
      GEMINI_API_KEY: "test-gemini-only-key",
    });
    const geminiKernel = new DaemonKernel(geminiOnlyCfg, {
      backends: {
        openai: createOpenAIBackend,
        gemini: (gemCfg, deps) =>
          createGeminiBackend(gemCfg, {
            ...deps,
            transport: {
              async create() {
                return (async function* () {
                  yield {
                    event_type: "interaction.created",
                    event_id: "ev_1",
                    interaction: { id: "int_gem_1", status: "in_progress" },
                  };
                  yield {
                    event_type: "step.start",
                    event_id: "ev_2",
                    index: 0,
                    step: {
                      type: "model_output",
                      content: [
                        { type: "text", text: "Gemini ownerless job & dream ok." },
                      ],
                    },
                  };
                  yield {
                    event_type: "step.stop",
                    event_id: "ev_3",
                    index: 0,
                  };
                  yield {
                    event_type: "interaction.completed",
                    event_id: "ev_4",
                    interaction: {
                      id: "int_gem_1",
                      status: "completed",
                      usage: {
                        total_input_tokens: 10,
                        total_output_tokens: 5,
                        total_tokens: 15,
                      },
                    },
                  };
                })();
              },
              async retrieve(id) {
                return { id, status: "completed", outputs: [] };
              },
              async resume() {
                throw new Error("unused");
              },
              async cancel(id) {
                return { id, status: "cancelled", outputs: [] };
              },
            },
          }),
      },
    });
    activeKernels.push(geminiKernel);
    await geminiKernel.initialize();

    await geminiKernel.memoryStore.writeManagedFile(
      "topics/check.md",
      "---\nkind: topic\nsummary: Check topic\nupdatedAt: 2026-11-28\n---\n# Check\nBody line.\n",
    );
    await geminiKernel.boardStore.patch({
      author: "astra",
      section: "Focus",
      sectionContent: "- Focus item",
    });

    // User recall & Dream read_memory must NOT record recall_hit friction!
    const userRecall = await geminiKernel.recall({ ref: "mem:topics/check.md" });
    expect(userRecall.ok).toBe(true);
    const userBoardRecall = await geminiKernel.recall({ ref: "board#focus" });
    expect(userBoardRecall.ok).toBe(true);

    const gemJob = await geminiKernel.workerPool.dispatchJob({
      objective: "Ownerless Gemini worker",
      refs: [],
    });
    expect(gemJob.binding.provider).toBe("gemini");
    const settledGemJob = await geminiKernel.workerPool.waitForJob(gemJob.jobId);
    expect(settledGemJob.status).toBe("completed");

    const gemDream = await geminiKernel.dreamRunner.runDream();
    expect(gemDream.dreamId).toMatch(/^dream-/);
    expect(geminiKernel.stateStore.getRecallHitCounts().size).toBe(0);

    // 3. Cold-start watchdog gracefully seals attachable background orphan locally when provider key is missing!
    const bot = await geminiKernel.botSupervisor.ensureBot({
      botId: "oa-orphan-bot",
      binding: { provider: "openai", api: "responses", model: "gpt-6" },
    });
    const orphanEpochId = bot.activeEpochId!;
    await geminiKernel.journalStore.beginTurn(
      orphanEpochId,
      "turn-orphan-bg",
      [{ role: "user", content: "orphan" }],
      {
        model: "gpt-6",
        stream: true,
        store: false,
        background: true,
        tools: [],
      },
    );
    await geminiKernel.journalStore.checkpointTurn(
      orphanEpochId,
      "turn-orphan-bg",
      {
        responseId: "resp_orphan_no_key",
        status: "in_progress",
        sequenceNumber: 1,
        flush: true,
      },
    );
    await geminiKernel.close();

    const noKeyConfig = loadConfig({
      cwd: geminiDir,
      envFileName: ".nonexistent.env",
      env: {
        MAS_CHAT_DATA_DIR: path.join(geminiDir, ".chat-runtime-v2"),
        OPENAI_API_KEY: "",
        GEMINI_API_KEY: "",
      },
    });
    const coldKernel = new DaemonKernel(noKeyConfig);
    activeKernels.push(coldKernel);
    const coldSummary = await coldKernel.initialize();
    expect(coldSummary.failedUnrecoverableRuns).toContain(orphanEpochId);

    // 4. KernelEventBus bootId + oldestBufferedSeq watermark & TriggerBatcher authoritative signal counts!
    const tinyBus = new KernelEventBus({ bootId: "boot-fixed", maxRetained: 3 });
    expect(tinyBus.snapshotHandshake()).toEqual({
      bootId: "boot-fixed",
      latestSeq: 0,
      oldestBufferedSeq: 1,
    });
    for (let i = 0; i < 5; i += 1) {
      tinyBus.publish({ kind: "board_updated", payload: { idx: i } });
    }
    expect(tinyBus.snapshotHandshake()).toEqual({
      bootId: "boot-fixed",
      latestSeq: 5,
      oldestBufferedSeq: 3,
    });

    const signalCountsSeen: Array<{ pending: number; staged: number; status: string }> = [];
    coldKernel.subscribeEvents((ev) => {
      if (ev.kind === "signal_enqueued" && ev.botId === "oa-orphan-bot") {
        const p = ev.payload as {
          counts?: { pending: number; staged: number };
          status: string;
        };
        if (p.counts) {
          signalCountsSeen.push({ ...p.counts, status: p.status });
        }
      }
    });
    const stagedSig = coldKernel.triggerBatcher.enqueueBotSignal({
      source: "user",
      kind: "user_message",
      targetBotId: "oa-orphan-bot",
      deliveryPolicy: "stage_silent",
      payload: { summary: "staged note" },
    });
    const promotedSig = coldKernel.triggerBatcher.promoteSignal(
      stagedSig.signalId,
    );
    expect(promotedSig.status).toBe("pending");
    coldKernel.triggerBatcher.drainBotTriggerBatchXml("oa-orphan-bot");
    expect(signalCountsSeen).toEqual([
      { status: "staged", pending: 0, staged: 1 },
      { status: "pending", pending: 1, staged: 0 },
      { status: "consumed", pending: 0, staged: 0 },
    ]);
  });
});
