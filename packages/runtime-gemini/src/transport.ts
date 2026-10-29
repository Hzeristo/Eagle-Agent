import { GoogleGenAI } from "@google/genai";
import type { JsonObject } from "@mas-chat/protocol";
import type { buildGeminiRequest } from "./request.js";
import { GeminiIdleTimeoutError } from "./errors.js";

export const DEFAULT_GEMINI_IDLE_TIMEOUT_MS = 300_000;

export interface GeminiTransport {
  create(
    request: ReturnType<typeof buildGeminiRequest>,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>>;
}

export function createGoogleInteractionsTransport(
  apiKey: string,
  baseURL: string,
  idleTimeoutMs = DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
): GoogleInteractionsTransport {
  return new GoogleInteractionsTransport(
    new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: "v1beta", baseUrl: baseURL },
    }),
    idleTimeoutMs,
  );
}

export class GoogleInteractionsTransport implements GeminiTransport {
  readonly #client: GoogleGenAI;
  constructor(
    client: GoogleGenAI,
    readonly idleTimeoutMs = DEFAULT_GEMINI_IDLE_TIMEOUT_MS,
  ) {
    this.#client = client;
  }

  async create(
    request: ReturnType<typeof buildGeminiRequest>,
    signal?: AbortSignal,
  ): Promise<AsyncIterable<JsonObject>> {
    const abort = new AbortController();
    const combined = signal
      ? AbortSignal.any([signal, abort.signal])
      : abort.signal;
    const wait = <T>(operation: () => Promise<T>): Promise<T> =>
      new Promise((resolve, reject) => {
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
    const events = await wait(() =>
      this.#client.interactions.create(request, {
        signal: combined,
        retries: { strategy: "none" },
      }),
    );
    return (async function* () {
      const iterator = events[Symbol.asyncIterator]();
      try {
        while (true) {
          const event = await wait(() => iterator.next());
          if (event.done) return;
          yield event.value as unknown as JsonObject;
        }
      } finally {
        abort.abort();
        // Abort the fetch before releasing the reader. Never wait indefinitely
        // on an upstream iterator that ignores cancellation.
        void Promise.resolve(iterator.return?.()).catch(() => {});
      }
    })();
  }
}
