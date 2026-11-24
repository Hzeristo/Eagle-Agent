import { randomUUID } from "node:crypto";
import type { ResponseInputItem } from "openai/resources/responses/responses";

import {
  buildNativeHistoryFromTurns,
  isJsonObject,
  latestCompletedTurnIdFromTurns,
  resolveTurns,
  toErrorRecord,
  type BackendStartOptions,
  type JournalRecord,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
  type RunBackend,
  type RunSession,
  type TurnInputRecord,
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
  reduceResponseEvent,
  replayResponseEvent,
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

interface PreparedTurn {
  stream: AsyncIterable<JsonObject>;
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

function turnUsesBackground(records: JournalRecord[], turnId: string): boolean {
  const input = records.find(
    (record): record is TurnInputRecord =>
      record.kind === "turn.input" && record.turnId === turnId,
  );
  return input!.configuration.background;
}

export class OpenAIBackend implements RunBackend {
  readonly #store: OpenAIRunStore;
  readonly #transport: ResponsesTransport;
  readonly #settings: Readonly<OpenAIRequestSettings>;
  readonly #turnId: () => string;

  constructor(
    store: OpenAIRunStore,
    transport: ResponsesTransport,
    settings: Readonly<OpenAIRequestSettings> = {},
    turnId: () => string = randomUUID,
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#settings = settings;
    this.#turnId = turnId;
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
    const history = buildNativeHistoryFromTurns(
      turns,
      parentTurnId,
    ) as ResponseInputItem[];
    const newItems = items as unknown as ResponseInputItem[];
    const requestOptions: StatelessRequestOptions = {
      ...this.#settings,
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

    yield* this.#consume(
      sessionId,
      prepared.turnId,
      prepared.stream,
      createResponseProjection(),
    );
  }

  async *attach(
    session: RunSession,
    signal?: AbortSignal,
  ): AsyncGenerator<NormalizedEvent> {
    const { metadata, records } = session;
    const { sessionId } = metadata;
    if (
      metadata.activeTurnId === undefined ||
      metadata.responseId === undefined
    ) {
      throw new Error(`Session ${sessionId} has no resumable response`);
    }

    let projection = createResponseProjection();
    let terminal: TerminalResponse | undefined;
    for (const record of records) {
      if (
        record.kind === "response.event" &&
        record.turnId === metadata.activeTurnId
      ) {
        const result = replayResponseEvent(projection, record);
        projection = result.state;
        terminal = result.terminal ?? terminal;
      }
    }

    if (terminal !== undefined) {
      await this.#store.recordTurnOutput(sessionId, metadata.activeTurnId, {
        responseId: metadata.responseId,
        status: terminal.status,
        items: terminal.items,
        ...(terminal.response === undefined
          ? {}
          : { response: terminal.response }),
      });
      return;
    }

    if (!turnUsesBackground(records, metadata.activeTurnId)) {
      throw new ForegroundResponseNotResumableError(sessionId);
    }

    const stream = await this.#transport.resume(
      metadata.responseId,
      metadata.lastSequenceNumber,
      signal,
    );
    yield* this.#consume(sessionId, metadata.activeTurnId, stream, projection);
  }

  async cancel(session: RunSession): Promise<NormalizedEvent> {
    const { metadata, records } = session;
    const { sessionId } = metadata;
    if (
      metadata.activeTurnId === undefined ||
      metadata.responseId === undefined
    ) {
      throw new Error(`Session ${sessionId} has no cancellable response`);
    }

    if (!turnUsesBackground(records, metadata.activeTurnId)) {
      throw new ForegroundResponseNotCancellableError(sessionId);
    }

    const response = await this.#transport.cancel(metadata.responseId);
    const terminal = acceptCancellation(response, metadata.responseId);

    const persisted = await this.#store.recordTurnOutput(
      sessionId,
      metadata.activeTurnId,
      {
        responseId: metadata.responseId,
        status: terminal.status,
        items: terminal.items,
        response,
      },
    );

    const usage = isJsonObject(response.usage) ? response.usage : undefined;
    return {
      kind: "terminal",
      sourceType: "response.cancel",
      responseId: metadata.responseId,
      eventIndex: persisted.lastEventIndex,
      ...(metadata.lastSequenceNumber >= 0
        ? { sequenceNumber: metadata.lastSequenceNumber }
        : {}),
      status: terminal.status,
      ...(usage === undefined ? {} : { usage }),
    };
  }

  async *#consume(
    sessionId: string,
    turnId: string,
    stream: AsyncIterable<JsonObject>,
    initialProjection: ResponseProjection,
  ): AsyncGenerator<NormalizedEvent> {
    let projection = initialProjection;
    let sawTerminal = false;

    try {
      for await (const event of stream) {
        const result = reduceResponseEvent(projection, event);
        projection = result.state;
        if (result.duplicate || result.ignored) continue;

        const responseId = projection.responseId!;
        const persisted = await this.#store.recordEvent(
          sessionId,
          turnId,
          responseId,
          event,
          {
            status: projection.status,
            ...(result.unsequenced
              ? {}
              : { sequenceNumber: projection.lastSequenceNumber }),
          },
        );

        if (result.terminal) {
          await this.#store.recordTurnOutput(sessionId, turnId, {
            responseId,
            status: result.terminal.status,
            items: result.terminal.items,
            ...(result.terminal.response === undefined
              ? {}
              : { response: result.terminal.response }),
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
    } catch (error) {
      await this.#store.failTurnIfActive(
        sessionId,
        turnId,
        openAIErrorRecord(error),
      );
      throw error;
    }

    const error = new StreamEndedWithoutTerminalError(
      projection.lastSequenceNumber,
      projection.responseId,
    );
    await this.#store.failTurnIfActive(
      sessionId,
      turnId,
      openAIErrorRecord(error),
    );
    throw error;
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
    await this.#store.beginTurn(
      sessionId,
      turnId,
      newItems as unknown as NativeItem[],
      snapshotRunConfiguration(request),
      lineage,
    );

    try {
      return {
        stream: await this.#transport.create(request, signal),
        turnId,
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
