import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildFoldedHistoryFromTurns,
  ConsumerDetachedError,
  createTurnExecutionController,
  DEFAULT_PREEMPT_FALLBACK_NOTE,
  latestCompletedTurnIdFromTurns,
  normalizeLocalToolHost,
  normalizeSteerNativeItems,
  normalizeTokenUsage,
  renderHistoryAtWatermark,
  resolveTurns,
  RunInterruptedError,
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
  geminiFailure,
  GeminiProviderError,
  GeminiRunError,
  type GeminiFailureStage,
} from "./errors.js";
import {
  executeGeminiLocalToolStep,
  type ActiveGeminiRun,
} from "./local-tool-runner.js";
import { GeminiAssembler, GeminiProtocolError, stepText } from "./reducer.js";
import {
  buildGeminiRequest,
  snapshotGeminiRequest,
  type GeminiRequestSettings,
} from "./request.js";
import type { GeminiRunStore } from "./store.js";
import type { GeminiTransport } from "./transport.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;

function countGeminiVisibleChars(items: readonly NativeItem[]): number {
  let total = 0;
  for (const step of items) {
    if (step.type === "model_output") {
      total += stepText(step.content).length;
    }
  }
  return total;
}

function requestFromSnapshot(
  configuration: RunConfigurationSnapshot,
  items: NativeItem[],
): ReturnType<typeof buildGeminiRequest> {
  return {
    model: configuration.model,
    input: items as ReturnType<typeof buildGeminiRequest>["input"],
    stream: true,
    store: true,
    background: true,
    generation_config: configuration.generation_config as ReturnType<
      typeof buildGeminiRequest
    >["generation_config"],
    tools: configuration.tools as ReturnType<typeof buildGeminiRequest>["tools"],
    ...(configuration.instructions
      ? { system_instruction: configuration.instructions }
      : {}),
  };
}

/** O(1) trusted restoration of an active Gemini turn from inflight checkpoint. */
function restoreActiveRun(
  session: RunSession,
  toolHost: LocalToolHost | undefined,
  maxToolRounds: number,
  toolContext: RunScopedToolContext | undefined,
): ActiveGeminiRun {
  const {
    metadata: { sessionId },
    records,
    inflight,
  } = session;
  if (!inflight) {
    throw new GeminiProtocolError("Session has no active Gemini turn");
  }
  const turns = resolveTurns(records);
  const baseInput = [
    ...renderHistoryAtWatermark(
      turns,
      "gemini",
      inflight.lineage.parentTurnId,
      inflight.configuration.foldedThroughTurnId,
    ),
    ...inflight.inputItems,
  ];
  const submittedInput = [...baseInput, ...inflight.prefix];
  const assembler = GeminiAssembler.fromCheckpoint(
    inflight.turnId,
    submittedInput,
    inflight.prefix.length,
    inflight.providerState,
  );
  const toolResults = new Map<string, NativeItem>(
    inflight.toolResults.map((entry) => [entry.callId, entry.item]),
  );

  return {
    sessionId,
    turnId: inflight.turnId,
    assembler,
    baseInput,
    eventIndex: inflight.eventIndex,
    foldedThroughTurnId: inflight.configuration.foldedThroughTurnId,
    cursor: inflight.providerEventId,
    interactionIndex: inflight.interactionIndex,
    maxToolRounds,
    prefix: [...inflight.prefix],
    request: requestFromSnapshot(inflight.configuration, submittedInput),
    toolContext,
    toolHost,
    toolResults,
  };
}

export class GeminiBackend implements RunBackend {
  readonly #store: GeminiRunStore;
  readonly #transport: GeminiTransport;
  readonly #ids: () => string;
  readonly #settings: Readonly<GeminiRequestSettings>;
  readonly #defaultToolHost: LocalToolHost | undefined;

  constructor(
    store: GeminiRunStore,
    transport: GeminiTransport,
    ids: () => string = randomUUID,
    settings: Readonly<GeminiRequestSettings> = {},
    toolHost?: LocalToolHost | LegacyToolExecutorLike,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#ids = ids;
    this.#settings = settings;
    this.#defaultToolHost = normalizeLocalToolHost(
      toolHost,
      settings.localToolDefinitions,
    );
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ type: "user_input", content: [{ type: "text", text: prompt }] }];
  }

  #resolveRunToolHost(
    override: LocalToolHost | null | undefined,
  ): LocalToolHost | undefined {
    if (override === null) return undefined;
    if (override !== undefined) return normalizeLocalToolHost(override);
    return this.#defaultToolHost;
  }

  start(input: NativeItem[], options: BackendStartOptions): TurnExecution {
    const machine = new TurnStateMachine({ phase: "PREPARING" });
    return createTurnExecutionController(machine, options.signal, (ctx) =>
      this.#driveStart(input, options, ctx),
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
        ? countGeminiVisibleChars(inflight.reducedItems)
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
    const { sessionId, activeTurnId, responseId } = session.metadata;
    if (
      !responseId ||
      (session.inflight && !session.inflight.configuration.background)
    ) {
      const current = activeTurnId
        ? await this.#store.stopTurn(sessionId, activeTurnId)
        : session.metadata;
      return {
        kind: "terminal",
        sourceType: "local.abort",
        eventIndex: current.lastEventIndex,
        status: current.status as TerminalStatus,
      };
    }

    const run = restoreActiveRun(
      session,
      this.#defaultToolHost,
      this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS,
      undefined,
    );
    try {
      let response: JsonObject;
      try {
        response = await this.#transport.cancel(responseId);
      } catch (error) {
        response = await this.#transport.retrieve(responseId);
        if (response.status === "queued" || response.status === "in_progress") {
          throw error;
        }
      }
      await this.#accept(
        run,
        {
          event_type: "interaction.completed",
          interaction: response,
        },
        undefined,
      );
      return this.#terminalEvent(run, "interaction.cancel");
    } catch (error) {
      const current = await this.#store.getMetadata(sessionId);
      if (current.activeTurnId !== activeTurnId) {
        const raceResponseId = current.responseId ?? run.assembler.responseId;
        return {
          kind: "terminal",
          sourceType: "interaction.cancel.race",
          ...(raceResponseId ? { responseId: raceResponseId } : {}),
          eventIndex: current.lastEventIndex,
          status: current.status as TerminalStatus,
        };
      }
      if ((current.interactionIndex ?? 0) !== run.interactionIndex) {
        throw new RunInterruptedError({
          name: "GeminiRunError",
          category: "concurrency",
          stage: "stream",
          message:
            "Gemini advanced to another interaction during cancellation; retry cancellation of the current task",
        });
      }
      throw new RunInterruptedError(geminiFailure(error, "stream"));
    }
  }

  async #driveStart(
    initialInput: NativeItem[],
    options: BackendStartOptions,
    ctx: TurnExecutionController,
  ): Promise<void> {
    const {
      metadata: { sessionId },
      records,
    } = options.session;
    const turns = resolveTurns(records);
    const head =
      options.parentTurnId === undefined
        ? latestCompletedTurnIdFromTurns(turns)
        : options.parentTurnId;
    const folded = buildFoldedHistoryFromTurns(
      turns,
      "gemini",
      head,
      options.foldTriggerChars,
    );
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

    let currentInput = initialInput;
    let currentLineage: TurnLineage = {
      parentTurnId: head,
      ...(options.fork ? { fork: options.fork } : {}),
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

      const request = buildGeminiRequest(folded.history, currentInput, {
        ...this.#settings,
        localToolDefinitions,
        ...(options.foldTriggerChars === undefined
          ? {}
          : { foldTriggerChars: options.foldTriggerChars }),
        ...(options.developerPrompt === undefined
          ? {}
          : { developerPrompt: options.developerPrompt }),
        ...(options.sessionFollowingInstruction === undefined
          ? {}
          : {
              sessionFollowingInstruction: options.sessionFollowingInstruction,
            }),
      });
      const turnId = preallocatedTurnId ?? this.#ids();
      preallocatedTurnId = undefined;
      ctx.machine.turnStarted(turnId, 0);
      await this.#store.beginTurn(
        sessionId,
        turnId,
        currentInput,
        snapshotGeminiRequest(
          request,
          this.#settings.idleTimeoutMs,
          folded.foldedThroughTurnId,
        ),
        currentLineage,
      );

      const baseInput = [...folded.history, ...currentInput];
      const run: ActiveGeminiRun = {
        sessionId,
        turnId,
        assembler: new GeminiAssembler(
          turnId,
          request.input as unknown as NativeItem[],
        ),
        baseInput,
        eventIndex: -1,
        foldedThroughTurnId: folded.foldedThroughTurnId,
        cursor: undefined,
        interactionIndex: 0,
        maxToolRounds,
        prefix: [],
        request,
        toolContext: options.toolContext,
        toolHost: effectiveToolHost,
        toolResults: new Map(),
      };

      const outcome = await this.#consume(
        run,
        () => this.#transport.create(request, ctx.stepSignal()),
        ctx,
      );
      if (outcome.kind === "coalesce_restart") {
        currentInput = outcome.mergedInput;
        currentLineage = {
          parentTurnId: head,
          fork: { kind: "coalesce", sourceTurnId: turnId },
        };
        const replacementTurnId = this.#ids();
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
    const { activeTurnId, responseId } = session.metadata;
    if (!activeTurnId || !responseId || !session.inflight) {
      ctx.machine.markTerminal("failed");
      throw new GeminiProtocolError("Session has no resumable Gemini task");
    }
    if (!session.inflight.configuration.background) {
      ctx.machine.markTerminal("failed");
      throw new GeminiProtocolError(
        "A legacy foreground Gemini turn cannot be resumed",
      );
    }
    const effectiveToolHost = this.#resolveRunToolHost(options.toolHost);
    const maxToolRounds =
      options.maxToolRounds ??
      this.#settings.maxToolRounds ??
      DEFAULT_MAX_LOCAL_TOOL_ROUNDS;

    await this.#consume(
      restoreActiveRun(
        session,
        effectiveToolHost,
        maxToolRounds,
        options.toolContext,
      ),
      undefined,
      ctx,
    );
  }

  async #consume(
    run: ActiveGeminiRun,
    initial: (() => Promise<AsyncIterable<JsonObject>>) | undefined,
    ctx: TurnExecutionController,
  ): Promise<
    | { readonly kind: "completed" }
    | { readonly kind: "coalesce_restart"; readonly mergedInput: NativeItem[] }
  > {
    let stage: GeminiFailureStage = initial ? "request" : "stream";
    let open = initial;
    let failures = 0;

    try {
      // A crash may have occurred after the terminal checkpoint flush before output commit.
      if (run.assembler.terminal) {
        await this.#commit(run);
        ctx.machine.markTerminal(run.assembler.status as TerminalStatus);
        if (run.assembler.diagnostic) {
          await ctx.channel.emit({
            kind: "error",
            sourceType: "journal.recovered",
            eventIndex: run.eventIndex,
            ...(run.assembler.responseId
              ? { responseId: run.assembler.responseId }
              : {}),
            error: run.assembler.diagnostic,
          });
        }
        await ctx.channel.emit(this.#terminalEvent(run, "journal.recovered"));
        return { kind: "completed" };
      }

      while (true) {
        if (ctx.machine.coalescingInput !== undefined) {
          return await this.#finalizeCoalescedAttempt(run, ctx);
        }
        if (ctx.phase() === "CANCELLING_TURN") {
          await this.#finalizeAbortedTurn(run, ctx);
          return { kind: "completed" };
        }
        if (ctx.phase() === "PREEMPTING_STEP") {
          open = await this.#preemptActiveStreamStep(run, ctx);
          stage = "request";
          failures = 0;
          continue;
        }

        ctx.callerSignal?.throwIfAborted();

        if (run.assembler.requiresAction) {
          stage = "tool";
          const continuation = await executeGeminiLocalToolStep(run, ctx, {
            store: this.#store,
            idleTimeoutMs: this.#settings.idleTimeoutMs,
            commitTurn: () => this.#commit(run),
            finalizeAbortedTurn: () => this.#finalizeAbortedTurn(run, ctx),
            terminalEvent: (sourceType) => this.#terminalEvent(run, sourceType),
            openCreate: (request) => () =>
              this.#transport.create(request, ctx.stepSignal()),
          });
          if (continuation === "terminated") return { kind: "completed" };
          open = continuation;
          stage = "request";
          failures = 0;
        }

        try {
          if (open) {
            const stream = await open();
            open = undefined;
            stage = "stream";
            for await (const event of stream) {
              if (
                ctx.machine.coalescingInput !== undefined ||
                ctx.phase() === "CANCELLING_TURN" ||
                ctx.phase() === "PREEMPTING_STEP"
              ) {
                break;
              }
              ctx.callerSignal?.throwIfAborted();
              const accepted = await this.#accept(run, event, ctx);
              if (accepted.events.length) failures = 0;
              for (const ev of accepted.events) {
                await ctx.channel.emit(ev);
              }
              if (accepted.continueWithSteer) {
                open = await this.#continueWithSteerOnly(run, ctx);
                stage = "request";
                failures = 0;
                break;
              }
              if (run.assembler.terminal) {
                ctx.machine.markTerminal(
                  run.assembler.status as TerminalStatus,
                );
                return { kind: "completed" };
              }
              if (run.assembler.requiresAction) break;
              if (
                ctx.machine.coalescingInput !== undefined ||
                ctx.phase() === "CANCELLING_TURN" ||
                ctx.phase() === "PREEMPTING_STEP"
              ) {
                break;
              }
            }
          }

          if (
            ctx.machine.coalescingInput !== undefined ||
            ctx.phase() === "CANCELLING_TURN" ||
            ctx.phase() === "PREEMPTING_STEP"
          ) {
            continue;
          }
          if (open) continue;
          if (run.assembler.requiresAction) continue;
          if (!run.assembler.responseId) {
            throw new GeminiProtocolError(
              "Gemini stream ended without a task ID or terminal event",
            );
          }

          stage = "stream";
          const pollContinue = await this.#pollSnapshot(run, ctx);
          if (pollContinue === "continue_steer") {
            open = await this.#continueWithSteerOnly(run, ctx);
            stage = "request";
            failures = 0;
            continue;
          }
          if (run.assembler.terminal) {
            ctx.machine.markTerminal(run.assembler.status as TerminalStatus);
            return { kind: "completed" };
          }
          if (run.assembler.requiresAction) continue;
          failures = 0;
          await delay(1000, undefined, { signal: ctx.stepSignal() });
          open =
            run.cursor === undefined
              ? undefined
              : () =>
                  this.#transport.resume(
                    run.assembler.responseId!,
                    run.cursor,
                    ctx.stepSignal(),
                  );
        } catch (error) {
          if (error instanceof ConsumerDetachedError) {
            throw error;
          }
          if (ctx.machine.coalescingInput !== undefined) {
            return await this.#finalizeCoalescedAttempt(run, ctx);
          }
          if (ctx.phase() === "CANCELLING_TURN" && ctx.hasAbortWaiters()) {
            await this.#finalizeAbortedTurn(run, ctx);
            return { kind: "completed" };
          }
          if (ctx.phase() === "PREEMPTING_STEP") {
            open = await this.#preemptActiveStreamStep(run, ctx);
            stage = "request";
            failures = 0;
            continue;
          }

          const diagnostic = geminiFailure(error, stage);
          const transient =
            diagnostic.category === "network" ||
            diagnostic.category === "timeout" ||
            diagnostic.status === 429 ||
            (typeof diagnostic.status === "number" && diagnostic.status >= 500);
          if (
            run.assembler.responseId &&
            (transient || error instanceof GeminiProviderError) &&
            !ctx.stepSignal()?.aborted &&
            failures < 3
          ) {
            await delay(1000 * 2 ** failures++, undefined, {
              signal: ctx.stepSignal(),
            });
            open = undefined;
            stage = "stream";
            continue;
          }
          const retryableContinuationCreate =
            !run.assembler.responseId &&
            run.interactionIndex > 0 &&
            stage === "request" &&
            (diagnostic.category === "network" ||
              diagnostic.category === "timeout" ||
              (typeof diagnostic.status === "number" &&
                diagnostic.status >= 500));
          if (
            retryableContinuationCreate &&
            !ctx.stepSignal()?.aborted &&
            failures < 2
          ) {
            await delay(1000 * 2 ** failures++, undefined, {
              signal: ctx.stepSignal(),
            });
            open = () => this.#transport.create(run.request, ctx.stepSignal());
            stage = "request";
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof ConsumerDetachedError) {
        throw error;
      }
      await this.#handleFailure(run, error, stage, ctx);
      return { kind: "completed" };
    } finally {
      await this.#store.flushTurn(run.sessionId, run.turnId);
    }
  }

  async #finalizeCoalescedAttempt(
    run: ActiveGeminiRun,
    ctx: TurnExecutionController,
  ): Promise<{
    readonly kind: "coalesce_restart";
    readonly mergedInput: NativeItem[];
  }> {
    const mergedInput = [...(ctx.machine.coalescingInput ?? [])];
    let cancelUsage;
    const responseId = run.assembler.responseId;
    if (responseId) {
      try {
        const cancelled = await this.#transport.cancel(responseId);
        cancelUsage = normalizeTokenUsage(cancelled.usage, "gemini");
      } catch {
        // Best-effort remote cancellation before coalesced restart.
      }
    }
    const current = await this.#store.getMetadata(run.sessionId);
    if (current.activeTurnId === run.turnId) {
      await this.#store.recordTurnOutput(run.sessionId, run.turnId, {
        ...(responseId ? { responseId } : {}),
        status: "cancelled",
        items: [],
        response: { localStop: true, coalesced: true },
        interactionIndex: run.interactionIndex,
        ...(cancelUsage === undefined ? {} : { usage: cancelUsage }),
      });
    }
    return {
      kind: "coalesce_restart",
      mergedInput,
    };
  }

  async #finalizeAbortedTurn(
    run: ActiveGeminiRun,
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

    const responseId = run.assembler.responseId ?? current.responseId;
    if (responseId && !run.assembler.requiresAction) {
      try {
        let response: JsonObject;
        try {
          response = await this.#transport.cancel(responseId);
        } catch (error) {
          response = await this.#transport.retrieve(responseId);
          if (
            response.status === "queued" ||
            response.status === "in_progress"
          ) {
            throw error;
          }
        }
        await this.#accept(
          run,
          {
            event_type: "interaction.completed",
            interaction: response,
          },
          undefined,
        );
        const terminalEvent = this.#terminalEvent(
          run,
          "interaction.cancel",
        ) as TerminalNormalizedEvent;
        ctx.channel.emitBuffered(terminalEvent);
        const finalStatus = run.assembler.status as TerminalStatus;
        ctx.resolveAbortedTurn(finalStatus, terminalEvent);
        return;
      } catch {
        // Fall back to local stop seal when remote cancellation is unreachable.
      }
    }

    const stopped = await this.#store.stopTurn(run.sessionId, run.turnId);
    const terminalEvent: TerminalNormalizedEvent = {
      kind: "terminal",
      sourceType: "local.abort",
      ...(responseId ? { responseId } : {}),
      eventIndex: stopped.lastEventIndex,
      status: "cancelled",
    };
    ctx.channel.emitBuffered(terminalEvent);
    ctx.resolveAbortedTurn("cancelled", terminalEvent);
  }

  async #preemptActiveStreamStep(
    run: ActiveGeminiRun,
    ctx: TurnExecutionController,
  ): Promise<() => Promise<AsyncIterable<JsonObject>>> {
    const preemptedInteraction = run.interactionIndex;
    const responseId = run.assembler.responseId;
    if (responseId) {
      try {
        const cancelled = await this.#transport.cancel(responseId);
        const cancelUsage = normalizeTokenUsage(cancelled.usage, "gemini");
        if (cancelUsage !== undefined) {
          const meta = await this.#store.checkpointTurn(
            run.sessionId,
            run.turnId,
            {
              status: "in_progress",
              interactionIndex: run.interactionIndex,
              responseId,
              usage: cancelUsage,
            },
          );
          run.eventIndex = meta.lastEventIndex;
        }
      } catch {
        // Best-effort remote step cancel; 0..k-1 signed prefix stays untouched.
      }
    }

    ctx.machine.enterStepBoundary();
    const rawSteer = ctx.machine.drainSteerQueue();
    const normalizedSteer = normalizeSteerNativeItems(
      rawSteer,
      "gemini",
      DEFAULT_PREEMPT_FALLBACK_NOTE,
    );
    run.prefix = [...run.prefix, ...normalizedSteer];
    run.interactionIndex += 1;

    const nextSubmittedInput = [...run.baseInput, ...run.prefix];
    const request = {
      ...run.request,
      input: nextSubmittedInput as ReturnType<
        typeof buildGeminiRequest
      >["input"],
    };
    const metadata = await this.#store.beginInteraction(
      run.sessionId,
      run.turnId,
      run.interactionIndex,
      run.prefix,
      snapshotGeminiRequest(
        request,
        this.#settings.idleTimeoutMs,
        run.foldedThroughTurnId,
      ),
    );
    run.eventIndex = metadata.lastEventIndex;
    run.request = request;
    run.cursor = undefined;
    run.toolResults.clear();
    run.assembler = new GeminiAssembler(
      run.turnId,
      nextSubmittedInput,
      run.prefix.length,
    );

    ctx.rotateStepController();
    ctx.machine.beginNextStep(run.interactionIndex);
    ctx.resolvePreemptedStep(preemptedInteraction);

    return () => this.#transport.create(request, ctx.stepSignal());
  }

  async #continueWithSteerOnly(
    run: ActiveGeminiRun,
    ctx: TurnExecutionController,
  ): Promise<() => Promise<AsyncIterable<JsonObject>>> {
    ctx.machine.enterStepBoundary();
    const rawSteer = ctx.machine.drainSteerQueue();
    const normalizedSteer = normalizeSteerNativeItems(rawSteer, "gemini");
    run.prefix = [...run.prefix, ...run.assembler.output(), ...normalizedSteer];
    run.interactionIndex += 1;

    const nextSubmittedInput = [...run.baseInput, ...run.prefix];
    const request = {
      ...run.request,
      input: nextSubmittedInput as ReturnType<
        typeof buildGeminiRequest
      >["input"],
    };
    const metadata = await this.#store.beginInteraction(
      run.sessionId,
      run.turnId,
      run.interactionIndex,
      run.prefix,
      snapshotGeminiRequest(
        request,
        this.#settings.idleTimeoutMs,
        run.foldedThroughTurnId,
      ),
    );
    run.eventIndex = metadata.lastEventIndex;
    run.request = request;
    run.cursor = undefined;
    run.toolResults.clear();
    run.assembler = new GeminiAssembler(
      run.turnId,
      nextSubmittedInput,
      run.prefix.length,
    );

    ctx.rotateStepController();
    ctx.machine.beginNextStep(run.interactionIndex);
    return () => this.#transport.create(request, ctx.stepSignal());
  }

  async #pollSnapshot(
    run: ActiveGeminiRun,
    ctx: TurnExecutionController,
  ): Promise<"ok" | "continue_steer"> {
    const response = await this.#transport.retrieve(
      run.assembler.responseId!,
      ctx.stepSignal(),
    );
    const running =
      response.status === "queued" || response.status === "in_progress";
    if (
      !running ||
      response.status !== run.assembler.status ||
      response.id !== run.assembler.responseId
    ) {
      const accepted = await this.#accept(
        run,
        {
          event_type: running
            ? "interaction.status_update"
            : "interaction.completed",
          interaction: response,
        },
        ctx,
      );
      for (const ev of accepted.events) {
        await ctx.channel.emit(ev);
      }
      if (accepted.continueWithSteer) return "continue_steer";
    }
    return "ok";
  }

  async #handleFailure(
    run: ActiveGeminiRun,
    error: unknown,
    stage: GeminiFailureStage,
    ctx: TurnExecutionController,
  ): Promise<void> {
    const current = await this.#store.getMetadata(run.sessionId);
    if (current.activeTurnId !== run.turnId) {
      ctx.settleRemainingWaiters(current.status as TerminalStatus);
      return;
    }
    const diagnostic = geminiFailure(error, stage);
    if (run.assembler.responseId) {
      ctx.settleRemainingWaiters("failed");
      throw new RunInterruptedError({
        ...diagnostic,
        message: `${diagnostic.message}; Gemini task remains available for attach or cancel`,
      });
    }
    if (ctx.callerSignal?.aborted) {
      await this.#store.stopTurn(run.sessionId, run.turnId);
      ctx.settleRemainingWaiters("cancelled");
      await ctx.channel.emit({
        kind: "terminal",
        sourceType: "local.abort",
        eventIndex: run.eventIndex,
        status: "cancelled",
      });
      return;
    }
    await this.#store.failTurnIfActive(run.sessionId, run.turnId, diagnostic);
    ctx.settleRemainingWaiters("failed");
    throw new GeminiRunError(diagnostic);
  }

  async #accept(
    run: ActiveGeminiRun,
    event: JsonObject,
    ctx: TurnExecutionController | undefined,
  ): Promise<{ continueWithSteer: boolean; events: NormalizedEvent[] }> {
    const { sessionId, turnId, assembler } = run;
    const previousStatus = assembler.status;
    let result;
    try {
      result = assembler.accept(event, run.eventIndex + 1);
    } catch (error) {
      const sanitizedDiagnostic = geminiFailure(error, "stream");
      const metadata = await this.#store.checkpointTurn(sessionId, turnId, {
        status: previousStatus,
        interactionIndex: run.interactionIndex,
        ...(assembler.responseId ? { responseId: assembler.responseId } : {}),
        diagnostic: sanitizedDiagnostic,
        reducedItems: assembler.output(),
        providerState: assembler.toCheckpoint(),
        flush: true,
      });
      run.eventIndex = metadata.lastEventIndex;
      throw error;
    }
    if (result.duplicate) return { continueWithSteer: false, events: [] };

    if (ctx && assembler.responseId) {
      ctx.machine.responseIdAssigned(assembler.responseId);
    }
    if (ctx) {
      for (const ev of result.events) {
        if (ev.kind === "assistant_text" && ev.delta && ev.delta.length > 0) {
          ctx.machine.visibleTextDelta(ev.delta.length);
        }
      }
    }

    const continueWithSteer =
      ctx !== undefined &&
      assembler.terminal &&
      assembler.status === "completed" &&
      ctx.machine.pendingSteerCount > 0 &&
      ctx.phase() !== "CANCELLING_TURN";

    try {
      const providerEventId =
        typeof event.event_id === "string" ? event.event_id : undefined;
      const shouldFlush = assembler.terminal || assembler.requiresAction;
      const metadata = await this.#store.checkpointTurn(sessionId, turnId, {
        status: continueWithSteer ? "in_progress" : assembler.status,
        interactionIndex: run.interactionIndex,
        ...(assembler.responseId ? { responseId: assembler.responseId } : {}),
        ...(providerEventId ? { providerEventId } : {}),
        ...(assembler.diagnostic ? { diagnostic: assembler.diagnostic } : {}),
        ...(assembler.usage ? { usage: assembler.usage } : {}),
        reducedItems: assembler.output(),
        providerState: assembler.toCheckpoint(),
        ...(shouldFlush ? { flush: true } : {}),
      });
      run.eventIndex = metadata.lastEventIndex;
      run.cursor = providerEventId ?? run.cursor;

      if (continueWithSteer) {
        const adjusted = result.events.map((ev): NormalizedEvent =>
          ev.kind === "terminal"
            ? {
                kind: "lifecycle",
                sourceType: ev.sourceType,
                ...(ev.responseId ? { responseId: ev.responseId } : {}),
                ...(ev.eventIndex === undefined
                  ? {}
                  : { eventIndex: ev.eventIndex }),
                status: "in_progress",
              }
            : ev,
        );
        return { continueWithSteer: true, events: adjusted };
      }

      if (assembler.terminal) await this.#commit(run);
      return { continueWithSteer: false, events: result.events };
    } catch (error) {
      throw new GeminiRunError(geminiFailure(error, "persist"));
    }
  }

  async #commit(run: ActiveGeminiRun): Promise<void> {
    await this.#store.recordTurnOutput(run.sessionId, run.turnId, {
      ...(run.assembler.responseId
        ? { responseId: run.assembler.responseId }
        : {}),
      status: run.assembler.status as TerminalStatus,
      items: [
        ...run.prefix,
        ...run.assembler.output(),
        ...run.toolResults.values(),
      ],
      ...(run.assembler.response ? { response: run.assembler.response } : {}),
      interactionIndex: run.interactionIndex,
    });
  }

  #terminalEvent(run: ActiveGeminiRun, sourceType: string): NormalizedEvent {
    return {
      kind: "terminal",
      sourceType,
      ...(run.assembler.responseId
        ? { responseId: run.assembler.responseId }
        : {}),
      eventIndex: run.eventIndex,
      status: run.assembler.status as TerminalStatus,
    };
  }
}
