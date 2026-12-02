import { Duration, Effect, Stream } from "effect";
import {
  coerceCancelledIfNonTerminal,
  isJsonObject,
  omitUndefined,
  ProviderFrame,
  RunInterruptedError,
  TOOL_BUDGET_EXCEEDED_CODE,
  tryPromiseEffect,
  trySyncEffect,
  type CancelProviderStepInput,
  type JsonObject,
  type LazyProviderStepSnapshot,
  type NativeItem,
  type NormalizedEvent,
  type OpenProviderStepInput,
  type ParsedToolCallArguments,
  type PrepareContinuationStepInput,
  type PreparedProviderStep,
  type PrepareInitialStepInput,
  type ProviderAdapter,
  type ProviderCancelResult,
  type ProviderFunctionCall,
  type RestoreInflightStepInput,
  type RestoredProviderStep,
  type ResumeProviderStepInput,
} from "@mas-chat/protocol";
import {
  ForegroundInteractionNotResumableError,
  geminiFailure,
  GeminiProtocolError,
  GeminiProviderError,
  GeminiRunError,
  type GeminiFailureStage,
} from "./errors.js";
import { GeminiAssembler, stepText } from "./reducer.js";
import {
  buildGeminiContents,
  buildGeminiRequest,
  requestFromSnapshot,
  restoreGeminiBaseInput,
  snapshotGeminiRequest,
  type GeminiRequestSettings,
} from "./request.js";
import type { GeminiTransport } from "./transport.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;
const DEFAULT_GEMINI_RECONNECT_DELAY_MS = 1_000;

export function countGeminiVisibleChars(items: readonly NativeItem[]): number {
  let total = 0;
  for (const step of items) {
    if (step.type === "model_output") total += stepText(step.content).length;
  }
  return total;
}

function stripPresetEventIndices(
  events: readonly NormalizedEvent[],
): NormalizedEvent[] {
  return events.map((ev) => {
    const copy = { ...ev };
    delete (copy as { eventIndex?: number }).eventIndex;
    return copy;
  });
}

function toGeminiFunctionCalls(
  assembler: GeminiAssembler,
): ProviderFunctionCall[] {
  const calls: ProviderFunctionCall[] = [];
  for (const [outputIdx, step] of assembler.stepEntries()) {
    if (step.type !== "function_call") continue;
    calls.push({
      callId: String(step.id ?? ""),
      itemId: `${assembler.streamId}:step:${outputIdx}`,
      name: String(step.name ?? ""),
      rawArguments: step.arguments,
      nativeCallItem: step,
    });
  }
  return calls;
}

function captureOutcome<A>(
  effect: Effect.Effect<A, unknown>,
): Effect.Effect<
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly err: unknown },
  never
> {
  return effect.pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((err) => Effect.succeed({ ok: false as const, err })),
  );
}

function mapAcceptedGeminiEventToFrame(options: {
  readonly assembler: GeminiAssembler;
  readonly events: readonly NormalizedEvent[];
  readonly providerEventId?: string;
}): ProviderFrame {
  const { assembler, providerEventId } = options;
  const cleanEvents = stripPresetEventIndices(options.events);
  const meta = omitUndefined({
    responseId: assembler.responseId,
    providerEventId,
    usage: assembler.usage,
  });
  const lazySnapshot = (): LazyProviderStepSnapshot => ({
    reducedItems: assembler.output(),
    providerState: assembler.toCheckpoint(),
  });

  if (assembler.requiresAction) {
    const calls = toGeminiFunctionCalls(assembler);
    if (calls.length === 0) {
      throw new GeminiProtocolError(
        "Gemini requested client action without a function call",
      );
    }
    return ProviderFrame.FunctionCalls(
      omitUndefined({
        ...meta,
        responseId: assembler.responseId ?? assembler.streamId,
        calls,
        stepItems: assembler.output(),
        providerState: assembler.toCheckpoint(),
        response: assembler.response,
        events: cleanEvents,
      }),
    );
  }

  if (assembler.terminal) {
    return ProviderFrame.StepCompleted(
      omitUndefined({
        ...meta,
        status: coerceCancelledIfNonTerminal(assembler.status),
        items: assembler.output(),
        providerState: assembler.toCheckpoint(),
        response: assembler.response,
        diagnostic: assembler.diagnostic,
        events: cleanEvents,
      }),
    );
  }

  const deltaBase = { ...meta, lazySnapshot, events: cleanEvents };
  if (cleanEvents.some((ev) => ev.kind === "lifecycle")) {
    return ProviderFrame.Created({
      ...deltaBase,
      status: assembler.status === "idle" ? "in_progress" : assembler.status,
    });
  }

  const reasoningEv = cleanEvents.find((ev) => ev.kind === "reasoning");
  if (reasoningEv && reasoningEv.kind === "reasoning") {
    return ProviderFrame.ReasoningDelta(
      omitUndefined({
        ...deltaBase,
        itemId: reasoningEv.itemId,
        delta: reasoningEv.delta ?? "",
        expandable: reasoningEv.expandable,
      }),
    );
  }

  const textEv = cleanEvents.find((ev) => ev.kind === "assistant_text");
  if (textEv && textEv.kind === "assistant_text") {
    return ProviderFrame.TextDelta({
      ...deltaBase,
      itemId: textEv.itemId,
      phase: textEv.phase,
      delta: textEv.delta ?? "",
    });
  }

  const toolEv = cleanEvents.find(
    (ev) => ev.kind === "tool" && ev.toolType !== "function_call",
  );
  if (toolEv && toolEv.kind === "tool") {
    return ProviderFrame.HostedToolActivity(
      omitUndefined({
        ...deltaBase,
        itemId: toolEv.itemId,
        callId: toolEv.callId,
        toolType: toolEv.toolType,
        toolName: toolEv.name,
        status: toolEv.status,
        descriptor: toolEv.descriptor,
      }),
    );
  }

  const firstEv = cleanEvents[0];
  const fallbackItemId =
    firstEv && "itemId" in firstEv && typeof firstEv.itemId === "string"
      ? firstEv.itemId
      : "cursor";
  return ProviderFrame.TextDelta({
    ...deltaBase,
    itemId: fallbackItemId,
    phase: "unknown",
    delta: "",
  });
}

interface GeminiStepPullState {
  activeIterator: AsyncIterator<JsonObject> | undefined;
  cursor: string | undefined;
  done: boolean;
  failures: number;
  inFlightNext: boolean;
  lastStreamDiagnostic: JsonObject | undefined;
  opener: (() => Promise<AsyncIterable<JsonObject>>) | undefined;
  pendingError: unknown;
  stage: GeminiFailureStage;
}

function streamGeminiStep(options: {
  readonly assembler: GeminiAssembler;
  readonly initialCursor?: string;
  readonly initialOpener?: () => Promise<AsyncIterable<JsonObject>>;
  readonly reconnectDelayMs: number;
  readonly signal?: AbortSignal;
  readonly transport: GeminiTransport;
}): Stream.Stream<ProviderFrame, unknown> {
  const { assembler, reconnectDelayMs, signal, transport } = options;

  return Stream.unwrap(
    Effect.gen(function* () {
      const state: GeminiStepPullState = {
        activeIterator: undefined,
        cursor: options.initialCursor,
        done: false,
        failures: 0,
        inFlightNext: false,
        lastStreamDiagnostic: undefined,
        opener: options.initialOpener,
        pendingError: undefined,
        stage: options.initialOpener ? "request" : "stream",
      };

      const closeActiveIterator = Effect.suspend(() => {
        const it = state.activeIterator;
        state.activeIterator = undefined;
        if (!it) return Effect.void;
        if (state.inFlightNext) {
          void Promise.resolve()
            .then(() => it.return?.())
            .catch(() => undefined);
          return Effect.void;
        }
        return Effect.ignore(
          tryPromiseEffect(async () => {
            await it.return?.();
          }),
        );
      });

      yield* Effect.addFinalizer(() => closeActiveIterator);

      const scheduleResumeOpener = Effect.gen(function* () {
        if (reconnectDelayMs > 0) {
          yield* Effect.sleep(Duration.millis(reconnectDelayMs));
        }
        const resumeCursor = state.cursor;
        state.opener =
          resumeCursor === undefined
            ? undefined
            : () =>
                transport.resume(assembler.responseId!, resumeCursor, signal);
      });

      const emitDisconnectOrFail = (
        err: unknown,
      ): Effect.Effect<readonly [ProviderFrame, undefined] | undefined, unknown> =>
        Effect.gen(function* () {
          if (signal?.aborted) {
            state.done = true;
            return yield* Effect.fail(err);
          }
          const diag = state.lastStreamDiagnostic ?? geminiFailure(err, state.stage);
          if (assembler.responseId !== undefined) {
            const interrupted = new RunInterruptedError({
              ...diag,
              message: `${String(diag.message)}; Gemini task remains available for attach or cancel`,
            });
            const disc = ProviderFrame.Disconnected(
              omitUndefined({
                responseId: assembler.responseId,
                providerEventId: state.cursor,
                diagnostic: diag,
                reducedItems: assembler.output(),
                providerState: assembler.toCheckpoint(),
                usage: assembler.usage,
              }),
            );
            state.done = true;
            state.pendingError = interrupted;
            return [disc, undefined] as const;
          }
          state.done = true;
          return yield* Effect.fail(
            err instanceof GeminiProtocolError ? err : new GeminiRunError(diag),
          );
        });

      const handleRecoverableOrFatal = (
        err: unknown,
      ): Effect.Effect<"retry" | readonly [ProviderFrame, undefined] | undefined, unknown> =>
        Effect.gen(function* () {
          yield* closeActiveIterator;
          if (signal?.aborted) {
            state.done = true;
            return yield* Effect.fail(err);
          }
          if (err instanceof GeminiProviderError) {
            state.lastStreamDiagnostic = geminiFailure(err, "stream");
          }
          const diag = geminiFailure(err, state.stage);
          const transient =
            diag.category === "network" ||
            diag.category === "timeout" ||
            diag.status === 429 ||
            (typeof diag.status === "number" && diag.status >= 500);

          if (
            assembler.responseId !== undefined &&
            (transient || err instanceof GeminiProviderError) &&
            state.failures < 3
          ) {
            const backoffMs = reconnectDelayMs * 2 ** state.failures;
            state.failures += 1;
            state.opener = undefined;
            state.stage = "stream";
            if (backoffMs > 0) yield* Effect.sleep(Duration.millis(backoffMs));
            return "retry" as const;
          }
          return yield* emitDisconnectOrFail(err);
        });

      return Stream.unfold(undefined as undefined, () =>
        Effect.gen(function* () {
          if (state.pendingError !== undefined) {
            const pending = state.pendingError;
            state.pendingError = undefined;
            return yield* Effect.fail(pending);
          }
          if (state.done) return undefined;

          while (true) {
            if (signal?.aborted) {
              state.done = true;
              return yield* Effect.fail(
                signal.reason ?? new Error("Gemini step aborted"),
              );
            }

            if (!state.activeIterator && state.opener) {
              const openFn = state.opener;
              state.opener = undefined;
              state.stage = "request";
              const opened = yield* captureOutcome(tryPromiseEffect(openFn));
              if (!opened.ok) {
                const rec = yield* handleRecoverableOrFatal(opened.err);
                if (rec === "retry") continue;
                return rec;
              }
              state.activeIterator = opened.value[Symbol.asyncIterator]();
              state.stage = "stream";
            }

            if (state.activeIterator) {
              const currentIt = state.activeIterator;
              state.inFlightNext = true;
              const nextRes = yield* captureOutcome(
                tryPromiseEffect(() =>
                  Promise.resolve(currentIt.next()).finally(() => {
                    state.inFlightNext = false;
                  }),
                ),
              );

              if (!nextRes.ok) {
                const rec = yield* handleRecoverableOrFatal(nextRes.err);
                if (rec === "retry") continue;
                return rec;
              }

              if (nextRes.value.done) {
                yield* closeActiveIterator;
                if (assembler.terminal || assembler.requiresAction) {
                  state.done = true;
                  return undefined;
                }
                if (!assembler.responseId) {
                  return yield* emitDisconnectOrFail(
                    new GeminiProtocolError(
                      "Gemini stream ended without a task ID or terminal event",
                    ),
                  );
                }
                continue;
              }

              const rawEvent = nextRes.value.value;
              const providerEventId =
                typeof rawEvent.event_id === "string"
                  ? rawEvent.event_id
                  : undefined;

              const accepted = yield* captureOutcome(
                trySyncEffect(() => assembler.accept(rawEvent, -1)),
              );
              if (!accepted.ok) {
                const rec = yield* handleRecoverableOrFatal(accepted.err);
                if (rec === "retry") continue;
                return rec;
              }
              if (accepted.value.duplicate) continue;
              if (accepted.value.events.length > 0) {
                state.failures = 0;
                state.lastStreamDiagnostic = undefined;
              }
              if (providerEventId !== undefined) state.cursor = providerEventId;

              const frameRes = yield* captureOutcome(
                trySyncEffect(() =>
                  mapAcceptedGeminiEventToFrame(
                    omitUndefined({
                      assembler,
                      events: accepted.value.events,
                      providerEventId,
                    }),
                  ),
                ),
              );
              if (!frameRes.ok) {
                const rec = yield* handleRecoverableOrFatal(frameRes.err);
                if (rec === "retry") continue;
                return rec;
              }
              if (assembler.terminal || assembler.requiresAction) {
                state.done = true;
                yield* closeActiveIterator;
              }
              return [frameRes.value, undefined] as const;
            }

            if (!assembler.responseId) {
              return yield* emitDisconnectOrFail(
                new GeminiProtocolError(
                  "Gemini stream ended without a task ID or terminal event",
                ),
              );
            }

            state.stage = "stream";
            const retrieved = yield* captureOutcome(
              tryPromiseEffect(() =>
                transport.retrieve(assembler.responseId!, signal),
              ),
            );
            if (!retrieved.ok) {
              const rec = yield* handleRecoverableOrFatal(retrieved.err);
              if (rec === "retry") continue;
              return rec;
            }

            const response = retrieved.value;
            const running =
              response.status === "queued" || response.status === "in_progress";

            if (
              !running ||
              response.status !== assembler.status ||
              response.id !== assembler.responseId
            ) {
              const polledAccept = yield* captureOutcome(
                trySyncEffect(() =>
                  assembler.accept(
                    {
                      event_type: running
                        ? "interaction.status_update"
                        : "interaction.completed",
                      interaction: response,
                    },
                    -1,
                  ),
                ),
              );
              if (!polledAccept.ok) {
                const rec = yield* handleRecoverableOrFatal(polledAccept.err);
                if (rec === "retry") continue;
                return rec;
              }
              state.failures = 0;
              state.lastStreamDiagnostic = undefined;

              const frameRes = yield* captureOutcome(
                trySyncEffect(() =>
                  mapAcceptedGeminiEventToFrame({
                    assembler,
                    events: polledAccept.value.events,
                  }),
                ),
              );
              if (!frameRes.ok) {
                const rec = yield* handleRecoverableOrFatal(frameRes.err);
                if (rec === "retry") continue;
                return rec;
              }

              if (assembler.terminal || assembler.requiresAction) {
                state.done = true;
              } else {
                yield* scheduleResumeOpener;
              }
              return [frameRes.value, undefined] as const;
            }

            state.failures = 0;
            yield* scheduleResumeOpener;
          }
        }),
      );
    }),
  );
}

function fetchCancelledOrTerminalSnapshotEffect(
  transport: GeminiTransport,
  responseId: string,
): Effect.Effect<JsonObject, unknown> {
  return tryPromiseEffect(() => transport.cancel(responseId)).pipe(
    Effect.catch((error) =>
      tryPromiseEffect(() => transport.retrieve(responseId)).pipe(
        Effect.flatMap((response) =>
          response.status === "queued" || response.status === "in_progress"
            ? Effect.fail(error)
            : Effect.succeed(response),
        ),
        Effect.catch(() => Effect.fail(error)),
      ),
    ),
  );
}

/**
 * Stateless Layer 2 Gemini Interactions `ProviderAdapter` (`docs/daemon-architecture-design.md` §2.2 & §4.1).
 * Holds ZERO `TurnRunStore` / `@mas-chat/storage` reference and preserves `store: true`,
 * `ThoughtStep.signature`, opaque `event_id` cursors, and server-confirmed cancellation.
 */
export class GeminiProviderAdapter implements ProviderAdapter {
  readonly provider = "gemini" as const;
  readonly maxToolRounds: number;
  readonly #transport: GeminiTransport;
  readonly #settings: Readonly<GeminiRequestSettings>;

  constructor(
    transport: GeminiTransport,
    settings: Readonly<GeminiRequestSettings> = {},
  ) {
    this.#transport = transport;
    this.#settings = settings;
    this.maxToolRounds =
      settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS;
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ type: "user_input", content: [{ type: "text", text: prompt }] }];
  }

  countVisibleChars(items: readonly NativeItem[]): number {
    return countGeminiVisibleChars(items);
  }

  formatErrorDiagnostic(error: unknown): JsonObject {
    if (error instanceof RunInterruptedError) return error.diagnostic;
    if (error instanceof GeminiRunError) return error.diagnostic;
    return geminiFailure(error, "request");
  }

  wrapTurnError(
    error: unknown,
    context: {
      readonly hasResponseId: boolean;
      readonly stage: "persist" | "request" | "stream" | "tool";
    },
  ): unknown {
    if (error instanceof RunInterruptedError) return error;
    const diag =
      error instanceof GeminiRunError
        ? error.diagnostic
        : geminiFailure(error, context.stage);
    if (context.hasResponseId) {
      return new RunInterruptedError({
        ...diag,
        message: `${String(diag.message)}; Gemini task remains available for attach or cancel`,
      });
    }
    return error instanceof GeminiProtocolError || error instanceof GeminiRunError
      ? error
      : new GeminiRunError(diag);
  }

  isTransientContinuationCreateError(error: unknown): boolean {
    const diag = geminiFailure(error, "request");
    return (
      diag.category === "network" ||
      diag.category === "timeout" ||
      (typeof diag.status === "number" && diag.status >= 500)
    );
  }

  parseToolCallArguments(call: ProviderFunctionCall): ParsedToolCallArguments {
    return {
      ok: true,
      args: isJsonObject(call.rawArguments) ? call.rawArguments : {},
    };
  }

  formatToolResultItem(
    call: ProviderFunctionCall,
    result: JsonObject,
  ): NativeItem {
    return {
      type: "function_result",
      call_id: call.callId,
      name: call.name,
      result,
      is_error: result.ok === false,
    };
  }

  isToolBudgetExceededItem(step: NativeItem): boolean {
    return (
      step.type === "function_result" &&
      isJsonObject(step.result) &&
      isJsonObject(step.result.error) &&
      step.result.error.code === TOOL_BUDGET_EXCEEDED_CODE
    );
  }

  resetConnections(): Promise<void> | void {
    return this.#transport.resetConnections?.();
  }

  prepareInitialStep(input: PrepareInitialStepInput): PreparedProviderStep {
    const folded = buildGeminiContents(
      input.turns,
      input.parentTurnId,
      input.foldTriggerChars,
      input.toolSpecs,
      input.contextStartTurnId,
    );
    const localToolDefinitions =
      input.localToolDefinitions.length > 0
        ? input.localToolDefinitions
        : (this.#settings.localToolDefinitions ?? []);
    const request = buildGeminiRequest(folded.history, [...input.inputItems], {
      ...this.#settings,
      ...omitUndefined({
        localToolDefinitions,
        foldTriggerChars: input.foldTriggerChars,
        developerPrompt: input.developerPrompt,
      }),
    });
    return {
      background: request.background,
      baseInput: [...folded.history, ...input.inputItems],
      configuration: snapshotGeminiRequest(
        request,
        this.#settings.idleTimeoutMs,
        folded.foldedThroughTurnId,
      ),
      supportsForegroundFallback: false,
    };
  }

  prepareContinuationStep(
    input: PrepareContinuationStepInput,
  ): PreparedProviderStep {
    const request = requestFromSnapshot(input.configuration, [
      ...input.baseInput,
      ...input.prefix,
    ]);
    return {
      background: request.background,
      baseInput: input.baseInput,
      configuration: snapshotGeminiRequest(
        request,
        typeof input.configuration.idleTimeoutMs === "number"
          ? input.configuration.idleTimeoutMs
          : this.#settings.idleTimeoutMs,
        input.configuration.foldedThroughTurnId,
      ),
      supportsForegroundFallback: false,
    };
  }

  restoreStepFromInflight(
    input: RestoreInflightStepInput,
  ): RestoredProviderStep {
    const { inflight } = input;
    if (!inflight.configuration.background) {
      throw new ForegroundInteractionNotResumableError();
    }
    const baseInput = restoreGeminiBaseInput(
      input.turns,
      inflight.lineage.parentTurnId,
      inflight.configuration.foldedThroughTurnId,
      inflight.inputItems,
      input.toolSpecs,
      input.contextStartTurnId,
    );
    const assembler = GeminiAssembler.fromCheckpoint(
      inflight.turnId,
      [...baseInput, ...inflight.prefix],
      inflight.prefix.length,
      inflight.providerState,
    );
    const responseId = inflight.responseId ?? assembler.responseId;
    const pendingCalls = assembler.requiresAction
      ? toGeminiFunctionCalls(assembler)
      : [];
    const terminalStep = assembler.terminal
      ? omitUndefined({
          status: coerceCancelledIfNonTerminal(assembler.status),
          items: assembler.output(),
          response: assembler.response,
          diagnostic: assembler.diagnostic,
          usage: assembler.usage,
        })
      : undefined;

    if (!responseId && !terminalStep && pendingCalls.length === 0) {
      throw new GeminiProtocolError(
        "Session has no resumable Gemini task",
        "no_resumable_task",
      );
    }

    const currentItems = assembler.output();
    return omitUndefined({
      background: inflight.configuration.background,
      baseInput,
      configuration: inflight.configuration,
      pendingCalls,
      providerEventId: inflight.providerEventId,
      providerState: assembler.toCheckpoint(),
      reducedItems: currentItems,
      responseId,
      stepItems: currentItems,
      terminalStep,
    });
  }

  openStep(input: OpenProviderStepInput): Stream.Stream<ProviderFrame, unknown> {
    const submittedInput = [...input.baseInput, ...input.prefix];
    const request = requestFromSnapshot(input.configuration, submittedInput);
    const assembler = new GeminiAssembler(
      input.turnId,
      submittedInput,
      input.prefix.length,
    );
    return streamGeminiStep(
      omitUndefined({
        assembler,
        initialOpener: () => this.#transport.create(request, input.signal),
        reconnectDelayMs:
          this.#settings.reconnectDelayMs ?? DEFAULT_GEMINI_RECONNECT_DELAY_MS,
        signal: input.signal,
        transport: this.#transport,
      }),
    );
  }

  resumeStep(
    input: ResumeProviderStepInput,
  ): Stream.Stream<ProviderFrame, unknown> {
    if (!input.background) {
      return Stream.fail(new ForegroundInteractionNotResumableError());
    }
    const assembler = GeminiAssembler.fromCheckpoint(
      input.turnId,
      [...input.baseInput, ...input.prefix],
      input.prefix.length,
      input.providerState,
    );
    return streamGeminiStep(
      omitUndefined({
        assembler,
        initialCursor: input.providerEventId,
        reconnectDelayMs:
          this.#settings.reconnectDelayMs ?? DEFAULT_GEMINI_RECONNECT_DELAY_MS,
        signal: input.signal,
        transport: this.#transport,
      }),
    );
  }

  cancelStep(
    input: CancelProviderStepInput,
  ): Effect.Effect<ProviderCancelResult, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (!input.background) {
        return { status: "cancelled", response: { localStop: true } };
      }
      const assembler = GeminiAssembler.fromCheckpoint(
        input.turnId,
        [...input.baseInput, ...input.prefix],
        input.prefix.length,
        input.providerState,
      );

      const response = yield* fetchCancelledOrTerminalSnapshotEffect(
        this.#transport,
        input.responseId,
      ).pipe(
        Effect.mapError(
          (err) => new RunInterruptedError(geminiFailure(err, "stream")),
        ),
      );

      yield* trySyncEffect(() =>
        assembler.accept(
          { event_type: "interaction.completed", interaction: response },
          -1,
        ),
      ).pipe(
        Effect.mapError(
          (err) => new RunInterruptedError(geminiFailure(err, "stream")),
        ),
      );

      return omitUndefined({
        status: assembler.terminal
          ? coerceCancelledIfNonTerminal(assembler.status)
          : ("cancelled" as const),
        items: assembler.output(),
        response: assembler.terminal
          ? response
          : { ...response, localStop: true },
        diagnostic: assembler.diagnostic,
        usage: assembler.usage,
      });
    });
  }
}
