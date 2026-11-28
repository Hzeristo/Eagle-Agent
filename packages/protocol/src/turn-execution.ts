import { ConsumerDetachedError } from "./domain-errors.js";
import type {
  InterruptOutcome,
  InterruptRequest,
  LiveTurnState,
  SteerReceipt,
  TurnPhase,
  TurnStateMachine,
} from "./turn-state-machine.js";
import type {
  BackendAttachOptions,
  NativeItem,
  NormalizedEvent,
  TerminalNormalizedEvent,
  TerminalStatus,
} from "./types.js";

export { ConsumerDetachedError };

export interface TurnExecution
  extends AsyncGenerator<NormalizedEvent, void, undefined> {
  readonly events: AsyncIterable<NormalizedEvent>;
  inspectState(): LiveTurnState;
  interrupt(request: InterruptRequest): Promise<InterruptOutcome>;
  steer(items: NativeItem[]): SteerReceipt;
  readonly turnId: string | undefined;
}

/**
 * Interrupt-aware rendezvous event channel connecting a runtime turn driver loop
 * to `TurnExecution`. Latches `#closed = true` immediately if `.return()` is called
 * before `.next()` so subsequent `interrupt()` never spawns an unstarted driver (`P2-1`).
 */
export class TurnEventChannel {
  readonly #buffer: NormalizedEvent[] = [];
  #closed = false;
  #consumerDetached = false;
  #error: unknown = undefined;
  #hasError = false;
  #interruptSignaled = false;
  readonly #onDetach: (() => void) | undefined;
  #pullWaiter:
    | {
        reject: (error: unknown) => void;
        resolve: (result: IteratorResult<NormalizedEvent, void>) => void;
      }
    | undefined;
  #demandWaiter:
    | { reject: (error: unknown) => void; resolve: () => void }
    | undefined;
  #started = false;
  readonly #startDriver: () => Promise<void>;

  constructor(startDriver: () => Promise<void>, onDetach?: () => void) {
    this.#startDriver = startDriver;
    this.#onDetach = onDetach;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get consumerDetached(): boolean {
    return this.#consumerDetached;
  }

  ensureStarted(): void {
    if (this.#started || this.#closed || this.#consumerDetached) return;
    this.#started = true;
    void this.#startDriver().then(
      () => this.close(),
      (error: unknown) => {
        if (error instanceof ConsumerDetachedError) {
          this.close();
          return;
        }
        this.fail(error);
      },
    );
  }

  async emit(event: NormalizedEvent): Promise<void> {
    if (this.#consumerDetached) throw new ConsumerDetachedError();
    if (this.#closed) return;

    if (this.#pullWaiter) {
      const waiter = this.#pullWaiter;
      this.#pullWaiter = undefined;
      waiter.resolve({ value: event, done: false });
    } else {
      this.#buffer.push(event);
    }

    if (this.#interruptSignaled) {
      this.#interruptSignaled = false;
      return;
    }
    if (this.#consumerDetached) throw new ConsumerDetachedError();
    if (this.#pullWaiter) return;

    await new Promise<void>((resolve, reject) => {
      this.#demandWaiter = { resolve, reject };
    });
  }

  emitBuffered(event: NormalizedEvent): void {
    if (this.#closed || this.#consumerDetached) return;
    if (this.#pullWaiter) {
      const waiter = this.#pullWaiter;
      this.#pullWaiter = undefined;
      waiter.resolve({ value: event, done: false });
      return;
    }
    this.#buffer.push(event);
  }

  notifyInterrupt(): void {
    if (this.#closed || this.#consumerDetached) return;
    this.ensureStarted();
    this.#interruptSignaled = true;
    if (this.#demandWaiter) {
      const waiter = this.#demandWaiter;
      this.#demandWaiter = undefined;
      waiter.resolve();
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#demandWaiter) {
      const waiter = this.#demandWaiter;
      this.#demandWaiter = undefined;
      waiter.resolve();
    }
    if (this.#pullWaiter && this.#buffer.length === 0) {
      const waiter = this.#pullWaiter;
      this.#pullWaiter = undefined;
      waiter.resolve({ value: undefined, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#hasError = true;
    this.#error = error;
    if (this.#demandWaiter) {
      const waiter = this.#demandWaiter;
      this.#demandWaiter = undefined;
      waiter.resolve();
    }
    if (this.#pullWaiter && this.#buffer.length === 0) {
      const waiter = this.#pullWaiter;
      this.#pullWaiter = undefined;
      waiter.reject(error);
    }
  }

  detachConsumer(): Promise<IteratorResult<NormalizedEvent, void>> {
    this.#consumerDetached = true;
    this.#buffer.length = 0;
    if (this.#demandWaiter) {
      const waiter = this.#demandWaiter;
      this.#demandWaiter = undefined;
      waiter.reject(new ConsumerDetachedError());
    }
    this.close();
    this.#onDetach?.();
    return Promise.resolve({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<NormalizedEvent, void>> {
    if (!this.#closed && !this.#consumerDetached) this.ensureStarted();

    if (this.#buffer.length > 0) {
      const nextEvent = this.#buffer.shift()!;
      if (this.#buffer.length === 0 && this.#demandWaiter) {
        const waiter = this.#demandWaiter;
        this.#demandWaiter = undefined;
        waiter.resolve();
      }
      return Promise.resolve({ value: nextEvent, done: false });
    }

    if (this.#hasError) {
      const err = this.#error;
      this.#hasError = false;
      this.#error = undefined;
      return Promise.reject(err);
    }

    if (this.#closed) return Promise.resolve({ value: undefined, done: true });

    if (this.#demandWaiter) {
      const waiter = this.#demandWaiter;
      this.#demandWaiter = undefined;
      waiter.resolve();
    }

    return new Promise<IteratorResult<NormalizedEvent, void>>((resolve, reject) => {
      this.#pullWaiter = { resolve, reject };
    });
  }
}

export function createTurnExecutionHandle(options: {
  channel: TurnEventChannel;
  inspectState: () => LiveTurnState;
  interrupt: (request: InterruptRequest) => Promise<InterruptOutcome>;
  steer: (items: NativeItem[]) => SteerReceipt;
  turnId?: () => string | undefined;
}): TurnExecution {
  const { channel } = options;
  const handle: TurnExecution = {
    get turnId() {
      return options.turnId?.() ?? options.inspectState().turnId;
    },
    get events() {
      return handle;
    },
    inspectState: options.inspectState,
    steer: options.steer,
    interrupt(request) {
      channel.notifyInterrupt();
      return options.interrupt(request);
    },
    next: () => channel.next(),
    return: () => channel.detachConsumer(),
    throw(error) {
      void channel.detachConsumer();
      return Promise.reject(error);
    },
    [Symbol.asyncIterator]: () => handle,
    async [Symbol.asyncDispose]() {
      await channel.detachConsumer();
    },
  };
  return handle;
}

export function unpackAttachOptions(
  options: AbortSignal | BackendAttachOptions | undefined,
): BackendAttachOptions {
  if (!options) return {};
  if (options instanceof AbortSignal || "aborted" in options) {
    return { signal: options as AbortSignal };
  }
  return options;
}

export interface TurnExecutionController {
  readonly callerSignal: AbortSignal | undefined;
  readonly channel: TurnEventChannel;
  hasAbortWaiters(): boolean;
  readonly machine: TurnStateMachine;
  phase(): TurnPhase;
  resolveAbortedTurn(status: TerminalStatus, event?: TerminalNormalizedEvent): void;
  resolveCoalescedRestart(
    nextTurnId: string,
    mergedInput: NativeItem[],
    interactionIndex?: number,
  ): void;
  resolvePreemptedStep(interactionIndex: number): void;
  rotateStepController(): void;
  settleRemainingWaiters(fallbackStatus?: TerminalStatus): void;
  stepSignal(): AbortSignal | undefined;
}

function drainWaiters(
  waiters: Array<(outcome: InterruptOutcome) => void>,
  outcome: InterruptOutcome,
): void {
  for (const resolve of waiters.splice(0)) resolve(outcome);
}

export function createTurnExecutionController(
  machine: TurnStateMachine,
  callerSignal: AbortSignal | undefined,
  startDriver: (ctx: TurnExecutionController) => Promise<void>,
): { controller: TurnExecutionController; execution: TurnExecution } {
  const turnController = new AbortController();
  let stepController = new AbortController();
  let preemptDowngraded = false;

  const coalesceWaiters: Array<(outcome: InterruptOutcome) => void> = [];
  const preemptWaiters: Array<(outcome: InterruptOutcome) => void> = [];
  const abortWaiters: Array<(outcome: InterruptOutcome) => void> = [];

  const rejectedTerminalOutcome: InterruptOutcome = {
    kind: "rejected",
    phase: "TERMINAL",
    reason: "already_terminal",
  };

  let channel!: TurnEventChannel;

  const controller: TurnExecutionController = {
    machine,
    callerSignal,
    get channel() {
      return channel;
    },
    phase: () => machine.phase,
    hasAbortWaiters: () => abortWaiters.length > 0,
    rotateStepController() {
      stepController = new AbortController();
    },
    stepSignal() {
      const signals: AbortSignal[] = [turnController.signal, stepController.signal];
      if (callerSignal) signals.push(callerSignal);
      return AbortSignal.any(signals);
    },
    resolveCoalescedRestart(nextTurnId, mergedInput, interactionIndex = 0) {
      stepController = new AbortController();
      machine.coalesceRestarted(nextTurnId, interactionIndex);
      drainWaiters(coalesceWaiters, { kind: "coalesced", mergedInput, turnId: nextTurnId });
    },
    resolvePreemptedStep(interactionIndex) {
      const downgraded = preemptDowngraded;
      preemptDowngraded = false;
      drainWaiters(preemptWaiters, {
        kind: "preempted_step",
        interactionIndex,
        ...(downgraded ? { downgradedFromCoalesce: true } : {}),
      });
    },
    resolveAbortedTurn(status, event) {
      machine.markTerminal(status);
      drainWaiters(preemptWaiters, rejectedTerminalOutcome);
      drainWaiters(coalesceWaiters, rejectedTerminalOutcome);
      drainWaiters(abortWaiters, {
        kind: "aborted_turn",
        status,
        ...(event === undefined ? {} : { event }),
      });
    },
    settleRemainingWaiters(fallbackStatus: TerminalStatus = "cancelled") {
      if (machine.phase !== "TERMINAL") machine.markTerminal(fallbackStatus);
      const terminalStatus = machine.inspect().terminalStatus ?? fallbackStatus;
      drainWaiters(preemptWaiters, rejectedTerminalOutcome);
      drainWaiters(coalesceWaiters, rejectedTerminalOutcome);
      drainWaiters(abortWaiters, { kind: "aborted_turn", status: terminalStatus });
    },
  };

  channel = new TurnEventChannel(
    async () => {
      try {
        await startDriver(controller);
      } catch (error) {
        controller.settleRemainingWaiters(
          error instanceof ConsumerDetachedError ? "cancelled" : "failed",
        );
        throw error;
      } finally {
        controller.settleRemainingWaiters("completed");
      }
    },
    () => controller.settleRemainingWaiters("cancelled"),
  );

  const execution = createTurnExecutionHandle({
    channel,
    inspectState: () => machine.inspect(),
    steer: (items) => machine.steer(items),
    interrupt: (request: InterruptRequest) => {
      if (channel.closed) {
        controller.settleRemainingWaiters("cancelled");
        return Promise.resolve(rejectedTerminalOutcome);
      }
      const decision = machine.evaluateInterrupt(request);
      if (decision.action === "immediate") return Promise.resolve(decision.outcome);
      if (decision.action === "coalesce") {
        return new Promise<InterruptOutcome>((resolve) => {
          coalesceWaiters.push(resolve);
          stepController.abort(new Error("Turn coalesced"));
        });
      }
      if (decision.action === "preempt_step") {
        preemptDowngraded = decision.downgradedFromCoalesce === true;
        return new Promise<InterruptOutcome>((resolve) => {
          preemptWaiters.push(resolve);
          stepController.abort(new Error("Step preempted"));
        });
      }
      return new Promise<InterruptOutcome>((resolve) => {
        abortWaiters.push(resolve);
        stepController.abort(new Error("Turn aborted"));
        turnController.abort(new Error("Turn aborted"));
      });
    },
    turnId: () => machine.turnId,
  });

  return { controller, execution };
}
