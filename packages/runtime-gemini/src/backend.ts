import { randomUUID } from "node:crypto";
import {
  latestCompletedTurnId,
  buildNativeHistory,
  type BackendStartOptions,
  type JournalRecord,
  type NativeItem,
  type NormalizedEvent,
  type ResolvedTurn,
  type RunBackend,
  type TurnTextProjection,
  collectCitations,
} from "@mas-chat/protocol";
import type { RunStore } from "@mas-chat/protocol";
import type { GeminiParameters } from "./request.js";
import { GeminiAssembler, GeminiProtocolError, object } from "./reducer.js";
import { buildGeminiRequest, snapshotGeminiRequest } from "./request.js";
import type { GeminiTransport } from "./transport.js";
import {
  geminiFailure,
  GeminiProviderError,
  GeminiRunError,
  type GeminiFailureStage,
} from "./errors.js";

function nativeText(value: unknown): string {
  return Array.isArray(value)
    ? value
        .map((part) =>
          object(part)?.type === "text" ? (object(part)!.text ?? "") : "",
        )
        .join("")
    : "";
}

export function projectGeminiTurn(
  turn: ResolvedTurn,
  records: JournalRecord[],
): TurnTextProjection {
  let steps = turn.output?.items;
  if (!steps || turn.output?.response?.localStop === true) {
    const assembler = new GeminiAssembler(turn.input.turnId);
    for (const record of records) {
      if (
        record.kind !== "response.event" ||
        record.turnId !== turn.input.turnId
      )
        continue;
      try {
        assembler.accept(record.event, record.eventIndex);
      } catch {
        break;
      } // A failed turn can still expose the text accepted before its error.
    }
    steps = assembler.output();
  }
  return {
    userText: turn.input.items
      .filter((step) => step.type === "user_input")
      .map((step) => nativeText(step.content))
      .join("\n"),
    assistantMessages: steps.flatMap((step, index) => {
      if (step.type !== "model_output") return [];
      const text = nativeText(step.content);
      return text
        ? [
            {
              id: `${turn.input.turnId}:step:${index}`,
              text,
              phase: "unknown" as const,
              citations: collectCitations(step.content),
            },
          ]
        : [];
    }),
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
    settings: GeminiParameters = {},
    readonly model = "gemini-4-argon",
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

  async *start(
    input: NativeItem[],
    options: BackendStartOptions,
  ): AsyncGenerator<NormalizedEvent> {
    const { sessionId, signal } = options;
    const records = await this.#store.readJournal(sessionId);
    const head =
      options.parentTurnId === undefined
        ? latestCompletedTurnId(records)
        : options.parentTurnId;
    const request = buildGeminiRequest(
      buildNativeHistory(records, head),
      input,
      { ...options, model: this.model, parameters: this.#settings },
    );
    const turnId = this.#ids();
    await this.#store.beginTurn(
      sessionId,
      turnId,
      input,
      snapshotGeminiRequest(request, this.#settings.idleTimeoutMs),
      {
        parentTurnId: head,
        ...(options.fork ? { fork: options.fork } : {}),
      },
    );
    const assembler = new GeminiAssembler(turnId);
    let eventIndex = -1;
    let stage: GeminiFailureStage = "request";
    try {
      signal?.throwIfAborted();
      const stream = await this.#transport.create(request, signal);
      stage = "stream";
      for await (const event of stream) {
        signal?.throwIfAborted();
        let result;
        try {
          result = assembler.accept(event, eventIndex + 1);
        } catch (error) {
          // Keep the event that exposed a protocol error, including unknown native fields.
          stage = "persist";
          await this.#store.recordEvent(
            sessionId,
            turnId,
            assembler.responseId,
            error instanceof GeminiProviderError
              ? { event_type: "error", error: geminiFailure(error, "stream") }
              : event,
            {
              status: "failed",
              ...(typeof event.event_id === "string"
                ? { providerEventId: event.event_id }
                : {}),
            },
          );
          stage = "stream";
          throw error;
        }
        if (result.duplicate) continue;
        const responseId = assembler.responseId;
        stage = "persist";
        const persisted = await this.#store.recordEvent(
          sessionId,
          turnId,
          responseId,
          event,
          {
            status: assembler.status,
            ...(typeof event.event_id === "string"
              ? { providerEventId: event.event_id }
              : {}),
          },
        );
        if (persisted.duplicate) {
          stage = "stream";
          continue;
        }
        eventIndex = persisted.metadata.lastEventIndex;
        if (assembler.terminal) {
          await this.#store.recordTurnOutput(
            sessionId,
            turnId,
            responseId,
            assembler.status as
              | "completed"
              | "failed"
              | "incomplete"
              | "cancelled",
            assembler.output(),
            assembler.response,
          );
        }
        stage = "stream";
        for (const normalized of result.events) yield normalized;
        if (assembler.terminal) return;
        stage = "stream";
      }
      throw new GeminiProtocolError(
        "Gemini stream ended without a terminal event",
      );
    } catch (error) {
      const failure = new GeminiRunError(geminiFailure(error, stage));
      const current = await this.#store.loadMetadata(sessionId);
      if (current.activeTurnId !== turnId) {
        if (current.status === "cancelled") return;
        throw failure;
      }
      if (signal?.aborted) {
        await this.#store.stopTurn(sessionId, turnId);
        yield {
          provider: "gemini",
          kind: "terminal",
          sourceType: "local.abort",
          eventIndex,
          sequenceNumber: eventIndex,
          status: "cancelled",
        };
        return;
      }
      // Provider errors can contain request details; persist a bounded classification only.
      await this.#store.failTurn(sessionId, turnId, failure.diagnostic);
      throw failure;
    }
  }

  async cancel(sessionId: string): Promise<NormalizedEvent> {
    const metadata = await this.#store.loadMetadata(sessionId);
    if (metadata.activeTurnId)
      await this.#store.stopTurn(sessionId, metadata.activeTurnId);
    const current = await this.#store.loadMetadata(sessionId);
    return {
      provider: "gemini",
      kind: "terminal",
      sourceType: "local.abort",
      ...(current.responseId ? { responseId: current.responseId } : {}),
      sequenceNumber: current.lastEventIndex,
      eventIndex: current.lastEventIndex,
      status: current.status as
        | "completed"
        | "failed"
        | "incomplete"
        | "cancelled",
    };
  }
}
