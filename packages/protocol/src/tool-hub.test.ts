import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { ToolOutcome } from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import type { ProviderAdapter } from "./provider-adapter.js";
import { defineTool, defineToolOperation } from "./schema.js";
import { runToolBatchStep } from "./step-operators.js";
import { createThread, type ThreadIdentity } from "./thread-algebra.js";
import {
  emptyIdenticalCallLoopState,
  partitionToolCallsByMutability,
  TOOL_BUDGET_EXCEEDED_CODE,
  ToolPreemptedError,
} from "./tool-batch-driver.js";
import {
  composeLocalToolHost,
  type ToolOperationSpec,
  type ToolPack,
  type ToolSubActivityEvent,
} from "./tool-host.js";
import {
  compilePythonToolStubs,
  compileTypeScriptToolStubs,
  formatPtcFailureResult,
  renderCompactToolSdkBlock,
} from "./tool-stub-compiler.js";
import type { JsonObject, RunConfigurationSnapshot } from "./types.js";

const subIdentity: ThreadIdentity = createThread({
  threadId: "sub-1",
  parentThreadId: "root-1",
  sourceTurnRef: "turn:root-1/t0",
  binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
  title: null,
  objective: "Verify tools",
  mountPersonalMemory: false,
  mountWorkingBoardWrite: true,
  mountSubagentControl: false,
  mountSandboxArtifact: true,
  allowedRefs: ["mem:topics/reading-craft.md"],
  rubricRefs: ["mem:topics/reading-craft.md"],
  createdAt: "2026-12-01T00:00:00.000Z",
}).identity;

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
        return {
          ok: true,
          content: `lines of ${String(args.path)}`,
          hasRestrictiveRefs: context.allowedRefs !== null,
          hasCraftRef: context.allowedRefs?.has("mem:topics/reading-craft.md") ?? false,
        };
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
        summary: "Read Baka-Tsuki pages and mint doc refs by value.",
        parameters: Schema.Struct({
          pages: Schema.Array(Schema.String),
        }),
        returns: Schema.Struct({
          ok: Schema.Boolean,
          ref: Schema.String,
        }),
      }),
    ],
    async execute() {
      const minted: EntityRef = "doc:0123456789abcdef";
      return ToolOutcome.Immediate({
        output: { ok: true, ref: minted },
        mintedRefs: [minted],
      });
    },
  };

  return [memoryPack, bakaPack];
}

function isRecord(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function makeSyntheticAdapter(): ProviderAdapter {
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
    countVisibleChars: (items) => items.filter((i) => i.type === "message").length,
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
      reducedItems: [],
      stepItems: [],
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
    openStep: () => {
      throw new Error("not used in tool batch test");
    },
    resumeStep: () => {
      throw new Error("not used in tool batch test");
    },
    cancelStep: () => Effect.succeed({ status: "cancelled" as const }),
  };
}

describe("LLM-Transparent Tool Hub, Stub Compiler & Single-Step Tool Execution", () => {
  it("resolves per-action mutability so read_only sub-actions batch concurrently while mutating sub-actions stay serial", () => {
    const host = composeLocalToolHost(buildMockMultiActionPacks(), {
      threadId: "root-1",
      allowedCapabilities: ["personal_memory", "public_web"],
      allowedRefs: null,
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

  it("enforces CQS on executeSdkOperation, returns ToolOutcome purely by value on host.execute, keeps allowedRefs fail-closed, and compiles .pyi/.d.ts stubs", async () => {
    const callerAllowedRefs = new Set<EntityRef>(["mem:topics/reading-craft.md"]);

    const host = composeLocalToolHost(buildMockMultiActionPacks(), {
      threadId: "sub-1",
      allowedCapabilities: ["personal_memory", "public_web"],
      allowedRefs: callerAllowedRefs,
      exposureOverrides: {
        baka_tsuki: "sdk_only",
      },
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
      _tag: "Immediate",
      output: {
        ok: false,
        error: { code: "tool_not_exposed_top_level" },
      },
    });

    const progressEvents: string[] = [];
    const btRes = await host.executeSdkOperation(
      "baka_tsuki_read",
      { pages: ["White Album 2"] },
      "sdk-bt-1",
      undefined,
      {
        emitProgress: (ev) => progressEvents.push(`${ev.operationId}:${ev.status}`),
      },
    );
    expect(btRes).toEqual({ ok: true, ref: "doc:0123456789abcdef" });
    expect(progressEvents).toEqual([
      "baka_tsuki_read:in_progress",
      "baka_tsuki_read:completed",
    ]);

    // Fail-closed negative check: passing allowedRefs: null on a restricted host MUST NOT widen it to unrestricted null
    let seenAllowedRefsOnRestricted: ReadonlySet<EntityRef> | null = null;
    const probePack: ToolPack = {
      name: "probe",
      definitions: [
        defineTool({
          name: "probe_refs",
          capability: "public_web",
          mutability: "read_only",
          description: "Inspect context.allowedRefs.",
          parameters: Schema.Struct({}),
        }),
      ],
      async execute(_name, _args, context) {
        seenAllowedRefsOnRestricted = context.allowedRefs;
        return { ok: true };
      },
    };
    const restrictedProbeHost = composeLocalToolHost([probePack], {
      threadId: "sub-1",
      allowedCapabilities: ["public_web"],
      allowedRefs: callerAllowedRefs,
    });
    await restrictedProbeHost.execute("probe_refs", {}, "probe-1", undefined, {
      allowedRefs: null,
    });
    expect(seenAllowedRefsOnRestricted).not.toBeNull();
    expect(
      (seenAllowedRefsOnRestricted as ReadonlySet<EntityRef> | null)?.has(
        "mem:topics/reading-craft.md",
      ),
    ).toBe(true);
    expect(callerAllowedRefs.size).toBe(1);

    // Single canonical host.execute returns ToolOutcome with mintedRefs preserved by value!
    const openHost = composeLocalToolHost(buildMockMultiActionPacks(), {
      threadId: "sub-1",
      allowedCapabilities: ["personal_memory", "public_web"],
      allowedRefs: callerAllowedRefs,
    });
    const outcome = await openHost.execute(
      "baka_tsuki",
      { action: "read", pages: ["White Album 2"] },
      "top-bt-1",
    );
    expect(outcome).toEqual(
      ToolOutcome.Immediate({
        output: { ok: true, ref: "doc:0123456789abcdef" },
        mintedRefs: ["doc:0123456789abcdef"],
      }),
    );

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
    expect(tsStubs).toContain(
      "export function baka_tsuki_read(args: BakaTsukiReadArgs): BakaTsukiReadResult;",
    );
    expect(tsStubs).not.toContain("memory_note");

    const sdkBlock = renderCompactToolSdkBlock(host, "python");
    expect(sdkBlock).toMatch(/^<tool_hub_sdk language="python" mode="read_only">/);
    expect(sdkBlock).toContain("def baka_tsuki_read");
  });

  it("propagates mintedRefs across sequential batches, wires Scope.close / Fiber.interrupt to AbortSignal on Cause.Interrupt, and preserves ToolPreemptedError partial output", async () => {
    let seenInSecondBatch: readonly EntityRef[] = [];
    const subActivities: Array<{ parentCallId: string; ev: ToolSubActivityEvent }> = [];

    const pack: ToolPack = {
      name: "workbench_and_reader",
      definitions: [
        defineTool({
          name: "read_doc",
          capability: "public_web",
          mutability: "read_only",
          description: "Read doc and mint ref.",
          parameters: Schema.Struct({ id: Schema.String }),
        }),
        defineTool({
          name: "commit_note",
          capability: "working_board",
          mutability: "state_mutating",
          description: "Check allowedRefs and commit.",
          parameters: Schema.Struct({ ref: Schema.String }),
        }),
        defineTool({
          name: "workbench_exec",
          capability: "sandbox_artifact",
          mutability: "read_only",
          description: "Execute script in controlled workbench.",
          parameters: Schema.Struct({ code: Schema.String }),
        }),
      ],
      async execute(name, args, context, signal) {
        if (name === "read_doc") {
          const minted: EntityRef = "doc:feedface";
          return ToolOutcome.Immediate({
            output: { ok: true, ref: minted },
            mintedRefs: [minted],
          });
        }
        if (name === "commit_note") {
          seenInSecondBatch = context.allowedRefs ? [...context.allowedRefs] : [];
          return { ok: true, artifacts: ["artifact:sub-1/out.csv"] };
        }
        if (args.code === "hang_until_abort") {
          await new Promise<never>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new Error("aborted_by_signal")),
              { once: true },
            );
          });
        }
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
        throw new ToolPreemptedError({
          captured_stdout: "row_count=42\n",
          bridge_calls: 1,
          workspace_files: ["cleaned.csv"],
        });
      },
    };

    const initialRefs = new Set<EntityRef>(["mem:topics/reading-craft.md"]);
    const host = composeLocalToolHost([pack], {
      threadId: "sub-1",
      allowedCapabilities: ["public_web", "working_board", "sandbox_artifact"],
      allowedRefs: initialRefs,
    });

    const outcome = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-1",
          turnId: "turn-1",
          stepEpoch: 2,
          interactionIndex: 0,
          adapter: makeSyntheticAdapter(),
          toolHost: host,
          allowedCapabilities: new Set(["public_web", "working_board", "sandbox_artifact"]),
          authorizedRefs: initialRefs,
          calls: [
            {
              callId: "c-read",
              itemId: "fc-read",
              name: "read_doc",
              rawArguments: { id: "feedface" },
              nativeCallItem: { id: "fc-read" },
            },
            {
              callId: "c-wb",
              itemId: "fc-wb",
              name: "workbench_exec",
              rawArguments: { code: "print(42)" },
              nativeCallItem: { id: "fc-wb" },
            },
            {
              callId: "c-commit",
              itemId: "fc-commit",
              name: "commit_note",
              rawArguments: { ref: "doc:feedface" },
              nativeCallItem: { id: "fc-commit" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
          onToolSubActivity: (parentCallId, ev) => {
            subActivities.push({ parentCallId, ev });
          },
        }),
      ),
    );

    expect(outcome._tag).toBe("Completed");
    if (outcome._tag === "Completed") {
      expect(outcome.mintedRefs).toEqual(["doc:feedface"]);
      expect(outcome.newlySeenDocRefs).toEqual(["doc:feedface"]);
      expect(outcome.retiredDelta).toEqual({ artifactsWritten: 1, stateCommits: 1 });
      expect(outcome.toolResults).toHaveLength(3);
      expect(outcome.toolResults[1]).toMatchObject({
        callId: "c-wb",
        item: {
          call_id: "c-wb",
          output: {
            ok: false,
            captured_stdout: "row_count=42\n",
            bridge_calls: 1,
            workspace_files: ["cleaned.csv"],
            error: { code: "preempted", kind: "aborted" },
          },
        },
      });
    }
    expect(seenInSecondBatch).toContain("doc:feedface");
    expect(initialRefs.has("doc:feedface")).toBe(false);
    expect(subActivities).toHaveLength(2);

    // Real mid-flight interruption via BOTH Scope.close(stepScope, Exit.void) and Fiber.interrupt:
    // MUST abort the AbortSignal passed to ToolPack AND exit on Cause.Interrupt (NEVER laundered into { ok: false })!
    for (const mode of ["scope_close", "fiber_interrupt"] as const) {
      let observedSignal: AbortSignal | undefined;
      const hangStarted = await Effect.runPromise(Deferred.make<void>());
      const hangPack: ToolPack = {
        name: "hang",
        definitions: [
          defineTool({
            name: "slow_web",
            capability: "public_web",
            mutability: "read_only",
            description: "Wait on AbortSignal.",
            parameters: Schema.Struct({}),
          }),
        ],
        execute: (_name, _args, _ctx, signal) =>
          new Promise<JsonObject>((_resolve, reject) => {
            observedSignal = signal;
            Effect.runSync(Deferred.succeed(hangStarted, undefined));
            signal?.addEventListener(
              "abort",
              () => reject(new Error("tool_aborted_cleanly")),
              { once: true },
            );
          }),
      };
      const hangHost = composeLocalToolHost([hangPack], {
        threadId: "sub-1",
        allowedCapabilities: ["public_web"],
        allowedRefs: null,
      });

      const stepEffect = runToolBatchStep({
        identity: subIdentity,
        threadId: "sub-1",
        turnId: `turn-hang-${mode}`,
        stepEpoch: 3,
        interactionIndex: 0,
        adapter: makeSyntheticAdapter(),
        toolHost: hangHost,
        allowedCapabilities: new Set(["public_web"]),
        authorizedRefs: null,
        calls: [
          {
            callId: "c-hang",
            itemId: "fc-hang",
            name: "slow_web",
            rawArguments: {},
            nativeCallItem: { id: "fc-hang" },
          },
        ],
        existingToolResults: [],
        loopState: emptyIdenticalCallLoopState(),
        maxToolRounds: 6,
        priorPrefixHasBudgetExceeded: false,
        priorToolResultCount: 0,
        seenDocRefs: [],
      });

      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          if (mode === "scope_close") {
            const stepScope = yield* Scope.make();
            const fiber = yield* Effect.forkChild(Scope.provide(stepScope)(stepEffect));
            yield* Deferred.await(hangStarted);
            yield* Scope.close(stepScope, Exit.void);
            return yield* Fiber.await(fiber);
          }
          const fiber = yield* Effect.forkChild(Effect.scoped(stepEffect));
          yield* Deferred.await(hangStarted);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );
      expect(observedSignal?.aborted).toBe(true);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }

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

  it("enforces single-source Effect.Schema input/return gates and SDK sub-call failure progress", async () => {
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

    const host = composeLocalToolHost([strictPack], {
      threadId: "sub-1",
      allowedCapabilities: ["public_web"],
      allowedRefs: null,
      validateReturns: true,
    });

    for (const badArgs of [
      { limit: "10", queries: ["a"] },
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
      ).toMatchObject({
        _tag: "Immediate",
        output: { ok: false, error: { code: "invalid_tool_arguments" } },
      });
    }

    expect(
      await host.execute("search_docs", { queries: ["ok"], limit: 5 }, "ok-1"),
    ).toEqual(ToolOutcome.Immediate({ output: { ok: true, count: 1 } }));

    await expect(
      host.execute(
        "search_docs",
        { queries: ["ok"], mode: "deep" },
        "bad-ret",
      ),
    ).rejects.toThrow(/return payload violated schema/);

    const subEvents: ToolSubActivityEvent[] = [];
    const throwingPack: ToolPack = {
      name: "throwing",
      definitions: [
        defineTool({
          name: "boom_read",
          capability: "public_web",
          mutability: "read_only",
          description: "Throws inside SDK.",
          parameters: Schema.Struct({ id: Schema.String }),
        }),
      ],
      async execute(_name, args) {
        if (args.id === "explode") throw new Error("socket reset");
        return { ok: true, id: String(args.id) };
      },
    };
    const subHost = composeLocalToolHost([throwingPack], { allowedRefs: null });
    await subHost.executeSdkOperation("boom_read", { id: "first" }, "ptc-sub-a", undefined, {
      emitProgress: (ev) => subEvents.push(ev),
    });
    await expect(
      subHost.executeSdkOperation("boom_read", { id: "explode" }, "ptc-sub-b", undefined, {
        emitProgress: (ev) => subEvents.push(ev),
      }),
    ).rejects.toThrow("socket reset");

    expect(subEvents.map((e) => `${e.callId}:${e.status}`)).toEqual([
      "ptc-sub-a:in_progress",
      "ptc-sub-a:completed",
      "ptc-sub-b:in_progress",
      "ptc-sub-b:failed",
    ]);
  });
});
