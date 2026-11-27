import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  Tool,
} from "openai/resources/responses/responses";
import type { LocalWebTools } from "@mas-chat/web-tools";

import {
  buildFoldedHistoryFromTurns,
  extractToolActivityDescriptor,
  isJsonObject,
  latestCompletedTurnIdFromTurns,
  normalizeTokenUsage,
  renderHistoryAtWatermark,
  resolveTurns,
  RunInterruptedError,
  toErrorRecord,
  type BackendStartOptions,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type RunBackend,
  type RunConfigurationSnapshot,
  type RunSession,
  type TerminalStatus,
  type TurnLineage,
} from "@mas-chat/protocol";

import {
  ForegroundResponseNotCancellableError,
  ForegroundResponseNotResumableError,
  StreamEndedWithoutTerminalError,
} from "./errors.js";
import {
  acceptCancellation,
  createResponseProjection,
  extractFunctionCalls,
  parseToolArguments,
  partialItemsFromProjection,
  reduceResponseEvent,
  restoreOpenAIState,
  serializeOpenAIState,
  type ExtractedFunctionCall,
  type ResponseProjection,
  type TerminalResponse,
} from "./reducer.js";
import {
  buildStatelessResponseRequest,
  snapshotRunConfiguration,
  type OpenAIRequestSettings,
  type StatelessRequestOptions,
} from "./request.js";
import type { OpenAIRunStore } from "./store.js";
import type { ResponsesTransport } from "./transport.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;
const TOOL_CALLS_PER_ROUND = 4;
const TOOL_BUDGET_EXCEEDED_CODE = "tool_budget_exceeded";

interface PreparedTurn {
  background: boolean;
  baseInput: ResponseInputItem[];
  configuration: RunConfigurationSnapshot;
  stream: AsyncIterable<JsonObject>;
  turnId: string;
}

interface ActiveOpenAIRun {
  background: boolean;
  baseInput: ResponseInputItem[];
  configuration: RunConfigurationSnapshot;
  eventIndex: number;
  interactionIndex: number;
  prefix: NativeItem[];
  projection: ResponseProjection;
  sessionId: string;
  terminal: TerminalResponse | undefined;
  toolResults: Map<string, NativeItem>;
  turnId: string;
}

function openAIErrorRecord(error: unknown): JsonObject {
  const base = toErrorRecord(error);
  if (!(error instanceof Error)) return base;
  const diagnostic = error as Error & {
    eventType?: unknown;
    eventKeys?: unknown;
  };
  return {
    ...base,
    ...(typeof diagnostic.eventType === "string"
      ? { eventType: diagnostic.eventType }
      : {}),
    ...(Array.isArray(diagnostic.eventKeys)
      ? { eventKeys: diagnostic.eventKeys }
      : {}),
  };
}

function isUnsupportedBackgroundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & { status?: unknown }).status;
  return (
    status === 400 &&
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

function isToolBudgetExceededItem(item: NativeItem): boolean {
  if (item.type !== "function_call_output") return false;
  const parsed = parseToolArguments(item.output);
  if (!parsed || !isJsonObject(parsed.error)) return false;
  return parsed.error.code === TOOL_BUDGET_EXCEEDED_CODE;
}

function requestFromSnapshot(
  configuration: RunConfigurationSnapshot,
  input: ResponseInputItem[],
  background: boolean,
): ResponseCreateParamsStreaming {
  const include = Array.isArray(configuration.include)
    ? (configuration.include.filter(
        (entry): entry is string => typeof entry === "string",
      ) as NonNullable<ResponseCreateParamsStreaming["include"]>)
    : undefined;
  return {
    model: configuration.model,
    ...(background ? { background: true as const } : {}),
    stream: true,
    store: false,
    input,
    ...(typeof configuration.prompt_cache_key === "string"
      ? { prompt_cache_key: configuration.prompt_cache_key }
      : {}),
    ...(typeof configuration.instructions === "string"
      ? { instructions: configuration.instructions }
      : {}),
    ...(typeof configuration.max_output_tokens === "number"
      ? { max_output_tokens: configuration.max_output_tokens }
      : {}),
    ...(isJsonObject(configuration.reasoning)
      ? {
          reasoning: configuration.reasoning as NonNullable<
            ResponseCreateParamsStreaming["reasoning"]
          >,
        }
      : {}),
    ...(isJsonObject(configuration.text)
      ? {
          text: configuration.text as NonNullable<
            ResponseCreateParamsStreaming["text"]
          >,
        }
      : {}),
    tools: (configuration.tools ?? []) as unknown as Tool[],
    ...(include ? { include } : {}),
  };
}

function restoreActiveTurn(session: RunSession): ActiveOpenAIRun {
  const { metadata, records, inflight } = session;
  if (!inflight) {
    throw new Error(`Session ${metadata.sessionId} has no active turn`);
  }
  const turns = resolveTurns(records);
  const baseInput = [
    ...renderHistoryAtWatermark(
      turns,
      "openai",
      inflight.lineage.parentTurnId,
      inflight.configuration.foldedThroughTurnId,
    ),
    ...inflight.inputItems,
  ] as unknown as ResponseInputItem[];

  const restored = restoreOpenAIState(inflight.providerState);
  const projection: ResponseProjection = {
    ...restored.projection,
    lastSequenceNumber: Math.max(
      restored.projection.lastSequenceNumber,
      inflight.lastSequenceNumber,
    ),
    ...(inflight.responseId === undefined
      ? {}
      : { responseId: inflight.responseId }),
    status: inflight.status,
  };
  const toolResults = new Map<string, NativeItem>(
    inflight.toolResults.map((entry) => [entry.callId, entry.item]),
  );

  return {
    sessionId: metadata.sessionId,
    turnId: inflight.turnId,
    background: inflight.configuration.background,
    baseInput,
    configuration: inflight.configuration,
    eventIndex: inflight.eventIndex,
    interactionIndex: inflight.interactionIndex,
    prefix: [...inflight.prefix],
    projection,
    terminal: restored.terminal,
    toolResults,
  };
}

export class OpenAIBackend implements RunBackend {
  readonly #store: OpenAIRunStore;
  readonly #transport: ResponsesTransport;
  readonly #settings: Readonly<OpenAIRequestSettings>;
  readonly #turnId: () => string;
  readonly #webTools: LocalWebTools | undefined;

  constructor(
    store: OpenAIRunStore,
    transport: ResponsesTransport,
    settings: Readonly<OpenAIRequestSettings> = {},
    turnId: () => string = randomUUID,
    webTools?: LocalWebTools,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#settings = settings;
    this.#turnId = turnId;
    this.#webTools = webTools;
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ role: "user", content: prompt }];
  }

  async *start(
    items: NativeItem[],
    options: BackendStartOptions,
  ): AsyncGenerator<NormalizedEvent> {
    const { metadata, records } = options.session;
    const { sessionId } = metadata;
    const turns = resolveTurns(records);
    const parentTurnId =
      options.parentTurnId === undefined
        ? latestCompletedTurnIdFromTurns(turns)
        : options.parentTurnId;
    const folded = buildFoldedHistoryFromTurns(
      turns,
      "openai",
      parentTurnId,
      options.foldTriggerChars,
    );
    const history = folded.history as ResponseInputItem[];
    const newItems = items as unknown as ResponseInputItem[];
    const requestOptions: StatelessRequestOptions = {
      ...this.#settings,
      sessionId,
      foldedThroughTurnId: folded.foldedThroughTurnId,
      ...(options.foldTriggerChars === undefined
        ? {}
        : { foldTriggerChars: options.foldTriggerChars }),
      ...(options.developerPrompt === undefined
        ? {}
        : { developerPrompt: options.developerPrompt }),
      ...(options.sessionFollowingInstruction === undefined
        ? {}
        : { sessionFollowingInstruction: options.sessionFollowingInstruction }),
    };
    const lineage: TurnLineage = {
      parentTurnId,
      ...(options.fork === undefined ? {} : { fork: options.fork }),
    };

    const backgroundTurnId = this.#turnId();
    let prepared: PreparedTurn;
    try {
      prepared = await this.#prepareTurn(
        sessionId,
        history,
        newItems,
        requestOptions,
        true,
        lineage,
        backgroundTurnId,
        options.signal,
      );
    } catch (error) {
      if (
        this.#settings.backgroundFallback !== "on_unsupported" ||
        !isUnsupportedBackgroundError(error)
      ) {
        throw error;
      }
      prepared = await this.#prepareTurn(
        sessionId,
        history,
        newItems,
        requestOptions,
        false,
        {
          parentTurnId,
          fork: {
            kind: "transport_fallback",
            sourceTurnId: backgroundTurnId,
          },
        },
        this.#turnId(),
        options.signal,
      );
    }

    const run: ActiveOpenAIRun = {
      sessionId,
      turnId: prepared.turnId,
      background: prepared.background,
      baseInput: prepared.baseInput,
      configuration: prepared.configuration,
      eventIndex: -1,
      interactionIndex: 0,
      prefix: [],
      projection: createResponseProjection(),
      terminal: undefined,
      toolResults: new Map(),
    };

    yield* this.#consume(run, prepared.stream, options.signal);
  }

  async *attach(
    session: RunSession,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    const { metadata } = session;
    const { sessionId } = metadata;
    if (metadata.activeTurnId === undefined || !session.inflight) {
      throw new Error(`Session ${sessionId} has no resumable response`);
    }

    const run = restoreActiveTurn(session);
    const pendingCalls =
      run.terminal?.status === "completed"
        ? extractFunctionCalls(run.terminal.items)
        : [];

    if (run.terminal !== undefined && pendingCalls.length === 0) {
      const responseId = metadata.responseId ?? run.projection.responseId;
      await this.#store.recordTurnOutput(sessionId, metadata.activeTurnId, {
        ...(responseId === undefined ? {} : { responseId }),
        status: run.terminal.status,
        items: [...run.prefix, ...run.terminal.items],
        ...(run.terminal.response === undefined
          ? {}
          : { response: run.terminal.response }),
        interactionIndex: run.interactionIndex,
      });
      return;
    }

    if (!run.background) {
      throw new ForegroundResponseNotResumableError(sessionId);
    }

    if (pendingCalls.length > 0) {
      yield* this.#consume(run, undefined, signal);
      return;
    }

    const responseId = metadata.responseId ?? run.projection.responseId;
    if (responseId === undefined) {
      throw new Error(`Session ${sessionId} has no resumable response`);
    }

    const stream = await this.#transport.resume(
      responseId,
      run.projection.lastSequenceNumber,
      signal,
    );
    yield* this.#consume(run, stream, signal);
  }

  async cancel(session: RunSession): Promise<NormalizedEvent> {
    const { metadata } = session;
    const { sessionId } = metadata;
    if (metadata.activeTurnId === undefined || !session.inflight) {
      throw new Error(`Session ${sessionId} has no cancellable response`);
    }

    const run = restoreActiveTurn(session);
    const pendingCalls =
      run.terminal?.status === "completed"
        ? extractFunctionCalls(run.terminal.items)
        : [];
    const betweenResponses =
      metadata.responseId === undefined || pendingCalls.length > 0;

    if (!betweenResponses && !run.background) {
      throw new ForegroundResponseNotCancellableError(sessionId);
    }

    if (betweenResponses) {
      if (metadata.responseId === undefined && run.interactionIndex === 0) {
        throw new Error(`Session ${sessionId} has no cancellable response`);
      }
      const persisted = await this.#store.recordTurnOutput(
        sessionId,
        metadata.activeTurnId,
        {
          ...(metadata.responseId === undefined
            ? {}
            : { responseId: metadata.responseId }),
          status: "cancelled",
          items: [
            ...run.prefix,
            ...(run.terminal?.items ?? []),
            ...run.toolResults.values(),
          ],
          response: { localStop: true },
          interactionIndex: run.interactionIndex,
        },
      );
      return {
        kind: "terminal",
        sourceType: "local.abort",
        ...(metadata.responseId === undefined
          ? {}
          : { responseId: metadata.responseId }),
        eventIndex: persisted.lastEventIndex,
        status: "cancelled",
      };
    }

    const targetResponseId = metadata.responseId!;
    const response = await this.#transport.cancel(targetResponseId);
    const current = await this.#store.getMetadata(sessionId);
    if (current.activeTurnId !== metadata.activeTurnId) {
      return {
        kind: "terminal",
        sourceType: "response.cancel.race",
        ...(current.responseId === undefined
          ? {}
          : { responseId: current.responseId }),
        eventIndex: current.lastEventIndex,
        status: current.status as TerminalStatus,
      };
    }
    if ((current.interactionIndex ?? 0) !== run.interactionIndex) {
      throw new RunInterruptedError({
        name: "OpenAIRunError",
        category: "concurrency",
        message:
          "OpenAI advanced to another interaction during cancellation; retry cancellation of the current response",
      });
    }

    const terminal = acceptCancellation(response, targetResponseId);
    const cancellationCalls =
      terminal.status === "completed"
        ? extractFunctionCalls(terminal.items)
        : [];
    const finalStatus: TerminalStatus =
      cancellationCalls.length > 0 ? "cancelled" : terminal.status;

    const cancelUsage = normalizeTokenUsage(response.usage, "openai");
    const persisted = await this.#store.recordTurnOutput(
      sessionId,
      metadata.activeTurnId,
      {
        responseId: targetResponseId,
        status: finalStatus,
        items: [...run.prefix, ...terminal.items],
        response,
        interactionIndex: run.interactionIndex,
        ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
      },
    );

    return {
      kind: "terminal",
      sourceType: "response.cancel",
      responseId: targetResponseId,
      eventIndex: persisted.lastEventIndex,
      ...(metadata.lastSequenceNumber >= 0
        ? { sequenceNumber: metadata.lastSequenceNumber }
        : {}),
      status: finalStatus,
    };
  }

  async *#consume(
    run: ActiveOpenAIRun,
    initialStream: AsyncIterable<JsonObject> | undefined,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    let stream = initialStream;

    try {
      while (true) {
        if (run.terminal !== undefined) {
          const calls =
            run.terminal.status === "completed"
              ? extractFunctionCalls(run.terminal.items)
              : [];
          if (calls.length === 0) {
            await this.#store.recordTurnOutput(run.sessionId, run.turnId, {
              ...(run.projection.responseId === undefined
                ? {}
                : { responseId: run.projection.responseId }),
              status: run.terminal.status,
              items: [...run.prefix, ...run.terminal.items],
              ...(run.terminal.response === undefined
                ? {}
                : { response: run.terminal.response }),
              interactionIndex: run.interactionIndex,
            });
            return;
          }

          const nextStream = yield* this.#executeLocalTools(run, calls, signal);
          if (nextStream === "terminated") return;
          stream = nextStream;
        }

        if (!stream) {
          throw new StreamEndedWithoutTerminalError(
            run.projection.lastSequenceNumber,
            run.projection.responseId,
          );
        }

        let sawTerminal = false;
        let requiresLocalTools = false;

        for await (const event of stream) {
          const result = reduceResponseEvent(run.projection, event);
          run.projection = result.state;
          if (result.duplicate || result.ignored) continue;

          const responseId = run.projection.responseId!;
          const functionCalls =
            result.terminal?.status === "completed"
              ? extractFunctionCalls(result.terminal.items)
              : [];

          if (functionCalls.length > 0) {
            if (!this.#webTools) {
              throw new Error(
                "OpenAI response requested unsupported client function execution",
              );
            }
            run.terminal = result.terminal;
            const roundUsage = normalizeTokenUsage(
              run.projection.usage,
              "openai",
            );
            const persisted = await this.#store.checkpointTurn(
              run.sessionId,
              run.turnId,
              {
                responseId,
                status: "in_progress",
                interactionIndex: run.interactionIndex,
                reducedItems: result.terminal!.items,
                providerState: serializeOpenAIState(
                  run.projection,
                  run.terminal,
                ),
                ...(roundUsage === undefined ? {} : { usage: roundUsage }),
                flush: true,
                ...(result.unsequenced
                  ? {}
                  : { sequenceNumber: run.projection.lastSequenceNumber }),
              },
            );
            run.eventIndex = persisted.lastEventIndex;

            for (const normalized of result.normalized) {
              if (normalized.kind === "terminal") {
                yield {
                  kind: "lifecycle",
                  sourceType: normalized.sourceType,
                  responseId,
                  eventIndex: persisted.lastEventIndex,
                  ...(normalized.sequenceNumber === undefined
                    ? {}
                    : { sequenceNumber: normalized.sequenceNumber }),
                  status: "in_progress",
                };
              } else {
                yield {
                  ...normalized,
                  eventIndex: persisted.lastEventIndex,
                };
              }
            }
            requiresLocalTools = true;
            break;
          }

          const liveItems =
            result.terminal?.items ??
            partialItemsFromProjection(run.projection);
          const stepUsage = normalizeTokenUsage(run.projection.usage, "openai");
          const persisted = await this.#store.checkpointTurn(
            run.sessionId,
            run.turnId,
            {
              responseId,
              status: run.projection.status,
              interactionIndex: run.interactionIndex,
              reducedItems: liveItems,
              providerState: serializeOpenAIState(
                run.projection,
                result.terminal,
              ),
              ...(stepUsage === undefined ? {} : { usage: stepUsage }),
              ...(result.unsequenced
                ? {}
                : { sequenceNumber: run.projection.lastSequenceNumber }),
            },
          );
          run.eventIndex = persisted.lastEventIndex;

          if (result.terminal) {
            await this.#store.recordTurnOutput(run.sessionId, run.turnId, {
              responseId,
              status: result.terminal.status,
              items: [...run.prefix, ...result.terminal.items],
              ...(result.terminal.response === undefined
                ? {}
                : { response: result.terminal.response }),
              interactionIndex: run.interactionIndex,
            });
            sawTerminal = true;
          }

          if (result.error) throw result.error;

          for (const normalized of result.normalized) {
            yield {
              ...normalized,
              eventIndex: persisted.lastEventIndex,
            };
          }

          if (sawTerminal) return;
        }

        stream = undefined;
        if (requiresLocalTools) continue;

        throw new StreamEndedWithoutTerminalError(
          run.projection.lastSequenceNumber,
          run.projection.responseId,
        );
      }
    } catch (error) {
      await this.#store.failTurnIfActive(
        run.sessionId,
        run.turnId,
        openAIErrorRecord(error),
      );
      throw error;
    } finally {
      await this.#store.flushTurn(run.sessionId, run.turnId);
    }
  }

  async *#executeLocalTools(
    run: ActiveOpenAIRun,
    calls: readonly ExtractedFunctionCall[],
    signal?: AbortSignal,
  ): AsyncGenerator<
    NormalizedEvent,
    "terminated" | AsyncIterable<JsonObject>
  > {
    if (!this.#webTools) {
      throw new Error(
        "OpenAI response requested unsupported client function execution",
      );
    }

    const priorOutputs = run.prefix.filter(
      (item) => item.type === "function_call_output",
    );
    if (priorOutputs.some(isToolBudgetExceededItem)) {
      const persisted = await this.#store.recordTurnOutput(
        run.sessionId,
        run.turnId,
        {
          ...(run.projection.responseId === undefined
            ? {}
            : { responseId: run.projection.responseId }),
          status: "incomplete",
          items: [...run.prefix, ...run.terminal!.items],
          response: {
            ...run.terminal?.response,
            localTermination: "tool_round_limit",
          },
          interactionIndex: run.interactionIndex,
        },
      );
      run.eventIndex = persisted.lastEventIndex;
      yield {
        kind: "terminal",
        sourceType: "local.tool_round_limit",
        ...(run.projection.responseId === undefined
          ? {}
          : { responseId: run.projection.responseId }),
        eventIndex: run.eventIndex,
        status: "incomplete",
      };
      return "terminated";
    }

    const maxToolRounds =
      this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS;
    const budgetExceeded =
      run.interactionIndex >= maxToolRounds ||
      priorOutputs.length + calls.length > maxToolRounds * TOOL_CALLS_PER_ROUND;

    for (const call of calls) {
      if (signal?.aborted) {
        return yield* this.#abortBetweenInteractions(run);
      }
      const latestMeta = await this.#store.getMetadata(run.sessionId);
      if (latestMeta.activeTurnId !== run.turnId) {
        return "terminated";
      }

      if (run.toolResults.has(call.callId)) continue;

      const parsedArgs = parseToolArguments(call.rawArguments);
      let result: JsonObject;
      if (parsedArgs === undefined) {
        result = {
          ok: false,
          error: {
            code: "arguments",
            message: "Function tool arguments must be a valid JSON object",
          },
        };
      } else if (budgetExceeded) {
        result = {
          ok: false,
          error: {
            code: TOOL_BUDGET_EXCEEDED_CODE,
            message:
              "Local tool budget reached for this turn. Stop calling local web tools and answer directly from the evidence already gathered.",
          },
        };
      } else {
        result = await this.#webTools.execute(
          call.name,
          parsedArgs,
          `${run.sessionId}:${run.turnId}:${run.interactionIndex}:${call.callId}`,
          signal,
        );
      }

      const outputItem: NativeItem = {
        type: "function_call_output",
        call_id: call.callId,
        output: JSON.stringify(result),
      };
      const metadata = await this.#store.recordToolResult(
        run.sessionId,
        run.turnId,
        run.interactionIndex,
        call.callId,
        outputItem,
      );
      run.eventIndex = metadata.lastEventIndex;
      run.toolResults.set(call.callId, outputItem);

      yield {
        kind: "tool",
        sourceType: "local.tool.result",
        eventIndex: run.eventIndex,
        itemId: call.itemId,
        callId: call.callId,
        toolType: "function_result",
        name: call.name,
        status: result.ok === false ? "failed" : "completed",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: call.name,
          ...(parsedArgs ? { arguments: parsedArgs } : {}),
          result,
        }),
      };
    }

    if (signal?.aborted) {
      return yield* this.#abortBetweenInteractions(run);
    }
    const postToolsMeta = await this.#store.getMetadata(run.sessionId);
    if (postToolsMeta.activeTurnId !== run.turnId) {
      return "terminated";
    }

    const completed = [
      ...run.terminal!.items,
      ...calls.map((call) => run.toolResults.get(call.callId)!),
    ];
    run.prefix = [...run.prefix, ...completed];
    run.interactionIndex += 1;

    const nextInput = [
      ...run.baseInput,
      ...(run.prefix as unknown as ResponseInputItem[]),
    ];
    const nextRequest = requestFromSnapshot(
      run.configuration,
      nextInput,
      run.background,
    );
    const nextConfiguration = snapshotRunConfiguration(
      nextRequest,
      run.configuration.foldedThroughTurnId,
    );
    const metadata = await this.#store.beginInteraction(
      run.sessionId,
      run.turnId,
      run.interactionIndex,
      run.prefix,
      nextConfiguration,
    );
    run.eventIndex = metadata.lastEventIndex;
    run.configuration = nextConfiguration;
    run.projection = createResponseProjection();
    run.terminal = undefined;
    run.toolResults.clear();

    return await this.#openContinuation(nextRequest, signal);
  }

  async *#abortBetweenInteractions(
    run: ActiveOpenAIRun,
  ): AsyncGenerator<NormalizedEvent, "terminated"> {
    const current = await this.#store.getMetadata(run.sessionId);
    if (current.activeTurnId === run.turnId) {
      const persisted = await this.#store.recordTurnOutput(
        run.sessionId,
        run.turnId,
        {
          ...(run.projection.responseId === undefined
            ? {}
            : { responseId: run.projection.responseId }),
          status: "cancelled",
          items: [
            ...run.prefix,
            ...(run.terminal?.items ?? []),
            ...run.toolResults.values(),
          ],
          response: { localStop: true },
          interactionIndex: run.interactionIndex,
        },
      );
      yield {
        kind: "terminal",
        sourceType: "local.abort",
        ...(run.projection.responseId === undefined
          ? {}
          : { responseId: run.projection.responseId }),
        eventIndex: persisted.lastEventIndex,
        status: "cancelled",
      };
    }
    return "terminated";
  }

  async #openContinuation(
    request: ResponseCreateParamsStreaming,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    let attempts = 0;
    while (true) {
      signal?.throwIfAborted();
      try {
        return await this.#transport.create(request, signal);
      } catch (error) {
        if (
          !signal?.aborted &&
          attempts < 2 &&
          isTransientContinuationError(error)
        ) {
          await delay(1000 * 2 ** attempts, undefined, { signal });
          attempts += 1;
          continue;
        }
        throw error;
      }
    }
  }

  async #prepareTurn(
    sessionId: string,
    history: ResponseInputItem[],
    newItems: ResponseInputItem[],
    options: StatelessRequestOptions,
    background: boolean,
    lineage: TurnLineage,
    turnId: string,
    signal?: AbortSignal,
  ): Promise<PreparedTurn> {
    const request = buildStatelessResponseRequest(
      history,
      newItems,
      options,
      background,
    );
    const configuration = snapshotRunConfiguration(
      request,
      options.foldedThroughTurnId,
    );
    await this.#store.beginTurn(
      sessionId,
      turnId,
      newItems as unknown as NativeItem[],
      configuration,
      lineage,
    );

    try {
      return {
        stream: await this.#transport.create(request, signal),
        turnId,
        background,
        baseInput: [...history, ...newItems],
        configuration,
      };
    } catch (error) {
      await this.#store.abortTurnIfActive(
        sessionId,
        turnId,
        openAIErrorRecord(error),
      );
      throw error;
    }
  }
}
