import OpenAI from "openai";
import type {
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";

import type { JsonObject } from "@mas-chat/protocol";
import {
  OpenAIWarmWebSocketPool,
  WebSocketHandshakeError,
} from "./ws-transport.js";

export interface ResponsesTransport {
  cancel(responseId: string): Promise<JsonObject>;
  create(
    request: ResponseCreateParamsStreaming,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>>;
  resetConnections?(): Promise<void> | void;
  resume(
    responseId: string,
    startingAfter: number,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>>;
}

export interface OpenAIResponsesTransportOptions {
  readonly fallbackToHttpOnWsHandshakeFailure?: boolean;
  readonly wsPool?: OpenAIWarmWebSocketPool;
}

function asJsonObject(event: ResponseStreamEvent): JsonObject {
  return event as unknown as JsonObject;
}

async function* mapStream(
  stream: AsyncIterable<ResponseStreamEvent>,
): AsyncGenerator<JsonObject> {
  for await (const event of stream) {
    yield asJsonObject(event);
  }
}

/**
 * Official-SDK Responses transport (`docs/daemon-architecture-design.md` §4.1):
 * - Routes `background: true` durable runs through server-detached HTTP SSE (`responses.create` /
 *   `retrieve` cursor resume / `cancel`) so 30-minute disconnect durability stays intact;
 * - Routes foreground (`background !== true`) bursts through the persistent `/v1/responses`
 *   `OpenAIWarmWebSocketPool` when configured, falling back to HTTP SSE only if the WebSocket
 *   handshake fails before yielding any event (never mid-stream).
 */
export class OpenAIResponsesTransport implements ResponsesTransport {
  readonly #client: OpenAI;
  readonly #wsPool: OpenAIWarmWebSocketPool | undefined;
  readonly #fallbackToHttpOnHandshake: boolean;

  constructor(client: OpenAI, options: OpenAIResponsesTransportOptions = {}) {
    this.#client = client;
    this.#wsPool = options.wsPool;
    this.#fallbackToHttpOnHandshake =
      options.fallbackToHttpOnWsHandshakeFailure ?? true;
  }

  resetConnections(): void {
    this.#wsPool?.resetConnections();
  }

  async cancel(responseId: string): Promise<JsonObject> {
    const response = await this.#client.responses.cancel(responseId);
    return response as unknown as JsonObject;
  }

  async create(
    request: ResponseCreateParamsStreaming,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    if (request.background !== true && this.#wsPool) {
      try {
        return await this.#wsPool.createStream(request, signal);
      } catch (error) {
        if (
          this.#fallbackToHttpOnHandshake &&
          error instanceof WebSocketHandshakeError &&
          !signal?.aborted
        ) {
          const fallbackStream = await this.#client.responses.create(request, {
            signal,
          });
          return mapStream(fallbackStream);
        }
        throw error;
      }
    }

    const stream = await this.#client.responses.create(request, { signal });
    return mapStream(stream);
  }

  async resume(
    responseId: string,
    startingAfter: number,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    const stream = await this.#client.responses.retrieve(
      responseId,
      {
        stream: true,
        starting_after: startingAfter,
      },
      { signal },
    );
    return mapStream(stream);
  }
}
