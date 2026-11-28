import type { NormalizedEvent, SessionBinding } from "@mas-chat/protocol";

export function sameSessionBinding(
  a: SessionBinding,
  b: SessionBinding,
): boolean {
  return a.provider === b.provider && a.api === b.api && a.model === b.model;
}

/**
 * Per-key FIFO async mutex serializing mutations per entity (`BotId`) while
 * automatically pruning idle keys so quiescent bots retain zero map entries.
 */
export class KeyedMutex<K> {
  readonly #tails = new Map<K, Promise<void>>();

  isLocked(key: K): boolean {
    return this.#tails.has(key);
  }

  runExclusive<T>(key: K, fn: () => Promise<T>): Promise<T> {
    const prior = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prior.then(() => gate);
    this.#tails.set(key, nextTail);

    return prior.then(async () => {
      try {
        return await fn();
      } finally {
        release();
        if (this.#tails.get(key) === nextTail) {
          this.#tails.delete(key);
        }
      }
    });
  }
}

const DEFAULT_TAP_MAX_BUFFERED_EVENTS = 8_192;

function isDroppableDeltaEvent(event: NormalizedEvent): boolean {
  return (
    (event.kind === "assistant_text" || event.kind === "reasoning") &&
    event.delta !== undefined
  );
}

/**
 * Detach-safe, unhandled-rejection-safe `AsyncIterable<NormalizedEvent>` tap fed by
 * an eager background pump (`#pumpBotExecution`, `P0-5`):
 * - If a caller never iterates `.events` or detaches mid-stream (`break` / `return()`),
 *   the underlying turn pump continues uninterrupted to seal `turns.jsonl` and clear `bot_busy`;
 * - Stream errors are stored as plain state until `.next()` is awaited, preventing
 *   `UnhandledPromiseRejection` on unconsumed turn handles.
 */
export class TurnStreamTap implements AsyncIterable<NormalizedEvent> {
  readonly #maxBuffered: number;
  #items: Array<NormalizedEvent | undefined> = [];
  #head = 0;
  #closed = false;
  #detached = false;
  #hasError = false;
  #error: unknown = undefined;
  #waiter:
    | {
        reject: (error: unknown) => void;
        resolve: (result: IteratorResult<NormalizedEvent, void>) => void;
      }
    | undefined;

  constructor(maxBuffered = DEFAULT_TAP_MAX_BUFFERED_EVENTS) {
    this.#maxBuffered = Math.max(64, maxBuffered);
  }

  get #bufferedCount(): number {
    return this.#items.length - this.#head;
  }

  push(event: NormalizedEvent): void {
    if (this.#closed || this.#detached) return;

    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = undefined;
      waiter.resolve({ value: event, done: false });
      return;
    }

    if (this.#bufferedCount >= this.#maxBuffered) {
      this.#evictOneDroppableOrOldest();
    }
    this.#items.push(event);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#waiter && this.#bufferedCount === 0) {
      const waiter = this.#waiter;
      this.#waiter = undefined;
      waiter.resolve({ value: undefined, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#detached) return;
    if (this.#waiter && this.#bufferedCount === 0) {
      const waiter = this.#waiter;
      this.#waiter = undefined;
      waiter.reject(error);
      return;
    }
    this.#hasError = true;
    this.#error = error;
  }

  detach(): Promise<IteratorResult<NormalizedEvent, void>> {
    this.#detached = true;
    this.#items = [];
    this.#head = 0;
    this.#hasError = false;
    this.#error = undefined;
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = undefined;
      waiter.resolve({ value: undefined, done: true });
    }
    return Promise.resolve({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<NormalizedEvent, void>> {
    if (this.#detached) {
      return Promise.resolve({ value: undefined, done: true });
    }

    if (this.#bufferedCount > 0) {
      const value = this.#items[this.#head]!;
      this.#items[this.#head] = undefined;
      this.#head += 1;
      if (this.#head === this.#items.length) {
        this.#items = [];
        this.#head = 0;
      } else if (this.#head >= 1_024 && this.#head * 2 >= this.#items.length) {
        this.#items = this.#items.slice(this.#head);
        this.#head = 0;
      }
      return Promise.resolve({ value, done: false });
    }

    if (this.#hasError) {
      const err = this.#error;
      this.#hasError = false;
      this.#error = undefined;
      return Promise.reject(err);
    }

    if (this.#closed) {
      return Promise.resolve({ value: undefined, done: true });
    }

    return new Promise<IteratorResult<NormalizedEvent, void>>(
      (resolve, reject) => {
        this.#waiter = { resolve, reject };
      },
    );
  }

  [Symbol.asyncIterator](): AsyncIterator<NormalizedEvent, void, undefined> {
    return {
      next: () => this.next(),
      return: () => this.detach(),
      throw: (err) => {
        void this.detach();
        return Promise.reject(err);
      },
    };
  }

  #evictOneDroppableOrOldest(): void {
    for (let i = this.#head; i < this.#items.length; i += 1) {
      const candidate = this.#items[i];
      if (candidate && isDroppableDeltaEvent(candidate)) {
        this.#items.splice(i, 1);
        return;
      }
    }
    if (this.#bufferedCount > 0) {
      this.#items[this.#head] = undefined;
      this.#head += 1;
    }
  }
}
