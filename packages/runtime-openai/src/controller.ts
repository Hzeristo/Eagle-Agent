import { randomUUID } from "node:crypto";

import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
} from "openai/resources/responses/responses";

import type {
  JournalRecord,
  JsonObject,
  JsonValue,
  NormalizedEvent,
  OpenAINativeItem,
  RunSession,
  TurnForkMetadata,
  TurnLineage,
  TurnInputRecord,
} from "@mas-chat/protocol";

import {
  ForegroundResponseNotCancellableError,
  ForegroundResponseNotResumableError,
  StreamEndedWithoutTerminalError,
} from "./errors.js";
import { buildReplayHistory, latestCompletedTurnId } from "./history.js";
import {
  acceptCancellation,
  createResponseProjection,
  reduceResponseEvent,
  replayResponseEvent,
  type TerminalResponse,
} from "./reducer.js";
import {
  buildStatelessResponseRequest,
  snapshotRunConfiguration,
  type StatelessRequestOptions,
} from "./request.js";
import type { ResponsesTransport } from "./transport.js";

import type { RunStore } from "@mas-chat/protocol";
export interface StartRunOptions extends StatelessRequestOptions {
  backgroundFallback?: BackgroundFallbackPolicy;
  fork?: TurnForkMetadata;
  /** `null` starts a new root branch; omitted continues the latest completed turn. */
  parentTurnId?: string | null;
  signal?: AbortSignal;
  session: RunSession;
}

export type BackgroundFallbackPolicy = "never" | "on_unsupported";

interface PreparedTurn {
  stream: AsyncIterable<JsonObject>;
  turnId: string;
}

function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : undefined;
}

function errorRecord(error: unknown): JsonObject {
  if (error instanceof Error) {
    const diagnostic = error as Error & {
      eventType?: unknown;
      eventKeys?: unknown;
    };
    return {
      name: error.name,
      message: error.message,
      ...(typeof diagnostic.eventType === "string"
        ? { eventType: diagnostic.eventType }
        : {}),
      ...(Array.isArray(diagnostic.eventKeys)
        ? { eventKeys: diagnostic.eventKeys }
        : {}),
    };
  }
  return { name: "UnknownError", message: String(error) };
}

function nativeItems(items: ResponseInputItem[]): OpenAINativeItem[] {
  return items as unknown as OpenAINativeItem[];
}

function isUnsupportedBackgroundError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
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

export class RunController {
  readonly #store: RunStore;
  readonly #transport: ResponsesTransport;
  readonly #turnId: () => string;

  constructor(
    store: RunStore,
    transport: ResponsesTransport,
    turnId: () => string = () => randomUUID(),
  ) {
    this.#store = store;
    this.#transport = transport;
    this.#turnId = turnId;
  }

  async *start(
    newItems: ResponseInputItem[],
    options: StartRunOptions,
  ): AsyncGenerator<NormalizedEvent> {
    const { metadata, records } = options.session;
    const { sessionId } = metadata;
    const parentTurnId =
      options.parentTurnId === undefined
        ? latestCompletedTurnId(records)
        : options.parentTurnId;
    const history = buildReplayHistory(records, parentTurnId);
    const lineage: TurnLineage = {
      parentTurnId,
      ...(options.fork === undefined ? {} : { fork: options.fork }),
    };
    const backgroundTurnId = this.#turnId();
    let prepared: PreparedTurn;
    try {
      prepared = await this.prepareTurn(
        sessionId,
        history,
        newItems,
        options,
        true,
        lineage,
        backgroundTurnId,
        options.signal,
      );
    } catch (error) {
      if (
        options.backgroundFallback !== "on_unsupported" ||
        !isUnsupportedBackgroundError(error)
      ) {
        throw error;
      }
      prepared = await this.prepareTurn(
        sessionId,
        history,
        newItems,
        options,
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

    yield* this.consume(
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
      await this.#store.recordTurnOutput(
        sessionId,
        metadata.activeTurnId,
        metadata.responseId,
        terminal.status,
        terminal.items,
        terminal.response,
      );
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
    yield* this.consume(sessionId, metadata.activeTurnId, stream, projection);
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

    await this.#store.recordTurnOutput(
      sessionId,
      metadata.activeTurnId,
      metadata.responseId,
      terminal.status,
      terminal.items,
      response,
    );

    const usage = objectValue(response.usage);
    return {
      kind: "terminal",
      sourceType: "response.cancel",
      responseId: metadata.responseId,
      sequenceNumber: metadata.lastSequenceNumber,
      status: terminal.status,
      ...(usage === undefined ? {} : { usage }),
    };
  }

  private async *consume(
    sessionId: string,
    turnId: string,
    stream: AsyncIterable<JsonObject>,
    initialProjection: ReturnType<typeof createResponseProjection>,
  ): AsyncGenerator<NormalizedEvent> {
    let projection = initialProjection;
    let sawTerminal = false;

    try {
      for await (const event of stream) {
        const result = reduceResponseEvent(projection, event);
        projection = result.state;
        if (result.duplicate || result.ignored) {
          continue;
        }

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
          await this.#store.recordTurnOutput(
            sessionId,
            turnId,
            responseId,
            result.terminal.status,
            result.terminal.items,
            result.terminal.response,
          );
          sawTerminal = true;
        }

        if (result.error) throw result.error;

        for (const normalized of result.normalized) {
          yield {
            ...normalized,
            provider: "openai",
            eventIndex: persisted.lastEventIndex,
          };
        }

        if (sawTerminal) {
          return;
        }
      }
    } catch (error) {
      const metadata = await this.#store.loadMetadata(sessionId);
      if (metadata.activeTurnId === turnId) {
        await this.#store.failTurn(sessionId, turnId, errorRecord(error));
      }
      throw error;
    }

    const error = new StreamEndedWithoutTerminalError(
      projection.lastSequenceNumber,
      projection.responseId,
    );
    const metadata = await this.#store.loadMetadata(sessionId);
    if (metadata.activeTurnId === turnId) {
      await this.#store.failTurn(sessionId, turnId, errorRecord(error));
    }
    throw error;
  }

  private async prepareTurn(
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
      nativeItems(newItems),
      snapshotRunConfiguration(request),
      lineage,
    );

    try {
      return {
        stream: await this.#transport.create(request, signal),
        turnId,
      };
    } catch (error) {
      const metadata = await this.#store.loadMetadata(sessionId);
      if (metadata.activeTurnId === turnId) {
        await this.#store.abortTurn(sessionId, turnId, errorRecord(error));
      }
      throw error;
    }
  }
}

export type { ResponseCreateParamsStreaming };
