import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Duration, Effect, Fiber, Stream } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mas-chat/config";
import {
  CellState,
  emptyRetiredWork,
  ProviderFrame,
  SuspendReason,
  ThreadCommand,
  ThreadGateSpec,
  WaitChannel,
  type BackendProvider,
  type EntityRef,
  type JsonObject,
  type NativeItem,
  type OpenProviderStepInput,
  type ProviderAdapter,
  type ProviderFunctionCall,
  type RunConfigurationSnapshot,
  type WorkspaceEvent,
} from "@mas-chat/protocol";
import { DaemonKernel } from "./kernel.js";
import { buildLiveStateXml } from "./live-state.js";

interface StepContext {
  readonly baseInput: readonly NativeItem[];
  readonly instructions?: string;
  readonly interactionIndex: number;
  readonly prefix: readonly NativeItem[];
  readonly provider: BackendProvider;
  readonly signal?: AbortSignal;
  readonly threadId: string;
  readonly turnId: string;
}

type StepScriptFn = (ctx: StepContext) => Stream.Stream<ProviderFrame, unknown>;

function makeAssistantMessage(
  id: string,
  text: string,
  provider: BackendProvider = "openai",
): NativeItem {
  if (provider === "gemini") {
    return {
      id,
      type: "model_output",
      content: [{ type: "text", text }],
    };
  }
  return {
    id,
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text }],
  };
}

function makeFunctionCallItem(
  callId: string,
  name: string,
  args: JsonObject,
): ProviderFunctionCall {
  const argsJson = JSON.stringify(args);
  return {
    callId,
    itemId: `fc_${callId}`,
    name,
    rawArguments: argsJson,
    nativeCallItem: {
      id: `fc_${callId}`,
      type: "function_call",
      call_id: callId,
      name,
      arguments: argsJson,
    },
  };
}

function makeFakeConfig(
  provider: BackendProvider,
  instructions?: string,
): RunConfigurationSnapshot {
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
  script: StepScriptFn,
): ProviderAdapter {
  let stepCounter = 0;
  return {
    provider,
    promptInput(prompt: string): NativeItem[] {
      return provider === "gemini"
        ? [{ type: "user_input", content: prompt }]
        : [{ type: "message", role: "user", content: prompt }];
    },
    countVisibleChars(items: readonly NativeItem[]): number {
      return JSON.stringify(items).length;
    },
    formatErrorDiagnostic(error: unknown): JsonObject {
      return {
        code: "fake_provider_error",
        message: error instanceof Error ? error.message : String(error),
      };
    },
    formatToolResultItem(call: ProviderFunctionCall, result: JsonObject): NativeItem {
      return {
        type: "function_call_output",
        call_id: call.callId,
        output: JSON.stringify(result),
      };
    },
    isToolBudgetExceededItem(): boolean {
      return false;
    },
    isTransientContinuationCreateError(): boolean {
      return false;
    },
    parseToolCallArguments(call: ProviderFunctionCall) {
      if (typeof call.rawArguments === "string") {
        return { ok: true as const, args: JSON.parse(call.rawArguments) as JsonObject };
      }
      return { ok: true as const, args: (call.rawArguments ?? {}) as JsonObject };
    },
    prepareInitialStep(input) {
      return {
        background: true,
        baseInput: [...input.inputItems],
        configuration: makeFakeConfig(provider, input.developerPrompt ?? undefined),
        supportsForegroundFallback: false,
      };
    },
    prepareContinuationStep(input) {
      return {
        background: input.background,
        baseInput: [...input.baseInput],
        configuration: input.configuration,
        supportsForegroundFallback: false,
      };
    },
    restoreStepFromInflight(input) {
      const pending = input.inflight.pendingDeferredCall;
      const calls: ProviderFunctionCall[] = [];
      if (pending) {
        const matched = input.inflight.reducedItems.find(
          (item) =>
            item.type === "function_call" && item.call_id === pending.callId,
        );
        if (matched && typeof matched.name === "string") {
          calls.push({
            callId: pending.callId,
            itemId: typeof matched.id === "string" ? matched.id : `fc_${pending.callId}`,
            name: matched.name,
            rawArguments: matched.arguments ?? "{}",
            nativeCallItem: matched,
          });
        } else {
          calls.push(makeFunctionCallItem(pending.callId, "await_threads", {}));
        }
      }
      return {
        background: true,
        baseInput: [...input.inflight.inputItems],
        configuration: input.inflight.configuration,
        pendingCalls: calls,
        reducedItems: [...input.inflight.reducedItems],
        stepItems: [...input.inflight.reducedItems],
        ...(input.inflight.responseId ? { responseId: input.inflight.responseId } : {}),
      };
    },
    openStep(input: OpenProviderStepInput) {
      stepCounter += 1;
      const responseId = `resp_${provider}_${stepCounter}`;
      return Stream.concat(
        Stream.make(ProviderFrame.Created({ status: "in_progress", responseId })),
        script({
          provider,
          threadId: input.threadId,
          turnId: input.turnId,
          interactionIndex: input.interactionIndex,
          baseInput: input.baseInput,
          prefix: input.prefix,
          ...(input.configuration.instructions !== undefined
            ? { instructions: input.configuration.instructions }
            : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      );
    },
    resumeStep() {
      return Stream.empty;
    },
    cancelStep() {
      return Effect.succeed({ status: "cancelled" as const });
    },
  };
}

function simpleAnswerFrames(
  text: string,
  responseId = "resp_done",
  usage = {
    inputTokens: 120,
    cachedInputTokens: 40,
    reasoningTokens: 20,
    visibleOutputTokens: 30,
    toolUseTokens: 0,
    totalTokens: 170,
  },
): Stream.Stream<ProviderFrame, unknown> {
  const msg = makeAssistantMessage(`msg_${responseId}`, text);
  return Stream.make(
    ProviderFrame.TextDelta({
      itemId: `msg_${responseId}`,
      phase: "final_answer",
      delta: text,
      responseId,
    }),
    ProviderFrame.StepCompleted({
      status: "completed",
      responseId,
      items: [msg],
      usage,
    }),
  );
}

function extractLastToolResult(prefix: readonly NativeItem[]): JsonObject | undefined {
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const item = prefix[i] as Record<string, unknown>;
    if (item.type === "function_call_output" && typeof item.output === "string") {
      return JSON.parse(item.output) as JsonObject;
    }
  }
  return undefined;
}

function extractUserInputText(baseInput: readonly NativeItem[]): string {
  const first = baseInput[0] as Record<string, unknown> | undefined;
  return typeof first?.content === "string" ? first.content : JSON.stringify(baseInput);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe("DaemonKernel & AgentCellEngine (Schema v5 Batch B)", () => {
  const tempDirs: string[] = [];
  const openKernels: DaemonKernel[] = [];

  afterEach(async () => {
    while (openKernels.length > 0) {
      await openKernels.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function createTestKernel(
    script: StepScriptFn,
    envOverrides: Record<string, string> = {},
  ): Promise<{ dir: string; kernel: DaemonKernel }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mas-chat-v5-kernel-"));
    tempDirs.push(dir);
    const config = loadConfig({
      cwd: dir,
      envFileName: ".env.test-missing",
      env: {
        OPENAI_API_KEY: "sk-test-fake",
        GEMINI_API_KEY: "gem-test-fake",
        MAS_CHAT_DATA_DIR: dir,
        MAS_CHAT_MAX_CONCURRENT_SUBAGENTS: "2",
        ...envOverrides,
      },
    });
    const kernel = new DaemonKernel({
      config,
      enableFsWatcher: false,
      adapterFactories: {
        openai: () => makeFakeAdapter("openai", script),
        gemini: () => makeFakeAdapter("gemini", script),
      },
    });
    await kernel.initialize();
    openKernels.push(kernel);
    return { dir, kernel };
  }

  it("executes root turns, maintains 0 idle Fibers/Queues, and atomically derives FTS, usage_ledger, entity_edges, and WorkspaceEvents", async () => {
    const { kernel } = await createTestKernel(() =>
      simpleAnswerFrames("Verified finding grounded in board#working-board and mem:user.md."),
    );

    const events: WorkspaceEvent[] = [];
    const subFiber = Effect.runFork(
      Stream.runForEach(kernel.subscribeEvents(), (ev) =>
        Effect.sync(() => {
          events.push(ev);
        }),
      ),
    );

    const thread = await kernel.createThread({ title: "Main Resident Thread" });
    const receipt = await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_1",
        prompt: "Summarize the project status",
        source: "user",
        busyPolicy: "queue",
      }),
    );
    expect(receipt.accepted).toBe(true);
    expect(receipt.decision).toBe("StartTurn");

    await waitUntil(() => {
      const t = kernel.stateStore.getThread(thread.threadId);
      return t !== undefined && t.turnCount === 1 && CellState.$is("Idle")(t.state);
    });
    await waitUntil(async () => (await kernel.activeFiberCount()) === 0);

    // Zero idle residency invariant
    expect(await kernel.activeFiberCount()).toBe(0);
    expect(kernel.activeQueueCount()).toBe(0);

    // Atomic JournalCommitSink derivations
    const hits = kernel.searchTurns("Verified finding");
    expect(hits.length).toBe(1);
    expect(hits[0]?.threadId).toBe(thread.threadId);

    const usage = kernel.getUsageSummary();
    expect(usage.totalCalls).toBe(1);
    expect(usage.totals.totalTokens).toBe(170);
    expect(usage.byThread[0]?.threadId).toBe(thread.threadId);

    const detail = await kernel.getThreadDetail(thread.threadId);
    expect(detail.turns.length).toBe(1);
    expect(detail.turns[0]?.userText).toContain("Summarize the project status");
    expect(detail.turns[0]?.status).toBe("completed");

    // One-hop graph edges mined from assistant text
    const related = kernel.stateStore.getOneHopRelatedRefs("board#working-board" as EntityRef);
    expect(related.some((r) => r.startsWith(`turn:${thread.threadId}/`))).toBe(true);

    // 4-variant WorkspaceEvent stream observed ThreadStateChanged, TurnStreamDelta, TurnCommitted
    const tags = new Set(events.map((e) => e._tag));
    expect(tags.has("ThreadStateChanged")).toBe(true);
    expect(tags.has("TurnStreamDelta")).toBe(true);
    expect(tags.has("TurnCommitted")).toBe(true);

    await Effect.runPromise(Fiber.interrupt(subFiber));
  });

  it("freezes instructions byte-for-byte within a frame, emits 0-byte <live_state> when idle, injects <board_delta>, and refreshes on rollover", async () => {
    const seenInstructions: Array<string | undefined> = [];
    const seenInputs: string[] = [];

    const { kernel } = await createTestKernel((ctx) => {
      seenInstructions.push(ctx.instructions);
      seenInputs.push(extractUserInputText(ctx.baseInput));
      return simpleAnswerFrames(`Reply #${seenInputs.length}`);
    });

    const thread = await kernel.createThread({ title: "Cache Stability Thread" });

    // Turn 1: freezes instructions; no active subagents -> zero <live_state>
    await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_t1",
        prompt: "Turn one",
        source: "user",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(() => kernel.stateStore.getThread(thread.threadId)?.turnCount === 1);
    expect(seenInputs[0]).not.toContain("<live_state");
    expect(seenInputs[0]).not.toContain("<board_delta");
    expect(buildLiveStateXml(kernel.stateStore, thread.threadId)).toBeUndefined();

    // Mutate board via managed chokepoint -> Turn 2 keeps IDENTICAL frozen instructions + gets <board_delta>
    const patch = await kernel.patchBoard({
      section: "Active Focus",
      sectionContent: "Ship Slice 5.7 Batch B cleanly.",
      author: "user",
    });
    expect(patch.ok).toBe(true);

    await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_t2",
        prompt: "Turn two",
        source: "user",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(() => kernel.stateStore.getThread(thread.threadId)?.turnCount === 2);

    expect(seenInstructions[1]).toBe(seenInstructions[0]);
    expect(seenInputs[1]).toContain("<board_delta");
    expect(seenInputs[1]).toContain("Ship Slice 5.7 Batch B cleanly.");

    // Turn 3 with rollover: true -> refreshes frozenInstructions and advances contextStartTurnId
    await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_t3",
        prompt: "Turn three after rollover",
        source: "user",
        busyPolicy: "queue",
        rollover: true,
      }),
    );
    await waitUntil(() => kernel.stateStore.getThread(thread.threadId)?.turnCount === 3);

    expect(seenInstructions[2]).not.toBe(seenInstructions[0]);
    expect(seenInstructions[2]).toContain("Ship Slice 5.7 Batch B cleanly.");
    expect(kernel.stateStore.getThread(thread.threadId)?.contextStartTurnId).not.toBeNull();
  });

  it("suspends cold on ask_parent with 0 Fibers/Queues and resumes seamlessly on parent/user Submit", async () => {
    const receivedAnswers: JsonObject[] = [];

    const { kernel } = await createTestKernel((ctx) => {
      if (ctx.interactionIndex === 0) {
        const call = makeFunctionCallItem("call_ask_1", "ask_parent", {
          question: "Which translation edition should I inspect?",
          options: ["JP Original", "EN Yen Press"],
        });
        return Stream.make(
          ProviderFrame.FunctionCalls({
            responseId: "resp_ask_step0",
            calls: [call],
            stepItems: [call.nativeCallItem],
          }),
        );
      }
      const res = extractLastToolResult(ctx.prefix);
      if (res) receivedAnswers.push(res);
      return simpleAnswerFrames(`Proceeding with ${String(res?.answer ?? "unknown")}`);
    });

    const parent = await kernel.createThread({ title: "Parent Root" });
    const child = await kernel.createThread({
      parentThreadId: parent.threadId,
      objective: "Inspect chapter 4",
    });

    await kernel.dispatchCommand(
      child.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_child_1",
        prompt: "Analyze chapter 4",
        source: "parent",
        busyPolicy: "queue",
      }),
    );

    await waitUntil(() => {
      const s = kernel.getThread(child.threadId)?.state;
      return s !== undefined && CellState.$is("Suspended")(s);
    });
    await waitUntil(async () => (await kernel.activeFiberCount()) === 0);

    // Cold suspension invariants: 0 Fibers, 0 Queues, persisted pendingDeferredCall in inflight.json
    expect(await kernel.activeFiberCount()).toBe(0);
    expect(kernel.activeQueueCount()).toBe(0);
    const suspendedState = kernel.getThread(child.threadId)!.state;
    expect(CellState.$is("Suspended")(suspendedState)).toBe(true);
    if (CellState.$is("Suspended")(suspendedState)) {
      expect(SuspendReason.$is("AskingParent")(suspendedState.reason)).toBe(true);
      expect(suspendedState.pendingCallId).toBe("call_ask_1");
    }

    const inflight = (await kernel.journalStore.getSession(child.threadId)).inflight;
    expect(inflight?.pendingDeferredCall?.callId).toBe("call_ask_1");

    // Parent responds via Submit -> decideCellCommand synthesizes ResumeSuspendedTurn!
    const resumeReceipt = await kernel.dispatchCommand(
      child.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_answer_1",
        prompt: "Use EN Yen Press edition",
        source: "parent",
        busyPolicy: "queue",
      }),
    );
    expect(resumeReceipt.decision).toBe("ResumeSuspendedTurn");

    await waitUntil(() => {
      const t = kernel.stateStore.getThread(child.threadId);
      return t !== undefined && t.turnCount === 1 && CellState.$is("Idle")(t.state);
    });
    await waitUntil(async () => (await kernel.activeFiberCount()) === 0);

    expect(receivedAnswers[0]).toMatchObject({ ok: true, answer: "Use EN Yen Press edition" });
    const detail = await kernel.getThreadDetail(child.threadId);
    expect(detail.turns[0]?.status).toBe("completed");
    expect(
      detail.turns[0]?.parts.some(
        (p) => p.kind === "final_answer" && p.text.includes("EN Yen Press"),
      ),
    ).toBe(true);
  });

  it("orchestrates parallel cross-provider subagent spawn + zero-polling await_threads convergence with Inline & Spill", async () => {
    const spawnedIds: string[] = [];
    let parentConvergenceResult: JsonObject | undefined;
    let sawLiveStateWhileChildActive = false;

    const { kernel } = await createTestKernel((ctx) => {
      const row = kernel.stateStore.getThread(ctx.threadId)!;
      // Child subagent behavior (slight delay so parent actually suspends on await_threads)
      if (row.parentThreadId !== null) {
        if (buildLiveStateXml(kernel.stateStore, row.parentThreadId) !== undefined) {
          sawLiveStateWhileChildActive = true;
        }
        const longPayload = `Subagent ${ctx.provider} report: ${"x".repeat(2800)}`;
        return Stream.fromEffect(
          Effect.sleep(Duration.millis(80)).pipe(
            Effect.as(
              makeAssistantMessage(`msg_${ctx.threadId}`, longPayload, ctx.provider),
            ),
          ),
        ).pipe(
          Stream.flatMap((msg) =>
            Stream.make(
              ProviderFrame.StepCompleted({
                status: "completed",
                responseId: `resp_${ctx.threadId}`,
                items: [msg],
              }),
            ),
          ),
        );
      }

      // Parent root behavior:
      // Step 0: spawn 2 parallel subagents (1 inherited OpenAI + 1 cross-provider Gemini)
      if (ctx.interactionIndex === 0) {
        const c1 = makeFunctionCallItem("call_sp_1", "subagent", {
          action: "spawn",
          task: "Audit OpenAI perspective",
          objective: "OpenAI audit",
        });
        const c2 = makeFunctionCallItem("call_sp_2", "subagent", {
          action: "spawn",
          task: "Audit Gemini perspective",
          objective: "Gemini clean-room review",
          provider: "gemini",
        });
        return Stream.make(
          ProviderFrame.FunctionCalls({
            responseId: "resp_parent_0",
            calls: [c1, c2],
            stepItems: [c1.nativeCallItem, c2.nativeCallItem],
          }),
        );
      }

      // Step 1: extract spawned thread IDs and call await_threads(mode="all")
      if (ctx.interactionIndex === 1) {
        for (const item of ctx.prefix) {
          const rec = item as Record<string, unknown>;
          if (rec.type === "function_call_output" && typeof rec.output === "string") {
            const parsed = JSON.parse(rec.output) as Record<string, unknown>;
            if (
              typeof parsed.thread_id === "string" &&
              !spawnedIds.includes(parsed.thread_id)
            ) {
              spawnedIds.push(parsed.thread_id);
            }
          }
        }
        const waitCall = makeFunctionCallItem("call_wait_all", "await_threads", {
          thread_ids: spawnedIds,
          mode: "all",
        });
        return Stream.make(
          ProviderFrame.FunctionCalls({
            responseId: "resp_parent_1",
            calls: [waitCall],
            stepItems: [waitCall.nativeCallItem],
          }),
        );
      }

      // Step 2: resumed after watch converged!
      parentConvergenceResult = extractLastToolResult(ctx.prefix);
      return simpleAnswerFrames("Synthesized both OpenAI and Gemini subagent reviews.");
    });

    const root = await kernel.createThread({ title: "Coordinator Root" });
    await kernel.dispatchCommand(
      root.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_coord",
        prompt: "Run dual-model parallel audit",
        source: "user",
        busyPolicy: "queue",
      }),
    );

    await waitUntil(() => {
      const t = kernel.stateStore.getThread(root.threadId);
      return t !== undefined && t.turnCount === 1 && CellState.$is("Idle")(t.state);
    }, 6_000);
    await waitUntil(async () => (await kernel.activeFiberCount()) === 0);

    expect(spawnedIds.length).toBe(2);
    expect(sawLiveStateWhileChildActive).toBe(true);
    expect(buildLiveStateXml(kernel.stateStore, root.threadId)).toBeUndefined();

    // Verify cross-provider binding persisted on child #2
    const children = kernel.listThreads({ parentThreadId: root.threadId });
    expect(children.map((c) => c.binding.provider).sort()).toEqual(["gemini", "openai"]);

    // Verify Inline & Spill capped each child's 2800-char output <= 2400 chars with spilled_chars > 0
    expect(parentConvergenceResult?.ok).toBe(true);
    expect(parentConvergenceResult?.timed_out).toBe(false);
    const results = parentConvergenceResult?.threads as Array<Record<string, unknown>>;
    expect(results.length).toBe(2);
    for (const r of results) {
      expect(String(r.ref)).toMatch(/^thread:sub_/);
      expect(String(r.summary).length).toBeLessThanOrEqual(2_400);
      expect(Number(r.spilled_chars)).toBeGreaterThan(0);
      expect(r.has_more).toBe(true);
    }

    // Watches cleaned up & 0 active fibers
    expect(kernel.stateStore.listActiveWatches()).toEqual([]);
    expect(await kernel.activeFiberCount()).toBe(0);
  });

  it("enforces subagent recall allowlist & rubricOnly isolation while granting root full graph recall", async () => {
    const { kernel } = await createTestKernel(() => simpleAnswerFrames("ok"));

    await kernel.writeMemoryFile(
      "user.md",
      "---\nkind: profile\n---\nPrivate user biography secret.\n",
    );
    await kernel.writeMemoryFile(
      "topics/my-rubric.md",
      "---\nkind: rubric\nsummary: Verification rubric\nupdatedAt: 2026-12-01\n---\nAlways cross-check quotes.\n",
    );
    await kernel.snapshotStore.save({
      document_id: "doc_allowed_1",
      source: "web",
      source_url: "https://example.com/a",
      final_url: "https://example.com/a",
      fetched_at: new Date().toISOString(),
      content_type: "text/html",
      sha256: "abc123",
      source_bytes: 40,
      title: "Allowed Doc",
      headings: [],
      links: [],
      lines: [{ text: "Line one of allowed doc" }, { text: "Line two of allowed doc" }],
    });

    const root = await kernel.createThread({ title: "Root" });
    const sub = await kernel.createThread({
      parentThreadId: root.threadId,
      mountPolicy: {
        mountPersonalMemory: false,
        mountWorkingBoardWrite: false,
        mountSubagentControl: false,
        allowedRefs: ["doc:doc_allowed_1" as EntityRef],
        rubricRefs: ["mem:topics/my-rubric.md" as EntityRef],
      },
    });

    const subRow = kernel.stateStore.getThread(sub.threadId)!;
    const subHost = kernel.composeToolHostForThread(subRow);
    const subAllowedSet = new Set(["doc:doc_allowed_1", "mem:topics/my-rubric.md"]);
    const subCaps = new Set(subHost.definitions.map((d) => d.capability));

    // Subagent CAN recall allowed doc: and rubric mem:
    const allowedDoc = await subHost.execute(
      "recall",
      { ref: "doc:doc_allowed_1#L1-L2" },
      "call_rec_1",
      undefined,
      { threadId: sub.threadId, allowedCapabilities: subCaps, allowedRefs: subAllowedSet },
    );
    expect(allowedDoc.ok).toBe(true);
    expect(String(allowedDoc.content)).toContain("Line one of allowed doc");

    const allowedRubric = await subHost.execute(
      "recall",
      { ref: "mem:topics/my-rubric.md" },
      "call_rec_2",
      undefined,
      { threadId: sub.threadId, allowedCapabilities: subCaps, allowedRefs: subAllowedSet },
    );
    expect(allowedRubric.ok).toBe(true);

    // Subagent CANNOT recall private mem:user.md
    const blockedMem = await subHost.execute(
      "recall",
      { ref: "mem:user.md" },
      "call_rec_3",
      undefined,
      { threadId: sub.threadId, allowedCapabilities: subCaps, allowedRefs: subAllowedSet },
    );
    expect(blockedMem.ok).toBe(false);
    expect((blockedMem.error as JsonObject)?.code).toBe("ref_not_authorized");

    // Root CAN recall mem:user.md freely
    const rootRow = kernel.stateStore.getThread(root.threadId)!;
    const rootHost = kernel.composeToolHostForThread(rootRow);
    const rootMem = await rootHost.execute(
      "recall",
      { ref: "mem:user.md" },
      "call_rec_4",
      undefined,
      { threadId: root.threadId },
    );
    expect(rootMem.ok).toBe(true);
  });

  it("handles Interrupt(abort_turn), Rewind, Archive, autoHop < 3 guard, managed resource events, and SDK stub generation", async () => {
    let blockForever = true;
    const { kernel } = await createTestKernel((ctx) => {
      if (blockForever && extractUserInputText(ctx.baseInput).includes("SLOW")) {
        return Stream.fromEffect(
          Effect.sleep(Duration.seconds(30)).pipe(
            Effect.as(ProviderFrame.StepCompleted({ status: "completed", items: [] })),
          ),
        );
      }
      return simpleAnswerFrames("Fast reply");
    });

    const resourceEvents: WorkspaceEvent[] = [];
    const subFiber = Effect.runFork(
      Stream.runForEach(kernel.subscribeEvents(), (ev) =>
        Effect.sync(() => {
          if (ev._tag === "WorkspaceResourceChanged") resourceEvents.push(ev);
        }),
      ),
    );

    const thread = await kernel.createThread({ title: "Control Plane Thread" });

    // 1. Run 2 fast turns so we can test Rewind
    for (let i = 1; i <= 2; i += 1) {
      await kernel.dispatchCommand(
        thread.threadId,
        ThreadCommand.Submit({
          commandId: `cmd_fast_${i}`,
          prompt: `Fast turn ${i}`,
          source: "user",
          busyPolicy: "queue",
        }),
      );
      await waitUntil(() => kernel.stateStore.getThread(thread.threadId)?.turnCount === i);
    }
    const detailBeforeRewind = await kernel.getThreadDetail(thread.threadId);
    const firstTurnId = detailBeforeRewind.turns[0]!.turnId;

    // 2. Start a slow turn and abort via Gear 4 Interrupt(abort_turn)
    await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_slow",
        prompt: "SLOW streaming turn",
        source: "user",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(() => {
      const s = kernel.getThread(thread.threadId)?.state;
      return s !== undefined && CellState.$is("Running")(s);
    });

    const abortReceipt = await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Interrupt({
        commandId: "cmd_abort",
        mode: "abort_turn",
        actorId: "user",
      }),
    );
    expect(abortReceipt.decision).toBe("InterruptActiveTurn");
    await waitUntil(() => {
      const s = kernel.getThread(thread.threadId)?.state;
      return s !== undefined && CellState.$is("Idle")(s);
    });
    await waitUntil(async () => (await kernel.activeFiberCount()) === 0);

    // 3. Rewind head back to turn 1
    const rewindReceipt = await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Rewind({
        commandId: "cmd_rewind",
        toTurnId: firstTurnId,
        resetContextStart: true,
      }),
    );
    expect(rewindReceipt.decision).toBe("RewindHead");
    expect(kernel.stateStore.getThread(thread.threadId)?.headTurnId).toBe(firstTurnId);
    const frictions = kernel.stateStore.listUnconsumedFrictionEvents();
    expect(frictions.some((f) => f.kind === "user_rewind")).toBe(true);

    // 4. autoHop >= 3 guard rejects background self-excitation
    blockForever = false;
    const hopBlocked = await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_hop_3",
        prompt: "Runaway loop",
        source: "workflow",
        busyPolicy: "queue",
        autoHop: 3,
      }),
    );
    expect(hopBlocked.accepted).toBe(false);
    expect(hopBlocked.decision).toBe("IgnoreAutoHopLimit");

    // 5. Managed board/memory writes emit WorkspaceResourceChanged with zero *Store callbacks
    await kernel.patchBoard({
      section: "Decisions",
      sectionContent: "Zero callbacks confirmed.",
      author: "user",
    });
    await kernel.appendMemoryInboxNote({
      category: "project",
      slug: "zero-callback-chokepoint",
      content: "Confirmed managed write chokepoint.",
    });
    await waitUntil(() => resourceEvents.length >= 2);
    expect(
      resourceEvents.map((e) => (e._tag === "WorkspaceResourceChanged" ? e.resource : "")),
    ).toEqual(expect.arrayContaining(["board", "memory"]));

    // 6. Archive locks the thread against further submissions
    const archiveReceipt = await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Archive({ commandId: "cmd_archive", exitKind: "completed" }),
    );
    expect(archiveReceipt.decision).toBe("ArchiveThread");
    const staleAfterArchive = await kernel.dispatchCommand(
      thread.threadId,
      ThreadCommand.Submit({
        commandId: "cmd_stale",
        prompt: "Should be ignored",
        source: "user",
        busyPolicy: "queue",
      }),
    );
    expect(staleAfterArchive.accepted).toBe(false);
    expect(staleAfterArchive.reason).toBe("already_archived");

    // 7. SDK Stub compiler generates deterministic .d.ts & .pyi
    const tsStub = kernel.compileSdkStubs(
      kernel.stateStore.getThread(thread.threadId)!.mountPolicy,
      "typescript",
    );
    const pyStub = kernel.compileSdkStubs(
      kernel.stateStore.getThread(thread.threadId)!.mountPolicy,
      "python",
    );
    expect(tsStub).toContain("recall");
    expect(pyStub).toContain("def ");

    await Effect.runPromise(Fiber.interrupt(subFiber));
  });

  it("reconciles orphaned Running threads & re-attaches active thread_watches on startup", async () => {
    const { dir, kernel } = await createTestKernel(() =>
      simpleAnswerFrames("Resumed after crash!"),
    );

    // Thread A: crashed mid-turn without pendingDeferredCall -> reconciled to Idle
    const crashed = await kernel.createThread({ title: "Crashed Thread" });
    await kernel.journalStore.beginTurn(
      crashed.threadId,
      "t_crash_1",
      [{ type: "message", role: "user", content: "In progress" }],
      makeFakeConfig("openai"),
    );
    kernel.stateStore.updateThread(crashed.threadId, {
      state: CellState.Running({
        turnId: "t_crash_1",
        stepIndex: 0,
        wchan: WaitChannel.ProviderTtft(),
        retired: emptyRetiredWork(),
      }),
    });

    // Thread B + Child C: crashed right while persisting pendingDeferredCall(AwaitingThreads) + watch
    const child = await kernel.createThread({ title: "Already Idle Child" });
    const watcher = await kernel.createThread({ title: "Watcher Thread" });
    const gate = ThreadGateSpec.All({ threadIds: [child.threadId] });
    await kernel.journalStore.beginTurn(
      watcher.threadId,
      "t_watch_1",
      [{ type: "message", role: "user", content: "Await child" }],
      makeFakeConfig("openai"),
    );
    await kernel.journalStore.checkpointTurn(watcher.threadId, "t_watch_1", {
      status: "in_progress",
      pendingDeferredCall: {
        callId: "call_w1",
        reason: SuspendReason.AwaitingThreads({ gate }),
      },
    });
    kernel.stateStore.updateThread(watcher.threadId, {
      state: CellState.Running({
        turnId: "t_watch_1",
        stepIndex: 1,
        wchan: WaitChannel.ToolIo({ toolName: "await_threads", count: 1 }),
        retired: emptyRetiredWork(),
      }),
    });
    kernel.stateStore.createWatch({
      watchId: "watch_recover_1",
      watcherThreadId: watcher.threadId,
      callId: "call_w1",
      gate,
    });

    // External BOARD.md edit detection via syncExternalDiskEdit
    const boardPath = path.join(dir, "board", "BOARD.md");
    await writeFile(
      boardPath,
      "# Working Board\n\n## User Manual Note\nEdited externally.\n",
      "utf8",
    );
    const syncRes = await kernel.boardStore.syncExternalDiskEdit();
    expect(syncRes.synced).toBe(true);

    // Run startup reconciliation
    const report = await kernel.reconcileOnStartup();
    expect(report.reconciledThreads).toBe(2);
    expect(report.reattachedWatches).toBe(1);

    // Crashed thread is back to Idle; Watcher thread's re-attached watch immediately fired because Child is Idle!
    expect(CellState.$is("Idle")(kernel.getThread(crashed.threadId)!.state)).toBe(true);
    await waitUntil(() => {
      const w = kernel.stateStore.getThread(watcher.threadId);
      return w !== undefined && w.turnCount === 1 && CellState.$is("Idle")(w.state);
    });
    expect(kernel.stateStore.listActiveWatches()).toEqual([]);
  });
});
