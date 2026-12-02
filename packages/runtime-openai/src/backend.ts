import { Effect, Stream } from "effect";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import {
  isJsonObject,
  normalizeTokenUsage,
  omitUndefined,
  ProviderFrame,
  TOOL_BUDGET_EXCEEDED_CODE,
  tryPromiseEffect,
  trySyncEffect,
  type CancelProviderStepInput,
  type JsonObject,
  type NativeItem,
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
  type TerminalStatus,
} from "@mas-chat/protocol";
import {
  ForegroundResponseNotCancellableError,
  ForegroundResponseNotResumableError,
  openAIErrorRecord,
  StreamEndedWithoutTerminalError,
} from "./errors.js";
import {
  acceptCancellation,
  countVisibleMessageChars,
  createResponseProjection,
  extractFunctionCalls,
  parseToolArguments,
  partialItemsFromProjection,
  reduceResponseEvent,
  restoreOpenAIState,
  serializeOpenAIState,
  type ReduceResult,
  type ResponseProjection,
} from "./reducer.js";
import {
  buildOpenAIInput,
  buildStatelessResponseRequest,
  renderOpenAIHistoryAtWatermark,
  requestFromSnapshot,
  snapshotRunConfiguration,
  type OpenAIRequestSettings,
} from "./request.js";
import type { ResponsesTransport } from "./transport.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;

function isUnsupportedBackgroundError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { status?: unknown }).status === 400 &&
    /unsupported\s+parameter\s*:\s*background/i.test(error.message)
  );
}

function isTransientContinuationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & { status?: unknown }).status;
  if (typeof status === "number") {
    return status === 408 || status === 429 || status >= 500;
  }
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === "string") {
    return /^(?:ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_|ABORT_ERR)/i.test(
      code,
    );
  }
  return /network|timeout|socket|fetch failed|econnreset/i.test(error.message);
}

function toProviderFunctionCalls(
  items: readonly NativeItem[],
): ProviderFunctionCall[] {
  const byCallId = new Map<string, NativeItem>();
  for (const item of items) {
    if (item.type !== "function_call") continue;
    const cid =
      typeof item.call_id === "string"
        ? item.call_id
        : typeof item.id === "string"
          ? item.id
          : undefined;
    if (cid) byCallId.set(cid, item);
  }
  return extractFunctionCalls(items).map((call) => ({
    callId: call.callId,
    itemId: call.itemId,
    name: call.name,
    rawArguments: call.rawArguments,
    nativeCallItem: byCallId.get(call.callId) ?? {
      id: call.itemId,
      type: "function_call",
      call_id: call.callId,
      name: call.name,
      arguments:
        typeof call.rawArguments === "string"
          ? call.rawArguments
          : JSON.stringify(call.rawArguments ?? {}),
    },
  }));
}

function makeDisconnectedFrame(
  projection: ResponseProjection,
  err: unknown,
): ProviderFrame {
  return ProviderFrame.Disconnected(
    omitUndefined({
      responseId: projection.responseId,
      sequenceNumber:
        projection.lastSequenceNumber >= 0
          ? projection.lastSequenceNumber
          : undefined,
      reducedItems: partialItemsFromProjection(projection),
      providerState: serializeOpenAIState(projection),
      diagnostic: openAIErrorRecord(err),
    }),
  );
}

function mapReduceResultToFrame(
  hadResponseId: boolean,
  result: ReduceResult,
): ProviderFrame {
  const projection = result.state;
  const responseId = projection.responseId!;
  const sequenceNumber =
    !result.unsequenced && projection.lastSequenceNumber >= 0
      ? projection.lastSequenceNumber
      : undefined;
  const usage = normalizeTokenUsage(projection.usage, "openai");
  const reducedItems = partialItemsFromProjection(projection);
  const providerState = serializeOpenAIState(projection, result.terminal);
  const meta = omitUndefined({ responseId, sequenceNumber, usage });

  if (result.error) {
    return ProviderFrame.Failed({
      ...meta,
      reducedItems,
      providerState,
      diagnostic: openAIErrorRecord(result.error),
      error: result.error,
    });
  }

  if (result.terminal) {
    const calls =
      result.terminal.status === "completed"
        ? toProviderFunctionCalls(result.terminal.items)
        : [];
    const termExtra = omitUndefined({ response: result.terminal.response });
    if (calls.length > 0) {
      return ProviderFrame.FunctionCalls({
        ...meta,
        ...termExtra,
        calls,
        stepItems: result.terminal.items,
        providerState,
        events: result.normalized,
      });
    }
    return ProviderFrame.StepCompleted({
      ...meta,
      ...termExtra,
      status: result.terminal.status,
      items: result.terminal.items,
      providerState,
      events: result.normalized,
    });
  }

  const deltaBase = {
    ...meta,
    reducedItems,
    providerState,
    events: result.normalized,
  };
  const firstEvent = result.normalized[0];
  if (!hadResponseId || result.normalized.some((ev) => ev.kind === "lifecycle")) {
    return ProviderFrame.Created({
      ...deltaBase,
      status: projection.status === "idle" ? "in_progress" : projection.status,
    });
  }
  if (firstEvent?.kind === "reasoning") {
    return ProviderFrame.ReasoningDelta(
      omitUndefined({
        ...deltaBase,
        itemId: firstEvent.itemId,
        delta: firstEvent.delta ?? "",
        expandable: firstEvent.expandable,
      }),
    );
  }
  if (firstEvent?.kind === "assistant_text") {
    return ProviderFrame.TextDelta({
      ...deltaBase,
      itemId: firstEvent.itemId,
      phase: firstEvent.phase,
      delta: firstEvent.delta ?? "",
    });
  }
  if (firstEvent?.kind === "tool" && firstEvent.toolType !== "function_call") {
    return ProviderFrame.HostedToolActivity(
      omitUndefined({
        ...deltaBase,
        itemId: firstEvent.itemId,
        callId: firstEvent.callId,
        toolType: firstEvent.toolType,
        toolName: firstEvent.name,
        status: firstEvent.status,
        descriptor: firstEvent.descriptor,
      }),
    );
  }
  const fallbackItemId =
    firstEvent && "itemId" in firstEvent && typeof firstEvent.itemId === "string"
      ? firstEvent.itemId
      : "cursor";
  return ProviderFrame.TextDelta({
    ...deltaBase,
    itemId: fallbackItemId,
    phase: "unknown",
    delta: "",
  });
}

interface OpenAIPullState {
  readonly done: boolean;
  readonly pendingError?: unknown;
  readonly projection: ResponseProjection;
  readonly sawTerminal: boolean;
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

function streamOpenAIStep(
  openIterable: () => Promise<AsyncIterable<JsonObject>>,
  initialProjection: ResponseProjection,
  signal?: AbortSignal,
): Stream.Stream<ProviderFrame, unknown> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const iterable = yield* tryPromiseEffect(openIterable);
      let inFlightNext = false;
      const iterator = yield* Effect.acquireRelease(
        Effect.sync(() => iterable[Symbol.asyncIterator]()),
        (it) =>
          Effect.suspend(() => {
            if (inFlightNext) {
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
          }),
      );

      const initialState: OpenAIPullState = {
        done: false,
        projection: initialProjection,
        sawTerminal: false,
      };

      return Stream.unfold(initialState, (current) =>
        Effect.gen(function* () {
          if (current.pendingError !== undefined) {
            return yield* Effect.fail(current.pendingError);
          }
          if (current.done) return undefined;

          let projection = current.projection;
          while (true) {
            inFlightNext = true;
            const nextStep = yield* captureOutcome(
              tryPromiseEffect(() =>
                Promise.resolve(iterator.next()).finally(() => {
                  inFlightNext = false;
                }),
              ),
            );

            if (!nextStep.ok) {
              if (signal?.aborted) return yield* Effect.fail(nextStep.err);
              if (
                projection.responseId !== undefined ||
                projection.lastSequenceNumber >= 0
              ) {
                return [
                  makeDisconnectedFrame(projection, nextStep.err),
                  {
                    done: true,
                    pendingError: nextStep.err,
                    projection,
                    sawTerminal: false,
                  },
                ] as const;
              }
              return yield* Effect.fail(nextStep.err);
            }

            if (nextStep.value.done) {
              if (current.sawTerminal) return undefined;
              const endErr = new StreamEndedWithoutTerminalError(
                projection.lastSequenceNumber,
                projection.responseId,
              );
              if (signal?.aborted) return yield* Effect.fail(endErr);
              return [
                makeDisconnectedFrame(projection, endErr),
                {
                  done: true,
                  pendingError: endErr,
                  projection,
                  sawTerminal: false,
                },
              ] as const;
            }

            const hadResponseId = projection.responseId !== undefined;
            const reduced = yield* captureOutcome(
              trySyncEffect(() =>
                reduceResponseEvent(projection, nextStep.value.value),
              ),
            );

            if (!reduced.ok) {
              if (projection.responseId !== undefined) {
                return [
                  ProviderFrame.Failed({
                    ...omitUndefined({
                      responseId: projection.responseId,
                      sequenceNumber:
                        projection.lastSequenceNumber >= 0
                          ? projection.lastSequenceNumber
                          : undefined,
                      reducedItems: partialItemsFromProjection(projection),
                      providerState: serializeOpenAIState(projection),
                      diagnostic: openAIErrorRecord(reduced.err),
                    }),
                    error: reduced.err,
                  }),
                  { done: true, projection, sawTerminal: false },
                ] as const;
              }
              return yield* Effect.fail(reduced.err);
            }

            projection = reduced.value.state;
            if (reduced.value.duplicate || reduced.value.ignored) continue;

            const frame = yield* trySyncEffect(() =>
              mapReduceResultToFrame(hadResponseId, reduced.value),
            );
            const isTerm =
              reduced.value.terminal !== undefined ||
              reduced.value.error !== undefined;
            return [
              frame,
              {
                done: isTerm,
                projection,
                sawTerminal: reduced.value.terminal !== undefined,
              },
            ] as const;
          }
        }),
      );
    }),
  );
}

/**
 * Stateless Layer 2 OpenAI Responses `ProviderAdapter` (`docs/daemon-architecture-design.md` §2.2 & §4.1).
 * Holds ZERO `TurnRunStore` / `@mas-chat/storage` reference and preserves `store: false`,
 * `encrypted_content`, `commentary`/`final_answer` `phase`, and `sequence_number` cursors end-to-end.
 */
export class OpenAIProviderAdapter implements ProviderAdapter {
  readonly provider = "openai" as const;
  readonly maxToolRounds: number;
  readonly #transport: ResponsesTransport;
  readonly #settings: Readonly<OpenAIRequestSettings>;

  constructor(
    transport: ResponsesTransport,
    settings: Readonly<OpenAIRequestSettings> = {},
  ) {
    this.#transport = transport;
    this.#settings = settings;
    this.maxToolRounds =
      settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS;
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ role: "user", content: prompt }];
  }

  countVisibleChars(items: readonly NativeItem[]): number {
    return countVisibleMessageChars(items);
  }

  formatErrorDiagnostic(error: unknown): JsonObject {
    return openAIErrorRecord(error);
  }

  isUnsupportedBackgroundError(error: unknown): boolean {
    return isUnsupportedBackgroundError(error);
  }

  isTransientContinuationCreateError(error: unknown): boolean {
    return isTransientContinuationError(error);
  }

  parseToolCallArguments(call: ProviderFunctionCall): ParsedToolCallArguments {
    const parsed = parseToolArguments(call.rawArguments);
    return parsed === undefined
      ? {
          ok: false,
          result: {
            ok: false,
            error: {
              code: "arguments",
              message: "Function tool arguments must be a valid JSON object",
            },
          },
        }
      : { ok: true, args: parsed };
  }

  formatToolResultItem(
    call: ProviderFunctionCall,
    result: JsonObject,
  ): NativeItem {
    return {
      type: "function_call_output",
      call_id: call.callId,
      output: JSON.stringify(result),
    };
  }

  isToolBudgetExceededItem(item: NativeItem): boolean {
    if (item.type !== "function_call_output") return false;
    const parsed = parseToolArguments(item.output);
    return (
      parsed !== undefined &&
      isJsonObject(parsed.error) &&
      parsed.error.code === TOOL_BUDGET_EXCEEDED_CODE
    );
  }

  resetConnections(): Promise<void> | void {
    return this.#transport.resetConnections?.();
  }

  prepareInitialStep(input: PrepareInitialStepInput): PreparedProviderStep {
    const background = input.background ?? true;
    const folded = buildOpenAIInput(
      input.turns,
      omitUndefined({
        parentTurnId: input.parentTurnId,
        contextStartTurnId: input.contextStartTurnId,
        foldTriggerChars: input.foldTriggerChars,
        customSpecs: input.toolSpecs,
      }),
    );
    const localToolDefinitions =
      input.localToolDefinitions.length > 0
        ? input.localToolDefinitions
        : (this.#settings.localToolDefinitions ?? []);
    const newItems = input.inputItems as unknown as ResponseInputItem[];
    const request = buildStatelessResponseRequest(
      folded.history,
      newItems,
      {
        ...this.#settings,
        ...omitUndefined({
          localToolDefinitions,
          threadId: input.threadId,
          foldedThroughTurnId: folded.foldedThroughTurnId,
          foldTriggerChars: input.foldTriggerChars,
          developerPrompt: input.developerPrompt,
        }),
      },
      background,
    );
    return {
      background,
      baseInput: [...folded.history, ...newItems] as unknown as NativeItem[],
      configuration: snapshotRunConfiguration(
        request,
        folded.foldedThroughTurnId,
      ),
      supportsForegroundFallback:
        background && this.#settings.backgroundFallback === "on_unsupported",
    };
  }

  prepareContinuationStep(
    input: PrepareContinuationStepInput,
  ): PreparedProviderStep {
    const nextRequest = requestFromSnapshot(
      input.configuration,
      [
        ...(input.baseInput as unknown as ResponseInputItem[]),
        ...(input.prefix as unknown as ResponseInputItem[]),
      ],
      input.background,
    );
    return {
      background: input.background,
      baseInput: input.baseInput,
      configuration: snapshotRunConfiguration(
        nextRequest,
        input.configuration.foldedThroughTurnId,
      ),
      supportsForegroundFallback: false,
    };
  }

  restoreStepFromInflight(
    input: RestoreInflightStepInput,
  ): RestoredProviderStep {
    const { inflight } = input;
    const baseInput = [
      ...renderOpenAIHistoryAtWatermark(
        input.turns,
        inflight.lineage.parentTurnId,
        inflight.configuration.foldedThroughTurnId,
        input.toolSpecs,
        input.contextStartTurnId,
      ),
      ...(inflight.inputItems as unknown as ResponseInputItem[]),
    ] as unknown as NativeItem[];

    const restored = restoreOpenAIState(inflight.providerState);
    const responseId = inflight.responseId ?? restored.projection.responseId;
    const lastSequenceNumber = Math.max(
      restored.projection.lastSequenceNumber,
      inflight.lastSequenceNumber,
    );
    const stepItems = restored.terminal?.items ?? [...inflight.reducedItems];
    const pendingCalls =
      restored.terminal?.status === "completed"
        ? toProviderFunctionCalls(restored.terminal.items)
        : inflight.pendingDeferredCall !== undefined
          ? toProviderFunctionCalls(inflight.reducedItems)
          : [];

    if (
      !inflight.configuration.background &&
      restored.terminal === undefined &&
      pendingCalls.length === 0
    ) {
      throw new ForegroundResponseNotResumableError(input.threadId);
    }

    const usage = normalizeTokenUsage(restored.projection.usage, "openai");
    const terminalStep =
      restored.terminal !== undefined && pendingCalls.length === 0
        ? omitUndefined({
            status: restored.terminal.status,
            items: restored.terminal.items,
            response: restored.terminal.response,
            usage,
          })
        : undefined;

    const mergedProjection: ResponseProjection = {
      ...restored.projection,
      ...omitUndefined({ responseId }),
      lastSequenceNumber,
      status: inflight.status,
    };

    return omitUndefined({
      background: inflight.configuration.background,
      baseInput,
      configuration: inflight.configuration,
      pendingCalls,
      providerState: serializeOpenAIState(mergedProjection, restored.terminal),
      reducedItems:
        restored.terminal?.items ??
        (inflight.reducedItems.length > 0
          ? [...inflight.reducedItems]
          : partialItemsFromProjection(mergedProjection)),
      responseId,
      sequenceNumber:
        lastSequenceNumber >= 0 ? lastSequenceNumber : undefined,
      stepItems,
      terminalStep,
    });
  }

  openStep(input: OpenProviderStepInput): Stream.Stream<ProviderFrame, unknown> {
    const request = requestFromSnapshot(
      input.configuration,
      [
        ...(input.baseInput as unknown as ResponseInputItem[]),
        ...(input.prefix as unknown as ResponseInputItem[]),
      ],
      input.background,
    );
    return streamOpenAIStep(
      () => this.#transport.create(request, input.signal),
      createResponseProjection(),
      input.signal,
    );
  }

  resumeStep(
    input: ResumeProviderStepInput,
  ): Stream.Stream<ProviderFrame, unknown> {
    if (!input.background) {
      return Stream.fail(
        new ForegroundResponseNotResumableError(input.threadId),
      );
    }
    const restored = restoreOpenAIState(input.providerState);
    const startingAfter =
      input.sequenceNumber ??
      Math.max(restored.projection.lastSequenceNumber, -1);
    const initialProjection: ResponseProjection = {
      ...restored.projection,
      lastSequenceNumber: startingAfter,
      responseId: input.responseId,
      status:
        restored.projection.status === "idle"
          ? "in_progress"
          : restored.projection.status,
    };
    return streamOpenAIStep(
      () =>
        this.#transport.resume(input.responseId, startingAfter, input.signal),
      initialProjection,
      input.signal,
    );
  }

  cancelStep(
    input: CancelProviderStepInput,
  ): Effect.Effect<ProviderCancelResult, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (!input.background) {
        return yield* Effect.fail(
          new ForegroundResponseNotCancellableError(input.threadId),
        );
      }
      const response = yield* tryPromiseEffect(() =>
        this.#transport.cancel(input.responseId),
      );
      const terminal = yield* trySyncEffect(() =>
        acceptCancellation(response, input.responseId),
      );
      const status: TerminalStatus =
        terminal.status === "completed" &&
        extractFunctionCalls(terminal.items).length > 0
          ? "cancelled"
          : terminal.status;
      return omitUndefined({
        status,
        items: terminal.items,
        response,
        usage: normalizeTokenUsage(response.usage, "openai"),
      });
    });
  }
}
