import {
  Deferred,
  Duration,
  Effect,
  Exit,
  type Fiber,
  Schedule,
  Scope,
} from "effect";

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

/**
 * Acquires a `Scope`-bound `ManagedAbortSignal` that releases cleanly ONLY when
 * `isFinishedCleanly()` is `true`, and aborts immediately on any premature `Scope.close`
 * (including `Scope.close(stepScope, Exit.void)` preemption) or fiber interruption.
 */
export function acquireStepAbortSignal(
  isFinishedCleanly: () => boolean,
): Effect.Effect<ManagedAbortSignal, never, Scope.Scope> {
  return Effect.acquireRelease(makeManagedAbortSignal, (managed) =>
    isFinishedCleanly() ? managed.release() : managed.abort(),
  );
}

export function awaitAbortSignal(
  signal: AbortSignal,
): Effect.Effect<never, never> {
  return Effect.callback<never, never>((resume) => {
    if (signal.aborted) {
      resume(Effect.interrupt);
      return;
    }
    const onAbort = (): void => resume(Effect.interrupt);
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

export interface TransientRetryScheduleOptions<E = unknown> {
  readonly baseDelayMs?: number;
  readonly factor?: number;
  readonly jitter?: boolean;
  readonly maxDelayMs?: number;
  readonly maxRetries: number;
  readonly shouldRetry?: (error: E, attempt: number) => boolean;
}

/**
 * Builds a `TestClock`-deterministic exponential backoff `Schedule` with capped delay
 * and fail-closed `shouldRetry` predicate.
 */
export function makeTransientRetrySchedule<E = unknown>(
  options: TransientRetryScheduleOptions<E>,
): Schedule.Schedule<Duration.Duration, E> {
  const base = Duration.millis(Math.max(1, options.baseDelayMs ?? 200));
  const maxDelay = Duration.millis(
    Math.max(Duration.toMillis(base), options.maxDelayMs ?? 5_000),
  );
  const exp = Schedule.exponential(base, options.factor ?? 2);
  const capped = Schedule.min([exp, Schedule.duration(maxDelay)]);
  const paced = options.jitter ? Schedule.jittered(capped) : capped;
  const bounded = paced.pipe(
    Schedule.upTo({ times: Math.max(0, options.maxRetries) }),
    Schedule.setInputType<E>(),
  );
  if (!options.shouldRetry) {
    return bounded;
  }
  const predicate = options.shouldRetry;
  return bounded.pipe(Schedule.while((meta) => predicate(meta.input, meta.attempt)));
}

/**
 * Builds a `TestClock`-deterministic fixed-spacing poll schedule bounded by elapsed duration.
 */
export function makeBoundedPollSchedule(options: {
  readonly intervalMs: number;
  readonly timeoutMs: number;
}): Schedule.Schedule<number> {
  return Schedule.spaced(Duration.millis(Math.max(1, options.intervalMs))).pipe(
    Schedule.upTo({ duration: Duration.millis(Math.max(1, options.timeoutMs)) }),
  );
}

/**
 * Forks a `Scope`-bound periodic heartbeat fiber driven by `Effect` `Schedule.spaced`
 * (zero raw `setInterval`, deterministic under `TestClock`, auto-interrupted on `Scope` close).
 */
export function forkScopedHeartbeat<E, R>(
  intervalMs: number,
  beat: Effect.Effect<unknown, E, R>,
): Effect.Effect<Fiber.Fiber<number, never>, never, R | Scope.Scope> {
  const interval = Duration.millis(Math.max(1, intervalMs));
  return Effect.forkScoped(
    Effect.sleep(interval).pipe(
      Effect.andThen(
        beat.pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced(interval)),
        ),
      ),
    ),
  );
}
