import { Effect } from "effect";
import { GoogleGenAI, type Interactions } from "@google/genai";
import {
  awaitAbortSignal,
  makeManagedAbortSignal,
  tryPromiseEffect,
  type JsonObject,
} from "@mas-chat/protocol";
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
  cancel(id: string, signal?: AbortSignal): Promise<JsonObject>;
  create(
    request: ReturnType<typeof buildGeminiRequest>,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>>;
  resetConnections?(): Promise<void> | void;
  resume(
    id: string,
    cursor: string | undefined,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>>;
  retrieve(id: string, signal?: AbortSignal): Promise<JsonObject>;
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
  #forceFreshNextConnection = false;

  constructor(
    client: GoogleGenAI,
    readonly idleTimeoutMs = DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
    dispatcher?: UndiciDispatcherLike,
  ) {
    this.#client = client;
    this.#dispatcher = dispatcher;
  }

  /**
   * Marks the next outbound Interactions request to rotate away from any pre-sleep
   * pooled socket (`SleepWakeMonitor` integration), then resumes Keep-Alive reuse.
   */
  resetConnections(): void {
    this.#forceFreshNextConnection = true;
  }

  #consumeConnectionHeader(): "close" | "keep-alive" {
    if (this.#forceFreshNextConnection) {
      this.#forceFreshNextConnection = false;
      return "close";
    }
    return "keep-alive";
  }

  #requestOptions(signal: AbortSignal) {
    return {
      signal,
      retries: { strategy: "none" as const },
      headers: {
        "X-Server-Timeout": "1800",
        Connection: this.#consumeConnectionHeader(),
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
  ): Promise<AsyncIterable<JsonObject>> {
    return this.createStream(request, signal);
  }

  createStream(
    request: GeminiStreamingParams,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    return this.#stream(
      (combined) =>
        this.#client.interactions.create(
          request,
          this.#requestOptions(combined),
        ),
      signal,
    );
  }

  resume(
    id: string,
    cursor: string | undefined,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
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

  #call<T>(
    operation: (signal: AbortSignal) => PromiseLike<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const managed = yield* makeManagedAbortSignal;
        const combined = signal
          ? AbortSignal.any([signal, managed.signal])
          : managed.signal;
        return yield* this.#waitEffect(() => operation(combined), signal).pipe(
          Effect.tapError(() => managed.abort()),
          Effect.ensuring(managed.release()),
        );
      }),
    );
  }

  #stream(
    operation: (signal: AbortSignal) => PromiseLike<AsyncIterable<unknown>>,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    return Effect.runPromise(
      Effect.gen({ self: this }, function* () {
        const managed = yield* makeManagedAbortSignal;
        const combined = signal
          ? AbortSignal.any([signal, managed.signal])
          : managed.signal;
        const events = yield* this.#waitEffect(
          () => operation(combined),
          signal,
        ).pipe(Effect.tapError(() => managed.abort()));

        let iterator: AsyncIterator<unknown> | undefined;
        let closed = false;
        let inFlightNext = false;

        const closeStreamEffect = (
          abortSocket: boolean,
        ): Effect.Effect<void> =>
          Effect.gen(function* () {
            if (closed) return;
            closed = true;
            yield* abortSocket ? managed.abort() : managed.release();
            const target = iterator ?? events[Symbol.asyncIterator]();
            iterator = target;
            const returning = tryPromiseEffect(() =>
              Promise.resolve(target.return?.()),
            ).pipe(Effect.catch(() => Effect.void));
            if (!inFlightNext) {
              yield* returning;
            } else {
              void Effect.runPromise(returning);
            }
          });

        const self = this;
        const streamIterator: AsyncIterableIterator<JsonObject> = {
          [Symbol.asyncIterator]() {
            return streamIterator;
          },
          next(): Promise<IteratorResult<JsonObject>> {
            return Effect.runPromise(
              Effect.gen(function* () {
                if (closed) return { value: undefined, done: true } as const;
                iterator ??= events[Symbol.asyncIterator]();
                inFlightNext = true;
                return yield* self
                  .#waitEffect(() => iterator!.next(), signal)
                  .pipe(
                    Effect.flatMap(
                      (event): Effect.Effect<IteratorResult<JsonObject>> => {
                        inFlightNext = false;
                        if (event.done) {
                          return closeStreamEffect(false).pipe(
                            Effect.as({ value: undefined, done: true }),
                          );
                        }
                        return Effect.succeed({
                          value: event.value as JsonObject,
                          done: false,
                        });
                      },
                    ),
                    Effect.tapError(() => {
                      inFlightNext = false;
                      return closeStreamEffect(true);
                    }),
                    Effect.ensuring(
                      Effect.sync(() => {
                        inFlightNext = false;
                      }),
                    ),
                  );
              }),
            );
          },
          return(): Promise<IteratorResult<JsonObject>> {
            return Effect.runPromise(
              closeStreamEffect(true).pipe(
                Effect.as({ value: undefined, done: true } as const),
              ),
            );
          },
          throw(error?: unknown): Promise<IteratorResult<JsonObject>> {
            return Effect.runPromise(
              closeStreamEffect(true).pipe(Effect.andThen(Effect.fail(error))),
            );
          },
        };
        return streamIterator;
      }),
    );
  }

  #waitEffect<T>(
    operation: () => PromiseLike<T>,
    callerSignal?: AbortSignal,
  ): Effect.Effect<T, unknown> {
    const withTimeout = tryPromiseEffect(operation).pipe(
      Effect.timeoutOrElse({
        duration: this.idleTimeoutMs,
        orElse: () =>
          Effect.fail(new GeminiIdleTimeoutError(this.idleTimeoutMs)),
      }),
    );
    return callerSignal
      ? Effect.raceFirst(withTimeout, awaitAbortSignal(callerSignal))
      : withTimeout;
  }
}
