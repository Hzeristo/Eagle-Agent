import type { TurnExecution } from "@mas-chat/protocol";
import { SessionRunOwnedError } from "./errors.js";

export interface RunHandle {
  bindExecution(execution: TurnExecution): void;
  release(): void;
  signal: AbortSignal;
}

interface OwnedEntry {
  controller: AbortController;
  execution?: TurnExecution;
}

export class RunRegistry {
  readonly #sessions = new Map<string, OwnedEntry>();

  has(sessionId: string): boolean {
    return this.#sessions.has(sessionId);
  }

  execution(sessionId: string): TurnExecution | undefined {
    return this.#sessions.get(sessionId)?.execution;
  }

  claim(sessionId: string): RunHandle {
    if (this.#sessions.has(sessionId)) {
      throw new SessionRunOwnedError(sessionId);
    }
    const controller = new AbortController();
    const entry: OwnedEntry = { controller };
    this.#sessions.set(sessionId, entry);
    let released = false;
    return {
      signal: controller.signal,
      bindExecution(execution: TurnExecution) {
        if (!released) {
          entry.execution = execution;
        }
      },
      release: () => {
        if (!released) {
          released = true;
          if (this.#sessions.get(sessionId) === entry) {
            this.#sessions.delete(sessionId);
          }
        }
      },
    };
  }

  abort(sessionId: string): void {
    this.#sessions.get(sessionId)?.controller.abort();
  }
}
