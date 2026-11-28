import { GoogleGenAI, type Interactions } from "@google/genai";
import type { JsonObject } from "@mas-chat/protocol";
import { GeminiIdleTimeoutError } from "./errors.js";
import {
  DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
  type buildGeminiRequest,
} from "./request.js";

const MAX_OPEN_HEADERS_TIMEOUT_MS = 60_000;
const UNDICI_GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

interface UndiciDispatcherLike {
  dispatch(options: Record<string, unknown>, handler: unknown): boolean;
}

function createBoundedHeadersDispatcher(
  headersTimeoutMs: number,
): UndiciDispatcherLike {
  return {
    dispatch(options, handler) {
      const globals = globalThis as Record<symbol, unknown>;
      let globalDispatcher = globals[UNDICI_GLOBAL_DISPATCHER] as
        | UndiciDispatcherLike
        | undefined;
      if (!globalDispatcher && typeof Headers !== "undefined") {
        new Headers();
        globalDispatcher = globals[UNDICI_GLOBAL_DISPATCHER] as
          | UndiciDispatcherLike
          | undefined;
      }
      if (!globalDispatcher || typeof globalDispatcher.dispatch !== "function") {
        throw new TypeError("Undici globalDispatcher is not available");
      }
      return globalDispatcher.dispatch(
        { ...options, headersTimeout: headersTimeoutMs, bodyTimeout: 0 },
        handler,
      );
    },
  };
}

export type GeminiStreamingParams =
  Interactions.InteractionCreateParams.CreateModelInteractionParamsStreaming;

export interface GeminiTransport {
  create(
    request: ReturnType<typeof buildGeminiRequest>,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>>;
  resume(
    id: string,
    cursor: string | undefined,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>>;
  retrieve(id: string, signal?: AbortSignal): Promise<JsonObject>;
  cancel(id: string, signal?: AbortSignal): Promise<JsonObject>;
}

export function createGoogleInteractionsTransport(
  apiKey: string,
  baseURL: string,
  idleTimeoutMs = DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
): GoogleInteractionsTransport {
  const headersTimeoutMs = Math.min(idleTimeoutMs, MAX_OPEN_HEADERS_TIMEOUT_MS);
  return new GoogleInteractionsTransport(
    new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: "v1beta", baseUrl: baseURL },
    }),
    idleTimeoutMs,
    createBoundedHeadersDispatcher(headersTimeoutMs),
  );
}

export class GoogleInteractionsTransport implements GeminiTransport {
  readonly #client: GoogleGenAI;
  readonly #dispatcher: UndiciDispatcherLike | undefined;

  constructor(
    client: GoogleGenAI,
    readonly idleTimeoutMs = DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
    dispatcher?: UndiciDispatcherLike,
  ) {
    this.#client = client;
    this.#dispatcher = dispatcher;
  }

  #requestOptions(signal: AbortSignal) {
    return {
      signal,
      retries: { strategy: "none" as const },
      headers: {
        "X-Server-Timeout": "1800",
        Connection: "close",
      },
      ...(this.#dispatcher
        ? ({
            fetchOptions: { dispatcher: this.#dispatcher },
          } as unknown as Record<string, unknown>)
        : {}),
    };
  }

  create(
    request: ReturnType<typeof buildGeminiRequest>,
    signal?: AbortSignal,
  ) {
    return this.createStream(request, signal);
  }

  createStream(
    request: GeminiStreamingParams,
    signal?: AbortSignal,
  ) {
    return this.#stream(
      (combined) =>
        this.#client.interactions.create(
          request,
          this.#requestOptions(combined),
        ),
      signal,
    );
  }

  resume(id: string, cursor: string | undefined, signal?: AbortSignal) {
    return this.#stream(
      (combined) =>
        this.#client.interactions.get(
          id,
          {
            stream: true,
            include_input: false,
            ...(cursor === undefined ? {} : { last_event_id: cursor }),
          },
          this.#requestOptions(combined),
        ),
      signal,
    );
  }

  retrieve(id: string, signal?: AbortSignal): Promise<JsonObject> {
    return this.#call(async (combined) => {
      const response = await this.#client.interactions.get(
        id,
        { include_input: false },
        this.#requestOptions(combined),
      );
      // Keep the native payload; the SDK's public wrapper also carries HTTP
      // headers, a Response object and computed output convenience properties.
      return response.sdkHttpResponse!.json() as Promise<JsonObject>;
    }, signal);
  }

  cancel(id: string, signal?: AbortSignal): Promise<JsonObject> {
    return this.#call(async (combined) => {
      await this.#client.interactions.cancel(
        id,
        {},
        this.#requestOptions(combined),
      );
      const response = await this.#client.interactions.get(
        id,
        { include_input: false },
        this.#requestOptions(combined),
      );
      return response.sdkHttpResponse!.json() as Promise<JsonObject>;
    }, signal);
  }

  async #call<T>(
    operation: (signal: AbortSignal) => PromiseLike<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const abort = new AbortController();
    const combined = signal
      ? AbortSignal.any([signal, abort.signal])
      : abort.signal;
    try {
      return await this.#wait(() => operation(combined), combined, abort);
    } finally {
      abort.abort();
    }
  }

  async #stream(
    operation: (signal: AbortSignal) => PromiseLike<AsyncIterable<unknown>>,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    const abort = new AbortController();
    const combined = signal
      ? AbortSignal.any([signal, abort.signal])
      : abort.signal;
    const wait = <T>(fn: () => PromiseLike<T>) =>
      this.#wait(fn, combined, abort);
    let events: AsyncIterable<unknown>;
    try {
      events = await wait(() => operation(combined));
    } catch (error) {
      abort.abort();
      throw error;
    }

    let iterator: AsyncIterator<unknown> | undefined;
    let closed = false;
    let inFlightNext = false;

    const closeStream = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      abort.abort();
      const target = iterator ?? events[Symbol.asyncIterator]();
      iterator = target;
      const returning = Promise.resolve()
        .then(() => target.return?.())
        .then(
          () => undefined,
          () => undefined,
        );
      if (!inFlightNext) {
        await returning;
      }
    };

    const streamIterator: AsyncIterableIterator<JsonObject> = {
      [Symbol.asyncIterator]() {
        return streamIterator;
      },
      async next(): Promise<IteratorResult<JsonObject>> {
        if (closed) return { value: undefined, done: true };
        iterator ??= events[Symbol.asyncIterator]();
        inFlightNext = true;
        try {
          const event = await wait(() => iterator!.next());
          inFlightNext = false;
          if (event.done) {
            await closeStream();
            return { value: undefined, done: true };
          }
          return { value: event.value as JsonObject, done: false };
        } catch (error) {
          await closeStream();
          throw error;
        } finally {
          inFlightNext = false;
        }
      },
      async return(): Promise<IteratorResult<JsonObject>> {
        await closeStream();
        return { value: undefined, done: true };
      },
      async throw(error?: unknown): Promise<IteratorResult<JsonObject>> {
        await closeStream();
        throw error;
      },
    };
    return streamIterator;
  }

  #wait<T>(
    operation: () => PromiseLike<T>,
    combined: AbortSignal,
    abort: AbortController,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      if (combined.aborted) {
        reject(combined.reason);
        return;
      }
      const onAbort = () => {
        finish();
        reject(combined.reason);
      };
      const timeout = setTimeout(
        () => abort.abort(new GeminiIdleTimeoutError(this.idleTimeoutMs)),
        this.idleTimeoutMs,
      );
      const finish = () => {
        clearTimeout(timeout);
        combined.removeEventListener("abort", onAbort);
      };
      combined.addEventListener("abort", onAbort, { once: true });
      Promise.resolve()
        .then(operation)
        .then(
          (value) => {
            finish();
            resolve(value);
          },
          (error) => {
            finish();
            reject(error);
          },
        );
    });
  }
}
