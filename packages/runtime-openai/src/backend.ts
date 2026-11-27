import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  Tool,
} from "openai/resources/responses/responses";

import {
  buildFoldedHistoryFromTurns,
  ConsumerDetachedError,
  createTurnExecutionController,
  DEFAULT_PREEMPT_FALLBACK_NOTE,
  isJsonObject,
  latestCompletedTurnIdFromTurns,
  normalizeLocalToolHost,
  normalizeSteerNativeItems,
  normalizeTokenUsage,
  renderHistoryAtWatermark,
  resolveTurns,
  RunInterruptedError,
  toErrorRecord,
  TurnStateMachine,
  unpackAttachOptions,
  type BackendAttachOptions,
  type BackendStartOptions,
  type JsonObject,
  type LegacyToolExecutorLike,
  type LocalToolHost,
  type NativeItem,
  type NormalizedEvent,
  type RunBackend,
  type RunConfigurationSnapshot,
  type RunScopedToolContext,
  type RunSession,
  type TerminalNormalizedEvent,
  type TerminalStatus,
  type TurnExecution,
  type TurnExecutionController,
  type TurnLineage,
} from "@mas-chat/protocol";

import {
  ForegroundResponseNotCancellableError,
  ForegroundResponseNotResumableError,
  StreamEndedWithoutTerminalError,
} from "./errors.js";
import {
  executeOpenAILocalToolStep,
  type ActiveOpenAIRun,
} from "./local-tool-runner.js";
import {
  acceptCancellation,
  createResponseProjection,
  extractFunctionCalls,
  partialItemsFromProjection,
  reduceResponseEvent,
  restoreOpenAIState,
  serializeOpenAIState,
  type ResponseProjection,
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

interface PreparedTurn {
  background: boolean;
  baseInput: ResponseInputItem[];
  configuration: RunConfigurationSnapshot;
  stream: AsyncIterable<JsonObject>;
  turnId: string;
}

function countVisibleMessageChars(items: readonly NativeItem[]): number {
  let total = 0;
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isJsonObject(part) && typeof part.text === "string") {
        total += part.text.length;
      }
    }
  }
  return total;
}

function openAIErrorRecord(error: unknown): JsonObject {
  const base = toErrorRecord(error);
  if (!(error instanceof Error)) return base;
  const diagnostic = error as Error & {
    eventKeys?: unknown;
    eventType?: unknown;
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

function restoreActiveTurn(
  session: RunSession,
  toolHost: LocalToolHost | undefined,
  maxToolRounds: number,
  toolContext: RunScopedToolContext | undefined,
): ActiveOpenAIRun {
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
    maxToolRounds,
    prefix: [...inflight.prefix],
    projection,
    terminal: restored.terminal,
    toolContext,
    toolHost,
    toolResults,
  };
}

export class OpenAIBackend implements RunBackend {
  readonly #store: OpenAIRunStore;
  readonly #transport: ResponsesTransport;
  readonly #settings: Readonly<OpenAIRequestSettings>;
  readonly #turnId: () => string;
  readonly #defaultToolHost: LocalToolHost | undefined;

  constructor(
    store: OpenAIRunStore,
    transport: ResponsesTransport,
    settings: Readonly<OpenAIRequestSettings> = {},
    turnId: () => string = randomUUID,
    toolHost?: LocalToolHost | LegacyToolExecutorLike,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#settings = settings;
    this.#turnId = turnId;
    this.#defaultToolHost = normalizeLocalToolHost(
      toolHost,
      settings.localToolDefinitions,
    );
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ role: "user", content: prompt }];
  }

  #resolveRunToolHost(
    override: LocalToolHost | null | undefined,
  ): LocalToolHost | undefined {
    if (override === null) return undefined;
    if (override !== undefined) return normalizeLocalToolHost(override);
    return this.#defaultToolHost;
  }

  start(items: NativeItem[], options: BackendStartOptions): TurnExecution {
    const machine = new TurnStateMachine({ phase: "PREPARING" });
    return createTurnExecutionController(machine, options.signal, (ctx) =>
      this.#driveStart(items, options, ctx),
    ).execution;
  }

  attach(
    session: RunSession,
    rawOptions?: AbortSignal | BackendAttachOptions,
  ): TurnExecution {
    const options = unpackAttachOptions(rawOptions);
    const inflight = session.inflight;
    const machine = new TurnStateMachine({
      phase: "STEP_QUEUED_OR_THINKING",
      turnId: session.metadata.activeTurnId,
      interactionIndex: inflight?.interactionIndex ?? 0,
      ...(session.metadata.responseId === undefined
        ? {}
        : { responseId: session.metadata.responseId }),
      visibleChars: inflight
        ? countVisibleMessageChars(inflight.reducedItems)
        : 0,
    });
    return createTurnExecutionController(machine, options.signal, (ctx) =>
      this.#driveAttach(session, options, ctx),
    ).execution;
  }

  cancel(session: RunSession): Promise<NormalizedEvent> {
    return this.cancelOrphaned(session);
  }

  async cancelOrphaned(session: RunSession): Promise<NormalizedEvent> {
    const { metadata } = session;
    const { sessionId } = metadata;
    if (metadata.activeTurnId === undefined || !session.inflight) {
      throw new Error(`Session ${sessionId} has no cancellable response`);
    }

    const run = restoreActiveTurn(
      session,
      this.#defaultToolHost,
      this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
      undefined,
    );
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

  async #driveStart(
    initialItems: NativeItem[],
    options: BackendStartOptions,
    ctx: TurnExecutionController,
  ): Promise<void> {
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
    const effectiveToolHost = this.#resolveRunToolHost(options.toolHost);
    const maxToolRounds =
      options.maxToolRounds ??
      this.#settings.maxToolRounds ??
      DEFAULT_MAX_LOCAL_TOOL_ROUNDS;

    const localToolDefinitions =
      options.toolHost === null
        ? []
        : options.toolHost !== undefined
          ? (effectiveToolHost?.definitions ?? [])
          : (this.#settings.localToolDefinitions ??
            effectiveToolHost?.definitions ??
            []);

    const requestOptions: StatelessRequestOptions = {
      ...this.#settings,
      localToolDefinitions,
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

    let currentItems = initialItems as unknown as ResponseInputItem[];
    let currentLineage: TurnLineage = {
      parentTurnId,
      ...(options.fork === undefined ? {} : { fork: options.fork }),
    };
    let preallocatedTurnId: string | undefined;

    while (true) {
      if (
        ctx.phase() === "CANCELLING_TURN" &&
        ctx.machine.coalescingInput === undefined
      ) {
        ctx.resolveAbortedTurn("cancelled");
        return;
      }

      const candidateTurnId = preallocatedTurnId ?? this.#turnId();
      preallocatedTurnId = undefined;
      ctx.machine.turnStarted(candidateTurnId, 0);

      let prepared: PreparedTurn;
      try {
        prepared = await this.#prepareTurn(
          sessionId,
          history,
          currentItems,
          requestOptions,
          true,
          currentLineage,
          candidateTurnId,
          ctx.stepSignal(),
        );
      } catch (error) {
        if (ctx.machine.coalescingInput !== undefined) {
          const merged = [...ctx.machine.coalescingInput];
          currentItems = merged as unknown as ResponseInputItem[];
          currentLineage = {
            parentTurnId,
            fork: { kind: "coalesce", sourceTurnId: candidateTurnId },
          };
          const replacementTurnId = this.#turnId();
          preallocatedTurnId = replacementTurnId;
          ctx.resolveCoalescedRestart(replacementTurnId, merged, 0);
          continue;
        }
        if (ctx.phase() === "CANCELLING_TURN" && ctx.hasAbortWaiters()) {
          ctx.resolveAbortedTurn("cancelled");
          return;
        }
        if (
          this.#settings.backgroundFallback !== "on_unsupported" ||
          !isUnsupportedBackgroundError(error)
        ) {
          ctx.machine.markTerminal("failed");
          throw error;
        }
        const fallbackTurnId = this.#turnId();
        ctx.machine.turnStarted(fallbackTurnId, 0);
        prepared = await this.#prepareTurn(
          sessionId,
          history,
          currentItems,
          requestOptions,
          false,
          {
            parentTurnId,
            fork: {
              kind: "transport_fallback",
              sourceTurnId: candidateTurnId,
            },
          },
          fallbackTurnId,
          ctx.stepSignal(),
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
        maxToolRounds,
        prefix: [],
        projection: createResponseProjection(),
        terminal: undefined,
        toolContext: options.toolContext,
        toolHost: effectiveToolHost,
        toolResults: new Map(),
      };

      const outcome = await this.#consume(run, prepared.stream, ctx);
      if (outcome.kind === "coalesce_restart") {
        currentItems = outcome.mergedInput as unknown as ResponseInputItem[];
        currentLineage = {
          parentTurnId,
          fork: { kind: "coalesce", sourceTurnId: run.turnId },
        };
        const replacementTurnId = this.#turnId();
        preallocatedTurnId = replacementTurnId;
        ctx.resolveCoalescedRestart(replacementTurnId, outcome.mergedInput, 0);
        continue;
      }
      return;
    }
  }

  async #driveAttach(
    session: RunSession,
    options: BackendAttachOptions,
    ctx: TurnExecutionController,
  ): Promise<void> {
    const { metadata } = session;
    const { sessionId } = metadata;
    if (metadata.activeTurnId === undefined || !session.inflight) {
      throw new Error(`Session ${sessionId} has no resumable response`);
    }

    const effectiveToolHost = this.#resolveRunToolHost(options.toolHost);
    const maxToolRounds =
      options.maxToolRounds ??
      this.#settings.maxToolRounds ??
      DEFAULT_MAX_LOCAL_TOOL_ROUNDS;

    const run = restoreActiveTurn(
      session,
      effectiveToolHost,
      maxToolRounds,
      options.toolContext,
    );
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
      ctx.machine.markTerminal(run.terminal.status);
      return;
    }

    if (!run.background) {
      ctx.machine.markTerminal("failed");
      throw new ForegroundResponseNotResumableError(sessionId);
    }

    if (pendingCalls.length > 0) {
      await this.#consume(run, undefined, ctx);
      return;
    }

    const responseId = metadata.responseId ?? run.projection.responseId;
    if (responseId === undefined) {
      ctx.machine.markTerminal("failed");
      throw new Error(`Session ${sessionId} has no resumable response`);
    }

    const stream = await this.#transport.resume(
      responseId,
      run.projection.lastSequenceNumber,
      ctx.stepSignal(),
    );
    await this.#consume(run, stream, ctx);
  }

  async #consume(
    run: ActiveOpenAIRun,
    initialStream: AsyncIterable<JsonObject> | undefined,
    ctx: TurnExecutionController,
  ): Promise<
    | { readonly kind: "completed" }
    | { readonly kind: "coalesce_restart"; readonly mergedInput: NativeItem[] }
  > {
    let stream = initialStream;

    try {
      while (true) {
        if (ctx.machine.coalescingInput !== undefined) {
          return await this.#finalizeCoalescedAttempt(run, ctx);
        }
        if (ctx.phase() === "CANCELLING_TURN") {
          await this.#finalizeAbortedTurn(run, ctx);
          return { kind: "completed" };
        }
        if (ctx.phase() === "PREEMPTING_STEP") {
          stream = await this.#preemptActiveStreamStep(run, ctx);
          continue;
        }

        if (run.terminal !== undefined) {
          const calls =
            run.terminal.status === "completed"
              ? extractFunctionCalls(run.terminal.items)
              : [];
          if (calls.length === 0) {
            if (
              run.terminal.status === "completed" &&
              ctx.machine.pendingSteerCount > 0
            ) {
              stream = await this.#continueWithSteerOnly(
                run,
                run.terminal.items,
                ctx,
              );
              continue;
            }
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
            ctx.machine.markTerminal(run.terminal.status);
            return { kind: "completed" };
          }

          const nextStream = await executeOpenAILocalToolStep(
            run,
            calls,
            ctx,
            {
              store: this.#store,
              requestFromSnapshot,
              finalizeAbortedTurn: () => this.#finalizeAbortedTurn(run, ctx),
              abortBetweenInteractions: () =>
                this.#abortBetweenInteractions(run, ctx),
              openContinuation: (req) => this.#openContinuation(req, ctx),
            },
          );
          if (nextStream === "terminated") {
            return { kind: "completed" };
          }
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
        let interruptedMidStream = false;

        try {
          for await (const event of stream) {
            if (
              ctx.machine.coalescingInput !== undefined ||
              ctx.phase() === "CANCELLING_TURN" ||
              ctx.phase() === "PREEMPTING_STEP"
            ) {
              interruptedMidStream = true;
              break;
            }

            const result = reduceResponseEvent(run.projection, event);
            run.projection = result.state;
            if (result.duplicate || result.ignored) continue;

            const responseId = run.projection.responseId!;
            ctx.machine.responseIdAssigned(responseId);

            for (const normalized of result.normalized) {
              if (
                normalized.kind === "assistant_text" &&
                normalized.delta &&
                normalized.delta.length > 0
              ) {
                ctx.machine.visibleTextDelta(normalized.delta.length);
              }
            }
            if (
              result.terminal &&
              ctx.machine.inspect().visibleChars === 0
            ) {
              const terminalVisible = countVisibleMessageChars(
                result.terminal.items,
              );
              if (terminalVisible > 0) {
                ctx.machine.visibleTextDelta(terminalVisible);
              }
            }

            const functionCalls =
              result.terminal?.status === "completed"
                ? extractFunctionCalls(result.terminal.items)
                : [];

            if (functionCalls.length > 0) {
              if (!run.toolHost) {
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
                  await ctx.channel.emit({
                    kind: "lifecycle",
                    sourceType: normalized.sourceType,
                    responseId,
                    eventIndex: persisted.lastEventIndex,
                    ...(normalized.sequenceNumber === undefined
                      ? {}
                      : { sequenceNumber: normalized.sequenceNumber }),
                    status: "in_progress",
                  });
                } else {
                  await ctx.channel.emit({
                    ...normalized,
                    eventIndex: persisted.lastEventIndex,
                  });
                }
              }
              requiresLocalTools = true;
              break;
            }

            const hasQueuedSteerOnCompletedStep =
              result.terminal?.status === "completed" &&
              ctx.machine.pendingSteerCount > 0 &&
              ctx.phase() !== "CANCELLING_TURN";

            if (hasQueuedSteerOnCompletedStep) {
              run.terminal = result.terminal;
              const stepUsage = normalizeTokenUsage(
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
                    result.terminal,
                  ),
                  ...(stepUsage === undefined ? {} : { usage: stepUsage }),
                  flush: true,
                  ...(result.unsequenced
                    ? {}
                    : { sequenceNumber: run.projection.lastSequenceNumber }),
                },
              );
              run.eventIndex = persisted.lastEventIndex;

              for (const normalized of result.normalized) {
                if (normalized.kind === "terminal") {
                  await ctx.channel.emit({
                    kind: "lifecycle",
                    sourceType: normalized.sourceType,
                    responseId,
                    eventIndex: persisted.lastEventIndex,
                    ...(normalized.sequenceNumber === undefined
                      ? {}
                      : { sequenceNumber: normalized.sequenceNumber }),
                    status: "in_progress",
                  });
                } else {
                  await ctx.channel.emit({
                    ...normalized,
                    eventIndex: persisted.lastEventIndex,
                  });
                }
              }
              requiresLocalTools = true;
              break;
            }

            const liveItems =
              result.terminal?.items ??
              partialItemsFromProjection(run.projection);
            const stepUsage = normalizeTokenUsage(
              run.projection.usage,
              "openai",
            );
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
              ctx.machine.markTerminal(result.terminal.status);
              sawTerminal = true;
            }

            if (result.error) throw result.error;

            for (const normalized of result.normalized) {
              await ctx.channel.emit({
                ...normalized,
                eventIndex: persisted.lastEventIndex,
              });
            }

            if (sawTerminal) return { kind: "completed" };

            if (
              ctx.machine.coalescingInput !== undefined ||
              ctx.phase() === "CANCELLING_TURN" ||
              ctx.phase() === "PREEMPTING_STEP"
            ) {
              interruptedMidStream = true;
              break;
            }
          }
        } catch (streamErr) {
          if (streamErr instanceof ConsumerDetachedError) {
            throw streamErr;
          }
          if (ctx.machine.coalescingInput !== undefined) {
            return await this.#finalizeCoalescedAttempt(run, ctx);
          }
          if (ctx.phase() === "CANCELLING_TURN" && ctx.hasAbortWaiters()) {
            await this.#finalizeAbortedTurn(run, ctx);
            return { kind: "completed" };
          }
          if (ctx.phase() === "PREEMPTING_STEP") {
            stream = await this.#preemptActiveStreamStep(run, ctx);
            continue;
          }
          throw streamErr;
        }

        stream = undefined;
        if (interruptedMidStream || requiresLocalTools) continue;

        if (ctx.machine.coalescingInput !== undefined) {
          return await this.#finalizeCoalescedAttempt(run, ctx);
        }
        if (ctx.phase() === "CANCELLING_TURN") {
          await this.#finalizeAbortedTurn(run, ctx);
          return { kind: "completed" };
        }
        if (ctx.phase() === "PREEMPTING_STEP") {
          stream = await this.#preemptActiveStreamStep(run, ctx);
          continue;
        }

        throw new StreamEndedWithoutTerminalError(
          run.projection.lastSequenceNumber,
          run.projection.responseId,
        );
      }
    } catch (error) {
      if (error instanceof ConsumerDetachedError) {
        throw error;
      }
      await this.#store.failTurnIfActive(
        run.sessionId,
        run.turnId,
        openAIErrorRecord(error),
      );
      ctx.settleRemainingWaiters("failed");
      throw error;
    } finally {
      await this.#store.flushTurn(run.sessionId, run.turnId);
    }
  }

  async #finalizeCoalescedAttempt(
    run: ActiveOpenAIRun,
    ctx: TurnExecutionController,
  ): Promise<{
    readonly kind: "coalesce_restart";
    readonly mergedInput: NativeItem[];
  }> {
    const mergedInput = [...(ctx.machine.coalescingInput ?? [])];
    let cancelUsage;
    const responseId = run.projection.responseId;
    if (responseId !== undefined && run.background) {
      try {
        const cancelled = await this.#transport.cancel(responseId);
        cancelUsage = normalizeTokenUsage(cancelled.usage, "openai");
      } catch {
        // Best-effort remote cancel before superseding with coalesced turn.
      }
    }
    const current = await this.#store.getMetadata(run.sessionId);
    if (current.activeTurnId === run.turnId) {
      await this.#store.recordTurnOutput(run.sessionId, run.turnId, {
        ...(responseId === undefined ? {} : { responseId }),
        status: "cancelled",
        items: [],
        response: { localStop: true, coalesced: true },
        interactionIndex: run.interactionIndex,
        ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
      });
    }
    return { kind: "coalesce_restart", mergedInput };
  }

  async #finalizeAbortedTurn(
    run: ActiveOpenAIRun,
    ctx: TurnExecutionController,
  ): Promise<void> {
    const current = await this.#store.getMetadata(run.sessionId);
    if (current.activeTurnId !== run.turnId) {
      const status =
        current.status === "completed" ||
        current.status === "failed" ||
        current.status === "incomplete" ||
        current.status === "cancelled"
          ? current.status
          : "cancelled";
      ctx.resolveAbortedTurn(status);
      return;
    }

    const responseId = run.projection.responseId ?? current.responseId;
    const pendingCalls =
      run.terminal?.status === "completed"
        ? extractFunctionCalls(run.terminal.items)
        : [];
    const canRemoteCancel =
      responseId !== undefined &&
      run.background &&
      pendingCalls.length === 0 &&
      run.terminal === undefined;

    if (canRemoteCancel) {
      try {
        const response = await this.#transport.cancel(responseId);
        const terminal = acceptCancellation(response, responseId);
        const cancellationCalls =
          terminal.status === "completed"
            ? extractFunctionCalls(terminal.items)
            : [];
        const finalStatus: TerminalStatus =
          cancellationCalls.length > 0 ? "cancelled" : terminal.status;
        const cancelUsage = normalizeTokenUsage(response.usage, "openai");
        const persisted = await this.#store.recordTurnOutput(
          run.sessionId,
          run.turnId,
          {
            responseId,
            status: finalStatus,
            items: [...run.prefix, ...terminal.items],
            response,
            interactionIndex: run.interactionIndex,
            ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
          },
        );
        const terminalEvent: TerminalNormalizedEvent = {
          kind: "terminal",
          sourceType: "response.cancel",
          responseId,
          eventIndex: persisted.lastEventIndex,
          ...(run.projection.lastSequenceNumber >= 0
            ? { sequenceNumber: run.projection.lastSequenceNumber }
            : {}),
          status: finalStatus,
        };
        ctx.channel.emitBuffered(terminalEvent);
        ctx.resolveAbortedTurn(finalStatus, terminalEvent);
        return;
      } catch {
        // Fall through to local stop seal if remote cancel fails.
      }
    }

    const partialItems = [
      ...run.prefix,
      ...(run.terminal?.items ?? partialItemsFromProjection(run.projection)),
      ...run.toolResults.values(),
    ];
    const persisted = await this.#store.recordTurnOutput(
      run.sessionId,
      run.turnId,
      {
        ...(responseId === undefined ? {} : { responseId }),
        status: "cancelled",
        items: partialItems,
        response: { localStop: true },
        interactionIndex: run.interactionIndex,
      },
    );
    const terminalEvent: TerminalNormalizedEvent = {
      kind: "terminal",
      sourceType: "local.abort",
      ...(responseId === undefined ? {} : { responseId }),
      eventIndex: persisted.lastEventIndex,
      status: "cancelled",
    };
    ctx.channel.emitBuffered(terminalEvent);
    ctx.resolveAbortedTurn("cancelled", terminalEvent);
  }

  async #preemptActiveStreamStep(
    run: ActiveOpenAIRun,
    ctx: TurnExecutionController,
  ): Promise<AsyncIterable<JsonObject>> {
    const preemptedInteraction = run.interactionIndex;
    const responseId = run.projection.responseId;
    if (responseId !== undefined && run.background) {
      try {
        const cancelled = await this.#transport.cancel(responseId);
        const cancelUsage = normalizeTokenUsage(cancelled.usage, "openai");
        if (cancelUsage !== undefined) {
          const meta = await this.#store.checkpointTurn(
            run.sessionId,
            run.turnId,
            {
              responseId,
              status: "in_progress",
              interactionIndex: run.interactionIndex,
              usage: cancelUsage,
            },
          );
          run.eventIndex = meta.lastEventIndex;
        }
      } catch {
        // Best-effort remote step cancel; prefix from 0..k-1 remains clean.
      }
    }

    ctx.machine.enterStepBoundary();
    const rawSteer = ctx.machine.drainSteerQueue();
    const normalizedSteer = normalizeSteerNativeItems(
      rawSteer,
      "openai",
      DEFAULT_PREEMPT_FALLBACK_NOTE,
    );
    run.prefix = [...run.prefix, ...normalizedSteer];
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

    ctx.rotateStepController();
    ctx.machine.beginNextStep(run.interactionIndex);
    ctx.resolvePreemptedStep(preemptedInteraction);

    return this.#openContinuation(nextRequest, ctx);
  }

  async #continueWithSteerOnly(
    run: ActiveOpenAIRun,
    completedStepItems: readonly NativeItem[],
    ctx: TurnExecutionController,
  ): Promise<AsyncIterable<JsonObject>> {
    ctx.machine.enterStepBoundary();
    const rawSteer = ctx.machine.drainSteerQueue();
    const normalizedSteer = normalizeSteerNativeItems(rawSteer, "openai");
    run.prefix = [...run.prefix, ...completedStepItems, ...normalizedSteer];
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

    ctx.rotateStepController();
    ctx.machine.beginNextStep(run.interactionIndex);
    return this.#openContinuation(nextRequest, ctx);
  }

  async #abortBetweenInteractions(
    run: ActiveOpenAIRun,
    ctx: TurnExecutionController,
  ): Promise<void> {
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
      ctx.machine.markTerminal("cancelled");
      await ctx.channel.emit({
        kind: "terminal",
        sourceType: "local.abort",
        ...(run.projection.responseId === undefined
          ? {}
          : { responseId: run.projection.responseId }),
        eventIndex: persisted.lastEventIndex,
        status: "cancelled",
      });
    }
  }

  async #openContinuation(
    request: ResponseCreateParamsStreaming,
    ctx: TurnExecutionController,
  ): Promise<AsyncIterable<JsonObject>> {
    let attempts = 0;
    while (true) {
      const signal = ctx.stepSignal();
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
