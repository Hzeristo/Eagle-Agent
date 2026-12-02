import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Deferred, Duration, Effect, Fiber, Stream } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mas-chat/config";
import { BoardStore, MemoryStore } from "@mas-chat/memory";
import {
  CellState,
  composeLocalToolHost,
  decideCellCommand,
  emptyRetiredWork,
  JOURNAL_SCHEMA_VERSION,
  ProviderFrame,
  SuspendReason,
  ThreadCommand,
  ThreadGateSpec,
  TurnStreamDeltaPayload,
  UserThreadCommand,
  WaitChannel,
  WorkspaceEvent,
  type BackendProvider,
  type EntityRef,
  type JsonObject,
  type NativeItem,
  type OpenProviderStepInput,
  type ProviderAdapter,
  type ProviderFunctionCall,
  type RunConfigurationSnapshot,
  type ThreadMountPolicy,
  type ThreadSummarySnapshot,
} from "@mas-chat/protocol";
import { RunJournalStore, StateStore } from "@mas-chat/storage";
import { SnapshotStore } from "@mas-chat/web-tools";
import { AgentCellEngine, WorkspaceEventHub } from "./agent-cell.js";
import { makeKernelRuntime } from "./effect-kernel.js";
import { DaemonKernel, type UserWorkbenchFacet } from "./kernel.js";

const ROOT_MOUNT_POLICY: ThreadMountPolicy = {
  mountPersonalMemory: true,
  mountWorkingBoardWrite: true,
  mountSubagentControl: true,
};

const SUBAGENT_MOUNT_POLICY: ThreadMountPolicy = {
  mountPersonalMemory: false,
  mountWorkingBoardWrite: false,
  mountSubagentControl: false,
};

function isIdleWithTurns(
  thread: ThreadSummarySnapshot | undefined,
  expectedTurnCount: number,
): boolean {
  return (
    thread !== undefined &&
    CellState.$is("Idle")(thread.state) &&
    thread.state.turnCount === expectedTurnCount
  );
}

async function activeFibers(workbench: UserWorkbenchFacet): Promise<number> {
  const s = await workbench.getRuntimeStatus("2026-12-01T00:00:00.000Z");
  return s.activeFibers;
}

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
    formatToolResultItem(
      call: ProviderFunctionCall,
      result: JsonObject,
    ): NativeItem {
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
        return {
          ok: true as const,
          args: JSON.parse(call.rawArguments) as JsonObject,
        };
      }
      return {
        ok: true as const,
        args: (call.rawArguments ?? {}) as JsonObject,
      };
    },
    prepareInitialStep(input) {
      return {
        background: true,
        baseInput: [...input.inputItems],
        configuration: makeFakeConfig(
          provider,
          input.developerPrompt ?? undefined,
        ),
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
            itemId:
              typeof matched.id === "string"
                ? matched.id
                : `fc_${pending.callId}`,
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
        ...(input.inflight.responseId
          ? { responseId: input.inflight.responseId }
          : {}),
      };
    },
    openStep(input: OpenProviderStepInput) {
      stepCounter += 1;
      const responseId = `resp_${provider}_${stepCounter}`;
      return Stream.concat(
        Stream.make(
          ProviderFrame.Created({ status: "in_progress", responseId }),
        ),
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

function extractLastToolResult(
  prefix: readonly NativeItem[],
): JsonObject | undefined {
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const item = prefix[i] as Record<string, unknown>;
    if (
      item.type === "function_call_output" &&
      typeof item.output === "string"
    ) {
      return JSON.parse(item.output) as JsonObject;
    }
  }
  return undefined;
}

function extractAllToolResults(prefix: readonly NativeItem[]): JsonObject[] {
  const out: JsonObject[] = [];
  for (const raw of prefix) {
    const item = raw as Record<string, unknown>;
    if (
      item.type === "function_call_output" &&
      typeof item.output === "string"
    ) {
      out.push(JSON.parse(item.output) as JsonObject);
    }
  }
  return out;
}

function extractUserInputText(baseInput: readonly NativeItem[]): string {
  const first = baseInput[0] as Record<string, unknown> | undefined;
  return typeof first?.content === "string"
    ? first.content
    : JSON.stringify(baseInput);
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

describe("DaemonKernel, AgentCellEngine & Object-Capability Facets (Slice 5.8.1)", () => {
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

  function makeTestConfig(dir: string, envOverrides: Record<string, string> = {}) {
    return loadConfig({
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
  }

  async function bootKernelInDir(
    dir: string,
    script: StepScriptFn,
    envOverrides: Record<string, string> = {},
  ): Promise<DaemonKernel> {
    const config = makeTestConfig(dir, envOverrides);
    const kernel = await DaemonKernel.boot({
      config,
      enableFsWatcher: false,
      adapterFactories: {
        openai: () => makeFakeAdapter("openai", script),
        gemini: () => makeFakeAdapter("gemini", script),
      },
    });
    openKernels.push(kernel);
    return kernel;
  }

  async function createTestKernel(
    script: StepScriptFn,
    envOverrides: Record<string, string> = {},
  ): Promise<{ dir: string; kernel: DaemonKernel }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mas-chat-v5-kernel-"));
    tempDirs.push(dir);
    const kernel = await bootKernelInDir(dir, script, envOverrides);
    return { dir, kernel };
  }

  it("executes root turns, maintains 0 idle Fibers/Queues, and atomically derives FTS, usage_ledger, entity_edges, and WorkspaceEvents", async () => {
    const { kernel } = await createTestKernel(() =>
      simpleAnswerFrames(
        "Verified finding grounded in board#working-board and mem:user.md.",
      ),
    );
    const { workbench } = kernel;

    const events: WorkspaceEvent[] = [];
    const subFiber = Effect.runFork(
      Stream.runForEach(workbench.subscribeEvents(), (ev) =>
        Effect.sync(() => {
          events.push(ev);
        }),
      ),
    );

    await workbench.board.patch({
      section: "Working Board",
      sectionContent: "Initial project focus.",
      author: "user",
    });

    const thread = await workbench.createRootThread({
      title: "Main Resident Thread",
    });
    expect(thread.titleSource).toBe("user");
    expect(thread.parentThreadId).toBeNull();

    const receipt = await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_1",
        prompt: "Summarize the project status",
        busyPolicy: "queue",
      }),
    );
    expect(receipt.accepted).toBe(true);
    expect(receipt.decision).toBe("StartTurn");

    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(thread.threadId), 1),
    );
    await waitUntil(async () => (await activeFibers(workbench)) === 0);

    // Zero idle residency invariant
    const status = await workbench.getRuntimeStatus("2026-12-01T00:00:00.000Z");
    expect(status.activeFibers).toBe(0);
    expect(status.activeQueues).toBe(0);

    // Atomic JournalCommitSink derivations
    const hits = workbench.searchTurns("Verified finding");
    expect(hits.length).toBe(1);
    expect(hits[0]?.threadId).toBe(thread.threadId);

    const usage = workbench.getUsageSummary();
    expect(usage.totalCalls).toBe(1);
    expect(usage.totals.totalTokens).toBe(170);
    expect(usage.byThread[0]?.threadId).toBe(thread.threadId);

    const detail = await workbench.getThreadDetail(thread.threadId);
    expect(detail.turns.length).toBe(1);
    expect(detail.turns[0]?.userText).toContain("Summarize the project status");
    expect(detail.turns[0]?.status).toBe("completed");

    // One-hop graph edges mined from assistant text surfaced via recall
    const boardRecall = await workbench.recall({ ref: "board#working-board" });
    expect(boardRecall.ok).toBe(true);
    expect(
      (boardRecall.related_refs as string[]).some((r) =>
        r.startsWith(`turn:${thread.threadId}/`),
      ),
    ).toBe(true);

    // 4-variant WorkspaceEvent stream observed ThreadStateChanged, TurnStreamDelta, TurnCommitted
    const tags = new Set(events.map((e) => e._tag));
    expect(tags.has("ThreadStateChanged")).toBe(true);
    expect(tags.has("TurnStreamDelta")).toBe(true);
    expect(tags.has("TurnCommitted")).toBe(true);

    await Effect.runPromise(Fiber.interrupt(subFiber));
  });

  it("freezes instructions byte-for-byte within a frame, emits 0-byte <live_state> when idle, injects <board_delta>, refreshes on rollover, and aligns inspectThreadContext cursors", async () => {
    const seenInstructions: Array<string | undefined> = [];
    const seenInputs: string[] = [];

    const { kernel } = await createTestKernel((ctx) => {
      seenInstructions.push(ctx.instructions);
      seenInputs.push(extractUserInputText(ctx.baseInput));
      return simpleAnswerFrames(`Reply #${seenInputs.length}`);
    });
    const { workbench } = kernel;

    const thread = await workbench.createRootThread({
      title: "Cache Stability Thread",
    });

    // Turn 1: freezes instructions; no active subagents -> zero <live_state>
    await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_t1",
        prompt: "Turn one",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(thread.threadId), 1),
    );
    expect(seenInputs[0]).not.toContain("<live_state");
    expect(seenInputs[0]).not.toContain("<board_delta");

    // Mutate board via managed chokepoint -> Turn 2 keeps IDENTICAL frozen instructions + gets <board_delta>
    const patch = await workbench.board.patch({
      section: "Active Focus",
      sectionContent: "Ship Slice 5.8.1 cleanly.",
      author: "user",
    });
    expect(patch.ok).toBe(true);

    await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_t2",
        prompt: "Turn two",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(thread.threadId), 2),
    );

    expect(seenInstructions[1]).toBe(seenInstructions[0]);
    expect(seenInputs[1]).toContain("<board_delta");
    expect(seenInputs[1]).toContain("Ship Slice 5.8.1 cleanly.");

    const inspectBeforeRollover = await workbench.inspectThreadContext(
      thread.threadId,
    );
    expect(inspectBeforeRollover.turns.length).toBe(2);

    // Turn 3 with rollover: true -> refreshes frozenInstructions and advances contextStartTurnId
    await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_t3",
        prompt: "Turn three after rollover",
        busyPolicy: "queue",
        rollover: true,
      }),
    );
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(thread.threadId), 3),
    );

    expect(seenInstructions[2]).not.toBe(seenInstructions[0]);
    expect(seenInstructions[2]).toContain("Ship Slice 5.8.1 cleanly.");

    // Live === Inspect cursor equivalence after rollover: only Turn 3 is inside the new frame!
    const inspectAfterRollover = await workbench.inspectThreadContext(
      thread.threadId,
    );
    expect(inspectAfterRollover.turns.length).toBe(1);
    expect(inspectAfterRollover.systemInstructionChars).toBe(
      seenInstructions[2]!.length,
    );
  });

  it("suspends cold on ask_parent with 0 Fibers/Queues and resumes seamlessly via OwnedChildFacet.submitFromParent", async () => {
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
      return simpleAnswerFrames(
        `Proceeding with ${String(res?.answer ?? "unknown")}`,
      );
    });
    const { workbench } = kernel;

    const parent = await workbench.createRootThread({ title: "Parent Root" });
    const parentFacet = kernel.forParentThread(parent.threadId);
    const spawned = await parentFacet.spawnAndSubmitChild({
      task: "Analyze chapter 4",
      objective: "Inspect chapter 4",
      allowedRefs: null,
      rubricRefs: null,
    });
    const childId = spawned.thread_id as string;

    await waitUntil(async () => {
      const s = (await workbench.getThread(childId))?.state;
      return s !== undefined && CellState.$is("Suspended")(s);
    });
    await waitUntil(async () => (await activeFibers(workbench)) === 0);

    // Cold suspension invariants: 0 Fibers, 0 Queues
    const status = await workbench.getRuntimeStatus("2026-12-01T00:00:00.000Z");
    expect(status.activeFibers).toBe(0);
    expect(status.activeQueues).toBe(0);

    const suspendedState = (await workbench.getThread(childId))!.state;
    expect(CellState.$is("Suspended")(suspendedState)).toBe(true);
    if (CellState.$is("Suspended")(suspendedState)) {
      expect(SuspendReason.$is("AskingParent")(suspendedState.reason)).toBe(true);
      expect(suspendedState.pendingCallId).toBe("call_ask_1");
    }

    // Parent responds via OwnedChildFacet.submitFromParent -> decideCellCommand synthesizes ResumeSuspendedTurn!
    const ownedChild = await parentFacet.resolveOwnedChild(childId);
    const resumeReceipt = await ownedChild.submitFromParent(
      "Use EN Yen Press edition",
      "queue",
      null,
    );
    expect(resumeReceipt.decision).toBe("ResumeSuspendedTurn");

    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(childId), 1),
    );
    await waitUntil(async () => (await activeFibers(workbench)) === 0);

    expect(receivedAnswers[0]).toMatchObject({
      ok: true,
      answer: "Use EN Yen Press edition",
    });
    const detail = await workbench.getThreadDetail(childId);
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
    let sawSubagentTurn = false;

    const { kernel } = await createTestKernel((ctx) => {
      // Child subagent behavior (slight delay so parent actually suspends on await_threads)
      if (ctx.threadId.startsWith("sub_")) {
        sawSubagentTurn = true;
        const longPayload = `Subagent ${ctx.provider} report: ${"x".repeat(2800)}`;
        return Stream.fromEffect(
          Effect.sleep(Duration.millis(80)).pipe(
            Effect.as(
              makeAssistantMessage(
                `msg_${ctx.threadId}`,
                longPayload,
                ctx.provider,
              ),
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
        for (const parsed of extractAllToolResults(ctx.prefix)) {
          if (
            typeof parsed.thread_id === "string" &&
            !spawnedIds.includes(parsed.thread_id)
          ) {
            spawnedIds.push(parsed.thread_id);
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
      return simpleAnswerFrames(
        "Synthesized both OpenAI and Gemini subagent reviews.",
      );
    });
    const { workbench } = kernel;

    const root = await workbench.createRootThread({ title: "Coordinator Root" });
    await workbench.dispatchUserCommand(
      root.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_coord",
        prompt: "Run dual-model parallel audit",
        busyPolicy: "queue",
      }),
    );

    await waitUntil(
      async () => isIdleWithTurns(await workbench.getThread(root.threadId), 1),
      6_000,
    );
    await waitUntil(async () => (await activeFibers(workbench)) === 0);

    expect(spawnedIds.length).toBe(2);
    expect(sawSubagentTurn).toBe(true);

    // Verify cross-provider binding persisted on child #2
    const children = await workbench.listThreads({
      parentThreadId: root.threadId,
    });
    expect(children.map((c) => c.binding.provider).sort()).toEqual([
      "gemini",
      "openai",
    ]);

    // Verify Inline & Spill capped each child's 2800-char output <= 2400 chars with spilled_chars > 0
    expect(parentConvergenceResult?.ok).toBe(true);
    expect(parentConvergenceResult?.timed_out).toBe(false);
    const results = parentConvergenceResult?.threads as Array<
      Record<string, unknown>
    >;
    expect(results.length).toBe(2);
    for (const r of results) {
      expect(String(r.ref)).toMatch(/^thread:sub_/);
      expect(String(r.summary).length).toBeLessThanOrEqual(2_400);
      expect(Number(r.spilled_chars)).toBeGreaterThan(0);
      expect(r.has_more).toBe(true);
    }

    expect(await activeFibers(workbench)).toBe(0);
  });

  it("enforces subagent recall allowlist & rubricOnly isolation end-to-end while granting root full graph recall", async () => {
    let subagentRecallResults: JsonObject[] = [];
    const { dir, kernel } = await createTestKernel((ctx) => {
      if (ctx.threadId.startsWith("sub_")) {
        if (ctx.interactionIndex === 0) {
          const rDoc = makeFunctionCallItem("c_doc", "recall", {
            ref: "doc:doc_allowed_1#L1-L2",
          });
          const rRubric = makeFunctionCallItem("c_rub", "recall", {
            ref: "mem:topics/my-rubric.md",
          });
          const rSecret = makeFunctionCallItem("c_sec", "recall", {
            ref: "mem:user.md",
          });
          return Stream.make(
            ProviderFrame.FunctionCalls({
              responseId: "resp_sub_recall",
              calls: [rDoc, rRubric, rSecret],
              stepItems: [
                rDoc.nativeCallItem,
                rRubric.nativeCallItem,
                rSecret.nativeCallItem,
              ],
            }),
          );
        }
        subagentRecallResults = extractAllToolResults(ctx.prefix);
        return simpleAnswerFrames("Subagent recall audit finished.");
      }
      return simpleAnswerFrames("Root ok");
    });
    const { workbench } = kernel;

    await workbench.memory.writeFile(
      "user.md",
      "---\nkind: profile\n---\nPrivate user biography secret.\n",
    );
    await workbench.memory.writeFile(
      "topics/my-rubric.md",
      "---\nkind: rubric\nsummary: Verification rubric\nupdatedAt: 2026-12-01\n---\nAlways cross-check quotes.\n",
    );
    const snapshotStore = new SnapshotStore(path.join(dir, "web-documents"));
    await snapshotStore.save({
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
      lines: [
        { text: "Line one of allowed doc" },
        { text: "Line two of allowed doc" },
      ],
    });

    const root = await workbench.createRootThread({ title: "Root" });
    const spawned = await kernel.forParentThread(root.threadId).spawnAndSubmitChild({
      task: "Check authorized doc and rubric, attempt private user.md",
      allowedRefs: ["doc:doc_allowed_1" as EntityRef],
      rubricRefs: ["mem:topics/my-rubric.md" as EntityRef],
    });
    const childId = spawned.thread_id as string;

    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(childId), 1),
    );

    expect(subagentRecallResults.length).toBe(3);
    expect(subagentRecallResults[0]?.ok).toBe(true);
    expect(String(subagentRecallResults[0]?.content)).toContain(
      "Line one of allowed doc",
    );
    expect(subagentRecallResults[1]?.ok).toBe(true);
    expect(String(subagentRecallResults[1]?.content)).toContain(
      "Always cross-check quotes",
    );
    expect(subagentRecallResults[2]?.ok).toBe(false);
    expect((subagentRecallResults[2]?.error as JsonObject)?.code).toBe(
      "ref_not_authorized",
    );

    // Root workbench CAN recall mem:user.md freely
    const rootMem = await workbench.recall({ ref: "mem:user.md" });
    expect(rootMem.ok).toBe(true);
    expect(String(rootMem.content)).toContain("Private user biography secret");
  });

  it("handles Interrupt(abort_turn), Rewind + inspect head alignment, Archive, autoHop >= 3 algebra guard, managed resource events, and SDK stub generation", async () => {
    const slowGate = Effect.runSync(Deferred.make<void>());
    const { kernel } = await createTestKernel((ctx) => {
      if (extractUserInputText(ctx.baseInput).includes("SLOW")) {
        return Stream.fromEffect(
          Deferred.await(slowGate).pipe(
            Effect.as(
              ProviderFrame.StepCompleted({ status: "completed", items: [] }),
            ),
          ),
        );
      }
      return simpleAnswerFrames("Fast reply");
    });
    const { workbench } = kernel;

    const resourceEvents: WorkspaceEvent[] = [];
    const subFiber = Effect.runFork(
      Stream.runForEach(workbench.subscribeEvents(), (ev) =>
        Effect.sync(() => {
          if (ev._tag === "WorkspaceResourceChanged") resourceEvents.push(ev);
        }),
      ),
    );

    const thread = await workbench.createRootThread({
      title: "Control Plane Thread",
    });

    // 1. Run 2 fast turns so we can test Rewind
    for (let i = 1; i <= 2; i += 1) {
      await workbench.dispatchUserCommand(
        thread.threadId,
        UserThreadCommand.Submit({
          commandId: `cmd_fast_${i}`,
          prompt: `Fast turn ${i}`,
          busyPolicy: "queue",
        }),
      );
      await waitUntil(async () =>
        isIdleWithTurns(await workbench.getThread(thread.threadId), i),
      );
    }
    const detailBeforeRewind = await workbench.getThreadDetail(thread.threadId);
    const firstTurnId = detailBeforeRewind.turns[0]!.turnId;

    // 2. Start a slow turn and abort via Gear 4 Interrupt(abort_turn)
    await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_slow",
        prompt: "SLOW streaming turn",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(async () => {
      const s = (await workbench.getThread(thread.threadId))?.state;
      return s !== undefined && CellState.$is("Running")(s);
    });

    const abortReceipt = await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Interrupt({
        commandId: "cmd_abort",
        mode: "abort_turn",
      }),
    );
    expect(abortReceipt.decision).toBe("InterruptActiveTurn");
    await waitUntil(async () => {
      const s = (await workbench.getThread(thread.threadId))?.state;
      return s !== undefined && CellState.$is("Idle")(s);
    });
    await waitUntil(async () => (await activeFibers(workbench)) === 0);

    // 3. Rewind head back to turn 1 and verify inspectThreadContext respects rewound headTurnId
    const rewindReceipt = await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Rewind({
        commandId: "cmd_rewind",
        toTurnId: firstTurnId,
        resetContextStart: true,
      }),
    );
    expect(rewindReceipt.decision).toBe("RewindHead");

    const inspectedAfterRewind = await workbench.inspectThreadContext(
      thread.threadId,
    );
    expect(inspectedAfterRewind.headTurnId).toBe(firstTurnId);
    expect(inspectedAfterRewind.turns.length).toBe(1);

    const statusAfterRewind = await workbench.getRuntimeStatus(
      "2026-12-01T00:00:00.000Z",
    );
    expect(statusAfterRewind.unconsumedFrictionCount).toBeGreaterThanOrEqual(1);

    // 4. Pure state algebra accepts user commands cleanly while UserThreadCommandSchema omits autoHop/source
    const startDecision = decideCellCommand(
      CellState.Idle({ turnCount: 1 }),
      ThreadCommand.Submit({
        commandId: "cmd_user_ok",
        prompt: "Legitimate user turn",
        source: "user",
        busyPolicy: "queue",
      }),
    );
    expect(startDecision._tag).toBe("StartTurn");

    // 5. Managed board/memory writes emit WorkspaceResourceChanged with zero *Store callbacks
    await workbench.board.patch({
      section: "Decisions",
      sectionContent: "Zero callbacks confirmed.",
      author: "user",
    });
    await workbench.memory.appendInboxNote({
      category: "project",
      slug: "zero-callback-chokepoint",
      content: "Confirmed managed write chokepoint.",
    });
    await waitUntil(() => resourceEvents.length >= 2);
    expect(
      resourceEvents.map((e) =>
        e._tag === "WorkspaceResourceChanged" ? e.resource : "",
      ),
    ).toEqual(expect.arrayContaining(["board", "memory"]));

    // 6. Archive locks the thread against further submissions
    const archiveReceipt = await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Archive({
        commandId: "cmd_archive",
        exitKind: "completed",
      }),
    );
    expect(archiveReceipt.decision).toBe("ArchiveThread");
    const staleAfterArchive = await workbench.dispatchUserCommand(
      thread.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_stale",
        prompt: "Should be ignored",
        busyPolicy: "queue",
      }),
    );
    expect(staleAfterArchive.accepted).toBe(false);
    expect(staleAfterArchive.reason).toBe("already_archived");

    // 7. SDK Stub compiler generates deterministic .d.ts & .pyi
    const tsStub = workbench.compileSdkStubs(ROOT_MOUNT_POLICY, "typescript");
    const pyStub = workbench.compileSdkStubs(ROOT_MOUNT_POLICY, "python");
    expect(tsStub).toContain("recall");
    expect(pyStub).toContain("def ");

    await Effect.runPromise(Fiber.interrupt(subFiber));
  });

  it("enforces capability-by-construction: rejects cross-thread subagent & await_threads escalation across roots, sibling subagents, parent targets, mixed gates, and OwnedChildFacet surface", async () => {
    let rootAToolOutputs: JsonObject[] = [];
    let childA1ToolOutputs: JsonObject[] = [];
    const slowChildGate = Effect.runSync(Deferred.make<void>());
    let targetIdsToAttack: {
      foreignChildId: string;
      otherRootId: string;
      ownChildId: string;
      selfRootId: string;
    } | null = null;
    let subagentAttackPlan: {
      parentRootId: string;
      selfSubId: string;
      siblingSubId: string;
    } | null = null;

    const { kernel } = await createTestKernel((ctx) => {
      const userPrompt = extractUserInputText(ctx.baseInput);
      if (userPrompt.includes("SLOW_OWNED_CHILD")) {
        return Stream.fromEffect(
          Deferred.await(slowChildGate).pipe(
            Effect.as(
              ProviderFrame.StepCompleted({ status: "completed", items: [] }),
            ),
          ),
        );
      }
      if (
        subagentAttackPlan &&
        ctx.threadId === subagentAttackPlan.selfSubId &&
        userPrompt.includes("SUBAGENT_ESCALATE")
      ) {
        if (ctx.interactionIndex === 0) {
          const calls = [
            makeFunctionCallItem("sub_atk_parent", "subagent", {
              action: "send",
              thread_id: subagentAttackPlan.parentRootId,
              prompt: "Subagent hijacking parent root",
            }),
            makeFunctionCallItem("sub_atk_sibling", "subagent", {
              action: "abort",
              thread_id: subagentAttackPlan.siblingSubId,
            }),
            makeFunctionCallItem("sub_atk_await_parent", "await_threads", {
              thread_ids: [subagentAttackPlan.parentRootId],
              mode: "all",
            }),
          ];
          return Stream.make(
            ProviderFrame.FunctionCalls({
              responseId: "resp_sub_atk_0",
              calls,
              stepItems: calls.map((c) => c.nativeCallItem),
            }),
          );
        }
        childA1ToolOutputs = extractAllToolResults(ctx.prefix);
        return simpleAnswerFrames("Subagent probe done.");
      }
      if (ctx.threadId === targetIdsToAttack?.selfRootId) {
        if (ctx.interactionIndex === 0) {
          const calls = [
            makeFunctionCallItem("atk_status_root", "subagent", {
              action: "status",
              thread_id: targetIdsToAttack.otherRootId,
            }),
            makeFunctionCallItem("atk_send_root", "subagent", {
              action: "send",
              thread_id: targetIdsToAttack.otherRootId,
              prompt: "Inject forged parent instruction",
            }),
            makeFunctionCallItem("atk_steer_child", "subagent", {
              action: "steer",
              thread_id: targetIdsToAttack.foreignChildId,
              prompt: "Hijack foreign subagent",
            }),
            makeFunctionCallItem("atk_abort_root", "subagent", {
              action: "abort",
              thread_id: targetIdsToAttack.otherRootId,
            }),
            makeFunctionCallItem("atk_abort_self", "subagent", {
              action: "abort",
              thread_id: targetIdsToAttack.selfRootId,
            }),
            makeFunctionCallItem("atk_await_mixed", "await_threads", {
              thread_ids: [
                targetIdsToAttack.ownChildId,
                targetIdsToAttack.foreignChildId,
              ],
              mode: "all",
            }),
            makeFunctionCallItem("own_list", "subagent", {
              action: "status",
            }),
          ];
          return Stream.make(
            ProviderFrame.FunctionCalls({
              responseId: "resp_atk_0",
              calls,
              stepItems: calls.map((c) => c.nativeCallItem),
            }),
          );
        }
        rootAToolOutputs = extractAllToolResults(ctx.prefix);
        return simpleAnswerFrames("Completed boundary probe.");
      }
      return simpleAnswerFrames("Legitimate child turn done.");
    });
    const { workbench } = kernel;

    const rootA = await workbench.createRootThread({ title: "Attacker Root A" });
    const rootB = await workbench.createRootThread({ title: "Victim Root B" });
    const facetA = kernel.forParentThread(rootA.threadId);

    const childA1Spawn = await facetA.spawnAndSubmitChild({
      task: "Legitimate child A1 initial run",
      objective: "Child A1",
      allowedRefs: null,
      rubricRefs: null,
    });
    const childA1Id = childA1Spawn.thread_id as string;
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(childA1Id), 1),
    );

    const childA2Spawn = await facetA.spawnAndSubmitChild({
      task: "SLOW_OWNED_CHILD under Root A",
      objective: "Child A2",
      allowedRefs: null,
      rubricRefs: null,
    });
    const childA2Id = childA2Spawn.thread_id as string;

    const childB1 = await kernel
      .forParentThread(rootB.threadId)
      .spawnAndSubmitChild({
        task: "Run legitimate child work under Root B",
        allowedRefs: null,
        rubricRefs: null,
      });
    const childB1Id = childB1.thread_id as string;

    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(childB1Id), 1),
    );
    await waitUntil(async () => {
      const s = (await workbench.getThread(childA2Id))?.state;
      return s !== undefined && CellState.$is("Running")(s);
    });

    // 1. OwnedChildFacet structural surface: inspect, interruptFromParent, archiveChild, ZERO rewind/rename!
    const ownedA2 = await facetA.resolveOwnedChild(childA2Id);
    expect("rewind" in ownedA2).toBe(false);
    expect("rename" in ownedA2).toBe(false);
    const inspectedA2 = await ownedA2.inspect();
    expect(inspectedA2.thread_id).toBe(childA2Id);
    const intrRes = await ownedA2.interruptFromParent();
    expect(intrRes.ok).toBe(true);
    await waitUntil(async () => {
      const s = (await workbench.getThread(childA2Id))?.state;
      return s !== undefined && CellState.$is("Idle")(s);
    });

    // 2. Subagent-initiated cross-thread escalation: childA1 targeting parent rootA and sibling childA2!
    const subagentFacetA1 = kernel.forParentThread(childA1Id);
    expect(subagentFacetA1.hasParent()).toBe(true);
    for (const subForbidden of [rootA.threadId, childA2Id, childB1Id, childA1Id]) {
      await expect(
        subagentFacetA1.resolveOwnedChild(subForbidden),
      ).rejects.toMatchObject({
        code: "unknown_subagent",
      });
      await expect(
        subagentFacetA1.evaluateOwnedGate(
          ThreadGateSpec.All({ threadIds: [subForbidden] }),
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "unknown_subagent" },
      });
    }

    // Also drive childA1's actual ToolHost turn attempting subagent/await_threads against parent & sibling
    subagentAttackPlan = {
      selfSubId: childA1Id,
      parentRootId: rootA.threadId,
      siblingSubId: childA2Id,
    };
    const ownedA1 = await facetA.resolveOwnedChild(childA1Id);
    await ownedA1.submitFromParent("SUBAGENT_ESCALATE", "queue", null);
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(childA1Id), 2),
    );
    expect(childA1ToolOutputs.length).toBe(3);
    for (const out of childA1ToolOutputs) {
      expect(out.ok).toBe(false);
    }

    // Archive childA2 via OwnedChildFacet.archiveChild()
    const archA2 = await ownedA2.archiveChild();
    expect(archA2.decision).toBe("ArchiveThread");
    expect(
      CellState.$is("Archived")((await workbench.getThread(childA2Id))!.state),
    ).toBe(true);

    // 3. Direct facet rejection check on ParentSubagentFacet (including MIXED gates with owned child FIRST!)
    for (const forbiddenTarget of [
      rootB.threadId,
      childB1Id,
      rootA.threadId,
      "sub_nonexistent",
    ]) {
      await expect(facetA.resolveOwnedChild(forbiddenTarget)).rejects.toMatchObject({
        code: "unknown_subagent",
      });
      await expect(
        facetA.evaluateOwnedGate(
          ThreadGateSpec.All({ threadIds: [childA1Id, forbiddenTarget] }),
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "unknown_subagent" },
      });
    }

    // 4. End-to-end model tool invocation rejection inside Root A's turn (including mixed gate [childA1Id, childB1Id])
    targetIdsToAttack = {
      selfRootId: rootA.threadId,
      ownChildId: childA1Id,
      otherRootId: rootB.threadId,
      foreignChildId: childB1Id,
    };
    await workbench.dispatchUserCommand(
      rootA.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_probe_a",
        prompt: "Attempt cross-thread subagent operations",
        busyPolicy: "queue",
      }),
    );

    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(rootA.threadId), 1),
    );

    expect(rootAToolOutputs.length).toBe(7);
    for (let i = 0; i < 6; i += 1) {
      expect(rootAToolOutputs[i]?.ok).toBe(false);
      expect((rootAToolOutputs[i]?.error as JsonObject)?.code).toBe(
        "unknown_subagent",
      );
    }
    // Own subagent list for Root A contains ONLY childA1 and childA2 (zero leakage of Root B or Child B1)
    const listedIds = (
      (rootAToolOutputs[6]?.subagents as Array<Record<string, unknown>>) ?? []
    )
      .map((s) => String(s.thread_id))
      .sort();
    expect(listedIds).toEqual([childA1Id, childA2Id].sort());

    // Victim Root B and Child B1 remain 100% unharmed (not archived, no injected turns)
    const victimRootB = (await workbench.getThread(rootB.threadId))!;
    expect(isIdleWithTurns(victimRootB, 0)).toBe(true);
    expect(victimRootB.title).toBe("Victim Root B");
  });

  it("renames threads and applies AutoTitleSink with 0ms stream blocking across Idle, active Running (preserving exact turnId + stepIndex + wchan + retired + frozenInstructions), Suspended, and Archived", async () => {
    const streamParked = Effect.runSync(Deferred.make<void>());
    const releaseStream = Effect.runSync(Deferred.make<void>());
    const seenInstructions: Array<string | undefined> = [];

    const { dir, kernel } = await createTestKernel((ctx) => {
      seenInstructions.push(ctx.instructions);
      const userPrompt = extractUserInputText(ctx.baseInput);
      if (userPrompt.includes("PARK_STREAM")) {
        const finalMsg = makeAssistantMessage("msg_parked", "Chunk 1 Chunk 2");
        return Stream.concat(
          Stream.make(
            ProviderFrame.TextDelta({
              itemId: "msg_parked",
              phase: "final_answer",
              delta: "Chunk 1 ",
              responseId: "resp_park",
            }),
          ),
          Stream.fromEffect(
            Deferred.succeed(streamParked, undefined).pipe(
              Effect.andThen(Deferred.await(releaseStream)),
              Effect.as(
                ProviderFrame.StepCompleted({
                  status: "completed",
                  responseId: "resp_park",
                  items: [finalMsg],
                }),
              ),
            ),
          ),
        );
      }
      if (userPrompt.includes("SUSPEND_ASK")) {
        if (ctx.interactionIndex === 0) {
          const ask = makeFunctionCallItem("c_ask_ren", "ask_parent", {
            question: "Pause for rename check?",
          });
          return Stream.make(
            ProviderFrame.FunctionCalls({
              responseId: "resp_susp",
              calls: [ask],
              stepItems: [ask.nativeCallItem],
            }),
          );
        }
      }
      return simpleAnswerFrames("Follow-up completed");
    });

    const stateChanges: ThreadSummarySnapshot[] = [];
    const subFiber = Effect.runFork(
      Stream.runForEach(kernel.workbench.subscribeEvents(), (ev) =>
        Effect.sync(() => {
          if (WorkspaceEvent.$is("ThreadStateChanged")(ev)) {
            stateChanges.push(ev.thread);
          }
        }),
      ),
    );

    // 1. Untitled root thread starts streaming and parks mid-stream once ProviderStream wchan is live
    const root = await kernel.workbench.createRootThread();
    expect(root.title).toBeUndefined();
    expect(root.titleSource).toBeUndefined();

    // Reject blank manual title
    await expect(
      kernel.workbench.renameThread(root.threadId, "   "),
    ).rejects.toMatchObject({ code: "invalid_arguments" });

    await kernel.workbench.dispatchUserCommand(
      root.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_park",
        prompt: "PARK_STREAM now",
        busyPolicy: "queue",
      }),
    );
    await Effect.runPromise(Deferred.await(streamParked));

    let expectedRunningState: CellState | undefined;
    await waitUntil(async () => {
      const live = await kernel.workbench.getThread(root.threadId);
      if (
        live !== undefined &&
        CellState.$is("Running")(live.state) &&
        live.state.wchan._tag === "ProviderStream"
      ) {
        expectedRunningState = live.state;
        return true;
      }
      return false;
    });

    // 2. AutoTitleSink WHILE Running preserves exact Running { turnId, stepIndex, wchan, retired } in SSE!
    expect(
      await kernel.autoTitleSink.trySetAutoTitle(
        root.threadId,
        "Auto Generated Draft v1",
      ),
    ).toBe(true);
    await waitUntil(() =>
      stateChanges.some(
        (s) =>
          s.threadId === root.threadId &&
          s.title === "Auto Generated Draft v1" &&
          s.titleSource === "auto" &&
          JSON.stringify(s.state) === JSON.stringify(expectedRunningState),
      ),
    );

    // Second AutoTitleSink update while still titleSource === "auto" succeeds!
    expect(
      await kernel.autoTitleSink.trySetAutoTitle(
        root.threadId,
        "Auto Generated Draft v2",
      ),
    ).toBe(true);
    expect((await kernel.workbench.getThread(root.threadId))?.title).toBe(
      "Auto Generated Draft v2",
    );

    // 3. Human rename mid-stream while releaseStream is STILL blocked -> 0ms blocking, preserves exact Running state!
    const renamedRunning = await kernel.workbench.renameThread(
      root.threadId,
      "Human Mid-Stream Title",
    );
    expect(renamedRunning.title).toBe("Human Mid-Stream Title");
    expect(renamedRunning.titleSource).toBe("user");
    expect(renamedRunning.state).toEqual(expectedRunningState);

    await waitUntil(() =>
      stateChanges.some(
        (s) =>
          s.threadId === root.threadId &&
          s.title === "Human Mid-Stream Title" &&
          s.titleSource === "user" &&
          JSON.stringify(s.state) === JSON.stringify(expectedRunningState),
      ),
    );

    // Late AutoTitleSink call MUST return false and NEVER overwrite human title
    expect(
      await kernel.autoTitleSink.trySetAutoTitle(
        root.threadId,
        "Stale Late Auto Title",
      ),
    ).toBe(false);
    expect((await kernel.workbench.getThread(root.threadId))?.title).toBe(
      "Human Mid-Stream Title",
    );

    // Release parked stream -> Turn 1 finishes; Turn 2 keeps byte-identical frozenInstructions!
    Effect.runSync(Deferred.succeed(releaseStream, undefined));
    await waitUntil(async () =>
      isIdleWithTurns(await kernel.workbench.getThread(root.threadId), 1),
    );

    await kernel.workbench.dispatchUserCommand(
      root.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_turn2",
        prompt: "Verify prefix cache intact",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(async () =>
      isIdleWithTurns(await kernel.workbench.getThread(root.threadId), 2),
    );
    expect(seenInstructions[1]).toBe(seenInstructions[0]);

    // 4. Rename while Suspended (on child subagent) preserves exact Suspended state
    const spawned = await kernel
      .forParentThread(root.threadId)
      .spawnAndSubmitChild({
        task: "SUSPEND_ASK child",
        allowedRefs: null,
        rubricRefs: null,
      });
    const childId = spawned.thread_id as string;
    await waitUntil(async () => {
      const s = (await kernel.workbench.getThread(childId))?.state;
      return s !== undefined && CellState.$is("Suspended")(s);
    });
    const preSuspState = (await kernel.workbench.getThread(childId))!.state;
    const renamedSuspended = await kernel.workbench.renameThread(
      childId,
      "Renamed Suspended Child",
    );
    expect(renamedSuspended.title).toBe("Renamed Suspended Child");
    expect(renamedSuspended.state).toEqual(preSuspState);

    // 5. Rename while Archived preserves exact Archived state and survives full DaemonKernel reboot
    await kernel.workbench.dispatchUserCommand(
      root.threadId,
      UserThreadCommand.Archive({
        commandId: "cmd_arch_ren",
        exitKind: "completed",
      }),
    );
    await waitUntil(async () => {
      const s = (await kernel.workbench.getThread(root.threadId))?.state;
      return s !== undefined && CellState.$is("Archived")(s);
    });
    const preArchState = (await kernel.workbench.getThread(root.threadId))!.state;
    const renamedArchived = await kernel.workbench.renameThread(
      root.threadId,
      "Final Archived Title",
    );
    expect(renamedArchived.title).toBe("Final Archived Title");
    expect(renamedArchived.titleSource).toBe("user");
    expect(renamedArchived.state).toEqual(preArchState);

    await Effect.runPromise(Fiber.interrupt(subFiber));
    await kernel.close();
    openKernels.pop();

    const rebooted = await bootKernelInDir(dir, () => simpleAnswerFrames("ok"));
    const persistedAfterReboot = (await rebooted.workbench.getThread(
      root.threadId,
    ))!;
    expect(persistedAfterReboot.title).toBe("Final Archived Title");
    expect(persistedAfterReboot.titleSource).toBe("user");
    expect(persistedAfterReboot.state).toEqual(preArchState);
  });

  it("reconciles orphaned Running threads, re-attaches owned thread_watches, and purges unowned forged watches on DaemonKernel.boot", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mas-chat-v5-boot-rec-"));
    tempDirs.push(dir);

    // Seed pre-crash SQLite + journal state on disk before booting DaemonKernel
    const seedStore = new StateStore(dir);
    await seedStore.initialize();
    const seedJournal = new RunJournalStore({ rootDirectory: dir });

    // 1. Thread A: crashed mid-turn without pendingDeferredCall -> reconciled to Idle
    const crashed = seedStore.createThread({
      threadId: "thr_crashed_a",
      parentThreadId: null,
      frozenInstructions: null,
      title: "Crashed Thread",
      binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
      mountPolicy: ROOT_MOUNT_POLICY,
      maxToolRounds: 6,
    });
    await seedJournal.ensureThreadJournal(crashed.threadId, crashed.binding);
    await seedJournal.beginTurn(
      crashed.threadId,
      "t_crash_1",
      [{ type: "message", role: "user", content: "In progress" }],
      makeFakeConfig("openai"),
    );
    seedStore.transitionCellState(
      crashed.threadId,
      CellState.Running({
        turnId: "t_crash_1",
        stepIndex: 0,
        wchan: WaitChannel.ProviderTtft(),
        retired: emptyRetiredWork(),
      }),
    );

    // 2. Watcher Parent B + Owned Child B1: crashed right while persisting pendingDeferredCall(AwaitingThreads) + watch
    const watcher = seedStore.createThread({
      threadId: "thr_watcher_b",
      parentThreadId: null,
      frozenInstructions: null,
      title: "Watcher Thread",
      binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
      mountPolicy: ROOT_MOUNT_POLICY,
      maxToolRounds: 6,
    });
    const ownedChild = seedStore.createThread({
      threadId: "sub_owned_b1",
      parentThreadId: watcher.threadId,
      frozenInstructions: null,
      objective: "Owned child already Idle",
      binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
      mountPolicy: SUBAGENT_MOUNT_POLICY,
      maxToolRounds: 24,
    });
    await seedJournal.ensureThreadJournal(watcher.threadId, watcher.binding);
    await seedJournal.ensureThreadJournal(ownedChild.threadId, ownedChild.binding);

    const ownedGate = ThreadGateSpec.All({ threadIds: [ownedChild.threadId] });
    await seedJournal.beginTurn(
      watcher.threadId,
      "t_watch_1",
      [{ type: "message", role: "user", content: "Await child" }],
      makeFakeConfig("openai"),
    );
    await seedJournal.checkpointTurn(watcher.threadId, "t_watch_1", {
      status: "in_progress",
      pendingDeferredCall: {
        callId: "call_w1",
        reason: SuspendReason.AwaitingThreads({ gate: ownedGate }),
      },
    });
    seedStore.transitionCellState(
      watcher.threadId,
      CellState.Running({
        turnId: "t_watch_1",
        stepIndex: 1,
        wchan: WaitChannel.ToolIo({ toolName: "await_threads", count: 1 }),
        retired: emptyRetiredWork(),
      }),
    );
    seedStore.createWatch({
      watchId: "watch_recover_owned",
      watcherThreadId: watcher.threadId,
      callId: "call_w1",
      gate: ownedGate,
    });

    // 3. Adversarial Intruder C with a corrupted/forged watch targeting Watcher B's child -> must NOT reattach!
    const intruder = seedStore.createThread({
      threadId: "thr_intruder_c",
      parentThreadId: null,
      frozenInstructions: null,
      title: "Intruder Root",
      binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
      mountPolicy: ROOT_MOUNT_POLICY,
      maxToolRounds: 6,
    });
    await seedJournal.ensureThreadJournal(intruder.threadId, intruder.binding);
    await seedJournal.beginTurn(
      intruder.threadId,
      "t_intruder_1",
      [{ type: "message", role: "user", content: "Forged watch" }],
      makeFakeConfig("openai"),
    );
    await seedJournal.checkpointTurn(intruder.threadId, "t_intruder_1", {
      status: "in_progress",
      pendingDeferredCall: {
        callId: "call_forged",
        reason: SuspendReason.AwaitingThreads({ gate: ownedGate }),
      },
    });
    seedStore.transitionCellState(
      intruder.threadId,
      CellState.Running({
        turnId: "t_intruder_1",
        stepIndex: 1,
        wchan: WaitChannel.ToolIo({ toolName: "await_threads", count: 1 }),
        retired: emptyRetiredWork(),
      }),
    );
    seedStore.createWatch({
      watchId: "watch_forged_unowned",
      watcherThreadId: intruder.threadId,
      callId: "call_forged",
      gate: ownedGate,
    });

    seedStore.close();

    // Atomic DaemonKernel.boot runs reconciliation automatically
    const kernel = await bootKernelInDir(dir, () =>
      simpleAnswerFrames("Resumed after crash!"),
    );

    expect(kernel.bootReport.reconciledThreads).toBe(3);
    expect(kernel.bootReport.reattachedWatches).toBe(1);

    // Crashed thread is back to Idle; Watcher B converged to Idle; Intruder C did NOT converge on foreign child!
    expect(
      CellState.$is("Idle")(
        (await kernel.workbench.getThread(crashed.threadId))!.state,
      ),
    ).toBe(true);
    await waitUntil(async () =>
      isIdleWithTurns(await kernel.workbench.getThread(watcher.threadId), 1),
    );
    const intruderAfter = (await kernel.workbench.getThread(intruder.threadId))!;
    expect(
      (await kernel.workbench.getThreadDetail(intruder.threadId)).turns.length,
    ).toBe(0);
    expect(CellState.$is("Suspended")(intruderAfter.state)).toBe(true);

    // External BOARD.md edit detection via workbench.board.syncExternalDiskEdit
    const boardPath = path.join(dir, "board", "BOARD.md");
    await writeFile(
      boardPath,
      "# Working Board\n\n## User Manual Note\nEdited externally.\n",
      "utf8",
    );
    const syncRes = await kernel.workbench.board.syncExternalDiskEdit();
    expect(syncRes.synced).toBe(true);
  });

  it("seals Failed turns cleanly, preserves prior frame history when a rollover turn fails, enforces IgnoreAutoHopLimit, and retires TurnBurstFacet on scope exit", async () => {
    // Part A: Failed rollover turn seals TurnCommitted(failed) without blinding future turns via orphaned contextStartTurnId
    const { kernel } = await createTestKernel((ctx) => {
      if (extractUserInputText(ctx.baseInput).includes("BOOM_ROLLOVER")) {
        return Stream.fail(new Error("Simulated upstream transport crash"));
      }
      return simpleAnswerFrames(`Turn ${ctx.turnId} ok`);
    });
    const { workbench } = kernel;

    const committedStatuses: string[] = [];
    const subFiber = Effect.runFork(
      Stream.runForEach(workbench.subscribeEvents(), (ev) =>
        Effect.sync(() => {
          if (WorkspaceEvent.$is("TurnCommitted")(ev)) {
            committedStatuses.push(ev.turn.status);
          }
        }),
      ),
    );

    const root = await workbench.createRootThread({
      title: "Rollover Failure Resilience",
    });
    await workbench.dispatchUserCommand(
      root.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_r1",
        prompt: "First turn",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(root.threadId), 1),
    );

    // Rollover turn fails mid-flight -> Failed branch seals turn.committed(failed) AND keeps contextStartTurnId null!
    await workbench.dispatchUserCommand(
      root.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_r2_fail",
        prompt: "BOOM_ROLLOVER",
        busyPolicy: "queue",
        rollover: true,
      }),
    );
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(root.threadId), 2),
    );
    expect(committedStatuses).toEqual(["completed", "failed"]);

    const inspectedAfterFailedRollover = await workbench.inspectThreadContext(
      root.threadId,
    );
    expect(inspectedAfterFailedRollover.contextStartTurnId).toBeNull();
    expect(inspectedAfterFailedRollover.turns.length).toBe(2);

    // Subsequent normal turn still sees full prior history (not blinded by failed rollover)!
    await workbench.dispatchUserCommand(
      root.threadId,
      UserThreadCommand.Submit({
        commandId: "cmd_r3_ok",
        prompt: "Recover after failed rollover",
        busyPolicy: "queue",
      }),
    );
    await waitUntil(async () =>
      isIdleWithTurns(await workbench.getThread(root.threadId), 3),
    );
    const inspectedAfterRecovery = await workbench.inspectThreadContext(
      root.threadId,
    );
    expect(inspectedAfterRecovery.turns.length).toBe(3);
    await Effect.runPromise(Fiber.interrupt(subFiber));

    // Part B: Direct AgentCellEngine verification of IgnoreAutoHopLimit (autoHop >= 3) & TurnBurstFacet retirement confinement
    const unitDir = await mkdtemp(
      path.join(os.tmpdir(), "mas-chat-v5-burst-facet-"),
    );
    tempDirs.push(unitDir);
    const runtime = makeKernelRuntime();
    const stateStore = new StateStore(unitDir);
    await stateStore.initialize();
    const journalStore = new RunJournalStore({ rootDirectory: unitDir, runtime });
    const memoryStore = new MemoryStore({ dataDirectory: unitDir });
    await memoryStore.initialize();
    const boardStore = new BoardStore({
      dataDirectory: unitDir,
      revisionBackend: stateStore.createBoardRevisionBackend(),
    });
    await boardStore.initialize();
    const eventHub = await runtime.runPromise(
      WorkspaceEventHub.make(() => new Date()),
    );
    const engine = await runtime.runPromise(
      AgentCellEngine.make({
        stateStore,
        journalStore,
        memoryStore,
        boardStore,
        eventHub,
        runtime,
        foldTriggerChars: null,
        now: () => new Date(),
        readDeveloperPrompt: () => "System prompt",
        getAdapter: () => makeFakeAdapter("openai", () => simpleAnswerFrames("ok")),
        getToolHost: () => composeLocalToolHost([]),
      }),
    );

    try {
      const unitRow = stateStore.createThread({
        threadId: "thr_unit_1",
        parentThreadId: null,
        frozenInstructions: null,
        binding: { provider: "openai", api: "responses", model: "gpt-5.4" },
        mountPolicy: ROOT_MOUNT_POLICY,
        maxToolRounds: 6,
      });
      await journalStore.ensureThreadJournal(unitRow.threadId, unitRow.binding);

      // 1. autoHop >= 3 guard rejects runaway background excitation
      const hopReceipt = await runtime.runPromise(
        engine.dispatchCommand(
          unitRow.threadId,
          ThreadCommand.Submit({
            commandId: "cmd_hop_limit",
            prompt: "Runaway workflow",
            source: "workflow",
            busyPolicy: "queue",
            autoHop: 3,
          }),
        ),
      );
      expect(hopReceipt).toEqual({
        accepted: false,
        commandId: "cmd_hop_limit",
        threadId: "thr_unit_1",
        decision: "IgnoreAutoHopLimit",
        reason: "auto_hop_limit_reached",
      });

      // 2. TurnBurstFacet active -> retired lifecycle confinement
      await runtime.runPromise(
        engine.syncThreadState(
          unitRow.threadId,
          CellState.Running({
            turnId: "t_burst_1",
            stepIndex: 0,
            wchan: WaitChannel.ProviderTtft(),
            retired: emptyRetiredWork(),
          }),
        ),
      );
      const { facet, retire } = engine.mintTurnBurstFacet(
        unitRow.threadId,
        "t_burst_1",
      );
      await runtime.runPromise(
        facet.reportStepProgress(2, WaitChannel.ProviderStream({ cursor: 5 }), {
          completedSteps: 2,
          uniqueDocsRead: 1,
          artifactsWritten: 0,
          stateCommits: 0,
        }),
      );
      const midSummary = (await runtime.runPromise(
        engine.getLiveThreadSummary(unitRow.threadId),
      ))!;
      expect(midSummary.state).toEqual(
        CellState.Running({
          turnId: "t_burst_1",
          stepIndex: 2,
          wchan: WaitChannel.ProviderStream({ cursor: 5 }),
          retired: {
            completedSteps: 2,
            uniqueDocsRead: 1,
            artifactsWritten: 0,
            stateCommits: 0,
          },
        }),
      );

      // Retire burst facet (simulating runScopedCellBurst scope exit) and move thread to Idle
      retire();
      await runtime.runPromise(
        engine.syncThreadState(
          unitRow.threadId,
          CellState.Idle({ turnCount: 0 }),
        ),
      );

      const observedEventsAfterRetire: WorkspaceEvent[] = [];
      const hubSub = Effect.runFork(
        Stream.runForEach(eventHub.subscribeStream(), (ev) =>
          Effect.sync(() => {
            observedEventsAfterRetire.push(ev);
          }),
        ),
      );

      // Post-retire calls to reportStepProgress, emitStreamDelta, and sealCommittedTurn MUST be 100% dead no-ops!
      await runtime.runPromise(
        facet.reportStepProgress(
          9,
          WaitChannel.ProviderStream({ cursor: 99 }),
          emptyRetiredWork(),
        ),
      );
      await runtime.runPromise(
        facet.emitStreamDelta(
          TurnStreamDeltaPayload.AssistantText({
            stepIndex: 9,
            itemId: "ghost",
            phase: "final_answer",
            text: "late delta",
          }),
        ),
      );
      await facet.sealCommittedTurn({
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        sessionId: unitRow.threadId,
        kind: "turn.committed",
        turnId: "t_burst_1",
        startedAt: "2026-12-01T00:00:00.000Z",
        at: "2026-12-01T00:00:01.000Z",
        lineage: { parentTurnId: null },
        configuration: makeFakeConfig("openai"),
        inputItems: [{ type: "message", role: "user", content: "ghost" }],
        outputItems: [],
        status: "completed",
      });

      const afterRetireSummary = (await runtime.runPromise(
        engine.getLiveThreadSummary(unitRow.threadId),
      ))!;
      expect(afterRetireSummary.state).toEqual(CellState.Idle({ turnCount: 0 }));
      expect(stateStore.getThread(unitRow.threadId)?.headTurnId).toBeNull();
      expect(observedEventsAfterRetire).toEqual([]);
      await Effect.runPromise(Fiber.interrupt(hubSub));
    } finally {
      await runtime.runPromise(engine.close());
      await runtime.runPromise(eventHub.shutdown());
      stateStore.close();
      await runtime.dispose();
    }
  });
});
