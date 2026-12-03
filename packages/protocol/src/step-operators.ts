import {
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Match,
  Option,
  Scope,
  Stream,
} from "effect";
import {
  ToolOutcome,
  TurnStreamDeltaPayload,
  WaitChannel,
  type ToolOutcome as ToolOutcomeType,
} from "./agent-events.js";
import { isCodedDomainError } from "./domain-errors.js";
import type { EntityRef } from "./entities.js";
import type {
  LazyProviderStepSnapshot,
  ProviderAdapter,
  ProviderFrame,
  ProviderFunctionCall,
} from "./provider-adapter.js";
import {
  acquireStepAbortSignal,
  awaitAbortSignal,
  makeTransientRetrySchedule,
  tryPromiseEffect,
} from "./schedules.js";
import { canonicalJsonStringify } from "./schema.js";
import { normalizeSteerNativeItems } from "./steer-codec.js";
import {
  ModelStepError,
  ModelStepResult,
  ToolStepOutcome,
  validateSuspendReasonForIdentity,
  type ThreadIdentity,
} from "./thread-algebra.js";
import {
  createBudgetExceededToolResult,
  createPreemptedToolResult,
  DEFAULT_IDENTICAL_CALL_STREAK_LIMIT,
  evaluateIdenticalCallLoop,
  partitionToolCallsByMutability,
  TOOL_CALLS_PER_ROUND,
  ToolPreemptedError,
  type IdenticalCallLoopState,
  type ParsedToolCallArguments,
} from "./tool-batch-driver.js";
import type {
  LocalToolHost,
  ToolCapabilityScope,
  ToolMutability,
  ToolSubActivityEvent,
} from "./tool-host.js";
import type {
  InflightToolResult,
  JsonObject,
  NativeItem,
  RunConfigurationSnapshot,
  TerminalStatus,
} from "./types.js";
import type { TokenUsage } from "./usage.js";
import { isJsonObject, omitUndefined } from "./utils.js";

/**
 * Identifies unmasked JavaScript programming defects (`ReferenceError`, `SyntaxError`,
 * `RangeError`, `EvalError`, or bare `TypeError` without a network `.cause`) so they stay
 * on `Cause.Die` instead of being laundered into fake LLM/tool operational errors.
 */
export function isProgrammingDefect(error: unknown): boolean {
  if (
    error instanceof ReferenceError ||
    error instanceof SyntaxError ||
    error instanceof RangeError ||
    error instanceof EvalError
  ) {
    return true;
  }
  if (error instanceof TypeError) {
    return (
      (error as { readonly cause?: unknown }).cause === undefined &&
      !isCodedDomainError(error)
    );
  }
  return false;
}

// ---------------------------------------------------------------------------
// §1 Stateless 4-Channel Single-Step Model Operator (`runModelStep`)
// ---------------------------------------------------------------------------

export interface ModelStepCursorSnapshot {
  readonly lastSequenceNumber: number | null;
  readonly providerEventId: string | null;
  readonly providerState: JsonObject | null;
  readonly reducedItems: readonly NativeItem[];
  readonly responseId: string;
}

export interface ModelStepInterruptedSettlement {
  readonly diagnostic: JsonObject | null;
  readonly items: readonly NativeItem[];
  readonly response: JsonObject | null;
  readonly responseId: string;
  readonly status: TerminalStatus;
  readonly stepEpoch: number;
  readonly turnId: string;
  readonly usage: TokenUsage | null;
}

export interface RunModelStepOptions {
  readonly adapter: ProviderAdapter;
  readonly background: boolean;
  readonly baseInput: readonly NativeItem[];
  readonly cancelTimeoutMs?: number;
  readonly configuration: RunConfigurationSnapshot;
  readonly interactionIndex: number;
  readonly mode: "open" | "resume";
  readonly onDelta?: (delta: TurnStreamDeltaPayload) => Effect.Effect<void, never>;
  readonly onFirstVisibleText?: () => Effect.Effect<void, never>;
  readonly onInterruptedSettlement?: (
    settlement: ModelStepInterruptedSettlement,
  ) => Effect.Effect<void, never>;
  readonly onResponseIdAcquired?: (
    snapshot: ModelStepCursorSnapshot,
  ) => Effect.Effect<void, never>;
  readonly onWaitChannel?: (wchan: WaitChannel) => Effect.Effect<void, never>;
  readonly prefix: readonly NativeItem[];
  readonly resumeCursors: {
    readonly providerEventId: string | null;
    readonly providerState: JsonObject | null;
    readonly responseId: string;
    readonly sequenceNumber: number | null;
  } | null;
  readonly stepEpoch: number;
  readonly supportsForegroundFallback: boolean;
  readonly threadId: string;
  readonly turnId: string;
}

/**
 * Stateless single-`ModelStep` operator (`docs/daemon-architecture-design.md` §2.2) preserving
 * strict 4-channel `Effect<ModelStepResult, ModelStepError, Scope.Scope>` semantics:
 * - `Success(ModelStepResult)`: valid protocol advancement (`FunctionCalls | Completed | Disconnected`);
 * - `Fail(ModelStepError)`: typed provider/transport operational failure;
 * - `Interrupt`: algebraic cancellation (both `Fiber.interrupt` and `Scope.close(stepScope)` run
 *   remote `adapter.cancelStep(responseId)` deterministically via `Scope.addFinalizerExit`);
 * - `Die`: programming defects (`null.foo`, `ReferenceError`) remain unmasked `Cause.Die`.
 */
export function runModelStep(
  options: RunModelStepOptions,
): Effect.Effect<ModelStepResult, ModelStepError, Scope.Scope> {
  return Effect.gen(function* () {
    let effectiveBackground = options.background;
    let effectiveConfig = options.configuration;
    let fellBackToForeground = false;
    let responseId: string | null =
      options.mode === "resume" ? (options.resumeCursors?.responseId ?? null) : null;
    let sequenceNumber: number | null =
      options.mode === "resume" ? (options.resumeCursors?.sequenceNumber ?? null) : null;
    let providerEventId: string | null =
      options.mode === "resume" ? (options.resumeCursors?.providerEventId ?? null) : null;
    let providerState: JsonObject | null =
      options.mode === "resume" ? (options.resumeCursors?.providerState ?? null) : null;
    let reducedItems: NativeItem[] = [];
    let lazySnapshot: (() => LazyProviderStepSnapshot) | undefined;
    let latestUsage: TokenUsage | null = null;
    let stage: "request" | "stream" = options.mode === "resume" ? "stream" : "request";
    let firstVisibleNotified = options.interactionIndex > 0;
    let reachedServerTerminal = false;
    let failedWithStepError = false;
    let cancelSettled = false;
    let terminalResult: ModelStepResult | null = null;
    let abortSignalRef: AbortSignal | undefined;

    const materializeLazy = (): void => {
      if (!lazySnapshot) return;
      const snap = lazySnapshot();
      reducedItems = [...snap.reducedItems];
      if (snap.providerState !== undefined) providerState = snap.providerState;
      lazySnapshot = undefined;
    };

    const stepRequestBase = () => ({
      threadId: options.threadId,
      turnId: options.turnId,
      background: effectiveBackground,
      interactionIndex: options.interactionIndex,
      configuration: effectiveConfig,
      baseInput: options.baseInput,
      prefix: options.prefix,
    });

    // Registered BEFORE `acquireStepAbortSignal` so LIFO scope close runs:
    // 1) `managedAbort.abort()` (halts local socket reads immediately) ->
    // 2) `finalizeOnScopeExit` (cancels remote background job once if non-terminal).
    const scope = yield* Effect.scope;
    yield* Scope.addFinalizerExit(scope, (exit) =>
      Effect.gen(function* () {
        const hasDefect = Exit.isFailure(exit) && exit.cause.reasons.some(Cause.isDieReason);
        const wasInterrupted =
          !hasDefect &&
          (abortSignalRef?.aborted === true ||
            (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)));
        if (
          !wasInterrupted ||
          cancelSettled ||
          reachedServerTerminal ||
          failedWithStepError
        ) {
          return;
        }
        cancelSettled = true;
        if (!effectiveBackground || responseId === null) return;
        materializeLazy();
        const cancelExit = yield* options.adapter
          .cancelStep(
            omitUndefined({
              ...stepRequestBase(),
              responseId,
              sequenceNumber: sequenceNumber ?? undefined,
              providerEventId: providerEventId ?? undefined,
              providerState: providerState ?? undefined,
            }),
          )
          .pipe(
            Effect.timeoutOption(
              Duration.millis(Math.max(100, options.cancelTimeoutMs ?? 10_000)),
            ),
            Effect.exit,
          );
        const res =
          Exit.isSuccess(cancelExit) && Option.isSome(cancelExit.value)
            ? cancelExit.value.value
            : undefined;
        if (options.onInterruptedSettlement) {
          yield* options
            .onInterruptedSettlement({
              turnId: options.turnId,
              stepEpoch: options.stepEpoch,
              responseId,
              status: res?.status ?? "cancelled",
              items: res?.items ? [...res.items] : reducedItems,
              response: res?.response ?? { localStop: true },
              diagnostic: res?.diagnostic ?? null,
              usage: res?.usage ?? latestUsage,
            })
            .pipe(Effect.ignore);
        }
      }),
    );

    const managedAbort = yield* acquireStepAbortSignal(
      () => reachedServerTerminal || failedWithStepError,
    );
    abortSignalRef = managedAbort.signal;

    const resultCommon = (usage?: TokenUsage) =>
      omitUndefined({
        turnId: options.turnId,
        stepEpoch: options.stepEpoch,
        usage: usage ?? latestUsage,
        fellBackToForeground: fellBackToForeground ? true : undefined,
      });

    const makeStepError = (
      diagnostic: JsonObject,
      usage?: TokenUsage,
    ): ModelStepError => {
      failedWithStepError = true;
      materializeLazy();
      return new ModelStepError({
        ...resultCommon(usage),
        responseId,
        reducedItems: [...reducedItems],
        diagnostic,
      });
    };

    const absorbCursors = (frame: {
      readonly lazySnapshot?: () => LazyProviderStepSnapshot;
      readonly providerEventId?: string;
      readonly providerState?: JsonObject;
      readonly reducedItems?: readonly NativeItem[];
      readonly responseId?: string;
      readonly sequenceNumber?: number;
      readonly usage?: TokenUsage;
    }): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        stage = "stream";
        const acquiredFirstId = responseId === null && frame.responseId !== undefined;
        if (frame.responseId !== undefined) responseId = frame.responseId;
        if (frame.sequenceNumber !== undefined) {
          sequenceNumber =
            sequenceNumber === null
              ? frame.sequenceNumber
              : Math.max(sequenceNumber, frame.sequenceNumber);
        }
        if (frame.providerEventId !== undefined) providerEventId = frame.providerEventId;
        if (frame.providerState !== undefined) providerState = frame.providerState;
        if (frame.usage !== undefined) latestUsage = frame.usage;
        if (frame.reducedItems !== undefined) {
          reducedItems = [...frame.reducedItems];
          lazySnapshot = undefined;
        } else if (frame.lazySnapshot) {
          lazySnapshot = frame.lazySnapshot;
        }
        if (acquiredFirstId && responseId !== null && options.onResponseIdAcquired) {
          materializeLazy();
          yield* options.onResponseIdAcquired({
            responseId,
            lastSequenceNumber: sequenceNumber,
            providerEventId,
            providerState,
            reducedItems: [...reducedItems],
          });
        }
      });

    const markTerminal = (
      items: readonly NativeItem[],
      f: { readonly responseId?: string; readonly usage?: TokenUsage },
    ): void => {
      reachedServerTerminal = true;
      if (f.responseId !== undefined) responseId = f.responseId;
      if (f.usage !== undefined) latestUsage = f.usage;
      reducedItems = [...items];
      lazySnapshot = undefined;
    };

    const handleFrame = (
      frame: ProviderFrame,
    ): Effect.Effect<void, ModelStepError> =>
      Match.value(frame).pipe(
        Match.tagsExhaustive({
          Created: (f) =>
            absorbCursors(f).pipe(
              Effect.andThen(
                options.onWaitChannel
                  ? options.onWaitChannel(
                      WaitChannel.ProviderStream(
                        omitUndefined({ cursor: f.providerEventId ?? f.sequenceNumber }),
                      ),
                    )
                  : Effect.void,
              ),
            ),
          ReasoningDelta: (f) =>
            absorbCursors(f).pipe(
              Effect.andThen(
                f.delta && options.onDelta
                  ? options.onDelta(
                      TurnStreamDeltaPayload.Reasoning({
                        stepIndex: options.interactionIndex,
                        itemId: f.itemId,
                        text: f.delta,
                      }),
                    )
                  : Effect.void,
              ),
            ),
          TextDelta: (f) =>
            Effect.gen(function* () {
              yield* absorbCursors(f);
              if (f.delta.length === 0) return;
              if (!firstVisibleNotified) {
                firstVisibleNotified = true;
                if (options.onFirstVisibleText) yield* options.onFirstVisibleText();
              }
              if (options.onDelta) {
                yield* options.onDelta(
                  TurnStreamDeltaPayload.AssistantText({
                    stepIndex: options.interactionIndex,
                    itemId: f.itemId,
                    phase: f.phase === "commentary" ? "commentary" : "final_answer",
                    text: f.delta,
                  }),
                );
              }
            }),
          HostedToolActivity: (f) =>
            absorbCursors(f).pipe(
              Effect.andThen(
                options.onDelta
                  ? options.onDelta(
                      TurnStreamDeltaPayload.ToolActivity({
                        callId: f.callId ?? f.itemId,
                        toolName: f.toolName ?? f.toolType,
                        phase:
                          f.status === "completed" || f.status === "failed"
                            ? "completed"
                            : "started",
                      }),
                    )
                  : Effect.void,
              ),
            ),
          FunctionCalls: (f) =>
            Effect.sync(() => {
              markTerminal(f.stepItems, f);
              terminalResult = ModelStepResult.FunctionCalls({
                ...resultCommon(f.usage),
                responseId: f.responseId,
                calls: [...f.calls],
                stepItems: [...f.stepItems],
                response: f.response ?? null,
              });
            }),
          StepCompleted: (f) =>
            Effect.sync(() => {
              markTerminal(f.items, f);
              terminalResult = ModelStepResult.Completed({
                ...resultCommon(f.usage),
                status: f.status,
                items: [...f.items],
                responseId,
                response: f.response ?? null,
                diagnostic: f.diagnostic ?? null,
              });
            }),
          Disconnected: (f) =>
            absorbCursors(f).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  markTerminal(f.reducedItems, f);
                  terminalResult = ModelStepResult.Disconnected({
                    ...resultCommon(f.usage),
                    canResume: effectiveBackground && responseId !== null,
                    responseId,
                    lastSequenceNumber: sequenceNumber,
                    providerEventId,
                    providerState,
                    reducedItems: [...f.reducedItems],
                    diagnostic: f.diagnostic ?? null,
                  });
                }),
              ),
            ),
          Failed: (f) => {
            markTerminal(f.reducedItems, f);
            return Effect.fail(makeStepError(f.diagnostic, f.usage));
          },
        }),
      );

    const openStream = (): Stream.Stream<ProviderFrame, unknown> => {
      if (options.mode === "resume") {
        if (!options.resumeCursors) {
          return Stream.fail(
            new Error(
              `Cannot resume model step '${options.turnId}' without resume cursors`,
            ),
          );
        }
        return options.adapter.resumeStep(
          omitUndefined({
            ...stepRequestBase(),
            responseId: options.resumeCursors.responseId,
            sequenceNumber: options.resumeCursors.sequenceNumber ?? undefined,
            providerEventId: options.resumeCursors.providerEventId ?? undefined,
            providerState: options.resumeCursors.providerState ?? undefined,
            signal: managedAbort.signal,
          }),
        );
      }
      return options.adapter.openStep({
        ...stepRequestBase(),
        signal: managedAbort.signal,
      });
    };

    const retrySchedule = makeTransientRetrySchedule({
      maxRetries: 2,
      baseDelayMs: 1_000,
      maxDelayMs: 4_000,
      shouldRetry: (err) =>
        options.mode === "open" &&
        options.interactionIndex > 0 &&
        responseId === null &&
        !managedAbort.signal.aborted &&
        !isProgrammingDefect(err) &&
        options.adapter.isTransientContinuationCreateError(err),
    });

    const isTerminalProviderFrame = (frame: ProviderFrame): boolean =>
      Match.value(frame).pipe(
        Match.tagsExhaustive({
          Created: () => false,
          ReasoningDelta: () => false,
          TextDelta: () => false,
          HostedToolActivity: () => false,
          FunctionCalls: () => true,
          StepCompleted: () => true,
          Disconnected: () => true,
          Failed: () => true,
        }),
      );

    const consumeOnce: Effect.Effect<void, unknown> = Effect.suspend(() =>
      Effect.raceFirst(
        Stream.runForEach(
          openStream().pipe(Stream.takeUntil(isTerminalProviderFrame)),
          handleFrame,
        ),
        awaitAbortSignal(managedAbort.signal),
      ).pipe(
        Effect.catchIf(
          () => managedAbort.signal.aborted,
          () => Effect.interrupt,
        ),
        Effect.catchIf(isProgrammingDefect, (defect) => Effect.die(defect)),
      ),
    );

    yield* consumeOnce.pipe(
      Effect.retry(retrySchedule),
      Effect.catchIf(
        (rawErr) =>
          options.mode === "open" &&
          options.interactionIndex === 0 &&
          responseId === null &&
          effectiveBackground &&
          options.supportsForegroundFallback &&
          options.adapter.isUnsupportedBackgroundError?.(rawErr) === true,
        () => {
          effectiveBackground = false;
          effectiveConfig = { ...effectiveConfig, background: false };
          fellBackToForeground = true;
          reachedServerTerminal = false;
          failedWithStepError = false;
          terminalResult = null;
          return consumeOnce;
        },
      ),
      Effect.mapError((rawErr): ModelStepError => {
        if (rawErr instanceof ModelStepError) return rawErr;
        const wrapped = options.adapter.wrapTurnError
          ? options.adapter.wrapTurnError(rawErr, {
              hasResponseId: responseId !== null,
              stage,
            })
          : rawErr;
        return makeStepError(options.adapter.formatErrorDiagnostic(wrapped));
      }),
    );

    if (managedAbort.signal.aborted) {
      return yield* Effect.interrupt;
    }
    if (terminalResult !== null) {
      return terminalResult;
    }
    return yield* Effect.fail(
      makeStepError({
        code: "stream_ended_without_terminal",
        message: `Provider stream ended without a terminal event for turn '${options.turnId}'`,
      }),
    );
  });
}

// ---------------------------------------------------------------------------
// §2 Stateless Single-Step Tool Batch Operator (`runToolBatchStep`)
// ---------------------------------------------------------------------------

export interface RunToolBatchStepOptions {
  readonly adapter: ProviderAdapter;
  readonly allowedCapabilities: ReadonlySet<ToolCapabilityScope> | null;
  readonly authorizedRefs: ReadonlySet<EntityRef> | null;
  readonly calls: readonly ProviderFunctionCall[];
  readonly existingToolResults: readonly InflightToolResult[];
  readonly identicalCallStreakLimit?: number;
  readonly identity: ThreadIdentity;
  readonly interactionIndex: number;
  readonly loopState: IdenticalCallLoopState;
  readonly maxToolRounds: number;
  readonly onDelta?: (delta: TurnStreamDeltaPayload) => Effect.Effect<void, never>;
  readonly onToolSubActivity?: (
    parentCallId: string,
    event: ToolSubActivityEvent,
  ) => void;
  readonly onWaitChannel?: (wchan: WaitChannel) => Effect.Effect<void, never>;
  readonly priorPrefixHasBudgetExceeded: boolean;
  readonly priorToolResultCount: number;
  readonly seenDocRefs: readonly string[];
  readonly stepEpoch: number;
  readonly threadId: string;
  readonly toolHost: LocalToolHost | null;
  readonly turnId: string;
}

function collectStructuredMetrics(
  result: JsonObject,
  minted: readonly EntityRef[] | undefined,
  seenDocs: Set<string>,
  newlySeenDocs: string[],
): number {
  const noteDoc = (raw: string): void => {
    const base = raw.split("#")[0]!;
    if (base.startsWith("doc:") && !seenDocs.has(base)) {
      seenDocs.add(base);
      newlySeenDocs.push(base);
    }
  };
  let artifactsAdded = 0;
  for (const ref of minted ?? []) {
    if (ref.startsWith("doc:")) noteDoc(ref);
    if (ref.startsWith("artifact:")) artifactsAdded += 1;
  }
  if (typeof result.ref === "string") noteDoc(result.ref);
  if (isJsonObject(result.document) && typeof result.document.ref === "string") {
    noteDoc(result.document.ref);
  }
  if (Array.isArray(result.artifacts)) {
    for (const entry of result.artifacts) {
      if (typeof entry === "string" && entry.startsWith("artifact:")) {
        artifactsAdded += 1;
      }
    }
  }
  return artifactsAdded;
}

/**
 * Stateless single-`ToolStep` batch operator (`docs/daemon-architecture-design.md` §2.2).
 * Accepts strictly read-only snapshots, escalates `AbortSignal` to `Effect.interrupt` and
 * unmasked JS bugs to `Cause.Die`, and returns `mintedRefs`, `retiredDelta`, `nextLoopState`,
 * and identity-validated `ToolOutcome.Deferred` purely by value.
 */
export function runToolBatchStep(
  options: RunToolBatchStepOptions,
): Effect.Effect<ToolStepOutcome, never, Scope.Scope> {
  return Effect.gen(function* () {
    let finishedCleanly = false;
    const managedAbort = yield* acquireStepAbortSignal(() => finishedCleanly);
    const completedResults: InflightToolResult[] = [...options.existingToolResults];
    const completedIds = new Set(completedResults.map((r) => r.callId));
    const mintedSet = new Set<EntityRef>();
    const mintedRefs: EntityRef[] = [];
    const seenDocs = new Set<string>(options.seenDocRefs);
    const newlySeenDocRefs: string[] = [];
    let artifactsWritten = 0;
    let stateCommits = 0;
    let loopState = options.loopState;
    const loopSteerItems: NativeItem[] = [];
    const streakLimit =
      options.identicalCallStreakLimit ?? DEFAULT_IDENTICAL_CALL_STREAK_LIMIT;

    const makeCompleted = (
      terminateIncomplete: "tool_round_limit" | "identical_tool_call_loop" | null,
    ) => {
      finishedCleanly = true;
      return ToolStepOutcome.Completed({
        turnId: options.turnId,
        stepEpoch: options.stepEpoch,
        toolResults: completedResults,
        mintedRefs,
        newlySeenDocRefs,
        retiredDelta: { artifactsWritten, stateCommits },
        nextLoopState: loopState,
        loopSteerItems,
        terminateIncomplete,
      });
    };

    const host = options.toolHost;
    if (!host) {
      for (const call of options.calls) {
        if (completedIds.has(call.callId)) continue;
        completedResults.push({
          callId: call.callId,
          item: options.adapter.formatToolResultItem(call, {
            ok: false,
            error: {
              code: "tool_host_unavailable",
              message: `${options.adapter.provider} response requested unsupported client function execution`,
            },
          }),
        });
      }
      return makeCompleted(null);
    }

    if (options.priorPrefixHasBudgetExceeded) {
      return makeCompleted("tool_round_limit");
    }

    const budgetExceeded =
      options.interactionIndex >= options.maxToolRounds ||
      options.priorToolResultCount + options.calls.length >
        options.maxToolRounds * TOOL_CALLS_PER_ROUND;

    const parsedByCall = new Map<ProviderFunctionCall, ParsedToolCallArguments>(
      options.calls.map((c) => [c, options.adapter.parseToolCallArguments(c)]),
    );
    const batches = partitionToolCallsByMutability(
      options.calls,
      (c) => c.name,
      (name, args) =>
        args !== undefined && host.resolveCallMutability
          ? host.resolveCallMutability(name, args)
          : host.definitionFor(name),
      (c) => {
        const parsed = parsedByCall.get(c);
        return parsed?.ok ? parsed.args : undefined;
      },
    );

    let terminateFromLoopBreaker = false;

    for (const batch of batches) {
      if (managedAbort.signal.aborted) return yield* Effect.interrupt;
      const pendingInBatch = batch.calls.filter((c) => !completedIds.has(c.callId));
      if (pendingInBatch.length === 0) continue;

      if (options.onWaitChannel) {
        yield* options.onWaitChannel(
          WaitChannel.ToolIo({
            toolName: pendingInBatch[0]!.name,
            count: pendingInBatch.length,
          }),
        );
      }

      const planned = pendingInBatch.map((call) => {
        const parsed =
          parsedByCall.get(call) ?? options.adapter.parseToolCallArguments(call);
        if (!parsed.ok) {
          return {
            call,
            mutability: "state_mutating" as ToolMutability,
            parsedArgs: undefined,
            immediate: ToolOutcome.Immediate({ output: parsed.result }),
          };
        }
        if (budgetExceeded) {
          return {
            call,
            mutability: "state_mutating" as ToolMutability,
            parsedArgs: parsed.args,
            immediate: ToolOutcome.Immediate({
              output: createBudgetExceededToolResult(),
            }),
          };
        }
        const mutability: ToolMutability =
          host.resolveCallMutability?.(call.name, parsed.args) ??
          host.definitionFor(call.name)?.mutability ??
          "state_mutating";
        const loopEval = evaluateIdenticalCallLoop(
          loopState,
          {
            callId: call.callId,
            toolName: call.name,
            canonicalArgs: canonicalJsonStringify(parsed.args),
          },
          streakLimit,
        );
        loopState = loopEval.nextState;
        if (loopEval.decision.blocked) {
          if (loopEval.decision.steerWarning) {
            loopSteerItems.push(
              ...normalizeSteerNativeItems(
                options.adapter.promptInput(loopEval.decision.steerWarning),
                options.adapter.provider,
              ),
            );
          }
          if (loopEval.decision.terminateTurn) terminateFromLoopBreaker = true;
          return {
            call,
            mutability,
            parsedArgs: parsed.args,
            immediate: ToolOutcome.Immediate({
              output: {
                ok: false,
                error: {
                  code: loopEval.decision.code ?? "identical_tool_call_loop",
                  message:
                    loopEval.decision.message ??
                    `Repeated identical tool call to '${call.name}' blocked`,
                },
              },
            }),
          };
        }
        return {
          call,
          mutability,
          parsedArgs: parsed.args,
          immediate: null as ToolOutcomeType | null,
        };
      });

      const effectiveAllowedRefs: ReadonlySet<EntityRef> | null =
        options.authorizedRefs === null
          ? null
          : mintedRefs.length > 0
            ? new Set<EntityRef>([...options.authorizedRefs, ...mintedRefs])
            : options.authorizedRefs;

      const evaluated = yield* Effect.forEach(
        planned,
        (entry) =>
          Effect.gen(function* () {
            if (entry.immediate !== null) {
              return {
                call: entry.call,
                mutability: entry.mutability,
                outcome: entry.immediate,
              };
            }
            if (options.onDelta) {
              yield* options.onDelta(
                TurnStreamDeltaPayload.ToolActivity({
                  callId: entry.call.callId,
                  toolName: entry.call.name,
                  phase: "started",
                }),
              );
            }
            const invocationId = `${options.threadId}:${options.turnId}:${options.interactionIndex}:${entry.call.callId}`;
            const outcome = yield* Effect.raceFirst(
              tryPromiseEffect(() =>
                host.execute(
                  entry.call.name,
                  entry.parsedArgs!,
                  invocationId,
                  managedAbort.signal,
                  omitUndefined({
                    threadId: options.threadId,
                    turnId: options.turnId,
                    interactionIndex: options.interactionIndex,
                    parentCallId: entry.call.callId,
                    allowedCapabilities: options.allowedCapabilities ?? undefined,
                    allowedRefs: effectiveAllowedRefs,
                    emitProgress: options.onToolSubActivity
                      ? (ev: ToolSubActivityEvent) =>
                          options.onToolSubActivity!(entry.call.callId, ev)
                      : undefined,
                  }),
                ),
              ),
              awaitAbortSignal(managedAbort.signal),
            ).pipe(
              Effect.catchIf(
                () => managedAbort.signal.aborted,
                () => Effect.interrupt,
              ),
              Effect.catchIf(
                (err): err is ToolPreemptedError =>
                  err instanceof ToolPreemptedError,
                (err) =>
                  Effect.succeed(
                    ToolOutcome.Immediate({
                      output: createPreemptedToolResult(err.partialResult),
                    }),
                  ),
              ),
              Effect.catchIf(isProgrammingDefect, (defect) =>
                Effect.die(defect),
              ),
              Effect.catchIf(
                (err): err is unknown => !isProgrammingDefect(err),
                (err) =>
                  Effect.succeed(
                    ToolOutcome.Immediate({
                      output: {
                        ok: false,
                        error: {
                          code: "tool_execution_error",
                          message:
                            err instanceof Error ? err.message : String(err),
                        },
                      },
                    }),
                  ),
              ),
            );
            return { call: entry.call, mutability: entry.mutability, outcome };
          }),
        { concurrency: batch.parallel ? "unbounded" : 1 },
      );

      for (const { call, mutability, outcome } of evaluated) {
        const deferred = yield* Match.value(outcome).pipe(
          Match.tagsExhaustive({
            Immediate: ({ mintedRefs: callMinted, output }) =>
              Effect.gen(function* () {
                for (const ref of callMinted ?? []) {
                  if (!mintedSet.has(ref)) {
                    mintedSet.add(ref);
                    mintedRefs.push(ref);
                  }
                }
                artifactsWritten += collectStructuredMetrics(
                  output,
                  callMinted,
                  seenDocs,
                  newlySeenDocRefs,
                );
                if (
                  output.ok !== false &&
                  (mutability === "append_only" ||
                    mutability === "state_mutating")
                ) {
                  stateCommits += 1;
                }
                completedResults.push({
                  callId: call.callId,
                  item: options.adapter.formatToolResultItem(call, output),
                });
                completedIds.add(call.callId);
                if (options.onDelta) {
                  yield* options.onDelta(
                    TurnStreamDeltaPayload.ToolActivity({
                      callId: call.callId,
                      toolName: call.name,
                      phase: "completed",
                    }),
                  );
                }
                return null as ToolStepOutcome | null;
              }),
            Deferred: ({ deadlineMs, reason }) =>
              Effect.gen(function* () {
                if (!validateSuspendReasonForIdentity(options.identity, reason)) {
                  completedResults.push({
                    callId: call.callId,
                    item: options.adapter.formatToolResultItem(call, {
                      ok: false,
                      error: {
                        code: "forbidden_suspend_reason",
                        message: `Suspend reason '${reason._tag}' is not permitted for thread '${options.identity.threadId}'`,
                      },
                    }),
                  });
                  completedIds.add(call.callId);
                  if (options.onDelta) {
                    yield* options.onDelta(
                      TurnStreamDeltaPayload.ToolActivity({
                        callId: call.callId,
                        toolName: call.name,
                        phase: "completed",
                      }),
                    );
                  }
                  return null as ToolStepOutcome | null;
                }
                const nowMs = yield* Clock.currentTimeMillis;
                const deadlineAt =
                  deadlineMs !== undefined
                    ? new Date(nowMs + deadlineMs).toISOString()
                    : null;
                if (options.onWaitChannel) {
                  yield* options.onWaitChannel(WaitChannel.Gate({}));
                }
                return ToolStepOutcome.Deferred({
                  turnId: options.turnId,
                  stepEpoch: options.stepEpoch,
                  callId: call.callId,
                  reason,
                  deadlineAt,
                  completedToolResults: completedResults,
                  mintedRefs,
                  newlySeenDocRefs,
                  retiredDelta: { artifactsWritten, stateCommits },
                  nextLoopState: loopState,
                });
              }),
          }),
        );
        if (deferred !== null) {
          finishedCleanly = true;
          return deferred;
        }
      }

      if (terminateFromLoopBreaker) {
        return makeCompleted("identical_tool_call_loop");
      }
    }

    return makeCompleted(null);
  });
}
