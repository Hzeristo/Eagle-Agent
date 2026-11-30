import { Cause, Deferred, Effect, Exit, Scope } from "effect";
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

export type EffectRunner = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;

export interface ManagedAbortSignal {
  readonly abort: () => Effect.Effect<void>;
  readonly release: () => Effect.Effect<void>;
  readonly signal: AbortSignal;
}

/**
 * Pure `Effect` `Scope`-backed `AbortSignal` (`zero new AbortController()`).
 * `abort()` synchronously aborts `signal`; `release()` closes `Scope` cleanly with `aborted === false`.
 */
export const makeManagedAbortSignal: Effect.Effect<ManagedAbortSignal> =
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const ready = yield* Deferred.make<AbortSignal>();
    let finishCleanly: (() => void) | undefined;
    yield* Scope.provide(scope)(
      Effect.forkScoped(
        Effect.callback<void>((resume, signal) => {
          finishCleanly = () => resume(Effect.void);
          Deferred.doneUnsafe(ready, Exit.succeed(signal));
        }),
        { startImmediately: true },
      ),
    );
    const signal = yield* Deferred.await(ready);
    return {
      signal,
      abort: (): Effect.Effect<void> => Scope.close(scope, Exit.void),
      release: (): Effect.Effect<void> =>
        Effect.suspend(() => {
          finishCleanly?.();
          return Scope.close(scope, Exit.void);
        }),
    };
  });

export function awaitAbortSignal(
  signal: AbortSignal,
): Effect.Effect<never, unknown> {
  return Effect.callback<never, unknown>((resume) => {
    if (signal.aborted) {
      resume(Effect.fail(signal.reason));
      return;
    }
    const onAbort = (): void => resume(Effect.fail(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });
}

export function tryPromiseEffect<A>(
  fn: () => PromiseLike<A>,
): Effect.Effect<A, unknown> {
  return Effect.tryPromise({ try: fn, catch: (error) => error });
}

export function trySyncEffect<A>(fn: () => A): Effect.Effect<A, unknown> {
  return Effect.try({ try: fn, catch: (error) => error });
}

export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Effect.Effect<void, unknown> {
  return signal
    ? Effect.raceFirst(Effect.sleep(ms), awaitAbortSignal(signal))
    : Effect.sleep(ms);
}

export function forEachStream<T>(
  stream: AsyncIterable<T>,
  onItem: (item: T) => Effect.Effect<"continue" | "stop" | void, unknown>,
  shouldCloseOnStop: () => boolean = () => true,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const iterator = stream[Symbol.asyncIterator]();
    let closeIterator = true;
    try {
      while (true) {
        const next = yield* tryPromiseEffect(() => iterator.next());
        if (next.done) {
          closeIterator = false;
          return;
        }
        if ((yield* onItem(next.value)) === "stop") {
          closeIterator = shouldCloseOnStop();
          return;
        }
      }
    } finally {
      if (closeIterator && iterator.return) {
        void Promise.resolve(iterator.return()).catch(() => undefined);
      }
    }
  });
}

export interface TurnExecution
  extends AsyncGenerator<NormalizedEvent, void, undefined> {
  readonly events: AsyncIterable<NormalizedEvent>;
  inspectState(): LiveTurnState;
  interrupt(request: InterruptRequest): Promise<InterruptOutcome>;
  steer(items: NativeItem[]): SteerReceipt;
  readonly turnId: string | undefined;
}

/**
 * Interrupt-aware rendezvous event channel powered by `Effect` `Deferred` cells.
 * Latches `#closed = true` immediately if `.return()` precedes `.next()` (`P2-1`), and awaits
 * `#driverSettled` on active detach so snapshot flushes / local stops settle before `.return()` resolves.
 */
export class TurnEventChannel {
  readonly #buffer: NormalizedEvent[] = [];
  #closed = false;
  #consumerDetached = false;
  #demandDeferred: Deferred.Deferred<void, ConsumerDetachedError> | undefined;
  readonly #driverSettled = Deferred.makeUnsafe<void>();
  #error: unknown = undefined;
  #hasError = false;
  #interruptSignaled = false;
  readonly #onDetach: (() => Effect.Effect<void> | void) | undefined;
  #pullDeferred:
    | Deferred.Deferred<IteratorResult<NormalizedEvent, void>, unknown>
    | undefined;
  #started = false;
  readonly #startDriver: () => Effect.Effect<void, unknown> | Promise<void>;
  readonly runEffect: EffectRunner;

  constructor(
    startDriver: () => Effect.Effect<void, unknown> | Promise<void>,
    runEffect: EffectRunner,
    onDetach?: () => Effect.Effect<void> | void,
  ) {
    this.#startDriver = startDriver;
    this.runEffect = runEffect;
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
    void this.runEffect(
      Effect.suspend(() => {
        const out = this.#startDriver();
        return Effect.isEffect(out) ? out : tryPromiseEffect(() => out);
      }).pipe(
        Effect.matchCauseEffect({
          onSuccess: () => Effect.sync(() => this.close()),
          onFailure: (cause) =>
            Effect.sync(() => {
              const error = Cause.squash(cause);
              if (error instanceof ConsumerDetachedError) this.close();
              else this.fail(error);
            }),
        }),
        Effect.ensuring(
          Effect.sync(() => Deferred.doneUnsafe(this.#driverSettled, Exit.void)),
        ),
      ),
    );
  }

  emit(event: NormalizedEvent): Effect.Effect<void, ConsumerDetachedError> {
    return Effect.gen({ self: this }, function* () {
      if (this.#consumerDetached) {
        return yield* Effect.fail(new ConsumerDetachedError());
      }
      if (this.#closed) return;

      if (this.#pullDeferred) {
        const pull = this.#pullDeferred;
        this.#pullDeferred = undefined;
        Deferred.doneUnsafe(pull, Exit.succeed({ value: event, done: false }));
      } else {
        this.#buffer.push(event);
      }

      if (this.#interruptSignaled) {
        this.#interruptSignaled = false;
        return;
      }
      if (this.#consumerDetached) {
        return yield* Effect.fail(new ConsumerDetachedError());
      }
      if (this.#pullDeferred) return;

      const demand = yield* Deferred.make<void, ConsumerDetachedError>();
      this.#demandDeferred = demand;
      yield* Deferred.await(demand);
    });
  }

  emitBuffered(event: NormalizedEvent): void {
    if (this.#closed || this.#consumerDetached) return;
    if (this.#pullDeferred) {
      const pull = this.#pullDeferred;
      this.#pullDeferred = undefined;
      Deferred.doneUnsafe(pull, Exit.succeed({ value: event, done: false }));
      return;
    }
    this.#buffer.push(event);
  }

  notifyInterrupt(): void {
    if (this.#closed || this.#consumerDetached) return;
    this.ensureStarted();
    if (this.#demandDeferred) {
      this.#releaseDemand();
    } else {
      this.#interruptSignaled = true;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#releaseDemand();
    if (this.#pullDeferred && this.#buffer.length === 0) {
      const pull = this.#pullDeferred;
      this.#pullDeferred = undefined;
      Deferred.doneUnsafe(pull, Exit.succeed({ value: undefined, done: true }));
    }
  }

  fail(error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#hasError = true;
    this.#error = error;
    this.#releaseDemand();
    if (this.#pullDeferred && this.#buffer.length === 0) {
      const pull = this.#pullDeferred;
      this.#pullDeferred = undefined;
      Deferred.doneUnsafe(pull, Exit.fail(error));
    }
  }

  detachConsumer(): Promise<IteratorResult<NormalizedEvent, void>> {
    return this.runEffect(
      Effect.gen({ self: this }, function* () {
        const wasStarted = this.#started;
        this.#consumerDetached = true;
        this.#buffer.length = 0;
        if (this.#demandDeferred) {
          const demand = this.#demandDeferred;
          this.#demandDeferred = undefined;
          Deferred.doneUnsafe(demand, Exit.fail(new ConsumerDetachedError()));
        }
        this.close();
        const detachOut = this.#onDetach?.();
        if (Effect.isEffect(detachOut)) yield* detachOut;
        if (wasStarted) yield* Deferred.await(this.#driverSettled);
        return { value: undefined, done: true } as const;
      }),
    );
  }

  next(): Promise<IteratorResult<NormalizedEvent, void>> {
    return this.runEffect(
      Effect.gen({ self: this }, function* () {
        if (this.#buffer.length > 0) {
          const nextEvent = this.#buffer.shift()!;
          if (this.#buffer.length === 0) this.#releaseDemand();
          return { value: nextEvent, done: false };
        }
        if (this.#hasError) {
          const err = this.#error;
          this.#hasError = false;
          this.#error = undefined;
          return yield* Effect.fail(err);
        }
        if (this.#closed) return { value: undefined, done: true };

        const pull = yield* Deferred.make<
          IteratorResult<NormalizedEvent, void>,
          unknown
        >();
        this.#pullDeferred = pull;
        this.#releaseDemand();
        this.ensureStarted();
        return yield* Deferred.await(pull);
      }),
    );
  }

  #releaseDemand(): void {
    if (this.#demandDeferred) {
      const demand = this.#demandDeferred;
      this.#demandDeferred = undefined;
      Deferred.doneUnsafe(demand, Exit.void);
    }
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
      const promise = options.interrupt(request);
      channel.notifyInterrupt();
      return promise;
    },
    next: () => channel.next(),
    return: () => channel.detachConsumer(),
    async throw(error) {
      await channel.detachConsumer();
      throw error;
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
  resolveAbortedTurn(
    status: TerminalStatus,
    event?: TerminalNormalizedEvent,
  ): void;
  resolveCoalescedRestart(
    nextTurnId: string,
    mergedInput: NativeItem[],
    interactionIndex?: number,
  ): Effect.Effect<void>;
  resolvePreemptedStep(interactionIndex: number): void;
  rotateStep(): Effect.Effect<void>;
  readonly runEffect: EffectRunner;
  settleRemainingWaiters(fallbackStatus?: TerminalStatus): void;
  sleep(ms: number): Effect.Effect<void, unknown>;
  stepSignal(): AbortSignal | undefined;
}

const REJECTED_TERMINAL_OUTCOME: InterruptOutcome = {
  kind: "rejected",
  phase: "TERMINAL",
  reason: "already_terminal",
};

export function createTurnExecutionController(
  machine: TurnStateMachine,
  callerSignal: AbortSignal | undefined,
  startDriver: (
    ctx: TurnExecutionController,
  ) => Effect.Effect<void, unknown> | Promise<void>,
  runEffect: EffectRunner,
): { controller: TurnExecutionController; execution: TurnExecution } {
  let turnManaged: ManagedAbortSignal | undefined;
  let stepManaged: ManagedAbortSignal | undefined;
  let turnAborted = false;
  let stepAbortPending = false;
  let abortPending = false;
  let preemptDowngraded = false;

  let coalesceDeferred = Deferred.makeUnsafe<InterruptOutcome>();
  let preemptDeferred = Deferred.makeUnsafe<InterruptOutcome>();
  const abortDeferred = Deferred.makeUnsafe<InterruptOutcome>();

  const acquireFreshStep = Effect.gen(function* () {
    const prev = stepManaged;
    stepManaged = undefined;
    if (prev) yield* prev.release();
    const next = yield* makeManagedAbortSignal;
    stepManaged = next;
    if (stepAbortPending || turnAborted || channel.consumerDetached) {
      yield* next.abort();
    }
  });

  const abortStepEffect = Effect.suspend(() => {
    stepAbortPending = true;
    return stepManaged ? stepManaged.abort() : Effect.void;
  });

  const abortTurnAndStepEffect = Effect.suspend(() => {
    turnAborted = true;
    stepAbortPending = true;
    return Effect.all(
      [
        stepManaged ? stepManaged.abort() : Effect.void,
        turnManaged ? turnManaged.abort() : Effect.void,
      ],
      { discard: true },
    );
  });

  const settleAbort = (
    status: TerminalStatus,
    event?: TerminalNormalizedEvent,
  ): void => {
    abortPending = false;
    Deferred.doneUnsafe(preemptDeferred, Exit.succeed(REJECTED_TERMINAL_OUTCOME));
    Deferred.doneUnsafe(coalesceDeferred, Exit.succeed(REJECTED_TERMINAL_OUTCOME));
    const outcome: InterruptOutcome = {
      kind: "aborted_turn",
      status,
      ...(event === undefined ? {} : { event }),
    };
    Deferred.doneUnsafe(abortDeferred, Exit.succeed(outcome));
  };

  let channel!: TurnEventChannel;

  const controller: TurnExecutionController = {
    machine,
    callerSignal,
    runEffect,
    get channel() {
      return channel;
    },
    phase: () => machine.phase,
    hasAbortWaiters: () =>
      abortPending && !Deferred.isDoneUnsafe(abortDeferred),
    rotateStep(): Effect.Effect<void> {
      stepAbortPending = false;
      return acquireFreshStep;
    },
    stepSignal(): AbortSignal | undefined {
      const signals: AbortSignal[] = [];
      if (turnManaged) signals.push(turnManaged.signal);
      if (stepManaged) signals.push(stepManaged.signal);
      if (callerSignal) signals.push(callerSignal);
      return signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals);
    },
    sleep: (ms: number) => sleepWithSignal(ms, controller.stepSignal()),
    resolveCoalescedRestart(nextTurnId, mergedInput, interactionIndex = 0) {
      return Effect.gen(function* () {
        stepAbortPending = false;
        yield* acquireFreshStep;
        machine.coalesceRestarted(nextTurnId, interactionIndex);
        const target = coalesceDeferred;
        coalesceDeferred = Deferred.makeUnsafe<InterruptOutcome>();
        const outcome: InterruptOutcome = {
          kind: "coalesced",
          mergedInput,
          turnId: nextTurnId,
        };
        Deferred.doneUnsafe(target, Exit.succeed(outcome));
      });
    },
    resolvePreemptedStep(interactionIndex: number): void {
      const downgraded = preemptDowngraded;
      preemptDowngraded = false;
      const target = preemptDeferred;
      preemptDeferred = Deferred.makeUnsafe<InterruptOutcome>();
      const outcome: InterruptOutcome = {
        kind: "preempted_step",
        interactionIndex,
        ...(downgraded ? { downgradedFromCoalesce: true } : {}),
      };
      Deferred.doneUnsafe(target, Exit.succeed(outcome));
    },
    resolveAbortedTurn(status, event): void {
      machine.markTerminal(status);
      settleAbort(status, event);
    },
    settleRemainingWaiters(fallbackStatus: TerminalStatus = "cancelled"): void {
      if (machine.phase !== "TERMINAL") machine.markTerminal(fallbackStatus);
      settleAbort(machine.inspect().terminalStatus ?? fallbackStatus);
    },
  };

  channel = new TurnEventChannel(
    () =>
      Effect.gen(function* () {
        turnManaged = yield* makeManagedAbortSignal;
        stepManaged = yield* makeManagedAbortSignal;
        if (turnAborted || channel.consumerDetached) {
          yield* abortTurnAndStepEffect;
        } else if (stepAbortPending) {
          yield* stepManaged.abort();
        }
        const out = startDriver(controller);
        yield* Effect.isEffect(out) ? out : tryPromiseEffect(() => out);
      }).pipe(
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            const err = Cause.squash(cause);
            controller.settleRemainingWaiters(
              err instanceof ConsumerDetachedError ? "cancelled" : "failed",
            );
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            controller.settleRemainingWaiters("completed");
            const [s, t] = [stepManaged, turnManaged];
            stepManaged = undefined;
            turnManaged = undefined;
            if (s) yield* s.release();
            if (t) yield* t.release();
          }),
        ),
      ),
    runEffect,
    () =>
      Effect.gen(function* () {
        controller.settleRemainingWaiters("cancelled");
        yield* abortTurnAndStepEffect;
      }),
  );

  const execution = createTurnExecutionHandle({
    channel,
    inspectState: () => machine.inspect(),
    steer: (items) => machine.steer(items),
    interrupt: (request: InterruptRequest): Promise<InterruptOutcome> =>
      runEffect(
        Effect.gen(function* () {
          if (channel.closed) {
            controller.settleRemainingWaiters("cancelled");
            return REJECTED_TERMINAL_OUTCOME;
          }
          const decision = machine.evaluateInterrupt(request);
          if (decision.action === "immediate") return decision.outcome;
          if (decision.action === "coalesce") {
            const waiter = coalesceDeferred;
            yield* abortStepEffect;
            return yield* Deferred.await(waiter);
          }
          if (decision.action === "preempt_step") {
            preemptDowngraded = decision.downgradedFromCoalesce === true;
            const waiter = preemptDeferred;
            yield* abortStepEffect;
            return yield* Deferred.await(waiter);
          }
          abortPending = true;
          yield* abortTurnAndStepEffect;
          return yield* Deferred.await(abortDeferred);
        }),
      ),
    turnId: () => machine.turnId,
  });

  return { controller, execution };
}
