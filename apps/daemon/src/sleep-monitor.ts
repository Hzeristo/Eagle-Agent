export interface SleepWakeMonitorOptions {
  readonly driftThresholdMs?: number;
  readonly intervalMs?: number;
  readonly nowMs?: () => number;
  readonly onWakeDetected: (driftMs: number) => Promise<void> | void;
}

/**
 * Zero-LLM-token OS suspend/hibernation wake detector (`docs/daemon-architecture-design.md` §3.4.4).
 * Compares wall-clock elapsed intervals against the expected heartbeat cadence; when the host OS
 * wakes from laptop lid-close or sleep (`elapsed > intervalMs + driftThresholdMs`), triggers
 * `KernelWatchdog.reconcileOrphans` automatically.
 */
export class SleepWakeMonitor {
  readonly #intervalMs: number;
  readonly #driftThresholdMs: number;
  readonly #nowMs: () => number;
  readonly #onWakeDetected: (driftMs: number) => Promise<void> | void;
  #lastTickMs: number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #reconciling: Promise<void> | undefined;
  #stopped = false;

  constructor(options: SleepWakeMonitorOptions) {
    this.#intervalMs = options.intervalMs ?? 5_000;
    this.#driftThresholdMs = options.driftThresholdMs ?? 15_000;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#onWakeDetected = options.onWakeDetected;
    this.#lastTickMs = this.#nowMs();
  }

  start(): void {
    if (this.#timer || this.#stopped) return;
    this.#lastTickMs = this.#nowMs();
    this.#timer = setInterval(() => {
      void this.tickOnce();
    }, this.#intervalMs);
    this.#timer.unref();
  }

  async tickOnce(explicitNowMs?: number): Promise<boolean> {
    if (this.#stopped) return false;
    const current = explicitNowMs ?? this.#nowMs();
    const elapsed = current - this.#lastTickMs;
    this.#lastTickMs = current;

    const drift = elapsed - this.#intervalMs;
    if (drift < this.#driftThresholdMs) {
      return false;
    }

    if (!this.#reconciling) {
      const task = Promise.resolve(this.#onWakeDetected(drift)).finally(() => {
        if (this.#reconciling === task) {
          this.#reconciling = undefined;
        }
      });
      this.#reconciling = task;
    }
    await this.#reconciling;
    return true;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    if (this.#reconciling) {
      await Promise.allSettled([this.#reconciling]);
    }
  }
}
