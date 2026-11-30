import { randomUUID } from "node:crypto";
import { Effect, Fiber, PubSub, type Scope } from "effect";
import {
  encodeScopeEventXml,
  encodeTriggerBatchXml,
  exhaustiveTuple,
  tryPromiseEffect,
  type BackendProvider,
  type EntityRef,
  type JsonObject,
  type NormalizedEvent,
  type TurnExecution,
} from "@mas-chat/protocol";
import type {
  SignalKind,
  SignalRecord,
  SignalSource,
  StateStore,
  TriggerDeliveryPolicy,
} from "@mas-chat/storage";
import {
  makeKernelRuntime,
  trackForkedFiber,
  type KernelRuntime,
} from "./effect-kernel.js";
import { steerTextItems } from "./live-state.js";

export interface ExternalTriggerCandidate {
  readonly dedupeKey?: string;
  readonly deliveryPolicy?: TriggerDeliveryPolicy;
  readonly kind?: SignalKind;
  readonly payload: JsonObject;
  readonly ref?: EntityRef;
  readonly scopeKey?: string;
  readonly targetBotId?: string;
}

export interface TriggerSourceAdapter {
  readonly id: string;
  poll?(): Promise<readonly ExternalTriggerCandidate[]>;
  start?(
    emit: (candidate: ExternalTriggerCandidate) => void,
  ): () => void | Promise<void>;
}

export type KernelEventKind =
  | "bot_turn_event"
  | "worker_turn_event"
  | "signal_enqueued"
  | "job_lifecycle"
  | "board_updated"
  | "epoch_rolled_over"
  | "dream_completed";

export const KERNEL_EVENT_KINDS = exhaustiveTuple<KernelEventKind>()([
  "bot_turn_event",
  "worker_turn_event",
  "signal_enqueued",
  "job_lifecycle",
  "board_updated",
  "epoch_rolled_over",
  "dream_completed",
]);

export interface KernelStreamEvent {
  readonly at: string;
  readonly bootId?: string;
  readonly botId?: string;
  readonly epochId?: string;
  readonly jobId?: string;
  readonly kind: KernelEventKind;
  readonly payload: JsonObject | NormalizedEvent;
  readonly seq: number;
}

export interface KernelStreamHandshake {
  readonly bootId: string;
  readonly latestSeq: number;
  readonly oldestBufferedSeq: number;
}

/**
 * Multiplexed Kernel Event Bus backed by official `effect/PubSub` (`makeAtomicBounded` +
 * `SlidingStrategy` + built-in `ReplayWindow`) for `Last-Event-ID` SSE catch-up and zero-leak
 * scoped subscriptions.
 */
export class KernelEventBus {
  readonly bootId: string;
  readonly #now: () => Date;
  readonly #atomic: PubSub.PubSub.Atomic<KernelStreamEvent>;
  readonly #listeners = new Set<(event: KernelStreamEvent) => void>();
  #pubsub: PubSub.PubSub<KernelStreamEvent> | undefined;
  #seq = 0;

  constructor(
    options?:
      | number
      | { bootId?: string; maxRetained?: number; now?: () => Date },
  ) {
    const rawCap =
      typeof options === "number" ? options : (options?.maxRetained ?? 2_000);
    const maxRetained = Math.max(1, Math.trunc(rawCap));
    this.bootId =
      typeof options === "object" && options?.bootId
        ? options.bootId
        : randomUUID();
    this.#now =
      typeof options === "number"
        ? () => new Date()
        : (options?.now ?? (() => new Date()));
    this.#atomic = PubSub.makeAtomicBounded<KernelStreamEvent>({
      capacity: Math.max(64, maxRetained),
      replay: maxRetained,
    });
  }

  get latestSeq(): number {
    return this.#seq;
  }

  get oldestBufferedSeq(): number {
    const rw = this.#atomic.replayWindow();
    const first = rw.take();
    rw.close();
    return first?.seq ?? this.#seq + 1;
  }

  snapshotHandshake(): KernelStreamHandshake {
    return {
      bootId: this.bootId,
      latestSeq: this.latestSeq,
      oldestBufferedSeq: this.oldestBufferedSeq,
    };
  }

  publish(
    event: Omit<KernelStreamEvent, "at" | "bootId" | "seq"> & { at?: string },
  ): KernelStreamEvent {
    const stamped: KernelStreamEvent = {
      ...event,
      bootId: this.bootId,
      seq: ++this.#seq,
      at: event.at ?? this.#now().toISOString(),
    };
    if (this.#pubsub) {
      PubSub.publishUnsafe(this.#pubsub, stamped);
    } else {
      if (this.#atomic.isFull()) {
        this.#atomic.slide();
      }
      this.#atomic.publish(stamped);
    }

    for (const listener of [...this.#listeners]) {
      listener(stamped);
    }
    return stamped;
  }

  replayAfter(afterSeq: number): KernelStreamEvent[] {
    const rw = this.#atomic.replayWindow();
    const retained = rw.takeAll();
    rw.close();
    return retained.filter((ev) => ev.seq > afterSeq);
  }

  subscribe(
    listener: (event: KernelStreamEvent) => void,
    afterSeq?: number,
  ): () => void {
    if (afterSeq !== undefined) {
      for (const buffered of this.replayAfter(afterSeq)) {
        listener(buffered);
      }
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  subscribeScoped(): Effect.Effect<
    PubSub.Subscription<KernelStreamEvent>,
    never,
    Scope.Scope
  > {
    const self = this;
    return Effect.gen(function* () {
      if (!self.#pubsub) {
        self.#pubsub = yield* PubSub.make<KernelStreamEvent>({
          atomicPubSub: () => self.#atomic,
          strategy: () => new PubSub.SlidingStrategy<KernelStreamEvent>(),
        });
      }
      return yield* PubSub.subscribe(self.#pubsub);
    });
  }
}

export interface ActiveExecutionBinding {
  readonly execution: TurnExecution;
  readonly id: string;
  readonly kind: "bot" | "job";
  readonly provider: BackendProvider;
}

export interface FastPathRouteOutcome {
  readonly deliveredJobIds: readonly string[];
  readonly queuedBotIds: readonly string[];
}

export interface BotSignalInput {
  readonly dedupeKey?: string;
  readonly deliveryPolicy: TriggerDeliveryPolicy;
  readonly kind: SignalKind;
  readonly payload: JsonObject;
  readonly ref?: EntityRef;
  readonly source: SignalSource;
  readonly targetBotId: string;
}

/**
 * M:N Scope Subscription & Microsecond Fast-Path Router (`docs/daemon-architecture-design.md` §3.2).
 */
export class SubscriptionRouter {
  readonly #stateStore: StateStore;
  readonly #runtime: KernelRuntime;
  readonly #activeJobs = new Map<string, ActiveExecutionBinding>();
  #botSignalSink: ((input: BotSignalInput) => SignalRecord) | undefined;

  constructor(stateStore: StateStore, runtime?: KernelRuntime) {
    this.#stateStore = stateStore;
    this.#runtime = runtime ?? makeKernelRuntime();
  }

  bindBotSignalSink(sink: (input: BotSignalInput) => SignalRecord): void {
    this.#botSignalSink = sink;
  }

  registerActiveJob(
    jobId: string,
    provider: BackendProvider,
    execution: TurnExecution,
  ): () => void {
    const binding: ActiveExecutionBinding = {
      kind: "job",
      id: jobId,
      provider,
      execution,
    };
    this.#activeJobs.set(jobId, binding);
    return () => {
      if (this.#activeJobs.get(jobId) === binding) {
        this.#activeJobs.delete(jobId);
      }
    };
  }

  routeScopeEventEffect(
    options: {
      readonly deliveryPolicy?: TriggerDeliveryPolicy;
      readonly message: string;
      readonly mode?: "steer" | "preempt_step";
      readonly ref?: EntityRef;
      readonly scopeKey: string;
      readonly source: SignalSource;
    },
    onBotNotified?: (botId: string) => void,
  ): Effect.Effect<FastPathRouteOutcome, unknown> {
    const self = this;
    return Effect.gen(function* () {
      const subscribers = self.#stateStore.listSubscribersForScope(
        options.scopeKey,
      );
      const deliveredJobIds: string[] = [];
      const queuedBotIds: string[] = [];
      const envelope = encodeScopeEventXml({
        scopeKey: options.scopeKey,
        source: options.source,
        message: options.message,
      });

      for (const sub of subscribers) {
        if (sub.subscriberKind === "job") {
          const live = self.#activeJobs.get(sub.subscriberId);
          if (!live) continue;
          const steerItems = steerTextItems(envelope, live.provider);
          if (options.mode === "preempt_step") {
            const outcome = yield* tryPromiseEffect(() =>
              live.execution.interrupt({
                kind: "preempt_step",
                steerItems,
              }),
            );
            if (outcome.kind !== "rejected") {
              deliveredJobIds.push(sub.subscriberId);
            }
          } else if (live.execution.steer(steerItems).accepted) {
            deliveredJobIds.push(sub.subscriberId);
          }
          continue;
        }

        const policy = options.deliveryPolicy ?? "notify";
        const signalPayload = {
          scopeKey: options.scopeKey,
          message: options.message,
        };
        if (self.#botSignalSink) {
          self.#botSignalSink({
            source: options.source,
            kind: "scope_event",
            targetBotId: sub.subscriberId,
            deliveryPolicy: policy,
            dedupeKey: `scope:${options.scopeKey}`,
            payload: signalPayload,
            ...(options.ref ? { ref: options.ref } : {}),
          });
        } else {
          self.#stateStore.enqueueSignal({
            source: options.source,
            kind: "scope_event",
            targetKind: "bot",
            targetId: sub.subscriberId,
            deliveryPolicy: policy,
            dedupeKey: `scope:${options.scopeKey}`,
            payload: signalPayload,
            ...(options.ref ? { ref: options.ref } : {}),
          });
        }
        if (policy === "notify") {
          onBotNotified?.(sub.subscriberId);
        }
        queuedBotIds.push(sub.subscriberId);
      }

      return { deliveredJobIds, queuedBotIds };
    });
  }

  routeScopeEvent(
    options: {
      readonly deliveryPolicy?: TriggerDeliveryPolicy;
      readonly message: string;
      readonly mode?: "steer" | "preempt_step";
      readonly ref?: EntityRef;
      readonly scopeKey: string;
      readonly source: SignalSource;
    },
    onBotNotified?: (botId: string) => void,
  ): Promise<FastPathRouteOutcome> {
    return this.#runtime.runPromise(
      this.routeScopeEventEffect(options, onBotNotified),
    );
  }
}

/**
 * Persistent Trigger Admission, Deduplication, and Parallel-Prefill Batcher.
 */
export class TriggerBatcher {
  readonly #stateStore: StateStore;
  readonly #eventBus: KernelEventBus;
  readonly #router: SubscriptionRouter;
  readonly #runtime: KernelRuntime;
  readonly #botWakeHooks = new Set<(botId: string) => void>();
  readonly #adapterCleanups: Array<() => void | Promise<void>> = [];
  readonly #pendingFibers = new Set<Fiber.Fiber<void, never>>();
  #closed = false;

  constructor(
    stateStore: StateStore,
    eventBus: KernelEventBus,
    router: SubscriptionRouter,
    runtime?: KernelRuntime,
  ) {
    this.#stateStore = stateStore;
    this.#eventBus = eventBus;
    this.#router = router;
    this.#runtime = runtime ?? makeKernelRuntime();
    this.#router.bindBotSignalSink((input) => this.enqueueBotSignal(input));
  }

  onBotWake(listener: (botId: string) => void): () => void {
    this.#botWakeHooks.add(listener);
    return () => {
      this.#botWakeHooks.delete(listener);
    };
  }

  notifyBotWake(botId: string): void {
    for (const hook of this.#botWakeHooks) {
      hook(botId);
    }
  }

  #publishSignalCounts(
    botId: string,
    extra: JsonObject,
  ): void {
    const counts = this.#stateStore.getSignalCountsForTarget("bot", botId);
    this.#eventBus.publish({
      kind: "signal_enqueued",
      botId,
      payload: { ...extra, counts },
    });
  }

  enqueueBotSignal(input: BotSignalInput): SignalRecord {
    const record = this.#stateStore.enqueueSignal({
      source: input.source,
      kind: input.kind,
      targetKind: "bot",
      targetId: input.targetBotId,
      deliveryPolicy: input.deliveryPolicy,
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      payload: input.payload,
      ...(input.ref ? { ref: input.ref } : {}),
    });

    this.#publishSignalCounts(input.targetBotId, {
      signalId: record.signalId,
      signalKind: record.kind,
      status: record.status,
      ...(record.ref ? { ref: record.ref } : {}),
    });

    if (input.deliveryPolicy === "notify") {
      this.notifyBotWake(input.targetBotId);
    }
    return record;
  }

  promoteSignal(signalId: number): SignalRecord {
    const promoted = this.#stateStore.promoteStagedSignal(signalId);
    if (promoted.targetKind === "bot") {
      this.#publishSignalCounts(promoted.targetId, {
        signalId: promoted.signalId,
        signalKind: promoted.kind,
        status: promoted.status,
        promoted: true,
        ...(promoted.ref ? { ref: promoted.ref } : {}),
      });
      this.notifyBotWake(promoted.targetId);
    }
    return promoted;
  }

  drainBotTriggerBatchXml(botId: string): {
    readonly records: readonly SignalRecord[];
    readonly xml: string | null;
  } {
    const drained = this.#stateStore.drainPendingSignals("bot", botId);
    if (drained.length === 0) {
      return { records: [], xml: null };
    }

    this.#publishSignalCounts(botId, {
      status: "consumed",
      drainedCount: drained.length,
    });

    const xml = encodeTriggerBatchXml(
      drained.map((sig) => ({
        id: sig.signalId,
        source: sig.source,
        kind: sig.kind,
        ...(sig.ref ? { ref: sig.ref } : {}),
        body:
          typeof sig.payload.formattedBlock === "string"
            ? sig.payload.formattedBlock
            : typeof sig.payload.message === "string"
              ? sig.payload.message
              : JSON.stringify(sig.payload),
      })),
    );

    return { records: drained, xml };
  }

  requeueBotSignals(records: readonly SignalRecord[]): void {
    if (records.length === 0) return;
    this.#stateStore.requeueSignalsToPending(records.map((r) => r.signalId));
    const affectedBots = new Set<string>();
    for (const r of records) {
      if (r.targetKind === "bot") affectedBots.add(r.targetId);
    }
    for (const botId of affectedBots) {
      this.#publishSignalCounts(botId, { status: "requeued" });
    }
  }

  registerAdapter(adapter: TriggerSourceAdapter): void {
    if (this.#closed) return;
    const source: SignalSource = `sensor:${adapter.id}`;
    if (adapter.start) {
      const stop = adapter.start((candidate) => {
        if (this.#closed) return;
        trackForkedFiber(
          this.#runtime,
          this.#pendingFibers,
          this.#ingestAdapterCandidateEffect(source, candidate),
        );
      });
      this.#adapterCleanups.push(stop);
    }
  }

  pollAdapterEffect(
    adapter: TriggerSourceAdapter,
  ): Effect.Effect<number, unknown> {
    if (!adapter.poll || this.#closed) return Effect.succeed(0);
    const poll = adapter.poll.bind(adapter);
    const source: SignalSource = `sensor:${adapter.id}`;
    const self = this;
    return Effect.gen(function* () {
      const candidates = yield* tryPromiseEffect(() => poll());
      for (const candidate of candidates) {
        yield* self.#ingestAdapterCandidateEffect(source, candidate);
      }
      return candidates.length;
    });
  }

  pollAdapter(adapter: TriggerSourceAdapter): Promise<number> {
    return this.#runtime.runPromise(this.pollAdapterEffect(adapter));
  }

  closeEffect(): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      self.#closed = true;
      const cleanups = self.#adapterCleanups.splice(0);
      yield* Effect.forEach(
        cleanups,
        (fn) =>
          tryPromiseEffect(() => Promise.resolve(fn())).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
      while (self.#pendingFibers.size > 0) {
        yield* Fiber.awaitAll([...self.#pendingFibers]);
      }
    });
  }

  close(): Promise<void> {
    return this.#runtime.runPromise(this.closeEffect());
  }

  #ingestAdapterCandidateEffect(
    source: SignalSource,
    candidate: ExternalTriggerCandidate,
  ): Effect.Effect<void, unknown> {
    const self = this;
    return Effect.gen(function* () {
      const policy = candidate.deliveryPolicy ?? "notify";
      if (candidate.scopeKey) {
        const msg =
          typeof candidate.payload.message === "string"
            ? candidate.payload.message
            : JSON.stringify(candidate.payload);
        yield* self.#router.routeScopeEventEffect(
          {
            scopeKey: candidate.scopeKey,
            source,
            message: msg,
            deliveryPolicy: policy,
            ...(candidate.ref ? { ref: candidate.ref } : {}),
          },
          (botId) => self.notifyBotWake(botId),
        );
      }
      if (candidate.targetBotId) {
        self.enqueueBotSignal({
          source,
          kind: candidate.kind ?? "sensor_event",
          targetBotId: candidate.targetBotId,
          deliveryPolicy: policy,
          ...(candidate.dedupeKey ? { dedupeKey: candidate.dedupeKey } : {}),
          payload: candidate.payload,
          ...(candidate.ref ? { ref: candidate.ref } : {}),
        });
      }
    });
  }
}
