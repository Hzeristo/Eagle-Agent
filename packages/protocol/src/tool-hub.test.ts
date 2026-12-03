import { Effect, Stream } from "effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vitest";
import {
  compilePythonToolStubs,
  compileTypeScriptToolStubs,
  composeLocalToolHost,
  defineTool,
  defineToolOperation,
  formatPtcFailureResult,
  InterruptOutcome,
  InterruptRequest,
  JOURNAL_SCHEMA_VERSION,
  makeTurnChannelController,
  partitionToolCallsByMutability,
  ProviderFrame,
  renderCompactToolSdkBlock,
  runScopedCellBurst,
  runTurnChannel,
  TOOL_BUDGET_EXCEEDED_CODE,
  ToolPreemptedError,
  TurnChannelMode,
  type EntityRef,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type ProviderAdapter,
  type RunConfigurationSnapshot,
  type SessionMetadata,
  type ToolOperationSpec,
  type ToolPack,
  type TurnJournalPort,
} from "./index.js";

function buildMockMultiActionPacks(): readonly ToolPack[] {
  const memoryOps: readonly ToolOperationSpec[] = [
    defineToolOperation({
      id: "memory_read",
      toolName: "memory",
      action: "read",
      capability: "personal_memory",
      mutability: "read_only",
      summary: "Read numbered lines from personal memory.",
      parameters: Schema.Struct({
        path: Schema.String,
        start_line: Schema.optionalKey(Schema.Int),
      }),
      returns: Schema.Struct({
        ok: Schema.Boolean,
        content: Schema.String,
      }),
    }),
    defineToolOperation({
      id: "memory_search",
      toolName: "memory",
      action: "search",
      capability: "personal_memory",
      mutability: "read_only",
      summary: "Search personal memory topics.",
      parameters: Schema.Struct({
        queries: Schema.Array(Schema.String),
        scope: Schema.optionalKey(
          Schema.Literals(["memory", "transcripts", "all"]),
        ),
      }),
      returns: Schema.Struct({
        ok: Schema.Boolean,
        hits: Schema.Array(Schema.String),
      }),
    }),
    defineToolOperation({
      id: "memory_note",
      toolName: "memory",
      action: "note",
      capability: "personal_memory",
      mutability: "append_only",
      exposure: "top_level",
      summary: "Append an inbox note.",
      parameters: Schema.Struct({
        slug: Schema.String,
        content: Schema.String,
      }),
      returns: Schema.Struct({
        ok: Schema.Boolean,
        ref: Schema.String,
      }),
    }),
  ];

  const memoryPack: ToolPack = {
    name: "memory",
    definitions: [
      defineTool({
        name: "memory",
        capability: "personal_memory",
        mutability: "append_only",
        description: "Multiplexed memory tool.",
        parameters: Schema.Struct({
          action: Schema.Literals(["read", "search", "note"]),
          path: Schema.optionalKey(Schema.String),
          start_line: Schema.optionalKey(Schema.Int),
          queries: Schema.optionalKey(Schema.Array(Schema.String)),
          scope: Schema.optionalKey(
            Schema.Literals(["memory", "transcripts", "all"]),
          ),
          slug: Schema.optionalKey(Schema.String),
          content: Schema.optionalKey(Schema.String),
        }),
      }),
    ],
    operations: memoryOps,
    async execute(_name, args, context) {
      if (args.action === "read") {
        return { ok: true, content: `lines of ${String(args.path)}` };
      }
      if (args.action === "search") {
        return { ok: true, hits: ["mem:topics/reading-craft.md"] };
      }
      if (args.action === "note") {
        return {
          ok: true,
          ref: `mem:inbox/${String(args.slug)}.md`,
          threadId: context.threadId,
        };
      }
      return { ok: false, error: { code: "bad_action", message: "bad" } };
    },
  };

  const bakaPack: ToolPack = {
    name: "baka",
    definitions: [
      defineTool({
        name: "baka_tsuki",
        capability: "public_web",
        mutability: "read_only",
        description: "Baka-Tsuki reader.",
        parameters: Schema.Struct({
          action: Schema.Literal("read"),
          pages: Schema.Array(Schema.String),
        }),
      }),
    ],
    operations: [
      defineToolOperation({
        id: "baka_tsuki_read",
        toolName: "baka_tsuki",
        action: "read",
        capability: "public_web",
        mutability: "read_only",
        summary: "Read Baka-Tsuki pages and mint doc refs.",
        parameters: Schema.Struct({
          pages: Schema.Array(Schema.String),
        }),
        returns: Schema.Struct({
          ok: Schema.Boolean,
          ref: Schema.String,
        }),
      }),
    ],
    async execute(_name, _args, context) {
      const minted: EntityRef = "doc:0123456789abcdef";
      context.mintAuthorizedRef?.(minted);
      return { ok: true, ref: minted };
    },
  };

  return [memoryPack, bakaPack];
}

function makeTestJournal(threadId: string) {
  let eventIndex = 0;
  let activeTurnId: string | undefined;
  let status: SessionMetadata["status"] = "idle";
  const recordedToolResults: NativeItem[] = [];
  const committedOutputs: NativeItem[][] = [];

  const meta = (): SessionMetadata => ({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: threadId,
    binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    status,
    ...(activeTurnId ? { activeTurnId } : {}),
    lastEventIndex: eventIndex,
    lastSequenceNumber: -1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:01.000Z",
  });

  const journal: TurnJournalPort = {
    beginTurn: vi.fn(async (_tid, turnId) => {
      activeTurnId = turnId;
      status = "queued";
      eventIndex += 1;
      return meta();
    }),
    checkpointTurn: vi.fn(async (_tid, _turnId, cp) => {
      status = cp.status;
      eventIndex += 1;
      return meta();
    }),
    flushTurn: vi.fn(async () => meta()),
    beginInteraction: vi.fn(async () => {
      status = "in_progress";
      eventIndex += 1;
      return meta();
    }),
    recordToolResult: vi.fn(async (_tid, _turnId, _idx, _cid, item) => {
      recordedToolResults.push(item);
      eventIndex += 1;
      return meta();
    }),
    recordTurnOutput: vi.fn(async (_tid, _turnId, out) => {
      status = out.status;
      activeTurnId = undefined;
      committedOutputs.push(out.items);
      eventIndex += 1;
      return meta();
    }),
    failTurnIfActive: vi.fn(async () => {
      status = "failed";
      activeTurnId = undefined;
      return meta();
    }),
    abortTurnIfActive: vi.fn(async () => {
      status = "cancelled";
      activeTurnId = undefined;
      return meta();
    }),
    stopTurn: vi.fn(async () => {
      status = "cancelled";
      activeTurnId = undefined;
      return meta();
    }),
    getMetadata: vi.fn(async () => meta()),
  };

  return { journal, recordedToolResults, committedOutputs };
}

function makeSyntheticAdapter(
  steps: ReadonlyArray<(prefix: readonly NativeItem[]) => Stream.Stream<ProviderFrame, unknown>>,
): ProviderAdapter {
  const cfg: RunConfigurationSnapshot = {
    model: "gpt-6-astra",
    background: true,
    stream: true,
    store: false,
    tools: [],
  };
  return {
    provider: "openai",
    promptInput: (prompt) => [{ role: "user", content: prompt }],
    countVisibleChars: (items) =>
      items.filter((i) => i.type === "message").length,
    prepareInitialStep: ({ inputItems }) => ({
      background: true,
      baseInput: inputItems,
      configuration: cfg,
      supportsForegroundFallback: false,
    }),
    prepareContinuationStep: ({ baseInput, configuration }) => ({
      background: true,
      baseInput,
      configuration,
      supportsForegroundFallback: false,
    }),
    restoreStepFromInflight: ({ inflight }) => ({
      background: inflight.configuration.background,
      baseInput: inflight.inputItems,
      configuration: inflight.configuration,
      pendingCalls: [],
      reducedItems: inflight.reducedItems,
      stepItems: inflight.reducedItems,
    }),
    parseToolCallArguments: (call) => ({
      ok: true,
      args: isRecord(call.rawArguments)
        ? call.rawArguments
        : (JSON.parse(String(call.rawArguments)) as JsonObject),
    }),
    formatToolResultItem: (call, result) => ({
      type: "function_call_output",
      call_id: call.callId,
      output: result,
    }),
    isToolBudgetExceededItem: (item) =>
      isRecord(item.output) &&
      isRecord(item.output.error) &&
      item.output.error.code === TOOL_BUDGET_EXCEEDED_CODE,
    formatErrorDiagnostic: (err) => ({
      message: err instanceof Error ? err.message : String(err),
    }),
    isTransientContinuationCreateError: () => false,
    openStep: ({ interactionIndex, prefix }) =>
      steps[interactionIndex]!(prefix),
    resumeStep: () => Stream.empty,
    cancelStep: () => Effect.succeed({ status: "cancelled" as const }),
  };
}

function isRecord(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

describe("LLM-Transparent Tool Hub, Stub Compiler & TurnChannel Tool Execution", () => {
  it("resolves per-action mutability so read_only sub-actions batch concurrently while mutating sub-actions stay serial", () => {
    const host = composeLocalToolHost(buildMockMultiActionPacks(), {
      threadId: "root-1",
      allowedCapabilities: ["personal_memory", "public_web"],
    });

    expect(host.resolveCallMutability("memory", { action: "read", path: "user.md" })).toBe(
      "read_only",
    );
    expect(host.resolveCallMutability("memory", { action: "search", queries: ["x"] })).toBe(
      "read_only",
    );
    expect(host.resolveCallMutability("memory", { action: "note", slug: "s", content: "c" })).toBe(
      "append_only",
    );
    expect(host.resolveCallMutability("unknown_tool", {})).toBe("state_mutating");

    const calls = [
      { id: "c1", name: "memory", args: { action: "read", path: "user.md" } },
      { id: "c2", name: "memory", args: { action: "search", queries: ["a"] } },
      { id: "c3", name: "baka_tsuki", args: { action: "read", pages: ["WA2"] } },
      { id: "c4", name: "memory", args: { action: "note", slug: "n1", content: "hi" } },
      { id: "c5", name: "memory", args: { action: "read", path: "MEMORY.md" } },
    ];

    const batches = partitionToolCallsByMutability(
      calls,
      (c) => c.name,
      (name, args) => host.resolveCallMutability(name, args),
      (c) => c.args,
    );

    expect(batches).toHaveLength(3);
    expect(batches[0]).toEqual({
      parallel: true,
      calls: [calls[0], calls[1], calls[2]],
    });
    expect(batches[1]).toEqual({
      parallel: false,
      calls: [calls[3]],
    });
    expect(batches[2]).toEqual({
      parallel: false,
      calls: [calls[4]],
    });
  });

  it("enforces CQS on executeSdkOperation, supports sdk_only folding, and compiles deterministic .pyi and .d.ts stubs", async () => {
    const mintedLog: EntityRef[] = [];
    const allowedRefs = new Set<string>(["mem:topics/reading-craft.md"]);

    const host = composeLocalToolHost(buildMockMultiActionPacks(), {
      threadId: "root-1",
      allowedCapabilities: ["personal_memory", "public_web"],
      allowedRefs,
      exposureOverrides: {
        baka_tsuki: "sdk_only",
      },
      onMintRef: (ref) => mintedLog.push(ref),
    });

    expect(host.definitions.map((d) => d.name)).toEqual(["memory"]);
    expect(host.sdkOperations.map((op) => op.id)).toEqual([
      "memory_read",
      "memory_search",
      "baka_tsuki_read",
    ]);

    const rejected = await host.executeSdkOperation(
      "memory_note",
      { slug: "leak", content: "nope" },
      "sdk-mut-1",
    );
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: "mutating_tool_forbidden_in_sdk" },
    });

    const topLevelBlocked = await host.execute(
      "baka_tsuki",
      { action: "read", pages: ["White Album 2"] },
      "top-sdk-only",
    );
    expect(topLevelBlocked).toMatchObject({
      ok: false,
      error: { code: "tool_not_exposed_top_level" },
    });

    const progressEvents: string[] = [];
    let hostSawMintedRef = false;
    const btRes = await host.executeSdkOperation(
      "baka_tsuki_read",
      { pages: ["White Album 2"] },
      "sdk-bt-1",
      undefined,
      {
        emitProgress: (ev) => progressEvents.push(`${ev.operationId}:${ev.status}`),
      },
    );
    await host.executeSdkOperation(
      "memory_read",
      { path: "user.md" },
      "sdk-check-refs",
      undefined,
      {
        onToolInvocationAttempt: ({ context }) => {
          hostSawMintedRef = Boolean(
            context.allowedRefs?.has("doc:0123456789abcdef"),
          );
        },
      },
    );
    expect(btRes).toEqual({ ok: true, ref: "doc:0123456789abcdef" });
    expect(progressEvents).toEqual([
      "baka_tsuki_read:in_progress",
      "baka_tsuki_read:completed",
    ]);
    expect(mintedLog).toEqual(["doc:0123456789abcdef"]);
    expect(allowedRefs.has("doc:0123456789abcdef")).toBe(false);
    expect(hostSawMintedRef).toBe(true);

    const pyStubs = compilePythonToolStubs(host.sdkOperations);
    expect(pyStubs).toContain("class MemoryReadResult(TypedDict):");
    expect(pyStubs).toContain(
      "def memory_read(*, path: str, start_line: int | None = None) -> MemoryReadResult:",
    );
    expect(pyStubs).toContain(
      'Literal["memory", "transcripts", "all"] | None = None',
    );
    expect(pyStubs).not.toContain("memory_note");

    const tsStubs = compileTypeScriptToolStubs(host.sdkOperations);
    expect(tsStubs).toContain("export interface ToolArgsMap");
    expect(tsStubs).toContain("export interface ToolOutputMap");
    expect(tsStubs).toContain("export declare namespace tools");
    expect(tsStubs).toContain("export function baka_tsuki_read(args: BakaTsukiReadArgs): BakaTsukiReadResult;");
    expect(tsStubs).not.toContain("memory_note");

    const sdkBlock = renderCompactToolSdkBlock(host, "python");
    expect(sdkBlock).toMatch(/^<tool_hub_sdk language="python" mode="read_only">/);
    expect(sdkBlock).toContain("def baka_tsuki_read");
  });

  it("streams local.tool.subcall telemetry and preserves partial workbench output on Gear 3 PreemptStep inside TurnChannel", async () => {
    let notifyWorkbenchRunning!: () => void;
    const workbenchStarted = new Promise<void>((resolve) => {
      notifyWorkbenchRunning = resolve;
    });

    const workbenchPack: ToolPack = {
      name: "workbench",
      definitions: [
        defineTool({
          name: "workbench_exec",
          capability: "sandbox_artifact",
          mutability: "read_only",
          description: "Execute script in controlled workbench.",
          parameters: Schema.Struct({
            code: Schema.String,
          }),
        }),
      ],
      async execute(_name, _args, context, signal) {
        context.emitProgress?.({
          operationId: "recall",
          toolName: "recall",
          arguments: { ref: "doc:0123456789abcdef#L1-L20" },
          status: "in_progress",
        });
        context.emitProgress?.({
          operationId: "recall",
          toolName: "recall",
          arguments: { ref: "doc:0123456789abcdef#L1-L20" },
          result: { ok: true, spilled_chars: 0 },
          status: "completed",
        });
        notifyWorkbenchRunning();
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }).catch(() => {
          throw new ToolPreemptedError({
            captured_stdout: "row_count=42\n",
            bridge_calls: 1,
            workspace_files: ["cleaned.csv"],
          });
        });
        return { ok: true };
      },
    };

    const host = composeLocalToolHost([workbenchPack], {
      threadId: "sub-1",
      allowedCapabilities: ["sandbox_artifact"],
    });
    const { journal, recordedToolResults, committedOutputs } =
      makeTestJournal("sub-1");
    const ctrl = makeTurnChannelController();
    const collectedEvents: NormalizedEvent[] = [];

    const adapter = makeSyntheticAdapter([
      () =>
        Stream.make(
          ProviderFrame.Created({
            responseId: "resp-0",
            status: "in_progress",
          }),
          ProviderFrame.FunctionCalls({
            responseId: "resp-0",
            stepItems: [
              {
                id: "item-call-wb-1",
                type: "function_call",
                call_id: "call-wb-1",
                name: "workbench_exec",
              },
            ],
            calls: [
              {
                callId: "call-wb-1",
                itemId: "item-call-wb-1",
                name: "workbench_exec",
                rawArguments: { code: "print(42)" },
                nativeCallItem: { id: "item-call-wb-1" },
              },
            ],
          }),
        ),
      () =>
        Stream.make(
          ProviderFrame.Created({
            responseId: "resp-1",
            status: "in_progress",
          }),
          ProviderFrame.StepCompleted({
            responseId: "resp-1",
            status: "completed",
            items: [{ type: "message", role: "assistant", content: "Steered answer" }],
          }),
        ),
    ]);

    const runPromise = Effect.runPromise(
      runScopedCellBurst(
        runTurnChannel({
          threadId: "sub-1",
          adapter,
          journal,
          controller: ctrl,
          mode: TurnChannelMode.Start({
            turnId: "turn-1",
            turns: [],
            inputItems: [{ role: "user", content: "Run script" }],
            toolHost: host,
          }),
          onProgress: (upd) => {
            if (upd._tag === "Event") collectedEvents.push(upd.event);
          },
        }),
      ),
    );

    await workbenchStarted;
    const preemptOutcome = await Effect.runPromise(
      ctrl.interrupt(
        InterruptRequest.PreemptStep({
          steerItems: [{ role: "user", content: "Switch column filter" }],
        }),
      ),
    );
    expect(preemptOutcome).toEqual(
      InterruptOutcome.PreemptedStep({ interactionIndex: 0 }),
    );

    const burst = await runPromise;
    expect(burst).toMatchObject({
      _tag: "Completed",
      value: { turnId: "turn-1", status: "completed" },
    });

    expect(recordedToolResults).toHaveLength(1);
    expect(recordedToolResults[0]).toMatchObject({
      call_id: "call-wb-1",
      output: {
        ok: false,
        captured_stdout: "row_count=42\n",
        bridge_calls: 1,
        workspace_files: ["cleaned.csv"],
        error: {
          code: "preempted",
          kind: "aborted",
        },
      },
    });
    expect(committedOutputs[0]).toEqual(
      expect.arrayContaining([
        {
          role: "user",
          content: "<steer_update>\nSwitch column filter\n</steer_update>",
        },
      ]),
    );

    const subEvents = collectedEvents.filter(
      (e) =>
        e.kind === "tool" &&
        (e.sourceType === "local.tool.subcall" ||
          e.sourceType === "local.tool.subresult"),
    );
    expect(subEvents).toHaveLength(2);
    expect(subEvents[0]).toMatchObject({
      kind: "tool",
      sourceType: "local.tool.subcall",
      parentCallId: "call-wb-1",
      name: "recall",
      status: "in_progress",
    });

    expect(
      formatPtcFailureResult({
        kind: "thrown_exception",
        message: "KeyError: 'price'",
        capturedStdout: "parsed 10 rows\n",
        bridgeCalls: 2,
        workspaceFiles: ["draft.json"],
        artifacts: ["artifact:sub-1/table.csv"],
      }),
    ).toEqual({
      ok: false,
      error: {
        code: "thrown_exception",
        kind: "thrown_exception",
        message: "KeyError: 'price'",
      },
      captured_stdout: "parsed 10 rows\n",
      bridge_calls: 2,
      workspace_files: ["draft.json"],
      artifacts: ["artifact:sub-1/table.csv"],
    });
  });

  it("enforces single-source Effect.Schema input/return gates, canonical invocation hook, and :sub:n sequencing", async () => {
    const attempts: string[] = [];
    const strictPack: ToolPack = {
      name: "strict",
      definitions: [
        defineTool({
          name: "search_docs",
          capability: "public_web",
          mutability: "read_only",
          description: "Strict search tool.",
          parameters: Schema.Struct({
            queries: Schema.Array(Schema.NonEmptyString).check(
              Schema.isMinLength(1),
              Schema.isMaxLength(3),
            ),
            limit: Schema.optionalKey(
              Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(1),
                Schema.isLessThanOrEqualTo(50),
              ),
            ),
            mode: Schema.optionalKey(Schema.Literals(["fast", "deep"])),
          }),
          returns: Schema.Struct({
            ok: Schema.Boolean,
            count: Schema.Int,
          }),
        }),
      ],
      async execute(_name, args) {
        if (args.mode === "deep") {
          return { ok: true, count: "bad_return_type" as unknown as number };
        }
        return { ok: true, count: (args.queries as string[]).length };
      },
    };

    let streak = 0;
    let lastFingerprint = "";
    const host = composeLocalToolHost([strictPack], {
      threadId: "sub-1",
      allowedCapabilities: ["public_web"],
      validateReturns: true,
      onToolInvocationAttempt: ({ toolName, canonicalArgs }) => {
        const fp = `${toolName}:${canonicalArgs}`;
        attempts.push(fp);
        streak = fp === lastFingerprint ? streak + 1 : 1;
        lastFingerprint = fp;
        if (streak >= 3) {
          return { blocked: true, message: "Repeated identical call blocked" };
        }
        return undefined;
      },
    });

    expect(
      await host.execute(
        "search_docs",
        { limit: "10", queries: ["a"] } as unknown as JsonObject,
        "bad-1",
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_tool_arguments" } });
    expect(
      await host.execute(
        "search_docs",
        { queries: ["a"], limit: "10" } as unknown as JsonObject,
        "bad-2",
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_tool_arguments" } });
    expect(
      await host.execute(
        "search_docs",
        { queries: ["a"], limit: "10" } as unknown as JsonObject,
        "bad-3",
      ),
    ).toMatchObject({ ok: false, error: { code: "tool_loop_blocked" } });
    expect(attempts[0]).toBe(attempts[1]);

    for (const badArgs of [
      { queries: ["x"], extra: true },
      { queries: ["x"], limit: null },
      { queries: ["x"], limit: 2.5 },
      { queries: ["x"], limit: 0 },
      { queries: [] },
      { queries: [""] },
      { queries: ["x"], mode: "invalid" },
    ]) {
      expect(
        await host.execute(
          "search_docs",
          badArgs as unknown as JsonObject,
          "bad-case",
        ),
      ).toMatchObject({ ok: false, error: { code: "invalid_tool_arguments" } });
    }

    expect(
      await host.execute("search_docs", { queries: ["ok"], limit: 5 }, "ok-1"),
    ).toEqual({ ok: true, count: 1 });

    await expect(
      host.execute(
        "search_docs",
        { queries: ["ok"], mode: "deep" },
        "bad-ret",
      ),
    ).rejects.toThrow(/return payload violated schema/);

    const throwingPack: ToolPack = {
      name: "throwing",
      definitions: [
        defineTool({
          name: "boom_read",
          capability: "public_web",
          mutability: "read_only",
          description: "Throws inside SDK.",
          parameters: Schema.Struct({
            id: Schema.String,
          }),
        }),
        defineTool({
          name: "orchestrator",
          capability: "sandbox_artifact",
          mutability: "read_only",
          description: "Runs two subcalls.",
          parameters: Schema.Struct({}),
        }),
      ],
      async execute(name, args, context) {
        if (name === "boom_read") {
          if (args.id === "explode") throw new Error("socket reset");
          return { ok: true, id: String(args.id) };
        }
        await subHost.executeSdkOperation(
          "boom_read",
          { id: "first" },
          "ptc-sub-a",
          undefined,
          context.emitProgress ? { emitProgress: context.emitProgress } : {},
        );
        await expect(
          subHost.executeSdkOperation(
            "boom_read",
            { id: "explode" },
            "ptc-sub-b",
            undefined,
            context.emitProgress ? { emitProgress: context.emitProgress } : {},
          ),
        ).rejects.toThrow("socket reset");
        return { ok: true };
      },
    };
    const subHost = composeLocalToolHost([throwingPack]);
    const { journal } = makeTestJournal("s-sub");
    const events: NormalizedEvent[] = [];

    const adapter = makeSyntheticAdapter([
      () =>
        Stream.make(
          ProviderFrame.Created({ responseId: "r-sub-0", status: "in_progress" }),
          ProviderFrame.FunctionCalls({
            responseId: "r-sub-0",
            stepItems: [{ id: "item-parent-1", type: "function_call", call_id: "parent-1" }],
            calls: [
              {
                callId: "parent-1",
                itemId: "item-parent-1",
                name: "orchestrator",
                rawArguments: {},
                nativeCallItem: { id: "item-parent-1" },
              },
            ],
          }),
        ),
      () =>
        Stream.make(
          ProviderFrame.Created({ responseId: "r-sub-1", status: "in_progress" }),
          ProviderFrame.StepCompleted({
            responseId: "r-sub-1",
            status: "completed",
            items: [{ type: "message", role: "assistant", content: "Done" }],
          }),
        ),
    ]);

    await Effect.runPromise(
      runScopedCellBurst(
        runTurnChannel({
          threadId: "s-sub",
          adapter,
          journal,
          mode: TurnChannelMode.Start({
            turnId: "t-sub",
            turns: [],
            inputItems: [{ role: "user", content: "Go" }],
            toolHost: subHost,
          }),
          onProgress: (u) => {
            if (u._tag === "Event") events.push(u.event);
          },
        }),
      ),
    );

    const subItems = events
      .filter(
        (e): e is Extract<NormalizedEvent, { kind: "tool" }> =>
          e.kind === "tool" && e.sourceType.startsWith("local.tool.sub"),
      )
      .map((e) => `${e.itemId}:${e.callId}:${e.status}`);
    expect(subItems).toEqual([
      "item-parent-1:sub:1:ptc-sub-a:in_progress",
      "item-parent-1:sub:1:ptc-sub-a:completed",
      "item-parent-1:sub:2:ptc-sub-b:in_progress",
      "item-parent-1:sub:2:ptc-sub-b:failed",
    ]);
  });
});
