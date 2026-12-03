import { Cause, Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import {
  SuspendReason,
  ThreadCommand,
  ThreadGateSpec,
  ToolOutcome,
  type TurnStreamDeltaPayload,
} from "./agent-events.js";
import type { EntityRef } from "./entities.js";
import {
  ProviderFrame,
  type ProviderAdapter,
  type ProviderFunctionCall,
} from "./provider-adapter.js";
import {
  acquireStepAbortSignal,
  awaitAbortSignal,
  forkScopedHeartbeat,
  makeTransientRetrySchedule,
} from "./schedules.js";
import { defineTool } from "./schema.js";
import {
  runModelStep,
  runToolBatchStep,
  type ModelStepCursorSnapshot,
  type ModelStepInterruptedSettlement,
} from "./step-operators.js";
import {
  applyModelStepExit,
  applyModelStepResult,
  applyThreadCommand,
  createThread,
  decideThreadCommand,
  FramePlan,
  ModelStepError,
  ModelStepResult,
  ResolvedThreadCommand,
  type DraftStartInput,
  type Thread,
} from "./thread-algebra.js";
import {
  emptyIdenticalCallLoopState,
  TOOL_BUDGET_EXCEEDED_CODE,
} from "./tool-batch-driver.js";
import { composeLocalToolHost, type ToolInvocationContext } from "./tool-host.js";
import type { JsonObject, NativeItem, RunConfigurationSnapshot } from "./types.js";
import type { TokenUsage } from "./usage.js";

const NOW = "2026-12-01T00:00:00.000Z";
const makeUsage = (inputTokens: number, visibleOutputTokens: number): TokenUsage => ({
  inputTokens,
  cachedInputTokens: 0,
  reasoningTokens: 0,
  toolUseTokens: 0,
  visibleOutputTokens,
  totalTokens: inputTokens + visibleOutputTokens,
});
const cfgOpenAI: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  tools: [],
};

const fmtToolOut = (call: ProviderFunctionCall, output: JsonObject): NativeItem => ({
  type: "function_call_output",
  call_id: call.callId,
  output,
});

function makeRootThread(overrides: Partial<Parameters<typeof createThread>[0]> = {}): Thread {
  return createThread({
    threadId: "root-astra",
    parentThreadId: null,
    sourceTurnRef: null,
    binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    title: null,
    objective: null,
    mountPersonalMemory: true,
    mountWorkingBoardWrite: true,
    mountSubagentControl: true,
    mountApprovalGate: false,
    allowedRefs: null,
    rubricRefs: [],
    createdAt: NOW,
    ...overrides,
  });
}

function makeSubagentThread(overrides: Partial<Parameters<typeof createThread>[0]> = {}): Thread {
  return createThread({
    threadId: "sub-1",
    parentThreadId: "root-astra",
    sourceTurnRef: "turn:root-astra/t1",
    binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    title: "Verify chapter 3907",
    objective: "Verify snow scene dialogue",
    mountPersonalMemory: false,
    mountWorkingBoardWrite: false,
    mountSubagentControl: false,
    mountApprovalGate: false,
    allowedRefs: ["doc:seed_1"],
    rubricRefs: ["mem:topics/reading-craft.md"],
    createdAt: NOW,
    ...overrides,
  });
}

function startDraftViaCommand(
  thread: Thread,
  draftStart: DraftStartInput,
): { readonly stepEpoch: number; readonly thread: Thread } {
  const decision = decideThreadCommand(
    thread,
    ThreadCommand.Submit({
      commandId: `cmd-${draftStart.turnId}`,
      prompt: "go",
      source: thread.identity.parentThreadId !== null ? "parent" : "user",
      busyPolicy: "coalesce_or_steer",
    }),
  );
  if (decision._tag !== "StartTurn") throw new Error(`Expected StartTurn, got ${decision._tag}`);
  const outcome = applyThreadCommand(
    thread,
    ResolvedThreadCommand.StartTurn({
      commandId: decision.commandId,
      command: decision.command,
      draftStart,
    }),
    NOW,
  );
  if (outcome._tag !== "TurnStarted") throw new Error(`Expected TurnStarted, got ${outcome._tag}`);
  return { stepEpoch: outcome.stepEpoch, thread: outcome.thread };
}

function makeSyntheticAdapter(overrides: Partial<ProviderAdapter> = {}): ProviderAdapter {
  return {
    provider: "openai",
    promptInput: (p) => [{ role: "user", content: p }],
    countVisibleChars: () => 0,
    prepareInitialStep: ({ inputItems }) => ({
      background: true,
      baseInput: inputItems,
      configuration: cfgOpenAI,
      supportsForegroundFallback: true,
    }),
    prepareContinuationStep: ({ baseInput, configuration }) => ({
      background: configuration.background,
      baseInput,
      configuration,
      supportsForegroundFallback: false,
    }),
    restoreStepFromInflight: ({ inflight }) => {
      const reduced =
        inflight.draftPhase.kind === "awaiting_model"
          ? [...(inflight.draftPhase.reducedItems ?? [])]
          : [...inflight.draftPhase.stepItems];
      return {
        background: inflight.configuration.background,
        baseInput: inflight.inputItems,
        configuration: inflight.configuration,
        pendingCalls:
          inflight.draftPhase.kind === "awaiting_tools" ? inflight.draftPhase.pendingCalls : [],
        reducedItems: reduced,
        stepItems: reduced,
      };
    },
    parseToolCallArguments: (call) => ({
      ok: true,
      args: (typeof call.rawArguments === "object" && call.rawArguments !== null
        ? call.rawArguments
        : JSON.parse(String(call.rawArguments))) as JsonObject,
    }),
    formatToolResultItem: fmtToolOut,
    isToolBudgetExceededItem: () => false,
    formatErrorDiagnostic: (err) => ({
      message: err instanceof Error ? err.message : String(err),
    }),
    isTransientContinuationCreateError: () => false,
    openStep: () => Stream.empty,
    resumeStep: () => Stream.empty,
    cancelStep: () => Effect.succeed({ status: "cancelled" as const }),
    ...overrides,
  };
}

describe("Single-Step 4-Channel Operators (runModelStep, runToolBatchStep, acquireStepAbortSignal & TestClock)", () => {
  it("verifies awaitAbortSignal and acquireStepAbortSignal 4-channel interrupt semantics and listener cleanup directly", async () => {
    // 1) Already-aborted signal interrupts immediately without hanging
    const preAborted = AbortSignal.abort();
    const preExit = await Effect.runPromiseExit(awaitAbortSignal(preAborted));
    expect(Exit.isFailure(preExit) && Cause.hasInterruptsOnly(preExit.cause)).toBe(true);

    // 2) Live Scope.close(stepScope) triggers managedAbort.signal.aborted === true ONLY when !isFinished(),
    //    escalates awaitAbortSignal(signal) to Effect.interrupt, and skips abort when isFinished() === true!
    const liveAbortResult = await Effect.runPromise(
      Effect.gen(function* () {
        const s1 = yield* Scope.make();
        const m1 = yield* Scope.provide(s1)(acquireStepAbortSignal(() => false));
        expect(m1.signal.aborted).toBe(false);
        const waitFiber = yield* Effect.forkChild(awaitAbortSignal(m1.signal));
        yield* Scope.close(s1, Exit.void);
        const waitExit = yield* Fiber.await(waitFiber);

        const s2 = yield* Scope.make();
        const m2 = yield* Scope.provide(s2)(acquireStepAbortSignal(() => true));
        // Interrupting waitFiber2 BEFORE aborting m2 ensures removeEventListener cleanup runs without leaking
        const waitFiber2 = yield* Effect.forkChild(awaitAbortSignal(m2.signal));
        yield* Fiber.interrupt(waitFiber2);
        yield* Scope.close(s2, Exit.void);
        return { m1Aborted: m1.signal.aborted, m2Aborted: m2.signal.aborted, waitExit };
      }),
    );
    expect(liveAbortResult.m1Aborted).toBe(true);
    expect(liveAbortResult.m2Aborted).toBe(false);
    expect(
      Exit.isFailure(liveAbortResult.waitExit) &&
        Cause.hasInterruptsOnly(liveAbortResult.waitExit.cause),
    ).toBe(true);
  });

  it("owns remote adapter.cancelStep(responseId) on Fiber.interrupt & Scope.close (including cancelStep timeout/rejection fallback), preserves Cause.Die on programming bugs, and supports HTTP 400 foreground fallback", async () => {
    // 1) Fiber.interrupt after Created(responseId) + full ModelStepCursorSnapshot verification on onResponseIdAcquired
    const cancelledIds: string[] = [];
    const settlements: ModelStepInterruptedSettlement[] = [];
    const acquiredSnapshots: ModelStepCursorSnapshot[] = [];

    await Effect.runPromise(
      Effect.gen(function* () {
        const createdReady = yield* Deferred.make<void>();
        const raceAdapter = makeSyntheticAdapter({
          openStep: () =>
            Stream.concat(
              Stream.make(
                ProviderFrame.Created({
                  responseId: "resp-race-1",
                  status: "in_progress",
                  sequenceNumber: 4,
                  providerEventId: "ev-race-4",
                  providerState: { cursorStage: "created" },
                  lazySnapshot: () => ({
                    reducedItems: [{ id: "lazy-item-0", type: "reasoning" }],
                    providerState: { cursorStage: "materialized" },
                  }),
                }),
              ),
              Stream.fromEffect(
                Effect.gen(function* () {
                  yield* Deferred.succeed(createdReady, undefined);
                  return yield* Effect.never;
                }),
              ),
            ),
          cancelStep: ({ responseId }) => {
            cancelledIds.push(responseId);
            return Effect.succeed({
              status: "cancelled" as const,
              usage: makeUsage(80, 5),
              response: { cancelledRemotely: true },
            });
          },
        });

        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-race",
              stepEpoch: 7,
              interactionIndex: 0,
              mode: "open",
              adapter: raceAdapter,
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onResponseIdAcquired: (snap) =>
                Effect.sync(() => {
                  acquiredSnapshots.push(snap);
                }),
              onInterruptedSettlement: (settlement) =>
                Effect.sync(() => {
                  settlements.push(settlement);
                }),
            }),
          ),
        );
        yield* Deferred.await(createdReady);
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(acquiredSnapshots).toEqual([
      {
        responseId: "resp-race-1",
        lastSequenceNumber: 4,
        providerEventId: "ev-race-4",
        providerState: { cursorStage: "materialized" },
        reducedItems: [{ id: "lazy-item-0", type: "reasoning" }],
      },
    ]);
    expect(cancelledIds).toEqual(["resp-race-1"]);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({
      turnId: "t-race",
      stepEpoch: 7,
      responseId: "resp-race-1",
      status: "cancelled",
      usage: makeUsage(80, 5),
    });

    // 2) CRITICAL LIFO REGRESSION TEST: Explicit `Scope.close(stepScope, Exit.void)` (how AgentCell cancels steps!)
    const scopeCloseCancelled: string[] = [];
    const scopeCloseSettlements: ModelStepInterruptedSettlement[] = [];
    const scopeCloseExit = await Effect.runPromise(
      Effect.gen(function* () {
        const createdReady = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const scopeAdapter = makeSyntheticAdapter({
          openStep: () =>
            Stream.concat(
              Stream.make(
                ProviderFrame.Created({
                  responseId: "resp-scope-close-1",
                  status: "in_progress",
                  sequenceNumber: 2,
                }),
              ),
              Stream.fromEffect(
                Effect.gen(function* () {
                  yield* Deferred.succeed(createdReady, undefined);
                  return yield* Effect.never;
                }),
              ),
            ),
          cancelStep: ({ responseId }) => {
            scopeCloseCancelled.push(responseId);
            return Effect.succeed({
              status: "cancelled" as const,
              usage: makeUsage(40, 2),
            });
          },
        });

        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-scope-close",
              stepEpoch: 9,
              interactionIndex: 0,
              mode: "open",
              adapter: scopeAdapter,
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onInterruptedSettlement: (s) =>
                Effect.sync(() => {
                  scopeCloseSettlements.push(s);
                }),
            }),
          ),
        );
        yield* Deferred.await(createdReady);
        yield* Scope.close(stepScope, Exit.void);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(Exit.isFailure(scopeCloseExit) && Cause.hasInterruptsOnly(scopeCloseExit.cause)).toBe(true);
    expect(scopeCloseCancelled).toEqual(["resp-scope-close-1"]);
    expect(scopeCloseSettlements).toHaveLength(1);

    // 2b) cancelStep timeout AND cancelStep failure inside Scope.addFinalizerExit MUST NEVER hang or crash scope close,
    //     falling back cleanly to local reducedItems + latestUsage!
    const fallbackSettlements: ModelStepInterruptedSettlement[] = [];
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          // Case A: cancelStep hangs indefinitely -> bounded by cancelTimeoutMs via TestClock
          const readyTimeout = yield* Deferred.make<void>();
          const cancelEntered = yield* Deferred.make<void>();
          const sTimeout = yield* Scope.make();
          const fTimeout = yield* Effect.forkChild(
            Scope.provide(sTimeout)(
              runModelStep({
                threadId: "root-astra",
                turnId: "t-cancel-timeout",
                stepEpoch: 11,
                interactionIndex: 0,
                mode: "open",
                cancelTimeoutMs: 250,
                adapter: makeSyntheticAdapter({
                  openStep: () =>
                    Stream.concat(
                      Stream.make(
                        ProviderFrame.Created({
                          responseId: "resp-hang-cancel",
                          status: "in_progress",
                          reducedItems: [{ id: "partial-before-hang" }],
                          usage: makeUsage(33, 6),
                        }),
                      ),
                      Stream.fromEffect(Deferred.succeed(readyTimeout, undefined).pipe(Effect.andThen(Effect.never))),
                    ),
                  cancelStep: () =>
                    Deferred.succeed(cancelEntered, undefined).pipe(Effect.andThen(Effect.never)),
                }),
                background: true,
                supportsForegroundFallback: false,
                configuration: cfgOpenAI,
                baseInput: [{ role: "user", content: "Hi" }],
                prefix: [],
                resumeCursors: null,
                onInterruptedSettlement: (s) =>
                  Effect.sync(() => {
                    fallbackSettlements.push(s);
                  }),
              }),
            ),
          );
          yield* Deferred.await(readyTimeout);
          const closeFiber = yield* Effect.forkChild(Scope.close(sTimeout, Exit.void));
          yield* Deferred.await(cancelEntered);
          yield* TestClock.adjust("500 millis");
          yield* Fiber.join(closeFiber);
          yield* Fiber.await(fTimeout);

          // Case B: cancelStep fails with network error -> graceful localStop settlement
          const readyReject = yield* Deferred.make<void>();
          const sReject = yield* Scope.make();
          const fReject = yield* Effect.forkChild(
            Scope.provide(sReject)(
              runModelStep({
                threadId: "root-astra",
                turnId: "t-cancel-reject",
                stepEpoch: 12,
                interactionIndex: 0,
                mode: "open",
                adapter: makeSyntheticAdapter({
                  openStep: () =>
                    Stream.concat(
                      Stream.make(
                        ProviderFrame.Created({
                          responseId: "resp-reject-cancel",
                          status: "in_progress",
                          reducedItems: [{ id: "partial-before-reject" }],
                          usage: makeUsage(19, 3),
                        }),
                      ),
                      Stream.fromEffect(Deferred.succeed(readyReject, undefined).pipe(Effect.andThen(Effect.never))),
                    ),
                  cancelStep: () => Effect.fail(new Error("cancel_502_network_down")),
                }),
                background: true,
                supportsForegroundFallback: false,
                configuration: cfgOpenAI,
                baseInput: [{ role: "user", content: "Hi" }],
                prefix: [],
                resumeCursors: null,
                onInterruptedSettlement: (s) =>
                  Effect.sync(() => {
                    fallbackSettlements.push(s);
                  }),
              }),
            ),
          );
          yield* Deferred.await(readyReject);
          yield* Scope.close(sReject, Exit.void);
          yield* Fiber.await(fReject);
        }),
        TestClock.layer(),
      ),
    );
    expect(fallbackSettlements).toEqual([
      {
        turnId: "t-cancel-timeout",
        stepEpoch: 11,
        responseId: "resp-hang-cancel",
        status: "cancelled",
        items: [{ id: "partial-before-hang" }],
        response: { localStop: true },
        diagnostic: null,
        usage: makeUsage(33, 6),
      },
      {
        turnId: "t-cancel-reject",
        stepEpoch: 12,
        responseId: "resp-reject-cancel",
        status: "cancelled",
        items: [{ id: "partial-before-reject" }],
        response: { localStop: true },
        diagnostic: null,
        usage: makeUsage(19, 3),
      },
    ]);

    // 3) Negative race: interrupted BEFORE Created arrives -> cancelStep MUST NOT be called!
    const cancelledBeforeId: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const preIdReady = yield* Deferred.make<void>();
        const preIdAdapter = makeSyntheticAdapter({
          openStep: () =>
            Stream.fromEffect(
              Effect.gen(function* () {
                yield* Deferred.succeed(preIdReady, undefined);
                return yield* Effect.never;
              }),
            ),
          cancelStep: ({ responseId }) => {
            cancelledBeforeId.push(responseId);
            return Effect.succeed({ status: "cancelled" as const });
          },
        });
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-preid",
              stepEpoch: 8,
              interactionIndex: 0,
              mode: "open",
              adapter: preIdAdapter,
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
            }),
          ),
        );
        yield* Deferred.await(preIdReady);
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(cancelledBeforeId).toEqual([]);

    // 4) 4-Channel Discipline: bare JS TypeError / ReferenceError stays on Cause.Die (never laundered into ModelStepError),
    // while Node fetch TypeError("fetch failed", { cause }) maps cleanly to Fail(ModelStepError)!
    let dieSettlementCalls = 0;
    let dieCancelCalls = 0;
    const dieExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-die",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.concat(
                Stream.make(ProviderFrame.Created({ responseId: "resp-die", status: "in_progress" })),
                Stream.fromEffect(
                  Effect.try({
                    try: () => (null as unknown as { brokenProp: ProviderFrame }).brokenProp,
                    catch: (e) => e,
                  }),
                ),
              ),
            cancelStep: () => {
              dieCancelCalls += 1;
              return Effect.succeed({ status: "cancelled" as const });
            },
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
          onInterruptedSettlement: () =>
            Effect.sync(() => {
              dieSettlementCalls += 1;
            }),
        }),
      ),
    );
    expect(Exit.isFailure(dieExit) && dieExit.cause.reasons.some(Cause.isDieReason)).toBe(true);
    expect(dieCancelCalls).toBe(0);
    expect(dieSettlementCalls).toBe(0);
    expect(() => applyModelStepExit(makeRootThread(), dieExit, NOW)).toThrow(TypeError);

    const syncOpenDieExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-sync-open-die",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () => {
              throw new TypeError("sync_open_defect");
            },
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(syncOpenDieExit) && syncOpenDieExit.cause.reasons.some(Cause.isDieReason)).toBe(true);

    const exitDraft = startDraftViaCommand(makeRootThread(), {
      turnId: "t-exit-4ch",
      inputItems: [{ role: "user", content: "4ch" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-exit-4ch", frozenInstructions: "sys", seenBoardRev: 0 }),
    });
    const succeedExitApplied = applyModelStepExit(
      exitDraft.thread,
      Exit.succeed(
        ModelStepResult.Completed({
          turnId: "t-exit-4ch",
          stepEpoch: exitDraft.stepEpoch,
          status: "completed",
          items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Done" }],
          responseId: "resp-4ch",
          response: null,
          diagnostic: null,
          usage: makeUsage(22, 8),
        }),
      ),
      NOW,
    );
    expect(succeedExitApplied._tag).toBe("FinishedTurn");
    if (succeedExitApplied._tag === "FinishedTurn") {
      expect(succeedExitApplied.bookedUsage).toEqual({ stepEpoch: exitDraft.stepEpoch, usage: makeUsage(22, 8) });
    }
    const failExitApplied = applyModelStepExit(
      exitDraft.thread,
      Exit.fail(
        new ModelStepError({
          turnId: "t-exit-4ch",
          stepEpoch: exitDraft.stepEpoch,
          responseId: "resp-4ch-err",
          reducedItems: [{ id: "r-partial" }],
          diagnostic: { code: "upstream_503", message: "Unavailable" },
          usage: makeUsage(15, 1),
        }),
      ),
      NOW,
    );
    expect(failExitApplied._tag).toBe("FinishedTurn");
    if (failExitApplied._tag === "FinishedTurn") {
      expect(failExitApplied.committedRecord.status).toBe("failed");
      expect(failExitApplied.committedRecord.error).toMatchObject({ code: "upstream_503", message: "Unavailable" });
      expect(failExitApplied.bookedUsage).toEqual({ stepEpoch: exitDraft.stepEpoch, usage: makeUsage(15, 1) });
    }
    const interruptExit = await Effect.runPromiseExit(Effect.interrupt);
    const interruptExitApplied = applyModelStepExit(exitDraft.thread, interruptExit, NOW);
    expect(interruptExitApplied._tag).toBe("Stale");
    expect(interruptExitApplied.thread).toBe(exitDraft.thread);

    const fetchErrExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-fetch-err",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.fail(new TypeError("fetch failed", { cause: new Error("ECONNRESET") })),
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(fetchErrExit)).toBe(true);
    if (Exit.isFailure(fetchErrExit)) {
      const failReason = fetchErrExit.cause.reasons.find(Cause.isFailReason);
      expect(failReason?.error).toBeInstanceOf(ModelStepError);
      expect(failReason?.error).toMatchObject({
        turnId: "t-fetch-err",
        stepEpoch: 1,
        responseId: null,
        reducedItems: [],
        usage: null,
      });
    }

    // 5) In-step HTTP 400 unsupported-background foreground fallback
    const seenBackgroundFlags: boolean[] = [];
    const deltas: TurnStreamDeltaPayload[] = [];
    let firstVisibleCount = 0;
    const fallbackAdapter = makeSyntheticAdapter({
      isUnsupportedBackgroundError: (err) => err instanceof Error && err.message === "http_400_no_bg",
      openStep: ({ background }) => {
        seenBackgroundFlags.push(background);
        if (background) return Stream.fail(new Error("http_400_no_bg"));
        return Stream.make(
          ProviderFrame.Created({ responseId: "resp-fg-1", status: "in_progress" }),
          ProviderFrame.TextDelta({
            responseId: "resp-fg-1",
            itemId: "msg-1",
            phase: "final_answer",
            delta: "Hello ",
          }),
          ProviderFrame.TextDelta({
            responseId: "resp-fg-1",
            itemId: "msg-1",
            phase: "final_answer",
            delta: "foreground!",
          }),
          ProviderFrame.StepCompleted({
            responseId: "resp-fg-1",
            status: "completed",
            items: [{ type: "message", role: "assistant", phase: "final_answer", content: "Hello foreground!" }],
          }),
        );
      },
    });

    const fgOutcome = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-fg",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: fallbackAdapter,
          background: true,
          supportsForegroundFallback: true,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Test fallback" }],
          prefix: [],
          resumeCursors: null,
          onFirstVisibleText: () =>
            Effect.sync(() => {
              firstVisibleCount += 1;
            }),
          onDelta: (d) =>
            Effect.sync(() => {
              deltas.push(d);
            }),
        }),
      ),
    );
    expect(seenBackgroundFlags).toEqual([true, false]);
    expect(firstVisibleCount).toBe(1);
    expect(deltas).toHaveLength(2);
    expect(fgOutcome._tag).toBe("Completed");
    if (fgOutcome._tag === "Completed") {
      expect(fgOutcome.fellBackToForeground).toBe(true);
      const started = startDraftViaCommand(makeRootThread(), {
        turnId: "t-fg",
        inputItems: [{ role: "user", content: "Test fallback" }],
        configuration: cfgOpenAI,
        framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-fg", frozenInstructions: "sys", seenBoardRev: 0 }),
      });
      const applied = applyModelStepResult(started.thread, fgOutcome, NOW);
      expect(applied._tag).toBe("FinishedTurn");
      if (applied._tag === "FinishedTurn") {
        expect(applied.committedRecord.configuration.background).toBe(false);
      }
    }

    // 6) Disconnected + trailing Stream.fail -> halts at Disconnected, preserves resumeCursors, and resumes cleanly
    let seenResumeArgs: Record<string, unknown> | null = null;
    let cancelAfterTerminalCalls = 0;
    const disconnectResumeAdapter = makeSyntheticAdapter({
      openStep: () =>
        Stream.concat(
          Stream.make(
            ProviderFrame.Created({
              responseId: "resp-disc-1",
              status: "in_progress",
              sequenceNumber: 10,
              providerEventId: "ev-10",
              providerState: { phase: "mid" },
            }),
            ProviderFrame.Disconnected({
              responseId: "resp-disc-1",
              sequenceNumber: 14,
              providerEventId: "ev-14",
              providerState: { phase: "cut" },
              reducedItems: [{ type: "reasoning", id: "r-1" }],
              diagnostic: { code: "socket_eof" },
              usage: makeUsage(30, 4),
            }),
          ),
          Stream.fail(new Error("trailing_pull_error_after_disconnected")),
        ),
      resumeStep: (req) => {
        seenResumeArgs = {
          responseId: req.responseId,
          sequenceNumber: req.sequenceNumber ?? null,
          providerEventId: req.providerEventId ?? null,
          providerState: req.providerState ?? null,
        };
        return Stream.make(
          ProviderFrame.FunctionCalls({
            responseId: req.responseId,
            calls: [
              {
                callId: "call-resumed-1",
                itemId: "fc-resumed-1",
                name: "read_web",
                rawArguments: { url: "https://example.com" },
                nativeCallItem: { id: "fc-resumed-1" },
              },
            ],
            stepItems: [{ id: "fc-resumed-1", type: "function_call" }],
            usage: makeUsage(50, 12),
          }),
        );
      },
      cancelStep: () => {
        cancelAfterTerminalCalls += 1;
        return Effect.succeed({ status: "cancelled" as const });
      },
    });

    const discResult = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-disc",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: disconnectResumeAdapter,
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Stream cut" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(discResult).toMatchObject({
      _tag: "Disconnected",
      canResume: true,
      responseId: "resp-disc-1",
      lastSequenceNumber: 14,
      providerEventId: "ev-14",
      providerState: { phase: "cut" },
    });

    const discStarted = startDraftViaCommand(makeRootThread(), {
      turnId: "t-disc",
      inputItems: [{ role: "user", content: "Stream cut" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-disc", frozenInstructions: "sys", seenBoardRev: 0 }),
    });
    const contApplied = applyModelStepResult(discStarted.thread, discResult, NOW);
    if (contApplied._tag !== "ContinueModel") throw new Error("expected ContinueModel");
    const resumedFc = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-disc",
          stepEpoch: contApplied.stepEpoch,
          interactionIndex: 0,
          mode: "resume",
          adapter: disconnectResumeAdapter,
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Stream cut" }],
          prefix: [],
          resumeCursors: contApplied.resumeCursors,
        }),
      ),
    );
    expect(seenResumeArgs).toEqual({
      responseId: "resp-disc-1",
      sequenceNumber: 14,
      providerEventId: "ev-14",
      providerState: { phase: "cut" },
    });
    expect(resumedFc._tag).toBe("FunctionCalls");
    expect(cancelAfterTerminalCalls).toBe(0);

    // 7) ProviderFrame.Failed, StepCompleted(incomplete), empty stream without terminal, and cancelStep returning "completed"
    const failedFrameExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-frame-fail",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.make(
                ProviderFrame.Created({ responseId: "resp-f", status: "in_progress" }),
                ProviderFrame.Failed({
                  responseId: "resp-f",
                  error: new Error("429"),
                  reducedItems: [{ id: "partial-1" }],
                  diagnostic: { code: "rate_limit", message: "429" },
                  usage: makeUsage(15, 2),
                }),
              ),
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(failedFrameExit)).toBe(true);
    if (Exit.isFailure(failedFrameExit)) {
      const failReason = failedFrameExit.cause.reasons.find(Cause.isFailReason);
      expect(failReason?.error).toBeInstanceOf(ModelStepError);
      expect(failReason?.error).toMatchObject({
        turnId: "t-frame-fail",
        stepEpoch: 1,
        responseId: "resp-f",
        reducedItems: [{ id: "partial-1" }],
        diagnostic: { code: "rate_limit", message: "429" },
        usage: makeUsage(15, 2),
      });
    }

    const emptyStreamExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-empty",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({ openStep: () => Stream.empty }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(Exit.isFailure(emptyStreamExit)).toBe(true);
    if (Exit.isFailure(emptyStreamExit)) {
      const failReason = emptyStreamExit.cause.reasons.find(Cause.isFailReason);
      expect(failReason?.error).toMatchObject({
        diagnostic: { code: "stream_ended_without_terminal" },
      });
    }

    // 7b) StepCompleted(incomplete) -> Completed({ status: "incomplete" }) & advancesBase === false
    const incompleteStep = await Effect.runPromise(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-inc-step",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            openStep: () =>
              Stream.make(
                ProviderFrame.StepCompleted({
                  responseId: "resp-inc",
                  status: "incomplete",
                  items: [{ type: "message", role: "assistant", content: "Cut off" }],
                }),
              ),
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "Hi" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(incompleteStep).toMatchObject({ _tag: "Completed", status: "incomplete" });
    const incStepDraft = startDraftViaCommand(makeRootThread(), {
      turnId: "t-inc-step",
      inputItems: [{ role: "user", content: "Hi" }],
      configuration: cfgOpenAI,
      framePlan: FramePlan.OpenFreshFrame({ startTurnId: "t-inc-step", frozenInstructions: "sys", seenBoardRev: 0 }),
    });
    const incStepApplied = applyModelStepResult(incStepDraft.thread, incompleteStep, NOW);
    expect(incStepApplied._tag).toBe("FinishedTurn");
    if (incStepApplied._tag === "FinishedTurn") {
      expect(incStepApplied.committedRecord.status).toBe("incomplete");
      expect(incStepApplied.advancesBase).toBe(false);
    }

    // 7c) cancelStep returning { status: "completed", items, usage } on Scope.close preserves server completion!
    const completedOnCancelSettlements: ModelStepInterruptedSettlement[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-cancel-won",
              stepEpoch: 3,
              interactionIndex: 0,
              mode: "open",
              adapter: makeSyntheticAdapter({
                openStep: () =>
                  Stream.concat(
                    Stream.make(ProviderFrame.Created({ responseId: "resp-won", status: "in_progress" })),
                    Stream.fromEffect(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never))),
                  ),
                cancelStep: () =>
                  Effect.succeed({
                    status: "completed" as const,
                    items: [{ type: "message", role: "assistant", content: "Server beat cancel" }],
                    usage: makeUsage(17, 5),
                  }),
              }),
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onInterruptedSettlement: (s) =>
                Effect.sync(() => {
                  completedOnCancelSettlements.push(s);
                }),
            }),
          ),
        );
        yield* Deferred.await(ready);
        yield* Scope.close(stepScope, Exit.void);
        yield* Fiber.await(fiber);
      }),
    );
    expect(completedOnCancelSettlements[0]).toMatchObject({
      status: "completed",
      items: [{ type: "message", role: "assistant", content: "Server beat cancel" }],
      usage: makeUsage(17, 5),
    });

    // 7d) AbortSignal-driven openStep failure during Scope.close & Fiber.interrupt MUST stay on Cause.Interrupt
    //     (never laundered into Fail(ModelStepError)) AND still run adapter.cancelStep + onInterruptedSettlement!
    for (const cancelMode of ["scope_close", "fiber_interrupt"] as const) {
      const abortSigCancelled: string[] = [];
      const abortSigSettlements: ModelStepInterruptedSettlement[] = [];
      const abortSigExit = await Effect.runPromise(
        Effect.gen(function* () {
          const streamWaitingOnSignal = yield* Deferred.make<void>();
          const abortSigAdapter = makeSyntheticAdapter({
            openStep: ({ signal }) =>
              Stream.concat(
                Stream.make(
                  ProviderFrame.Created({
                    responseId: `resp-abortsig-${cancelMode}`,
                    status: "in_progress",
                  }),
                ),
                Stream.fromEffect(
                  Effect.callback<ProviderFrame, unknown>((resume) => {
                    Effect.runSync(Deferred.succeed(streamWaitingOnSignal, undefined));
                    const onAbort = () => {
                      const err = new Error("The operation was aborted");
                      err.name = "AbortError";
                      resume(Effect.fail(err));
                    };
                    if (signal?.aborted) {
                      onAbort();
                      return;
                    }
                    signal?.addEventListener("abort", onAbort, { once: true });
                    return Effect.sync(() => signal?.removeEventListener("abort", onAbort));
                  }),
                ),
              ),
            cancelStep: ({ responseId }) => {
              abortSigCancelled.push(responseId);
              return Effect.succeed({ status: "cancelled" as const });
            },
          });
          const effect = runModelStep({
            threadId: "root-astra",
            turnId: `t-abortsig-${cancelMode}`,
            stepEpoch: 15,
            interactionIndex: 0,
            mode: "open",
            adapter: abortSigAdapter,
            background: true,
            supportsForegroundFallback: false,
            configuration: cfgOpenAI,
            baseInput: [{ role: "user", content: "Abort signal race" }],
            prefix: [],
            resumeCursors: null,
            onInterruptedSettlement: (s) =>
              Effect.sync(() => {
                abortSigSettlements.push(s);
              }),
          });
          if (cancelMode === "scope_close") {
            const stepScope = yield* Scope.make();
            const fiber = yield* Effect.forkChild(Scope.provide(stepScope)(effect));
            yield* Deferred.await(streamWaitingOnSignal);
            yield* Scope.close(stepScope, Exit.void);
            return yield* Fiber.await(fiber);
          }
          const fiber = yield* Effect.forkChild(Effect.scoped(effect));
          yield* Deferred.await(streamWaitingOnSignal);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }),
      );
      expect(Exit.isFailure(abortSigExit) && Cause.hasInterruptsOnly(abortSigExit.cause)).toBe(true);
      expect(abortSigCancelled).toEqual([`resp-abortsig-${cancelMode}`]);
      expect(abortSigSettlements).toHaveLength(1);
    }

    // 7e) supportsForegroundFallback: false rejects HTTP 400 unsupported-background without falling back,
    //     and foreground runs (both initial background=false and post-fallback foreground) NEVER call adapter.cancelStep!
    const seenNoFallbackFlags: boolean[] = [];
    const noFallbackExit = await Effect.runPromiseExit(
      Effect.scoped(
        runModelStep({
          threadId: "root-astra",
          turnId: "t-no-fb",
          stepEpoch: 1,
          interactionIndex: 0,
          mode: "open",
          adapter: makeSyntheticAdapter({
            isUnsupportedBackgroundError: (err) => err instanceof Error && err.message === "http_400_no_bg",
            openStep: ({ background }) => {
              seenNoFallbackFlags.push(background);
              return Stream.fail(new Error("http_400_no_bg"));
            },
          }),
          background: true,
          supportsForegroundFallback: false,
          configuration: cfgOpenAI,
          baseInput: [{ role: "user", content: "No fallback" }],
          prefix: [],
          resumeCursors: null,
        }),
      ),
    );
    expect(seenNoFallbackFlags).toEqual([true]);
    expect(Exit.isFailure(noFallbackExit) && noFallbackExit.cause.reasons.some(Cause.isFailReason)).toBe(true);

    let fgCancelCalls = 0;
    for (const initialBackground of [false, true] as const) {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fgReady = yield* Deferred.make<void>();
          const stepScope = yield* Scope.make();
          const fiber = yield* Effect.forkChild(
            Scope.provide(stepScope)(
              runModelStep({
                threadId: "root-astra",
                turnId: `t-fg-cancel-${initialBackground}`,
                stepEpoch: 6,
                interactionIndex: 0,
                mode: "open",
                adapter: makeSyntheticAdapter({
                  isUnsupportedBackgroundError: (err) => err instanceof Error && err.message === "http_400_no_bg",
                  openStep: ({ background }) =>
                    background
                      ? Stream.fail(new Error("http_400_no_bg"))
                      : Stream.concat(
                          Stream.make(ProviderFrame.Created({ responseId: "resp-fg-live", status: "in_progress" })),
                          Stream.fromEffect(Deferred.succeed(fgReady, undefined).pipe(Effect.andThen(Effect.never))),
                        ),
                  cancelStep: () => {
                    fgCancelCalls += 1;
                    return Effect.succeed({ status: "cancelled" as const });
                  },
                }),
                background: initialBackground,
                supportsForegroundFallback: true,
                configuration: { ...cfgOpenAI, background: initialBackground },
                baseInput: [{ role: "user", content: "Fg interrupt" }],
                prefix: [],
                resumeCursors: null,
              }),
            ),
          );
          yield* Deferred.await(fgReady);
          yield* Scope.close(stepScope, Exit.void);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }),
      );
    }
    expect(fgCancelCalls).toBe(0);

    // 8) Mid-callback Scope.close inside onResponseIdAcquired + mode="resume" pre-frame cancellation + foreground no-remote-cancel
    let concurrentCancelCalls = 0;
    const concurrentSettlements: ModelStepInterruptedSettlement[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const acquiredSignal = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-concurrent-race",
              stepEpoch: 4,
              interactionIndex: 0,
              mode: "open",
              adapter: makeSyntheticAdapter({
                openStep: () =>
                  Stream.concat(
                    Stream.make(ProviderFrame.Created({ responseId: "resp-concurrent", status: "in_progress" })),
                    Stream.fromEffect(Effect.never),
                  ),
                cancelStep: () => {
                  concurrentCancelCalls += 1;
                  return Effect.succeed({ status: "cancelled" as const });
                },
              }),
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Hi" }],
              prefix: [],
              resumeCursors: null,
              onResponseIdAcquired: () =>
                Deferred.succeed(acquiredSignal, undefined).pipe(Effect.andThen(Effect.never)),
              onInterruptedSettlement: (s) =>
                Effect.sync(() => {
                  concurrentSettlements.push(s);
                }),
            }),
          ),
        );
        yield* Deferred.await(acquiredSignal);
        yield* Scope.close(stepScope, Exit.void);
        yield* Fiber.await(fiber);
      }),
    );
    expect(concurrentCancelCalls).toBe(1);
    expect(concurrentSettlements).toEqual([
      {
        turnId: "t-concurrent-race",
        stepEpoch: 4,
        responseId: "resp-concurrent",
        status: "cancelled",
        items: [],
        response: { localStop: true },
        diagnostic: null,
        usage: null,
      },
    ]);

    const cancelledResumeIds: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const resumeReady = yield* Deferred.make<void>();
        const stepScope = yield* Scope.make();
        const fiber = yield* Effect.forkChild(
          Scope.provide(stepScope)(
            runModelStep({
              threadId: "root-astra",
              turnId: "t-resume-cancel",
              stepEpoch: 5,
              interactionIndex: 0,
              mode: "resume",
              adapter: makeSyntheticAdapter({
                resumeStep: () =>
                  Stream.fromEffect(Deferred.succeed(resumeReady, undefined).pipe(Effect.andThen(Effect.never))),
                cancelStep: (req) => {
                  cancelledResumeIds.push(req.responseId);
                  return Effect.succeed({ status: "cancelled" as const });
                },
              }),
              background: true,
              supportsForegroundFallback: false,
              configuration: cfgOpenAI,
              baseInput: [{ role: "user", content: "Resume me" }],
              prefix: [],
              resumeCursors: {
                responseId: "resp-seeded-from-cursors",
                sequenceNumber: 7,
                providerEventId: "ev-7",
                providerState: { phase: "resuming" },
              },
            }),
          ),
        );
        yield* Deferred.await(resumeReady);
        yield* Scope.close(stepScope, Exit.void);
        yield* Fiber.await(fiber);
      }),
    );
    expect(cancelledResumeIds).toEqual(["resp-seeded-from-cursors"]);
  });

  it("converts identity-illegal Deferred to forbidden_suspend_reason in runToolBatchStep, trips identicalCallStreak >= 3/4, preserves Cause.Die on JS defects, and computes TestClock Deferred deadline", async () => {
    const subIdentity = makeSubagentThread({ threadId: "sub-loop" }).identity;
    const rootIdentityWithoutChildren = makeRootThread({
      threadId: "root-no-sub",
      mountSubagentControl: false,
      mountApprovalGate: false,
    }).identity;

    const echoPack = {
      name: "echo",
      definitions: [
        defineTool({
          name: "read_web",
          capability: "public_web",
          mutability: "read_only",
          description: "Read web URL.",
          parameters: Schema.Struct({ url: Schema.String }),
        }),
        defineTool({
          name: "ask_user",
          capability: "suspend_gate",
          mutability: "state_mutating",
          description: "Ask user.",
          parameters: Schema.Struct({ question: Schema.String }),
        }),
        defineTool({
          name: "ask_parent",
          capability: "suspend_gate",
          mutability: "state_mutating",
          description: "Ask parent.",
          parameters: Schema.Struct({ question: Schema.String }),
        }),
        defineTool({
          name: "await_threads",
          capability: "suspend_gate",
          mutability: "state_mutating",
          description: "Await child threads.",
          parameters: Schema.Struct({ threadId: Schema.String }),
        }),
        defineTool({
          name: "request_approval",
          capability: "suspend_gate",
          mutability: "approval_required",
          description: "Request out-of-band approval.",
          parameters: Schema.Struct({ ticketId: Schema.String }),
        }),
      ],
      async execute(name: string, args: JsonObject) {
        if (String(args.url ?? "") === "https://bug.invalid") {
          throw new ReferenceError("unmasked_tool_bug");
        }
        if (name === "ask_user") {
          return ToolOutcome.Deferred({
            reason: SuspendReason.AskingUser({ question: String(args.question) }),
          });
        }
        if (name === "ask_parent") {
          return ToolOutcome.Deferred({
            reason: SuspendReason.AskingParent({ question: String(args.question) }),
            deadlineMs: 60_000,
          });
        }
        if (name === "await_threads") {
          return ToolOutcome.Deferred({
            reason: SuspendReason.AwaitingThreads({
              gate: ThreadGateSpec.All({ threadIds: [String(args.threadId)] }),
            }),
          });
        }
        if (name === "request_approval") {
          return ToolOutcome.Deferred({
            reason: SuspendReason.AwaitingApproval({
              ticketId: String(args.ticketId),
              actionSummary: "calendar write",
            }),
          });
        }
        return ToolOutcome.Immediate({
          output: { ok: true, ref: "doc:deadbeef", url: String(args.url ?? "") },
          mintedRefs: ["doc:deadbeef" as EntityRef],
        });
      },
    };
    const host = composeLocalToolHost([echoPack], {
      threadId: "sub-loop",
      allowedCapabilities: ["public_web", "suspend_gate"],
      allowedRefs: [],
    });
    const adapter = makeSyntheticAdapter();

    // (a) Root thread without mountSubagentControl / mountApprovalGate calling ask_parent, await_threads, OR request_approval:
    // runToolBatchStep MUST convert all 3 into Immediate { ok: false, error: { code: "forbidden_suspend_reason" } } and complete the batch!
    const illegalDeferredBatch = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: rootIdentityWithoutChildren,
          threadId: rootIdentityWithoutChildren.threadId,
          turnId: "turn-illegal-defer",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web", "suspend_gate"]),
          authorizedRefs: null,
          calls: [
            {
              callId: "call-illegal-parent",
              itemId: "fc-ip",
              name: "ask_parent",
              rawArguments: { question: "Root has no parent" },
              nativeCallItem: { id: "fc-ip" },
            },
            {
              callId: "call-illegal-watch",
              itemId: "fc-iw",
              name: "await_threads",
              rawArguments: { threadId: "sub-1" },
              nativeCallItem: { id: "fc-iw" },
            },
            {
              callId: "call-illegal-approval",
              itemId: "fc-ia",
              name: "request_approval",
              rawArguments: { ticketId: "tkt-disallowed" },
              nativeCallItem: { id: "fc-ia" },
            },
            {
              callId: "call-tail-web",
              itemId: "fc-tw",
              name: "read_web",
              rawArguments: { url: "https://example.com/continues" },
              nativeCallItem: { id: "fc-tw" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(illegalDeferredBatch._tag).toBe("Completed");
    if (illegalDeferredBatch._tag === "Completed") {
      expect(illegalDeferredBatch.toolResults).toMatchObject([
        {
          callId: "call-illegal-parent",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
        {
          callId: "call-illegal-watch",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
        {
          callId: "call-illegal-approval",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
        {
          callId: "call-tail-web",
          item: { output: { ok: true, url: "https://example.com/continues" } },
        },
      ]);
    }

    // (b) Subagent (parentThreadId !== null, mountSubagentControl: false, mountApprovalGate: false) calling ask_user, await_threads, OR request_approval:
    // runToolBatchStep MUST convert all 3 into forbidden_suspend_reason as well!
    const subNoApprovalIdentity = makeSubagentThread({
      threadId: "sub-no-user-no-approval",
      mountSubagentControl: false,
      mountApprovalGate: false,
    }).identity;
    const illegalSubDeferredBatch = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subNoApprovalIdentity,
          threadId: subNoApprovalIdentity.threadId,
          turnId: "turn-illegal-sub-defer",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web", "suspend_gate"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-sub-illegal-user",
              itemId: "fc-su",
              name: "ask_user",
              rawArguments: { question: "Subagent cannot ask user directly" },
              nativeCallItem: { id: "fc-su" },
            },
            {
              callId: "call-sub-illegal-watch",
              itemId: "fc-sw",
              name: "await_threads",
              rawArguments: { threadId: "sub-child" },
              nativeCallItem: { id: "fc-sw" },
            },
            {
              callId: "call-sub-illegal-approval",
              itemId: "fc-sa",
              name: "request_approval",
              rawArguments: { ticketId: "tkt-sub-disallowed" },
              nativeCallItem: { id: "fc-sa" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(illegalSubDeferredBatch).toMatchObject({
      _tag: "Completed",
      toolResults: [
        {
          callId: "call-sub-illegal-user",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
        {
          callId: "call-sub-illegal-watch",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
        {
          callId: "call-sub-illegal-approval",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
      ],
    });

    // (c) Cross-capability matrix WITH mountSubagentControl: true & mountApprovalGate: true:
    // Root with both capabilities STILL rejects ask_parent while permitting await_threads & request_approval;
    // Subagent with both capabilities STILL rejects ask_user while permitting await_threads & request_approval!
    const fullCapRootIdentity = makeRootThread({
      threadId: "root-full-cap",
      mountSubagentControl: true,
      mountApprovalGate: true,
    }).identity;
    const fullCapRootAskParentThenWatch = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: fullCapRootIdentity,
          threadId: fullCapRootIdentity.threadId,
          turnId: "turn-full-root",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["suspend_gate"]),
          authorizedRefs: null,
          calls: [
            {
              callId: "call-full-root-bad-parent",
              itemId: "fc-frp",
              name: "ask_parent",
              rawArguments: { question: "Root still has no parent" },
              nativeCallItem: { id: "fc-frp" },
            },
            {
              callId: "call-full-root-ok-watch",
              itemId: "fc-frw",
              name: "await_threads",
              rawArguments: { threadId: "sub-ok" },
              nativeCallItem: { id: "fc-frw" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(fullCapRootAskParentThenWatch).toMatchObject({
      _tag: "Deferred",
      callId: "call-full-root-ok-watch",
      reason: { _tag: "AwaitingThreads" },
      completedToolResults: [
        {
          callId: "call-full-root-bad-parent",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
      ],
    });

    const fullCapSubIdentity = makeSubagentThread({
      threadId: "sub-full-cap",
      mountSubagentControl: true,
      mountApprovalGate: true,
    }).identity;
    const fullCapSubAskUserThenWatch = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: fullCapSubIdentity,
          threadId: fullCapSubIdentity.threadId,
          turnId: "turn-full-sub",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["suspend_gate"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-full-sub-bad-user",
              itemId: "fc-fsu",
              name: "ask_user",
              rawArguments: { question: "Subagent still cannot ask user" },
              nativeCallItem: { id: "fc-fsu" },
            },
            {
              callId: "call-full-sub-ok-watch",
              itemId: "fc-fsw",
              name: "await_threads",
              rawArguments: { threadId: "grandchild-1" },
              nativeCallItem: { id: "fc-fsw" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(fullCapSubAskUserThenWatch).toMatchObject({
      _tag: "Deferred",
      callId: "call-full-sub-ok-watch",
      reason: { _tag: "AwaitingThreads" },
      completedToolResults: [
        {
          callId: "call-full-sub-bad-user",
          item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
        },
      ],
    });
    const fullCapSubApproval = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: fullCapSubIdentity,
          threadId: fullCapSubIdentity.threadId,
          turnId: "turn-full-sub-app",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["suspend_gate"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-full-sub-ok-approval",
              itemId: "fc-fsa",
              name: "request_approval",
              rawArguments: { ticketId: "tkt-sub-ok" },
              nativeCallItem: { id: "fc-fsa" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(fullCapSubApproval).toMatchObject({
      _tag: "Deferred",
      callId: "call-full-sub-ok-approval",
      reason: { _tag: "AwaitingApproval", ticketId: "tkt-sub-ok" },
    });

    // (d) Asymmetric capability combinations:
    // (mountSubagentControl: true, mountApprovalGate: false) -> AwaitingApproval rejected, AwaitingThreads permitted!
    // (mountSubagentControl: false, mountApprovalGate: true) -> AwaitingThreads rejected, AwaitingApproval permitted!
    for (const makeAsym of [makeRootThread, makeSubagentThread] as const) {
      const onlySubCtrl = makeAsym({
        threadId: "asym-sub-only",
        mountSubagentControl: true,
        mountApprovalGate: false,
      }).identity;
      const resSubOnly = await Effect.runPromise(
        Effect.scoped(
          runToolBatchStep({
            identity: onlySubCtrl,
            threadId: onlySubCtrl.threadId,
            turnId: "turn-asym-1",
            stepEpoch: 1,
            interactionIndex: 0,
            adapter,
            toolHost: host,
            allowedCapabilities: new Set(["suspend_gate"]),
            authorizedRefs: onlySubCtrl.parentThreadId === null ? null : new Set(),
            calls: [
              {
                callId: "c-asym-disallowed-app",
                itemId: "fc-ada",
                name: "request_approval",
                rawArguments: { ticketId: "tkt-no" },
                nativeCallItem: { id: "fc-ada" },
              },
              {
                callId: "c-asym-allowed-watch",
                itemId: "fc-aaw",
                name: "await_threads",
                rawArguments: { threadId: "child-ok" },
                nativeCallItem: { id: "fc-aaw" },
              },
            ],
            existingToolResults: [],
            loopState: emptyIdenticalCallLoopState(),
            maxToolRounds: 12,
            priorPrefixHasBudgetExceeded: false,
            priorToolResultCount: 0,
            seenDocRefs: [],
          }),
        ),
      );
      expect(resSubOnly).toMatchObject({
        _tag: "Deferred",
        callId: "c-asym-allowed-watch",
        reason: { _tag: "AwaitingThreads" },
        completedToolResults: [
          {
            callId: "c-asym-disallowed-app",
            item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
          },
        ],
      });

      const onlyApproval = makeAsym({
        threadId: "asym-app-only",
        mountSubagentControl: false,
        mountApprovalGate: true,
      }).identity;
      const resAppOnly = await Effect.runPromise(
        Effect.scoped(
          runToolBatchStep({
            identity: onlyApproval,
            threadId: onlyApproval.threadId,
            turnId: "turn-asym-2",
            stepEpoch: 1,
            interactionIndex: 0,
            adapter,
            toolHost: host,
            allowedCapabilities: new Set(["suspend_gate"]),
            authorizedRefs: onlyApproval.parentThreadId === null ? null : new Set(),
            calls: [
              {
                callId: "c-asym-disallowed-watch",
                itemId: "fc-adw",
                name: "await_threads",
                rawArguments: { threadId: "child-no" },
                nativeCallItem: { id: "fc-adw" },
              },
              {
                callId: "c-asym-allowed-app",
                itemId: "fc-aaa",
                name: "request_approval",
                rawArguments: { ticketId: "tkt-yes" },
                nativeCallItem: { id: "fc-aaa" },
              },
            ],
            existingToolResults: [],
            loopState: emptyIdenticalCallLoopState(),
            maxToolRounds: 12,
            priorPrefixHasBudgetExceeded: false,
            priorToolResultCount: 0,
            seenDocRefs: [],
          }),
        ),
      );
      expect(resAppOnly).toMatchObject({
        _tag: "Deferred",
        callId: "c-asym-allowed-app",
        reason: { _tag: "AwaitingApproval", ticketId: "tkt-yes" },
        completedToolResults: [
          {
            callId: "c-asym-disallowed-watch",
            item: { output: { ok: false, error: { code: "forbidden_suspend_reason" } } },
          },
        ],
      });
    }

    const schemaErrOutcome = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-loop",
          turnId: "turn-bad-args",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-bad-schema",
              itemId: "fc-bad-schema",
              name: "read_web",
              rawArguments: { url: 12345 },
              nativeCallItem: { id: "fc-bad-schema" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(schemaErrOutcome).toMatchObject({
      _tag: "Completed",
      toolResults: [{ callId: "call-bad-schema", item: { output: { ok: false } } }],
    });

    const capDeniedOutcome = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-loop",
          turnId: "turn-cap-deny",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-cap-deny",
              itemId: "fc-cap-deny",
              name: "ask_parent",
              rawArguments: { question: "Should be blocked" },
              nativeCallItem: { id: "fc-cap-deny" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(capDeniedOutcome).toMatchObject({
      _tag: "Completed",
      toolResults: [
        {
          callId: "call-cap-deny",
          item: { output: { ok: false, error: { code: "capability_denied" } } },
        },
      ],
    });

    const toolBugExit = await Effect.runPromiseExit(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-loop",
          turnId: "turn-bug",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: host,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [
            {
              callId: "call-bug",
              itemId: "fc-bug",
              name: "read_web",
              rawArguments: { url: "https://bug.invalid" },
              nativeCallItem: { id: "fc-bug" },
            },
          ],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(Exit.isFailure(toolBugExit) && toolBugExit.cause.reasons.some(Cause.isDieReason)).toBe(true);

    let loopState = emptyIdenticalCallLoopState();
    let seenDocRefs: readonly string[] = [];
    for (let step = 0; step < 4; step += 1) {
      const res = await Effect.runPromise(
        Effect.scoped(
          runToolBatchStep({
            identity: subIdentity,
            threadId: "sub-loop",
            turnId: "turn-loop",
            stepEpoch: step + 1,
            interactionIndex: step,
            adapter,
            toolHost: host,
            allowedCapabilities: new Set(["public_web", "suspend_gate"]),
            authorizedRefs: new Set(),
            calls: [
              {
                callId: `call-${step}`,
                itemId: `fc-${step}`,
                name: "read_web",
                rawArguments: { url: "https://example.com/same" },
                nativeCallItem: { id: `fc-${step}` },
              },
            ],
            existingToolResults: [],
            loopState,
            maxToolRounds: 24,
            priorPrefixHasBudgetExceeded: false,
            priorToolResultCount: step,
            seenDocRefs,
          }),
        ),
      );
      expect(res._tag).toBe("Completed");
      if (res._tag === "Completed") {
        loopState = res.nextLoopState;
        seenDocRefs = [...new Set([...seenDocRefs, ...res.newlySeenDocRefs])];
        if (step < 2) {
          expect(res.terminateIncomplete).toBeNull();
          expect(res.loopSteerItems).toHaveLength(0);
        } else if (step === 2) {
          expect(res.terminateIncomplete).toBeNull();
          expect(res.loopSteerItems).toHaveLength(1);
          expect(JSON.stringify(res.loopSteerItems[0])).toContain("read_web");
        } else {
          expect(res.terminateIncomplete).toBe("identical_tool_call_loop");
        }
      }
    }

    const deferred = await Effect.runPromise(
      Effect.provide(
        Effect.scoped(
          runToolBatchStep({
            identity: subIdentity,
            threadId: "sub-loop",
            turnId: "turn-ask",
            stepEpoch: 10,
            interactionIndex: 0,
            adapter,
            toolHost: host,
            allowedCapabilities: new Set(["suspend_gate"]),
            authorizedRefs: new Set(),
            calls: [
              {
                callId: "call-ask-1",
                itemId: "fc-ask-1",
                name: "ask_parent",
                rawArguments: { question: "Which edition?" },
                nativeCallItem: { id: "fc-ask-1" },
              },
            ],
            existingToolResults: [],
            loopState: emptyIdenticalCallLoopState(),
            maxToolRounds: 24,
            priorPrefixHasBudgetExceeded: false,
            priorToolResultCount: 0,
            seenDocRefs: [],
          }),
        ),
        TestClock.layer(),
      ),
    );
    expect(deferred).toMatchObject({
      _tag: "Deferred",
      callId: "call-ask-1",
      reason: { _tag: "AskingParent", question: "Which edition?" },
      deadlineAt: "1970-01-01T00:01:00.000Z",
    });

    // Multi-call batch with earlier mutating call before Deferred -> resume with existingToolResults MUST NOT re-execute mutating call!
    let mutatingExecCount = 0;
    const observedAllowedRefsByCall = new Map<string, readonly EntityRef[]>();
    const multiBatchPack = {
      name: "multi",
      definitions: [
        defineTool({
          name: "commit_note",
          capability: "working_board",
          mutability: "state_mutating",
          description: "Write note.",
          parameters: Schema.Struct({ note: Schema.String }),
        }),
        defineTool({
          name: "ask_parent",
          capability: "suspend_gate",
          mutability: "state_mutating",
          description: "Ask parent.",
          parameters: Schema.Struct({ question: Schema.String }),
        }),
        defineTool({
          name: "read_web",
          capability: "public_web",
          mutability: "read_only",
          description: "Read web.",
          parameters: Schema.Struct({ url: Schema.String }),
        }),
      ],
      async execute(name: string, args: JsonObject, context: ToolInvocationContext) {
        observedAllowedRefsByCall.set(`${name}:${observedAllowedRefsByCall.size}`, [
          ...(context.allowedRefs ?? []),
        ].sort());
        if (name === "commit_note") {
          mutatingExecCount += 1;
          return ToolOutcome.Immediate({
            output: { ok: true, ref: "doc:note_minted", note: String(args.note) },
            mintedRefs: ["doc:note_minted" as EntityRef],
          });
        }
        if (name === "ask_parent") {
          return ToolOutcome.Deferred({
            reason: SuspendReason.AskingParent({ question: String(args.question) }),
          });
        }
        return ToolOutcome.Immediate({
          output: { ok: true, ref: "doc:tail_read", url: String(args.url) },
          mintedRefs: ["doc:tail_read" as EntityRef],
        });
      },
    };
    const multiHost = composeLocalToolHost([multiBatchPack], {
      threadId: "sub-multi",
      allowedCapabilities: ["working_board", "suspend_gate", "public_web"],
      allowedRefs: [],
    });
    const batchCalls: ProviderFunctionCall[] = [
      { callId: "c-mut-1", itemId: "fc-1", name: "commit_note", rawArguments: { note: "N1" }, nativeCallItem: { id: "fc-1" } },
      { callId: "c-ask-2", itemId: "fc-2", name: "ask_parent", rawArguments: { question: "Q?" }, nativeCallItem: { id: "fc-2" } },
      { callId: "c-read-3", itemId: "fc-3", name: "read_web", rawArguments: { url: "https://example.com/tail" }, nativeCallItem: { id: "fc-3" } },
    ];
    const pass1 = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-multi",
          turnId: "t-multi",
          stepEpoch: 1,
          interactionIndex: 0,
          adapter,
          toolHost: multiHost,
          allowedCapabilities: new Set(["working_board", "suspend_gate", "public_web"]),
          authorizedRefs: new Set(["doc:seed_init" as EntityRef]),
          calls: batchCalls,
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: [],
        }),
      ),
    );
    expect(mutatingExecCount).toBe(1);
    if (pass1._tag !== "Deferred") throw new Error("expected Deferred");
    expect(pass1.completedToolResults.map((r) => r.callId)).toEqual(["c-mut-1"]);
    expect(pass1.mintedRefs).toEqual(["doc:note_minted"]);
    expect(pass1.newlySeenDocRefs).toEqual(["doc:note_minted"]);
    expect(pass1.retiredDelta).toEqual({ artifactsWritten: 0, stateCommits: 1 });
    // Mid-batch mintedRefs from commit_note MUST be visible in context.allowedRefs on the subsequent ask_parent call!
    expect(observedAllowedRefsByCall.get("commit_note:0")).toEqual(["doc:seed_init"]);
    expect(observedAllowedRefsByCall.get("ask_parent:1")).toEqual(["doc:note_minted", "doc:seed_init"]);

    const fourCalls: ProviderFunctionCall[] = [
      ...batchCalls,
      { callId: "c-mut-4", itemId: "fc-4", name: "commit_note", rawArguments: { note: "N2" }, nativeCallItem: { id: "fc-4" } },
    ];
    const pass2 = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-multi",
          turnId: "t-multi",
          stepEpoch: 2,
          interactionIndex: 0,
          adapter,
          toolHost: multiHost,
          allowedCapabilities: new Set(["working_board", "suspend_gate", "public_web"]),
          authorizedRefs: new Set(["doc:seed_init" as EntityRef, ...pass1.mintedRefs]),
          calls: fourCalls,
          existingToolResults: [
            ...pass1.completedToolResults,
            { callId: "c-ask-2", item: fmtToolOut(batchCalls[1]!, { ok: true, answer: "Yes" }) },
          ],
          loopState: pass1.nextLoopState,
          maxToolRounds: 24,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 0,
          seenDocRefs: pass1.newlySeenDocRefs,
        }),
      ),
    );
    expect(mutatingExecCount).toBe(2);
    if (pass2._tag === "Completed") {
      expect(pass2.toolResults.map((r) => r.callId).sort()).toEqual(["c-ask-2", "c-mut-1", "c-mut-4", "c-read-3"]);
      expect(pass2.mintedRefs).toEqual(["doc:tail_read", "doc:note_minted"]);
      expect(pass2.newlySeenDocRefs).toEqual(["doc:tail_read"]);
      expect(observedAllowedRefsByCall.get("read_web:2")).toEqual(["doc:note_minted", "doc:seed_init"]);
      expect(observedAllowedRefsByCall.get("commit_note:3")).toEqual([
        "doc:note_minted",
        "doc:seed_init",
        "doc:tail_read",
      ]);
    }

    // maxToolRounds boundary check (interactionIndex: 5 executes; interactionIndex: 6 returns TOOL_BUDGET_EXCEEDED_CODE;
    // priorPrefixHasBudgetExceeded: true terminates turn with "tool_round_limit")!
    let webRunsOnBudgetCheck = 0;
    const budgetPack = {
      name: "budget",
      definitions: [
        defineTool({
          name: "read_web",
          capability: "public_web",
          mutability: "read_only",
          description: "Read web.",
          parameters: Schema.Struct({ url: Schema.String }),
        }),
      ],
      async execute() {
        webRunsOnBudgetCheck += 1;
        return ToolOutcome.Immediate({ output: { ok: true } });
      },
    };
    const budgetHost = composeLocalToolHost([budgetPack], {
      threadId: "sub-budget",
      allowedCapabilities: ["public_web"],
      allowedRefs: [],
    });
    const underBudget = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-budget",
          turnId: "t-budget",
          stepEpoch: 1,
          interactionIndex: 5,
          adapter,
          toolHost: budgetHost,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [batchCalls[2]!],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 5,
          seenDocRefs: [],
        }),
      ),
    );
    expect(webRunsOnBudgetCheck).toBe(1);
    expect(underBudget).toMatchObject({ _tag: "Completed", terminateIncomplete: null });

    const atBudgetCeiling = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-budget",
          turnId: "t-budget",
          stepEpoch: 2,
          interactionIndex: 6,
          adapter,
          toolHost: budgetHost,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [batchCalls[2]!],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: false,
          priorToolResultCount: 6,
          seenDocRefs: [],
        }),
      ),
    );
    expect(webRunsOnBudgetCheck).toBe(1); // Not executed when interactionIndex >= maxToolRounds!
    expect(atBudgetCeiling).toMatchObject({
      _tag: "Completed",
      terminateIncomplete: null,
      toolResults: [
        {
          callId: "c-read-3",
          item: { output: { ok: false, error: { code: TOOL_BUDGET_EXCEEDED_CODE } } },
        },
      ],
    });

    const hardStopAfterBudgetWarning = await Effect.runPromise(
      Effect.scoped(
        runToolBatchStep({
          identity: subIdentity,
          threadId: "sub-budget",
          turnId: "t-budget",
          stepEpoch: 3,
          interactionIndex: 7,
          adapter,
          toolHost: budgetHost,
          allowedCapabilities: new Set(["public_web"]),
          authorizedRefs: new Set(),
          calls: [batchCalls[2]!],
          existingToolResults: [],
          loopState: emptyIdenticalCallLoopState(),
          maxToolRounds: 6,
          priorPrefixHasBudgetExceeded: true,
          priorToolResultCount: 7,
          seenDocRefs: [],
        }),
      ),
    );
    expect(webRunsOnBudgetCheck).toBe(1);
    expect(hardStopAfterBudgetWarning).toMatchObject({
      _tag: "Completed",
      terminateIncomplete: "tool_round_limit",
    });
  });

  it("drives pre-responseId continuation retry in runModelStep (never retrying post-Created failures), exponential retry backoff, and scoped heartbeats deterministically via TestClock in 0ms real time", async () => {
    // Post-Created(responseId) stream failure on continuation step MUST NEVER retry openStep!
    let postCreatedAttempts = 0;
    const postCreatedFailExit = await Effect.runPromiseExit(
      Effect.provide(
        Effect.scoped(
          runModelStep({
            threadId: "root-astra",
            turnId: "t-post-created-no-retry",
            stepEpoch: 1,
            interactionIndex: 1,
            mode: "open",
            adapter: makeSyntheticAdapter({
              isTransientContinuationCreateError: () => true,
              openStep: () => {
                postCreatedAttempts += 1;
                return Stream.concat(
                  Stream.make(ProviderFrame.Created({ responseId: "resp-already-minted", status: "in_progress" })),
                  Stream.fail(new Error("503_after_created")),
                );
              },
            }),
            background: true,
            supportsForegroundFallback: false,
            configuration: cfgOpenAI,
            baseInput: [{ role: "user", content: "Continuation" }],
            prefix: [],
            resumeCursors: null,
          }),
        ),
        TestClock.layer(),
      ),
    );
    expect(postCreatedAttempts).toBe(1);
    expect(
      Exit.isFailure(postCreatedFailExit) &&
        postCreatedFailExit.cause.reasons.some(Cause.isFailReason),
    ).toBe(true);
    let openAttempts = 0;
    const retryAdapter = makeSyntheticAdapter({
      isTransientContinuationCreateError: (err) => err instanceof Error && err.message === "503_retry",
      openStep: () => {
        openAttempts += 1;
        if (openAttempts < 3) return Stream.fail(new Error("503_retry"));
        return Stream.make(
          ProviderFrame.Created({ responseId: "resp-ok", status: "in_progress" }),
          ProviderFrame.StepCompleted({
            responseId: "resp-ok",
            status: "completed",
            items: [{ type: "message", role: "assistant", content: "Recovered" }],
          }),
        );
      },
    });
    const modelRetryOutcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.scoped(
              runModelStep({
                threadId: "root-astra",
                turnId: "t-retry",
                stepEpoch: 2,
                interactionIndex: 1,
                mode: "open",
                adapter: retryAdapter,
                background: true,
                supportsForegroundFallback: false,
                configuration: cfgOpenAI,
                baseInput: [{ role: "user", content: "Go" }],
                prefix: [],
                resumeCursors: null,
              }),
            ),
          );
          yield* TestClock.adjust("5000 millis");
          return yield* Fiber.join(fiber);
        }),
        TestClock.layer(),
      ),
    );
    expect(openAttempts).toBe(3);
    expect(modelRetryOutcome._tag).toBe("Completed");

    let attempts = 0;
    const retrySchedule = makeTransientRetrySchedule<Error>({
      baseDelayMs: 500,
      factor: 2,
      maxDelayMs: 2_000,
      maxRetries: 3,
      shouldRetry: (err) => err.message === "transient",
    });

    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.try({
              try: () => {
                attempts += 1;
                if (attempts < 4) throw new Error("transient");
                return "recovered" as const;
              },
              catch: (e) => (e instanceof Error ? e : new Error(String(e))),
            }).pipe(Effect.retry(retrySchedule)),
          );
          yield* TestClock.adjust("4000 millis");
          return yield* Fiber.join(fiber);
        }),
        TestClock.layer(),
      ),
    );
    expect(result).toBe("recovered");
    expect(attempts).toBe(4);

    const beats: number[] = [];
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          yield* Scope.provide(scope)(
            forkScopedHeartbeat(
              1_000,
              Effect.sync(() => {
                beats.push(beats.length + 1);
              }),
            ),
          );
          yield* TestClock.adjust("3500 millis");
          expect(beats).toEqual([1, 2, 3]);
          yield* Scope.close(scope, Exit.void);
          yield* TestClock.adjust("5000 millis");
          expect(beats).toEqual([1, 2, 3]);
        }),
        TestClock.layer(),
      ),
    );
    expect(vi.isFakeTimers()).toBe(false);
  });
});
