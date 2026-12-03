import { Effect, Exit, Fiber, Schema, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import {
  CellCommandDecision,
  CellState,
  CellStateSchema,
  composeLocalToolHost,
  decideCellCommand,
  defineTool,
  emptyRetiredWork,
  evaluateThreadGate,
  forkScopedHeartbeat,
  InterruptOutcome,
  InterruptRequest,
  JOURNAL_SCHEMA_VERSION,
  makeTransientRetrySchedule,
  makeTurnChannelController,
  ProviderFrame,
  runScopedCellBurst,
  runTurnChannel,
  SuspendReason,
  ThreadCommand,
  ThreadCommandSchema,
  ThreadGateSpec,
  ThreadSummarySnapshotSchema,
  ToolOutcome,
  TurnChannelMode,
  TurnStreamDeltaPayloadSchema,
  WaitChannel,
  WorkspaceEvent,
  workspaceEventSeq,
  type InflightTurnSnapshot,
  type JsonObject,
  type NativeItem,
  type ProviderAdapter,
  type RunConfigurationSnapshot,
  type SessionMetadata,
  type TurnJournalPort,
} from "./index.js";

function createInMemoryJournalHarness(threadId: string) {
  let eventIndex = 0;
  let inflight: InflightTurnSnapshot | undefined;
  let status: SessionMetadata["status"] = "idle";
  const committedTurns: Array<{ items: NativeItem[]; response?: JsonObject; status: string; turnId: string }> = [];

  const getMetadata = async (): Promise<SessionMetadata> => ({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: threadId,
    binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    status,
    ...(inflight ? { activeTurnId: inflight.turnId } : {}),
    ...(inflight?.responseId ? { responseId: inflight.responseId } : {}),
    lastEventIndex: eventIndex,
    lastSequenceNumber: inflight?.lastSequenceNumber ?? -1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:01.000Z",
  });

  const journal: TurnJournalPort = {
    async beginTurn(_tid, turnId, items, configuration, lineage) {
      eventIndex += 1;
      status = "queued";
      inflight = {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        sessionId: threadId,
        turnId,
        startedAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        lineage: lineage ?? { parentTurnId: null },
        configuration,
        inputItems: [...items],
        interactionIndex: 0,
        status: "queued",
        eventIndex,
        lastSequenceNumber: -1,
        prefix: [],
        reducedItems: [],
        toolResults: [],
      };
      return getMetadata();
    },
    async checkpointTurn(_tid, _turnId, cp) {
      eventIndex += 1;
      status = cp.status;
      if (inflight) {
        const nextPending =
          cp.pendingDeferredCall === null
            ? undefined
            : (cp.pendingDeferredCall ?? inflight.pendingDeferredCall);
        const { pendingDeferredCall: _old, ...rest } = inflight;
        inflight = {
          ...rest,
          status: cp.status === "idle" ? "in_progress" : cp.status,
          eventIndex,
          ...(cp.interactionIndex !== undefined
            ? { interactionIndex: cp.interactionIndex }
            : {}),
          ...(cp.responseId !== undefined ? { responseId: cp.responseId } : {}),
          ...(cp.sequenceNumber !== undefined
            ? { lastSequenceNumber: cp.sequenceNumber }
            : {}),
          ...(cp.providerEventId !== undefined
            ? { providerEventId: cp.providerEventId }
            : {}),
          ...(cp.reducedItems !== undefined
            ? { reducedItems: [...cp.reducedItems] }
            : {}),
          ...(cp.providerState !== undefined
            ? { providerState: cp.providerState }
            : {}),
          ...(nextPending !== undefined
            ? { pendingDeferredCall: nextPending }
            : {}),
        };
      }
      return getMetadata();
    },
    async flushTurn() {
      return getMetadata();
    },
    async beginInteraction(_tid, _turnId, interactionIndex, prefix, configuration) {
      eventIndex += 1;
      status = "in_progress";
      if (inflight) {
        const { responseId: _r, pendingDeferredCall: _p, ...rest } = inflight;
        inflight = {
          ...rest,
          interactionIndex,
          prefix: [...prefix],
          configuration,
          reducedItems: [],
          toolResults: [],
          eventIndex,
        };
      }
      return getMetadata();
    },
    async recordToolResult(_tid, _turnId, _idx, callId, item) {
      eventIndex += 1;
      if (inflight) {
        inflight = {
          ...inflight,
          eventIndex,
          toolResults: [...inflight.toolResults, { callId, item }],
        };
      }
      return getMetadata();
    },
    async recordTurnOutput(_tid, turnId, out) {
      eventIndex += 1;
      status = out.status;
      committedTurns.push({
        turnId,
        status: out.status,
        items: [...out.items],
        ...(out.response ? { response: out.response } : {}),
      });
      inflight = undefined;
      return getMetadata();
    },
    async failTurnIfActive(_tid, turnId) {
      eventIndex += 1;
      status = "failed";
      committedTurns.push({ turnId, status: "failed", items: [] });
      inflight = undefined;
      return getMetadata();
    },
    async abortTurnIfActive(_tid, turnId) {
      eventIndex += 1;
      status = "cancelled";
      committedTurns.push({ turnId, status: "cancelled", items: [] });
      inflight = undefined;
      return getMetadata();
    },
    async stopTurn(_tid, turnId) {
      eventIndex += 1;
      status = "cancelled";
      committedTurns.push({ turnId, status: "cancelled", items: [] });
      inflight = undefined;
      return getMetadata();
    },
    getMetadata,
  };

  return {
    journal,
    getInflight: () => inflight,
    committedTurns,
  };
}

describe("Schema v5 Closed Agent Event Algebra, TurnChannel & Virtualized Schedules", () => {
  it("reduces all (CellState, ThreadCommand) transitions exhaustively without client state-guessing races", () => {
    const submitRollover = ThreadCommand.Submit({
      commandId: "cmd-1",
      prompt: "Fresh topic",
      source: "user",
      busyPolicy: "coalesce_or_steer",
      rollover: true,
    });
    expect(decideCellCommand(CellState.Idle({ turnCount: 3 }), submitRollover)).toEqual(
      CellCommandDecision.StartTurn({ command: submitRollover, rollover: true }),
    );

    const running = CellState.Running({
      turnId: "t-1",
      stepIndex: 0,
      wchan: WaitChannel.ProviderTtft(),
      retired: emptyRetiredWork(),
    });
    expect(decideCellCommand(running, submitRollover)).toEqual(
      CellCommandDecision.EnqueueFollowUp({ command: submitRollover }),
    );

    const steerSubmit = ThreadCommand.Submit({
      commandId: "cmd-2",
      prompt: "Add constraint",
      source: "user",
      busyPolicy: "coalesce_or_steer",
    });
    expect(decideCellCommand(running, steerSubmit)).toEqual(
      CellCommandDecision.DeliverToActiveTurn({
        command: steerSubmit,
        busyPolicy: "coalesce_or_steer",
      }),
    );

    // Direct user/parent reply to AskingParent/AskingUser auto-converts to ResumeSuspendedTurn!
    const suspendedAsk = CellState.Suspended({
      turnId: "t-sub-1",
      pendingCallId: "call-ask-1",
      reason: SuspendReason.AskingParent({
        question: "Compare v1 or v2?",
        options: ["v1", "v2"],
      }),
    });
    const directAnswer = ThreadCommand.Submit({
      commandId: "cmd-ans",
      prompt: "Compare v2",
      source: "parent",
      busyPolicy: "coalesce_or_steer",
      refs: ["doc:3907#L1-L20"],
    });
    expect(decideCellCommand(suspendedAsk, directAnswer)).toEqual(
      CellCommandDecision.ResumeSuspendedTurn({
        commandId: "cmd-ans",
        turnId: "t-sub-1",
        callId: "call-ask-1",
        output: {
          ok: true,
          answer: "Compare v2",
          refs: ["doc:3907#L1-L20"],
        },
        source: "parent",
        synthesizedFromSubmit: true,
      }),
    );

    // Mismatched ResolveCall callId is ignored cleanly rather than corrupting state
    expect(
      decideCellCommand(
        suspendedAsk,
        ThreadCommand.ResolveCall({
          commandId: "cmd-stale",
          callId: "wrong-call-id",
          output: { ok: true },
          source: "parent",
        }),
      ),
    ).toEqual(
      CellCommandDecision.IgnoreStaleCommand({
        commandId: "cmd-stale",
        reason: "mismatched_call_id",
      }),
    );

    // Running + Rewind aborts active turn first before rewinding headTurnId
    expect(
      decideCellCommand(
        running,
        ThreadCommand.Rewind({
          commandId: "cmd-rew",
          toTurnId: "turn-0",
          resetContextStart: true,
        }),
      ),
    ).toEqual(
      CellCommandDecision.RewindHead({
        commandId: "cmd-rew",
        toTurnId: "turn-0",
        resetContextStart: true,
        abortRunningFirst: true,
      }),
    );

    // Archived rejects further commands cleanly
    const archived = CellState.Archived({ exitKind: "completed" });
    expect(decideCellCommand(archived, steerSubmit)).toEqual(
      CellCommandDecision.IgnoreStaleCommand({
        commandId: "cmd-2",
        reason: "already_archived",
      }),
    );
  });

  it("evaluates level-triggered ThreadGateSpec (`All`, `Quorum`, `FirstSuspended`) and validates Effect.Schema DTOs", () => {
    const states = new Map<string, CellState>([
      ["sub-a", CellState.Idle({ turnCount: 1 })],
      [
        "sub-b",
        CellState.Suspended({
          turnId: "tb",
          pendingCallId: "cb",
          reason: SuspendReason.AskingParent({ question: "Clarify?" }),
        }),
      ],
      [
        "sub-c",
        CellState.Running({
          turnId: "tc",
          stepIndex: 1,
          wchan: WaitChannel.ProviderStream({ cursor: 12 }),
          retired: emptyRetiredWork(),
        }),
      ],
    ]);

    expect(
      evaluateThreadGate(
        ThreadGateSpec.All({ threadIds: ["sub-a", "sub-b"] }),
        states,
      ),
    ).toBe(false);
    expect(
      evaluateThreadGate(
        ThreadGateSpec.Quorum({ threadIds: ["sub-a", "sub-b", "sub-c"], required: 1 }),
        states,
      ),
    ).toBe(true);
    expect(
      evaluateThreadGate(
        ThreadGateSpec.FirstSuspended({ threadIds: ["sub-b", "sub-c"] }),
        states,
      ),
    ).toBe(true);

    const decodedState = Schema.decodeUnknownSync(CellStateSchema)({
      _tag: "Running",
      turnId: "turn-1",
      stepIndex: 0,
      wchan: { _tag: "ToolIo", toolName: "read_web", count: 2 },
      retired: {
        completedSteps: 1,
        uniqueDocsRead: 2,
        artifactsWritten: 0,
        stateCommits: 0,
      },
    });
    expect(decodedState._tag).toBe("Running");

    const decodedCmd = Schema.decodeUnknownSync(ThreadCommandSchema)({
      _tag: "Submit",
      commandId: "cmd-9",
      prompt: "Check board",
      source: "user",
      busyPolicy: "coalesce_or_steer",
      rollover: true,
    });
    expect(decodedCmd).toMatchObject({ _tag: "Submit", rollover: true });

    const decodedSnap = Schema.decodeUnknownSync(ThreadSummarySnapshotSchema)({
      threadId: "root-astra",
      parentThreadId: null,
      binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
      state: { _tag: "Idle", turnCount: 0 },
      headTurnId: null,
      contextStartTurnId: null,
      seenBoardRev: 0,
      mountPolicy: {
        mountPersonalMemory: true,
        mountWorkingBoardWrite: true,
        mountSubagentControl: true,
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(decodedSnap.threadId).toBe("root-astra");

    const delta = Schema.decodeUnknownSync(TurnStreamDeltaPayloadSchema)({
      _tag: "AssistantText",
      stepIndex: 0,
      itemId: "msg-1",
      phase: "final_answer",
      text: "Hello",
    });
    const wsDelta = WorkspaceEvent.TurnStreamDelta({
      at: "2026-12-01T00:00:00.000Z",
      threadId: "root-astra",
      turnId: "t-1",
      delta,
    });
    expect(workspaceEventSeq(wsDelta)).toBeUndefined();
  });

  it("suspends cleanly on ToolOutcome.Deferred via YieldGateSignal + Scope teardown, then resumes via ResolveCall", async () => {
    const scopeEvents: string[] = [];
    const askPack = {
      name: "ask",
      definitions: [
        defineTool({
          name: "ask_parent",
          capability: "suspend_gate",
          mutability: "state_mutating",
          description: "Ask parent thread a clarifying question.",
          parameters: Schema.Struct({
            question: Schema.String,
          }),
        }),
      ],
      async execute(_name: string, args: JsonObject) {
        return ToolOutcome.Deferred({
          reason: SuspendReason.AskingParent({
            question: String(args.question),
          }),
          deadlineMs: 60_000,
        });
      },
    };
    const host = composeLocalToolHost([askPack], {
      threadId: "sub-1",
      allowedCapabilities: ["suspend_gate"],
    });
    const harness = createInMemoryJournalHarness("sub-1");

    const cfg: RunConfigurationSnapshot = {
      model: "gpt-6-astra",
      background: true,
      stream: true,
      store: false,
      tools: [],
    };
    const stepCallItem: NativeItem = {
      id: "fc-ask-1",
      type: "function_call",
      call_id: "call-ask-1",
      name: "ask_parent",
      arguments: JSON.stringify({ question: "Which edition?" }),
    };

    const adapter: ProviderAdapter = {
      provider: "openai",
      promptInput: (p) => [{ role: "user", content: p }],
      countVisibleChars: () => 0,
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
        background: true,
        baseInput: inflight.inputItems,
        configuration: inflight.configuration,
        reducedItems: inflight.reducedItems,
        stepItems: inflight.reducedItems,
        responseId: inflight.responseId ?? "resp-step-0",
        pendingCalls: [
          {
            callId: "call-ask-1",
            itemId: "fc-ask-1",
            name: "ask_parent",
            rawArguments: { question: "Which edition?" },
            nativeCallItem: stepCallItem,
          },
        ],
      }),
      parseToolCallArguments: (call) => ({
        ok: true,
        args: call.rawArguments as JsonObject,
      }),
      formatToolResultItem: (call, result) => ({
        type: "function_call_output",
        call_id: call.callId,
        output: JSON.stringify(result),
      }),
      isToolBudgetExceededItem: () => false,
      formatErrorDiagnostic: (e) => ({ message: String(e) }),
      isTransientContinuationCreateError: () => false,
      openStep: ({ interactionIndex, prefix }) =>
        interactionIndex === 0
          ? Stream.make(
              ProviderFrame.Created({
                responseId: "resp-step-0",
                status: "in_progress",
              }),
              ProviderFrame.FunctionCalls({
                responseId: "resp-step-0",
                stepItems: [stepCallItem],
                calls: [
                  {
                    callId: "call-ask-1",
                    itemId: "fc-ask-1",
                    name: "ask_parent",
                    rawArguments: { question: "Which edition?" },
                    nativeCallItem: stepCallItem,
                  },
                ],
              }),
            )
          : Stream.make(
              ProviderFrame.Created({
                responseId: "resp-step-1",
                status: "in_progress",
              }),
              ProviderFrame.StepCompleted({
                responseId: "resp-step-1",
                status: "completed",
                items: [
                  {
                    type: "message",
                    role: "assistant",
                    phase: "final_answer",
                    content: `Verified using ${JSON.stringify(prefix)}`,
                  },
                ],
              }),
            ),
      resumeStep: () => Stream.empty,
      cancelStep: () => Effect.succeed({ status: "cancelled" as const }),
    };

    // Burst 1: Runs step 0, flushes pendingDeferredCall to inflight.json, closes Scope in reverse order, returns Suspended!
    const suspendedBurst = await Effect.runPromise(
      Effect.provide(
        runScopedCellBurst(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                scopeEvents.push("outer-resource-closed");
              }),
            );
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                scopeEvents.push("inner-resource-closed");
              }),
            );
            return yield* runTurnChannel({
              threadId: "sub-1",
              adapter,
              journal: harness.journal,
              mode: TurnChannelMode.Start({
                turnId: "turn-ask",
                turns: [],
                inputItems: [{ role: "user", content: "Compare editions" }],
                toolHost: host,
              }),
            });
          }),
        ),
        TestClock.layer(),
      ),
    );

    expect(scopeEvents).toEqual([
      "inner-resource-closed",
      "outer-resource-closed",
    ]);
    expect(suspendedBurst).toMatchObject({
      _tag: "Suspended",
      callId: "call-ask-1",
      reason: { _tag: "AskingParent", question: "Which edition?" },
      deadlineAt: "1970-01-01T00:01:00.000Z",
    });
    expect(harness.getInflight()?.pendingDeferredCall).toMatchObject({
      callId: "call-ask-1",
      deadlineAt: "1970-01-01T00:01:00.000Z",
    });
    expect(harness.committedTurns).toHaveLength(0);

    // Burst 2: ResolveCall resumes from inflight snapshot and seals turn.committed!
    const metadata = await harness.journal.getMetadata("sub-1");
    const resumedBurst = await Effect.runPromise(
      runScopedCellBurst(
        runTurnChannel({
          threadId: "sub-1",
          adapter,
          journal: harness.journal,
          mode: TurnChannelMode.Resume({
            session: {
              metadata,
              records: [],
              inflight: harness.getInflight()!,
            },
            toolHost: host,
            resolvedCall: {
              callId: "call-ask-1",
              output: { ok: true, answer: "1998 Extended Edition" },
            },
          }),
        }),
      ),
    );

    expect(resumedBurst).toMatchObject({
      _tag: "Completed",
      value: { turnId: "turn-ask", status: "completed" },
    });
    expect(harness.getInflight()).toBeUndefined();
    expect(harness.committedTurns).toHaveLength(1);
    expect(JSON.stringify(harness.committedTurns[0]!.items)).toContain(
      "1998 Extended Edition",
    );
  });

  it("trips identicalCallStreak >= 3 loop circuit breaker and supports Gear 1 Coalesce", async () => {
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
      ],
      async execute(_name: string, args: JsonObject): Promise<JsonObject> {
        return { ok: true, ref: "doc:deadbeef", url: String(args.url ?? "") };
      },
    };
    const host = composeLocalToolHost([echoPack], {
      threadId: "sub-loop",
      allowedCapabilities: ["public_web"],
    });
    const harness = createInMemoryJournalHarness("sub-loop");
    const cfg: RunConfigurationSnapshot = {
      model: "gpt-6-astra",
      background: true,
      stream: true,
      store: false,
      tools: [],
    };

    // Model stubbornly calls read_web with identical args 4 times across steps -> terminated as incomplete!
    const adapter: ProviderAdapter = {
      provider: "openai",
      promptInput: (p) => [{ role: "user", content: p }],
      countVisibleChars: () => 0,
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
        background: true,
        baseInput: inflight.inputItems,
        configuration: inflight.configuration,
        pendingCalls: [],
        reducedItems: [],
        stepItems: [],
      }),
      parseToolCallArguments: (c) => ({ ok: true, args: c.rawArguments as JsonObject }),
      formatToolResultItem: (c, res) => ({
        type: "function_call_output",
        call_id: c.callId,
        output: res,
      }),
      isToolBudgetExceededItem: () => false,
      formatErrorDiagnostic: (e) => ({ message: String(e) }),
      isTransientContinuationCreateError: () => false,
      openStep: ({ interactionIndex }) =>
        Stream.make(
          ProviderFrame.Created({
            responseId: `resp-${interactionIndex}`,
            status: "in_progress",
          }),
          ProviderFrame.FunctionCalls({
            responseId: `resp-${interactionIndex}`,
            stepItems: [{ id: `fc-${interactionIndex}`, type: "function_call" }],
            calls: [
              {
                callId: `call-${interactionIndex}`,
                itemId: `fc-${interactionIndex}`,
                name: "read_web",
                rawArguments: { url: "https://example.com/same" },
                nativeCallItem: { id: `fc-${interactionIndex}` },
              },
            ],
          }),
        ),
      resumeStep: () => Stream.empty,
      cancelStep: () => Effect.succeed({ status: "cancelled" as const }),
    };

    const loopOutcome = await Effect.runPromise(
      runScopedCellBurst(
        runTurnChannel({
          threadId: "sub-loop",
          adapter,
          journal: harness.journal,
          mode: TurnChannelMode.Start({
            turnId: "turn-loop",
            turns: [],
            inputItems: [{ role: "user", content: "Loop" }],
            toolHost: host,
          }),
        }),
      ),
    );

    expect(loopOutcome).toMatchObject({
      _tag: "Completed",
      value: {
        turnId: "turn-loop",
        status: "incomplete",
        retired: { uniqueDocsRead: 1 },
      },
    });
    expect(harness.committedTurns.at(-1)?.response).toEqual({
      localTermination: "identical_tool_call_loop",
    });

    // Also verify Gear 1 Coalesce before any visible text is emitted:
    const coalesceHarness = createInMemoryJournalHarness("root-coalesce");
    const ctrl = makeTurnChannelController();
    let step0Started!: () => void;
    const step0Ready = new Promise<void>((r) => {
      step0Started = r;
    });
    let attemptNum = 0;

    const coalesceAdapter: ProviderAdapter = {
      ...adapter,
      openStep: ({ baseInput }) => {
        attemptNum += 1;
        if (attemptNum === 1) {
          return Stream.fromEffect(
            Effect.gen(function* () {
              step0Started();
              yield* Effect.never;
              return ProviderFrame.Created({
                responseId: "never",
                status: "in_progress",
              });
            }),
          );
        }
        return Stream.make(
          ProviderFrame.Created({ responseId: "resp-merged", status: "in_progress" }),
          ProviderFrame.StepCompleted({
            responseId: "resp-merged",
            status: "completed",
            items: [
              {
                type: "message",
                role: "assistant",
                content: `Answered: ${String(baseInput[0]?.content)}`,
              },
            ],
          }),
        );
      },
    };

    const coalesceRun = Effect.runPromise(
      runScopedCellBurst(
        runTurnChannel({
          threadId: "root-coalesce",
          adapter: coalesceAdapter,
          journal: coalesceHarness.journal,
          controller: ctrl,
          mode: TurnChannelMode.Start({
            turnId: "t-initial",
            nextTurnId: () => "t-merged",
            turns: [],
            inputItems: [{ role: "user", content: "First draft" }],
          }),
        }),
      ),
    );

    await step0Ready;
    const coalesceRes = await Effect.runPromise(
      ctrl.interrupt(
        InterruptRequest.Coalesce({
          mergedInput: [{ role: "user", content: "First draft + follow-up" }],
        }),
      ),
    );
    expect(coalesceRes).toEqual(
      InterruptOutcome.Coalesced({
        turnId: "t-merged",
        mergedInput: [{ role: "user", content: "First draft + follow-up" }],
      }),
    );
    const finalBurst = await coalesceRun;
    expect(finalBurst).toMatchObject({
      _tag: "Completed",
      value: { turnId: "t-merged", status: "completed" },
    });
  });

  it("drives exponential retry backoff and scoped heartbeats deterministically via TestClock in 0ms real time", async () => {
    let attempts = 0;
    const retrySchedule = makeTransientRetrySchedule<Error>({
      baseDelayMs: 500,
      factor: 2,
      maxDelayMs: 2_000,
      maxRetries: 3,
      shouldRetry: (err) => err.message === "transient",
    });

    const cleanRetryProgram = Effect.gen(function* () {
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
    });

    const result = await Effect.runPromise(
      Effect.provide(cleanRetryProgram, TestClock.layer()),
    );
    expect(result).toBe("recovered");
    expect(attempts).toBe(4);

    // Scoped heartbeat fires on virtual TestClock ticks and stops immediately when Scope closes!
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
