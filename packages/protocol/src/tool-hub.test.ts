import { Effect } from "effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vitest";
import {
  compilePythonToolStubs,
  compileTypeScriptToolStubs,
  composeLocalToolHost,
  createTurnExecutionController,
  defineTool,
  defineToolOperation,
  executeSandboxedToolBatches,
  formatPtcFailureResult,
  partitionToolCallsByMutability,
  renderCompactToolSdkBlock,
  ToolPreemptedError,
  TurnStateMachine,
  type EntityRef,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type ToolOperationSpec,
  type ToolPack,
  type TurnRunStore,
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
        return { ok: true, ref: `mem:inbox/${String(args.slug)}.md`, actor: context.actor };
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

describe("LLM-Transparent Tool Hub & Deterministic Stub Compiler", () => {
  it("resolves per-action mutability so read_only sub-actions batch concurrently while mutating sub-actions stay serial", () => {
    const host = composeLocalToolHost(buildMockMultiActionPacks(), {
      actor: "bot",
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
      actor: "bot",
      allowedCapabilities: ["personal_memory", "public_web"],
      allowedRefs,
      exposureOverrides: {
        baka_tsuki: "sdk_only",
      },
      onMintRef: (ref) => mintedLog.push(ref),
    });

    // `baka_tsuki` is folded out of top-level JSON tools, saving Token-0 prefix budget!
    expect(host.definitions.map((d) => d.name)).toEqual(["memory"]);
    // Yet `baka_tsuki_read` + read-only memory operations remain live in the typed SDK!
    expect(host.sdkOperations.map((op) => op.id)).toEqual([
      "memory_read",
      "memory_search",
      "baka_tsuki_read",
    ]);

    // CQS gate blocks mutating `memory_note` from programmatic execution:
    const rejected = await host.executeSdkOperation(
      "memory_note",
      { slug: "leak", content: "nope" },
      "sdk-mut-1",
    );
    expect(rejected).toMatchObject({
      ok: false,
      error: { code: "mutating_tool_forbidden_in_sdk" },
    });

    // Top-level execute rejects sdk_only tools strictly:
    const topLevelBlocked = await host.execute(
      "baka_tsuki",
      { action: "read", pages: ["White Album 2"] },
      "top-sdk-only",
    );
    expect(topLevelBlocked).toMatchObject({
      ok: false,
      error: { code: "tool_not_exposed_top_level" },
    });

    // Read-only SDK dispatch injects `action: "read"` transparently and mints `doc:` refs live
    // into host's private Set WITHOUT mutating caller's `allowedRefs` Set (P2-3):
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

  it("streams local.tool.subcall telemetry and preserves partial workbench output on Gear 3 preempt_step", async () => {
    let triggerPreempt!: () => void;
    const workbenchStarted = new Promise<void>((resolve) => {
      triggerPreempt = resolve;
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
        triggerPreempt();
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
      actor: "worker",
      allowedCapabilities: ["sandbox_artifact"],
    });

    const recordedResults: JsonObject[] = [];
    const mockStore: TurnRunStore = {
      beginTurn: vi.fn(),
      checkpointTurn: vi.fn(),
      flushTurn: vi.fn(),
      beginInteraction: vi.fn(),
      recordToolResult: vi.fn(async (_sid, _tid, _idx, _cid, outputItem) => {
        recordedResults.push(outputItem as JsonObject);
        return {
          sessionId: "s1",
          activeTurnId: "turn-1",
          status: "in_progress",
          lastEventIndex: 3,
        } as Awaited<ReturnType<TurnRunStore["recordToolResult"]>>;
      }),
      recordTurnOutput: vi.fn(),
      failTurnIfActive: vi.fn(),
      abortTurnIfActive: vi.fn(),
      stopTurn: vi.fn(),
      getMetadata: vi.fn(async () => ({
        sessionId: "s1",
        activeTurnId: "turn-1",
        status: "in_progress",
        lastEventIndex: 1,
      })) as unknown as TurnRunStore["getMetadata"],
    };

    const machine = new TurnStateMachine({ turnId: "turn-1" });
    let batchOutcome: "completed" | "terminated" | undefined;

    const { execution } = createTurnExecutionController(
      machine,
      undefined,
      (controller) =>
        Effect.gen(function* () {
          machine.turnStarted("turn-1", 0);
          machine.enterLocalTools();
          batchOutcome = yield* executeSandboxedToolBatches({
            budgetExceeded: false,
            calls: [
              {
                callId: "call-wb-1",
                name: "workbench_exec",
                rawArgs: '{"code":"print(42)"}',
              },
            ],
            ctx: controller,
            interactionIndex: 0,
            sessionId: "s1",
            store: mockStore,
            toolContext: { actor: "worker", actorId: "job-1" },
            toolHost: host,
            toolResults: new Map<string, NativeItem>(),
            turnId: "turn-1",
            getCallId: (c) => c.callId,
            getToolName: (c) => c.name,
            parseArguments: (c) => ({
              ok: true,
              args: JSON.parse(c.rawArgs) as JsonObject,
            }),
            buildEventIds: (_c, cid) => ({ callId: cid, itemId: `item-${cid}` }),
            buildOutputItem: (c, result) =>
              ({
                type: "function_call_output",
                call_id: c.callId,
                output: result,
              }) as unknown as NativeItem,
            onEventIndex: () => undefined,
            onCancelTurn: () => Effect.void,
            onCallerAborted: () => Effect.void,
          });
          machine.enterStepBoundary();
          controller.resolvePreemptedStep(0);
          machine.markTerminal("completed");
        }),
      Effect.runPromise,
    );

    const collectedEvents: NormalizedEvent[] = [];
    const drainPromise = (async () => {
      for await (const ev of execution) {
        collectedEvents.push(ev);
      }
    })();

    await workbenchStarted;
    // Trigger Gear 3 surgical step preemption while workbench is mid-execution!
    const interruptPromise = execution.interrupt({
      kind: "preempt_step",
      steerItems: [
        { role: "user", content: "Switch column filter" } as unknown as NativeItem,
      ],
    });

    await expect(interruptPromise).resolves.toEqual({
      kind: "preempted_step",
      interactionIndex: 0,
    });
    await drainPromise;
    expect(batchOutcome).toBe("completed");

    // Partial output is preserved intact in the persisted tool result!
    expect(recordedResults).toHaveLength(1);
    expect(recordedResults[0]).toMatchObject({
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

    // Sub-call events were streamed live with `parentCallId: "call-wb-1"`!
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

    // Also verify DSH 6-kind PtcRunFailure formatter:
    expect(
      formatPtcFailureResult({
        kind: "thrown_exception",
        message: "KeyError: 'price'",
        capturedStdout: "parsed 10 rows\n",
        bridgeCalls: 2,
        workspaceFiles: ["draft.json"],
        artifacts: ["artifact:job-1/table.csv"],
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
      artifacts: ["artifact:job-1/table.csv"],
    });
  });

  it("enforces single-source-of-truth Effect.Schema input/return gates, canonical invocation hook, and :sub:n sequencing", async () => {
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
      actor: "worker",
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
      },
    });

    // Invalid inputs fail closed BEFORE pack.execute, and key order canonicalizes identically:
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
    // 3rd identical invalid call triggers loop blocker before schema check:
    expect(
      await host.execute(
        "search_docs",
        { queries: ["a"], limit: "10" } as unknown as JsonObject,
        "bad-3",
      ),
    ).toMatchObject({ ok: false, error: { code: "tool_loop_blocked" } });
    expect(attempts[0]).toBe(attempts[1]);

    // Additional strict rejections: unknown prop, null optional, float int, empty array, enum mismatch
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

    // Valid call passes both input and return schema gates:
    expect(
      await host.execute("search_docs", { queries: ["ok"], limit: 5 }, "ok-1"),
    ).toEqual({ ok: true, count: 1 });

    // Return schema violation throws when validateReturns: true:
    await expect(
      host.execute(
        "search_docs",
        { queries: ["ok"], mode: "deep" },
        "bad-ret",
      ),
    ).rejects.toThrow(/return payload violated schema/);

    // Subcall thrown exception emits status: "failed" subresult, and distinct sub.callIds map to :sub:1, :sub:2:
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
    const machine = new TurnStateMachine({ turnId: "t-sub" });
    const mockStore: TurnRunStore = {
      beginTurn: vi.fn(),
      checkpointTurn: vi.fn(),
      flushTurn: vi.fn(),
      beginInteraction: vi.fn(),
      recordToolResult: vi.fn(async () => ({
        sessionId: "s",
        activeTurnId: "t-sub",
        status: "in_progress",
        lastEventIndex: 2,
      })) as unknown as TurnRunStore["recordToolResult"],
      recordTurnOutput: vi.fn(),
      failTurnIfActive: vi.fn(),
      abortTurnIfActive: vi.fn(),
      stopTurn: vi.fn(),
      getMetadata: vi.fn(async () => ({
        sessionId: "s",
        activeTurnId: "t-sub",
        status: "in_progress",
        lastEventIndex: 1,
      })) as unknown as TurnRunStore["getMetadata"],
    };

    const { execution } = createTurnExecutionController(
      machine,
      undefined,
      (controller) =>
        Effect.gen(function* () {
          machine.turnStarted("t-sub", 0);
          machine.enterLocalTools();
          yield* executeSandboxedToolBatches({
            budgetExceeded: false,
            calls: [{ callId: "parent-1", name: "orchestrator" }],
            ctx: controller,
            interactionIndex: 0,
            sessionId: "s",
            store: mockStore,
            toolContext: undefined,
            toolHost: subHost,
            toolResults: new Map(),
            turnId: "t-sub",
            getCallId: (c) => c.callId,
            getToolName: (c) => c.name,
            parseArguments: () => ({ ok: true, args: {} }),
            buildEventIds: (_c, cid) => ({ callId: cid, itemId: `item-${cid}` }),
            buildOutputItem: (c, res) =>
              ({ type: "function_call_output", call_id: c.callId, output: res }) as unknown as NativeItem,
            onEventIndex: () => undefined,
            onCancelTurn: () => Effect.void,
            onCallerAborted: () => Effect.void,
          });
          machine.markTerminal("completed");
        }),
      Effect.runPromise,
    );

    const events: NormalizedEvent[] = [];
    for await (const ev of execution) events.push(ev);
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
