import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LocalWebTools } from "@mas-chat/web-tools";
import {
  latestCompletedTurnId,
  buildNativeHistory,
  RunInterruptedError,
  type BackendStartOptions,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type ResolvedTurn,
  type RunBackend,
  type RunSession,
  type RunStore,
  type TerminalStatus,
  type RunConfigurationSnapshot,
} from "@mas-chat/protocol";
import type { GeminiParameters } from "./request.js";
import { GeminiAssembler, GeminiProtocolError } from "./reducer.js";
import { buildGeminiRequest, snapshotGeminiRequest } from "./request.js";
import type { GeminiTransport } from "./transport.js";
import { geminiFailure, GeminiProviderError, GeminiRunError, type GeminiFailureStage } from "./errors.js";
import { projectGeminiTurn } from "./projection.js";
export { projectGeminiTurn } from "./projection.js";

interface ActiveRun {
  sessionId: string;
  turnId: string;
  assembler: GeminiAssembler;
  eventIndex: number;
  cursor: string | undefined;
  interactionIndex: number;
  prefix: NativeItem[];
  request: ReturnType<typeof buildGeminiRequest>;
  toolResults: Map<string, NativeItem>;
}

function requestFromSnapshot(configuration: RunConfigurationSnapshot, items: NativeItem[]): ReturnType<typeof buildGeminiRequest> {
  return { model: configuration.model, input: items as ReturnType<typeof buildGeminiRequest>["input"],
    stream: true, store: true, background: true,
    generation_config: configuration.generation_config as ReturnType<typeof buildGeminiRequest>["generation_config"],
    tools: configuration.tools as ReturnType<typeof buildGeminiRequest>["tools"],
    ...(configuration.instructions ? { system_instruction: configuration.instructions } : {}) };
}

function restoredRun(session: RunSession): ActiveRun {
  const { sessionId, activeTurnId, lastEventIndex } = session.metadata;
  const { records } = session;
  const original = records.find((record) => record.kind === "turn.input" && record.turnId === activeTurnId)!;
  const continuation = records.findLast((record) => record.kind === "interaction.input" && record.turnId === activeTurnId);
  const start = continuation ? records.indexOf(continuation) + 1 : 0;
  const cursor = records.slice(start).findLast((record) =>
    record.kind === "response.event" && record.turnId === activeTurnId && !record.rejected && record.providerEventId !== undefined,
  );
  const assembler = GeminiAssembler.restore(activeTurnId!, records);
  const interactionIndex = continuation?.kind === "interaction.input" ? continuation.interactionIndex : 0;
  const prefix = continuation?.kind === "interaction.input"
    ? continuation.items.slice(continuation.items.length - continuation.outputOffset) : [];
  const configuration = continuation?.kind === "interaction.input" ? continuation.configuration
    : (original as import("@mas-chat/protocol").TurnInputRecord).configuration;
  return {
    sessionId,
    turnId: activeTurnId!,
    assembler,
    eventIndex: lastEventIndex,
    cursor: cursor?.kind === "response.event" ? cursor.providerEventId : undefined,
    interactionIndex, prefix, request: requestFromSnapshot(configuration, assembler.submittedInput),
    toolResults: new Map(records.flatMap((record) => record.kind === "tool.result" &&
      record.turnId === activeTurnId && record.interactionIndex === interactionIndex ? [[record.callId, record.item] as const] : [])),
  };
}

export class GeminiBackend implements RunBackend {
  readonly provider = "gemini" as const;
  readonly #store: RunStore;
  readonly #transport: GeminiTransport;
  readonly #ids: () => string;
  readonly #settings: Readonly<GeminiParameters>;
  constructor(
    store: RunStore,
    transport: GeminiTransport,
    ids: () => string = randomUUID,
    settings: Readonly<GeminiParameters> = {},
    readonly model = "gemini-4-argon",
    readonly webTools?: LocalWebTools,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#ids = ids;
    this.#settings = settings;
  }

  promptInput(prompt: string): NativeItem[] {
    return [{ type: "user_input", content: [{ type: "text", text: prompt }] }];
  }

  project(turn: ResolvedTurn, records: JournalRecord[]) {
    return projectGeminiTurn(turn, records);
  }

  async *start(input: NativeItem[], options: BackendStartOptions): AsyncGenerator<NormalizedEvent> {
    const { session, signal } = options;
    const { metadata: { sessionId }, records } = session;
    const head = options.parentTurnId === undefined ? latestCompletedTurnId(records) : options.parentTurnId;
    const request = buildGeminiRequest(buildNativeHistory(records, head), input, {
      ...options, model: this.model, parameters: this.#settings,
    });
    const turnId = this.#ids();
    await this.#store.beginTurn(sessionId, turnId, input, snapshotGeminiRequest(request, this.#settings.idleTimeoutMs), {
      parentTurnId: head, ...(options.fork ? { fork: options.fork } : {}),
    });
    yield* this.#consume({ sessionId, turnId, assembler: new GeminiAssembler(turnId, request.input as unknown as NativeItem[]), eventIndex: -1, cursor: undefined,
      interactionIndex: 0, prefix: [], request, toolResults: new Map() },
      () => this.#transport.create(request, signal), signal);
  }

  async *attach(session: RunSession, signal?: AbortSignal): AsyncGenerator<NormalizedEvent> {
    const { activeTurnId, responseId } = session.metadata;
    if (!activeTurnId) throw new GeminiProtocolError("Session has no resumable Gemini task");
    if (!responseId) throw new RunInterruptedError({ name: "GeminiRunError", category: "unknown_outcome", stage: "request",
      message: "Gemini task ID was not received; cannot safely recreate this request. Stop locally before explicitly retrying." });
    const input = session.records.find((record) => record.kind === "turn.input" && record.turnId === activeTurnId)!;
    if (input.kind === "turn.input" && !input.configuration.background)
      throw new GeminiProtocolError("A legacy foreground Gemini turn cannot be resumed");
    yield* this.#consume(restoredRun(session), undefined, signal);
  }

  async *#consume(
    run: ActiveRun,
    initial: (() => Promise<AsyncIterable<JsonObject>>) | undefined,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    const { sessionId, turnId } = run;
    let { assembler } = run;
    let stage: GeminiFailureStage = initial ? "request" : "stream";
    let open = initial;
    let failures = 0;
    try {
      // A crash may have occurred after the terminal event fsync but before output commit.
      if (assembler.terminal) {
        await this.#commit(run);
        if (assembler.diagnostic) yield { provider: "gemini", kind: "error", sourceType: "journal.recovered",
          eventIndex: run.eventIndex, sequenceNumber: run.eventIndex,
          ...(assembler.responseId ? { responseId: assembler.responseId } : {}), error: assembler.diagnostic };
        yield this.#terminal(run, "journal.recovered");
        return;
      }
      while (true) {
        signal?.throwIfAborted();
        if (assembler.requiresAction && assembler.boundary) {
          stage = "tool";
          if (!this.webTools) throw new GeminiProtocolError("Gemini requested unsupported client tool execution");
          const calls = assembler.output().filter((step) => step.type === "function_call");
          if (run.interactionIndex >= 16 || run.prefix.filter((step) => step.type === "function_result").length + calls.length > 64) {
            assembler.status = "incomplete";
            assembler.terminal = true;
            assembler.response = { ...assembler.response, localTermination: "tool_round_limit" };
            await this.#commit(run);
            yield this.#terminal(run, "local.tool_round_limit");
            return;
          }
          if (!calls.length) throw new GeminiProtocolError("Gemini requested client action without a function call");
          for (const call of calls) {
            const callId = call.id as string;
            if (run.toolResults.has(callId)) continue;
            const result = await this.webTools.execute(call.name as string, call.arguments as JsonObject,
              `${sessionId}:${turnId}:${run.interactionIndex}:${callId}`, signal);
            const item: NativeItem = { type: "function_result", call_id: callId, name: call.name!, result,
              is_error: result.ok === false };
            const metadata = await this.#store.recordToolResult(sessionId, turnId, run.interactionIndex, callId, item);
            run.eventIndex = metadata.lastEventIndex;
            run.toolResults.set(callId, item);
            yield { provider: "gemini", kind: "tool", sourceType: "local.tool.result", eventIndex: run.eventIndex,
              sequenceNumber: run.eventIndex, itemId: `${turnId}:tool:${run.interactionIndex}:${callId}`,
              outputIndex: assembler.outputOffset + assembler.output().length + run.toolResults.size - 1,
              toolType: "function_result", status: result.ok === false ? "failed" : "completed" };
          }
          signal?.throwIfAborted();
          const completed = [...assembler.output(), ...calls.map((call) => run.toolResults.get(call.id as string)!)];
          const request = { ...run.request, input: [...assembler.submittedInput, ...completed] as ReturnType<typeof buildGeminiRequest>["input"] };
          run.prefix = [...run.prefix, ...completed];
          run.interactionIndex++;
          const metadata = await this.#store.beginInteraction(sessionId, turnId, run.interactionIndex, run.prefix.length,
            request.input as unknown as NativeItem[], snapshotGeminiRequest(request, this.#settings.idleTimeoutMs));
          run.eventIndex = metadata.lastEventIndex;
          run.request = request;
          run.cursor = undefined;
          run.toolResults.clear();
          run.assembler = assembler = new GeminiAssembler(turnId, request.input as unknown as NativeItem[], run.prefix.length);
          open = () => this.#transport.create(request, signal);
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
              if (assembler.terminal) return;
              if (assembler.requiresAction) break;
            }
          }
          if (assembler.requiresAction) continue;
          if (!assembler.responseId)
            throw new GeminiProtocolError("Gemini stream ended without a task ID or terminal event");
          // A closed stream is not a failed background task. Retrieve authoritative,
          // output-only state first, including a terminal lost with the connection.
          stage = "stream";
          const response = await this.#transport.retrieve(assembler.responseId, signal);
          const running = response.status === "queued" || response.status === "in_progress";
          // Polling can return the entire input history on every call. An unchanged
          // nonterminal status carries no new application state to journal/publish.
          if (!running || response.status !== assembler.status || response.id !== assembler.responseId) {
            yield* await this.#accept(run, {
              event_type: running ? "interaction.status_update" : "interaction.completed",
              interaction: response,
            });
          }
          if (assembler.terminal) return;
          if (assembler.requiresAction) continue;
          failures = 0;
          await delay(1000, undefined, { signal });
          // Without an opaque event cursor, poll output-only snapshots instead of
          // replaying a cursorless stream and duplicating already accepted deltas.
          open = run.cursor === undefined ? undefined
            : () => this.#transport.resume(assembler.responseId!, run.cursor, signal);
        } catch (error) {
          const diagnostic = geminiFailure(error, stage);
          const transient = diagnostic.category === "network" || diagnostic.category === "timeout" ||
            diagnostic.status === 429 || (typeof diagnostic.status === "number" && diagnostic.status >= 500);
          if (assembler.responseId && (transient || error instanceof GeminiProviderError) && !signal?.aborted && failures < 3) {
            await delay(1000 * 2 ** failures++, undefined, { signal });
            open = undefined;
            stage = "stream";
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      const current = await this.#store.loadMetadata(sessionId);
      if (current.activeTurnId !== turnId) return; // Cancel/completion won the write race.
      const diagnostic = geminiFailure(error, stage);
      if (assembler.responseId || (run.interactionIndex > 0 && stage === "request" &&
        (diagnostic.category === "network" || diagnostic.category === "timeout" || Number(diagnostic.status) >= 500))) {
        // Retain task ownership and its persisted cursor. Never create a replacement
        // request, or mark a still-running remote task as failed, after a read error.
        throw new RunInterruptedError({ ...diagnostic,
          message: assembler.responseId ? `${diagnostic.message}; Gemini task remains available for attach or cancel`
            : `${diagnostic.message}; continuation outcome is unknown and will not be recreated automatically`,
        });
      }
      if (signal?.aborted) {
        await this.#store.stopTurn(sessionId, turnId);
        yield { provider: "gemini", kind: "terminal", sourceType: "local.abort", eventIndex: run.eventIndex,
          sequenceNumber: run.eventIndex, status: "cancelled" };
        return;
      }
      await this.#store.failTurn(sessionId, turnId, diagnostic);
      throw new GeminiRunError(diagnostic);
    }
  }

  async #accept(run: ActiveRun, event: JsonObject): Promise<NormalizedEvent[]> {
    const { sessionId, turnId, assembler } = run;
    const previousStatus = assembler.status;
    let result;
    try {
      result = assembler.accept(event, run.eventIndex + 1);
    } catch (error) {
      const raw = error instanceof GeminiProviderError
        ? { event_type: "error", error: geminiFailure(error, "stream") } : event;
      const metadata = await this.#store.recordEvent(sessionId, turnId, assembler.responseId, raw, {
        status: previousStatus, rejected: true, interactionIndex: run.interactionIndex,
      });
      run.eventIndex = metadata.lastEventIndex;
      throw error;
    }
    if (result.duplicate) return [];
    try {
      const providerEventId = typeof event.event_id === "string" ? event.event_id : undefined;
      const metadata = await this.#store.recordEvent(sessionId, turnId, assembler.responseId, event, {
        status: assembler.status, interactionIndex: run.interactionIndex, ...(providerEventId ? { providerEventId } : {}),
        ...(assembler.diagnostic ? { diagnostic: assembler.diagnostic } : {}),
        ...((assembler.boundary || (event.event_type === "step.stop" && assembler.steps.get(event.index as number)?.type === "function_call"))
          ? { reducedItems: assembler.output() } : {}),
      });
      run.eventIndex = metadata.lastEventIndex;
      run.cursor = providerEventId ?? run.cursor;
      if (assembler.terminal) await this.#commit(run);
      return result.events;
    } catch (error) {
      throw new GeminiRunError(geminiFailure(error, "persist"));
    }
  }

  async #commit(run: ActiveRun): Promise<void> {
    await this.#store.recordTurnOutput(run.sessionId, run.turnId, run.assembler.responseId,
      run.assembler.status as TerminalStatus, [...run.prefix, ...run.assembler.output(), ...run.toolResults.values()], run.assembler.response, undefined, run.interactionIndex);
  }

  #terminal(run: ActiveRun, sourceType: string): NormalizedEvent {
    return { provider: "gemini", kind: "terminal", sourceType,
      ...(run.assembler.responseId ? { responseId: run.assembler.responseId } : {}),
      eventIndex: run.eventIndex, sequenceNumber: run.eventIndex, status: run.assembler.status as TerminalStatus };
  }

  async cancel(session: RunSession): Promise<NormalizedEvent> {
    const { sessionId, activeTurnId, responseId } = session.metadata;
    const input = session.records.find((record) => record.kind === "turn.input" && record.turnId === activeTurnId);
    if (!responseId || (input?.kind === "turn.input" && !input.configuration.background)) {
      const current = activeTurnId ? await this.#store.stopTurn(sessionId, activeTurnId) : session.metadata;
      return { provider: "gemini", kind: "terminal", sourceType: "local.abort",
        eventIndex: current.lastEventIndex, sequenceNumber: current.lastEventIndex, status: current.status as TerminalStatus };
    }
    const run = restoredRun(session);
    try {
      let response: JsonObject;
      try {
        response = await this.#transport.cancel(responseId);
      } catch (error) {
        // Cancel can lose to completion (or its HTTP response can be lost).
        // Query the existing task before deciding that cancellation failed.
        response = await this.#transport.retrieve(responseId);
        if (response.status === "queued" || response.status === "in_progress") throw error;
      }
      await this.#accept(run, { event_type: "interaction.completed", interaction: response });
      return this.#terminal(run, "interaction.cancel");
    } catch (error) {
      const current = await this.#store.loadMetadata(sessionId);
      if (current.activeTurnId !== activeTurnId) {
        run.assembler.status = current.status;
        run.eventIndex = current.lastEventIndex;
        return this.#terminal(run, "interaction.cancel.race");
      }
      if ((current.interactionIndex ?? 0) !== run.interactionIndex)
        throw new RunInterruptedError({ name: "GeminiRunError", category: "concurrency", stage: "stream",
          message: "Gemini advanced to another interaction during cancellation; retry cancellation of the current task" });
      throw new RunInterruptedError(geminiFailure(error, "stream"));
    }
  }
}
