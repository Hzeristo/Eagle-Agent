import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LocalWebTools } from "@mas-chat/web-tools";
import {
  buildNativeHistoryFromTurns,
  describeToolCall,
  isJsonObject,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  RunInterruptedError,
  type BackendStartOptions,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type RunBackend,
  type RunConfigurationSnapshot,
  type RunSession,
  type TerminalStatus,
} from "@mas-chat/protocol";
import {
  geminiFailure,
  GeminiProviderError,
  GeminiRunError,
  type GeminiFailureStage,
} from "./errors.js";
import {
  GeminiAssembler,
  GeminiProtocolError,
  replayTurnJournal,
} from "./reducer.js";
import {
  buildGeminiRequest,
  snapshotGeminiRequest,
  type GeminiRequestSettings,
} from "./request.js";
import type { GeminiRunStore } from "./store.js";
import type { GeminiTransport } from "./transport.js";

export { projectGeminiTurn } from "./projection.js";

export const DEFAULT_MAX_LOCAL_TOOL_ROUNDS = 24;
const TOOL_CALLS_PER_ROUND = 4;
const TOOL_BUDGET_EXCEEDED_CODE = "tool_budget_exceeded";

function isToolBudgetExceeded(step: NativeItem): boolean {
  if (step.type !== "function_result" || !isJsonObject(step.result)) {
    return false;
  }
  const error = step.result.error;
  return isJsonObject(error) && error.code === TOOL_BUDGET_EXCEEDED_CODE;
}

interface ActiveRun {
  assembler: GeminiAssembler;
  cursor: string | undefined;
  eventIndex: number;
  interactionIndex: number;
  prefix: NativeItem[];
  request: ReturnType<typeof buildGeminiRequest>;
  sessionId: string;
  toolResults: Map<string, NativeItem>;
  turnId: string;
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

/** Single-pass trusted restoration of an active Gemini turn from the journal. */
function restoreActiveRun(session: RunSession): ActiveRun {
  const { sessionId, activeTurnId, lastEventIndex } = session.metadata;
  const turnId = activeTurnId!;
  const { records } = session;
  const turns = resolveTurns(records);
  const turn = turns.find((candidate) => candidate.input.turnId === turnId)!;
  const hasContinuation = records.some(
    (record) => record.kind === "interaction.input" && record.turnId === turnId,
  );
  const initialInput = hasContinuation
    ? undefined
    : [
        ...buildNativeHistoryFromTurns(turns, turn.parentTurnId),
        ...turn.input.items,
      ];
  const { assembler, continuation, cursor, prefix, toolResults } =
    replayTurnJournal(turn, records, initialInput);
  const configuration = continuation
    ? continuation.configuration
    : turn.input.configuration;

  return {
    sessionId,
    turnId,
    assembler,
    eventIndex: lastEventIndex,
    cursor,
    interactionIndex: continuation ? continuation.interactionIndex : 0,
    prefix,
    request: requestFromSnapshot(configuration, assembler.submittedInput),
    toolResults,
  };
}

export class GeminiBackend implements RunBackend {
  readonly #store: GeminiRunStore;
  readonly #transport: GeminiTransport;
  readonly #ids: () => string;
  readonly #settings: Readonly<GeminiRequestSettings>;
  readonly #webTools: LocalWebTools | undefined;

  constructor(
    store: GeminiRunStore,
    transport: GeminiTransport,
    ids: () => string = randomUUID,
    settings: Readonly<GeminiRequestSettings> = {},
    webTools?: LocalWebTools,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#ids = ids;
    this.#settings = settings;
    this.#webTools = webTools;
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ type: "user_input", content: [{ type: "text", text: prompt }] }];
  }

  async *start(
    input: NativeItem[],
    options: BackendStartOptions,
  ): AsyncGenerator<NormalizedEvent> {
    const { session, signal } = options;
    const {
      metadata: { sessionId },
      records,
    } = session;
    const turns = resolveTurns(records);
    const head =
      options.parentTurnId === undefined
        ? latestCompletedTurnIdFromTurns(turns)
        : options.parentTurnId;
    const request = buildGeminiRequest(
      buildNativeHistoryFromTurns(turns, head),
      input,
      {
        ...this.#settings,
        ...(options.developerPrompt === undefined
          ? {}
          : { developerPrompt: options.developerPrompt }),
        ...(options.sessionFollowingInstruction === undefined
          ? {}
          : { sessionFollowingInstruction: options.sessionFollowingInstruction }),
      },
    );
    const turnId = this.#ids();
    await this.#store.beginTurn(
      sessionId,
      turnId,
      input,
      snapshotGeminiRequest(request, this.#settings.idleTimeoutMs),
      { parentTurnId: head, ...(options.fork ? { fork: options.fork } : {}) },
    );
    const run: ActiveRun = {
      sessionId,
      turnId,
      assembler: new GeminiAssembler(
        turnId,
        request.input as unknown as NativeItem[],
      ),
      eventIndex: -1,
      cursor: undefined,
      interactionIndex: 0,
      prefix: [],
      request,
      toolResults: new Map(),
    };
    yield* this.#consume(
      run,
      () => this.#transport.create(request, signal),
      signal,
    );
  }

  async *attach(
    session: RunSession,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    const { activeTurnId, responseId } = session.metadata;
    if (!activeTurnId || !responseId) {
      throw new GeminiProtocolError("Session has no resumable Gemini task");
    }
    const input = session.records.find(
      (record) => record.kind === "turn.input" && record.turnId === activeTurnId,
    )!;
    if (input.kind === "turn.input" && !input.configuration.background) {
      throw new GeminiProtocolError(
        "A legacy foreground Gemini turn cannot be resumed",
      );
    }
    yield* this.#consume(restoreActiveRun(session), undefined, signal);
  }

  async cancel(session: RunSession): Promise<NormalizedEvent> {
    const { sessionId, activeTurnId, responseId } = session.metadata;
    const input = session.records.find(
      (record) => record.kind === "turn.input" && record.turnId === activeTurnId,
    );
    if (
      !responseId ||
      (input?.kind === "turn.input" && !input.configuration.background)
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

    const run = restoreActiveRun(session);
    try {
      let response: JsonObject;
      try {
        response = await this.#transport.cancel(responseId);
      } catch (error) {
        // Cancel can lose to completion (or its HTTP response can be lost).
        // Query the existing task before deciding that cancellation failed.
        response = await this.#transport.retrieve(responseId);
        if (response.status === "queued" || response.status === "in_progress") {
          throw error;
        }
      }
      await this.#accept(run, {
        event_type: "interaction.completed",
        interaction: response,
      });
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

  async *#consume(
    run: ActiveRun,
    initial: (() => Promise<AsyncIterable<JsonObject>>) | undefined,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    let stage: GeminiFailureStage = initial ? "request" : "stream";
    let open = initial;
    let failures = 0;

    try {
      // A crash may have occurred after the terminal event fsync but before output commit.
      if (run.assembler.terminal) {
        await this.#commit(run);
        if (run.assembler.diagnostic) {
          yield {
            kind: "error",
            sourceType: "journal.recovered",
            eventIndex: run.eventIndex,
            ...(run.assembler.responseId
              ? { responseId: run.assembler.responseId }
              : {}),
            error: run.assembler.diagnostic,
          };
        }
        yield this.#terminalEvent(run, "journal.recovered");
        return;
      }

      while (true) {
        signal?.throwIfAborted();
        if (run.assembler.requiresAction) {
          stage = "tool";
          const continuation = yield* this.#executeLocalTools(run, signal);
          if (continuation === "terminated") return;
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
              signal?.throwIfAborted();
              const accepted = await this.#accept(run, event);
              if (accepted.length) failures = 0;
              yield* accepted;
              if (run.assembler.terminal) return;
              if (run.assembler.requiresAction) break;
            }
          }
          if (run.assembler.requiresAction) continue;
          if (!run.assembler.responseId) {
            throw new GeminiProtocolError(
              "Gemini stream ended without a task ID or terminal event",
            );
          }

          stage = "stream";
          yield* this.#pollSnapshot(run, signal);
          if (run.assembler.terminal) return;
          if (run.assembler.requiresAction) continue;
          failures = 0;
          await delay(1000, undefined, { signal });
          // Without an opaque event cursor, poll output-only snapshots instead of
          // replaying a cursorless stream and duplicating already accepted deltas.
          open =
            run.cursor === undefined
              ? undefined
              : () =>
                  this.#transport.resume(
                    run.assembler.responseId!,
                    run.cursor,
                    signal,
                  );
        } catch (error) {
          const diagnostic = geminiFailure(error, stage);
          const transient =
            diagnostic.category === "network" ||
            diagnostic.category === "timeout" ||
            diagnostic.status === 429 ||
            (typeof diagnostic.status === "number" && diagnostic.status >= 500);
          if (
            run.assembler.responseId &&
            (transient || error instanceof GeminiProviderError) &&
            !signal?.aborted &&
            failures < 3
          ) {
            await delay(1000 * 2 ** failures++, undefined, { signal });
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
          if (retryableContinuationCreate && !signal?.aborted && failures < 2) {
            await delay(1000 * 2 ** failures++, undefined, { signal });
            open = () => this.#transport.create(run.request, signal);
            stage = "request";
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      yield* this.#handleFailure(run, error, stage, signal);
    }
  }

  async *#executeLocalTools(
    run: ActiveRun,
    signal?: AbortSignal,
  ): AsyncGenerator<
    NormalizedEvent,
    "terminated" | (() => Promise<AsyncIterable<JsonObject>>)
  > {
    if (!this.#webTools) {
      throw new GeminiProtocolError(
        "Gemini requested unsupported client tool execution",
      );
    }
    const calls = run.assembler
      .output()
      .filter((step) => step.type === "function_call");
    if (!calls.length) {
      throw new GeminiProtocolError(
        "Gemini requested client action without a function call",
      );
    }

    const priorResults = run.prefix.filter(
      (step) => step.type === "function_result",
    );
    if (priorResults.some(isToolBudgetExceeded)) {
      run.assembler.markToolRoundLimit();
      await this.#commit(run);
      yield this.#terminalEvent(run, "local.tool_round_limit");
      return "terminated";
    }

    const maxToolRounds =
      this.#settings.maxToolRounds ?? DEFAULT_MAX_LOCAL_TOOL_ROUNDS;
    const budgetExceeded =
      run.interactionIndex >= maxToolRounds ||
      priorResults.length + calls.length > maxToolRounds * TOOL_CALLS_PER_ROUND;

    for (const call of calls) {
      const callId = call.id as string;
      if (run.toolResults.has(callId)) continue;
      const result: JsonObject = budgetExceeded
        ? {
            ok: false,
            error: {
              code: TOOL_BUDGET_EXCEEDED_CODE,
              message:
                "Local tool budget reached for this turn. Stop calling local web tools and answer directly from the evidence already gathered.",
            },
          }
        : await this.#webTools.execute(
            call.name as string,
            call.arguments as JsonObject,
            `${run.sessionId}:${run.turnId}:${run.interactionIndex}:${callId}`,
            signal,
          );
      const item: NativeItem = {
        type: "function_result",
        call_id: callId,
        name: call.name!,
        result,
        is_error: result.ok === false,
      };
      const metadata = await this.#store.recordToolResult(
        run.sessionId,
        run.turnId,
        run.interactionIndex,
        callId,
        item,
      );
      run.eventIndex = metadata.lastEventIndex;
      run.toolResults.set(callId, item);
      const desc = describeToolCall({
        toolType: "function_result",
        ...(typeof call.name === "string" ? { name: call.name } : {}),
        ...(isJsonObject(call.arguments)
          ? { arguments: call.arguments }
          : {}),
        phase: result.ok === false ? "failed" : "done",
        result,
      });
      yield {
        kind: "tool",
        sourceType: "local.tool.result",
        eventIndex: run.eventIndex,
        itemId: `${run.turnId}:tool:${run.interactionIndex}:${callId}`,
        callId: `${run.assembler.streamId}:call:${run.assembler.outputOffset}:${callId}`,
        toolType: "function_result",
        status: result.ok === false ? "failed" : "completed",
        icon: desc.icon,
        title: desc.title,
        ...(desc.detail ? { detail: desc.detail } : {}),
        ...(desc.errorText ? { errorText: desc.errorText } : {}),
      };
    }

    signal?.throwIfAborted();
    const completed = [
      ...run.assembler.output(),
      ...calls.map((call) => run.toolResults.get(call.id as string)!),
    ];
    const request = {
      ...run.request,
      input: [
        ...run.assembler.submittedInput,
        ...completed,
      ] as ReturnType<typeof buildGeminiRequest>["input"],
    };
    run.prefix = [...run.prefix, ...completed];
    run.interactionIndex += 1;
    const metadata = await this.#store.beginInteraction(
      run.sessionId,
      run.turnId,
      run.interactionIndex,
      run.prefix.length,
      request.input as unknown as NativeItem[],
      snapshotGeminiRequest(request, this.#settings.idleTimeoutMs),
    );
    run.eventIndex = metadata.lastEventIndex;
    run.request = request;
    run.cursor = undefined;
    run.toolResults.clear();
    run.assembler = new GeminiAssembler(
      run.turnId,
      request.input as unknown as NativeItem[],
      run.prefix.length,
    );
    return () => this.#transport.create(request, signal);
  }

  async *#pollSnapshot(
    run: ActiveRun,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    // A closed stream is not a failed background task. Retrieve authoritative,
    // output-only state first, including a terminal lost with the connection.
    const response = await this.#transport.retrieve(
      run.assembler.responseId!,
      signal,
    );
    const running =
      response.status === "queued" || response.status === "in_progress";
    // Polling can return the entire input history on every call. An unchanged
    // nonterminal status carries no new application state to journal/publish.
    if (
      !running ||
      response.status !== run.assembler.status ||
      response.id !== run.assembler.responseId
    ) {
      yield* await this.#accept(run, {
        event_type: running
          ? "interaction.status_update"
          : "interaction.completed",
        interaction: response,
      });
    }
  }

  async *#handleFailure(
    run: ActiveRun,
    error: unknown,
    stage: GeminiFailureStage,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    const current = await this.#store.getMetadata(run.sessionId);
    if (current.activeTurnId !== run.turnId) return; // Cancel/completion won the write race.
    const diagnostic = geminiFailure(error, stage);
    if (run.assembler.responseId) {
      // Retain task ownership and its persisted cursor. Never create a replacement
      // request, or mark a still-running remote task as failed, after a read error.
      throw new RunInterruptedError({
        ...diagnostic,
        message: `${diagnostic.message}; Gemini task remains available for attach or cancel`,
      });
    }
    if (signal?.aborted) {
      await this.#store.stopTurn(run.sessionId, run.turnId);
      yield {
        kind: "terminal",
        sourceType: "local.abort",
        eventIndex: run.eventIndex,
        status: "cancelled",
      };
      return;
    }
    await this.#store.failTurnIfActive(run.sessionId, run.turnId, diagnostic);
    throw new GeminiRunError(diagnostic);
  }

  async #accept(run: ActiveRun, event: JsonObject): Promise<NormalizedEvent[]> {
    const { sessionId, turnId, assembler } = run;
    const previousStatus = assembler.status;
    let result;
    try {
      result = assembler.accept(event, run.eventIndex + 1);
    } catch (error) {
      const raw =
        error instanceof GeminiProviderError
          ? { event_type: "error", error: geminiFailure(error, "stream") }
          : event;
      const metadata = await this.#store.recordEvent(
        sessionId,
        turnId,
        assembler.responseId,
        raw,
        {
          status: previousStatus,
          rejected: true,
          interactionIndex: run.interactionIndex,
        },
      );
      run.eventIndex = metadata.lastEventIndex;
      throw error;
    }
    if (result.duplicate) return [];
    try {
      const providerEventId =
        typeof event.event_id === "string" ? event.event_id : undefined;
      const shouldPersistReduced =
        assembler.terminal ||
        assembler.requiresAction ||
        (event.event_type === "step.stop" &&
          assembler.stepType(event.index as number) === "function_call");
      const metadata = await this.#store.recordEvent(
        sessionId,
        turnId,
        assembler.responseId,
        event,
        {
          status: assembler.status,
          interactionIndex: run.interactionIndex,
          ...(providerEventId ? { providerEventId } : {}),
          ...(assembler.diagnostic ? { diagnostic: assembler.diagnostic } : {}),
          ...(shouldPersistReduced ? { reducedItems: assembler.output() } : {}),
        },
      );
      run.eventIndex = metadata.lastEventIndex;
      run.cursor = providerEventId ?? run.cursor;
      if (assembler.terminal) await this.#commit(run);
      return result.events;
    } catch (error) {
      throw new GeminiRunError(geminiFailure(error, "persist"));
    }
  }

  async #commit(run: ActiveRun): Promise<void> {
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

  #terminalEvent(run: ActiveRun, sourceType: string): NormalizedEvent {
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
