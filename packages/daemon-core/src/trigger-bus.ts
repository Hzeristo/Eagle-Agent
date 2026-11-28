import { randomUUID } from "node:crypto";
import {
  encodeScopeEventXml,
  encodeTriggerBatchXml,
  exhaustiveTuple,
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
 * In-memory replayable multiplexed event ring backed by a fixed-capacity circular array
 * (`O(1)` publish without `Array.shift()`), stamped with a per-process `bootId` epoch
 * and `oldestBufferedSeq` ring-eviction watermark.
 */
export class KernelEventBus {
  readonly bootId: string;
  readonly #maxRetained: number;
  readonly #now: () => Date;
  readonly #ring: Array<KernelStreamEvent | undefined>;
  readonly #listeners = new Set<(event: KernelStreamEvent) => void>();
  #head = 0;
  #count = 0;
  #seq = 0;

  constructor(
    options?:
      | number
      | { bootId?: string; maxRetained?: number; now?: () => Date },
  ) {
    const rawCap =
      typeof options === "number" ? options : (options?.maxRetained ?? 2_000);
    this.bootId =
      typeof options === "object" && options?.bootId
        ? options.bootId
        : randomUUID();
    this.#maxRetained = Math.max(1, Math.trunc(rawCap));
    this.#now =
      typeof options === "number"
        ? () => new Date()
        : (options?.now ?? (() => new Date()));
    this.#ring = new Array<KernelStreamEvent | undefined>(this.#maxRetained);
  }

  get latestSeq(): number {
    return this.#seq;
  }

  get oldestBufferedSeq(): number {
    if (this.#count === 0) return this.#seq + 1;
    return this.#ring[this.#head]?.seq ?? this.#seq + 1;
  }

  snapshotHandshake(): KernelStreamHandshake {
    return {
      bootId: this.bootId,
      latestSeq: this.#seq,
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
    if (this.#count < this.#maxRetained) {
      const writeIdx = (this.#head + this.#count) % this.#maxRetained;
      this.#ring[writeIdx] = stamped;
      this.#count += 1;
    } else {
      this.#ring[this.#head] = stamped;
      this.#head = (this.#head + 1) % this.#maxRetained;
    }

    for (const listener of [...this.#listeners]) {
      listener(stamped);
    }
    return stamped;
  }

  replayAfter(afterSeq: number): KernelStreamEvent[] {
    const out: KernelStreamEvent[] = [];
    for (let i = 0; i < this.#count; i += 1) {
      const ev = this.#ring[(this.#head + i) % this.#maxRetained];
      if (ev && ev.seq > afterSeq) {
        out.push(ev);
      }
    }
    return out;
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

/**
 * M:N Scope Subscription & Microsecond Fast-Path Router (`docs/daemon-architecture-design.md` §3.2).
 * Injects scope/board/user updates directly into subscribed active Worker handles without
 * consuming a Resident Bot turn.
 */
export class SubscriptionRouter {
  readonly #stateStore: StateStore;
  readonly #activeJobs = new Map<string, ActiveExecutionBinding>();
  #botSignalSink:
    | ((input: {
        readonly dedupeKey?: string;
        readonly deliveryPolicy: TriggerDeliveryPolicy;
        readonly kind: SignalKind;
        readonly payload: JsonObject;
        readonly ref?: EntityRef;
        readonly source: SignalSource;
        readonly targetBotId: string;
      }) => SignalRecord)
    | undefined;

  constructor(stateStore: StateStore) {
    this.#stateStore = stateStore;
  }

  bindBotSignalSink(
    sink: (input: {
      readonly dedupeKey?: string;
      readonly deliveryPolicy: TriggerDeliveryPolicy;
      readonly kind: SignalKind;
      readonly payload: JsonObject;
      readonly ref?: EntityRef;
      readonly source: SignalSource;
      readonly targetBotId: string;
    }) => SignalRecord,
  ): void {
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

  async routeScopeEvent(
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
    const subscribers = this.#stateStore.listSubscribersForScope(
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
        const live = this.#activeJobs.get(sub.subscriberId);
        if (!live) continue;
        const steerItems = steerTextItems(envelope, live.provider);
        if (options.mode === "preempt_step") {
          const outcome = await live.execution.interrupt({
            kind: "preempt_step",
            steerItems,
          });
          if (outcome.kind !== "rejected") {
            deliveredJobIds.push(sub.subscriberId);
          }
        } else {
          const receipt = live.execution.steer(steerItems);
          if (receipt.accepted) {
            deliveredJobIds.push(sub.subscriberId);
          }
        }
      } else {
        const policy = options.deliveryPolicy ?? "notify";
        if (this.#botSignalSink) {
          this.#botSignalSink({
            source: options.source,
            kind: "scope_event",
            targetBotId: sub.subscriberId,
            deliveryPolicy: policy,
            dedupeKey: `scope:${options.scopeKey}`,
            payload: {
              scopeKey: options.scopeKey,
              message: options.message,
            },
            ...(options.ref ? { ref: options.ref } : {}),
          });
        } else {
          this.#stateStore.enqueueSignal({
            source: options.source,
            kind: "scope_event",
            targetKind: "bot",
            targetId: sub.subscriberId,
            deliveryPolicy: policy,
            dedupeKey: `scope:${options.scopeKey}`,
            payload: {
              scopeKey: options.scopeKey,
              message: options.message,
            },
            ...(options.ref ? { ref: options.ref } : {}),
          });
        }
        if (policy === "notify") {
          onBotNotified?.(sub.subscriberId);
        }
        queuedBotIds.push(sub.subscriberId);
      }
    }

    return { deliveredJobIds, queuedBotIds };
  }
}

/**
 * Persistent Trigger Admission, Deduplication, and Parallel-Prefill Batcher (`docs/daemon-architecture-design.md` §2.1 & §3.1).
 */
export class TriggerBatcher {
  readonly #stateStore: StateStore;
  readonly #eventBus: KernelEventBus;
  readonly #router: SubscriptionRouter;
  readonly #botWakeHooks = new Set<(botId: string) => void>();
  readonly #adapterCleanups: Array<() => void | Promise<void>> = [];
  readonly #pendingIngestions = new Set<Promise<void>>();
  #closed = false;

  constructor(
    stateStore: StateStore,
    eventBus: KernelEventBus,
    router: SubscriptionRouter,
  ) {
    this.#stateStore = stateStore;
    this.#eventBus = eventBus;
    this.#router = router;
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

  enqueueBotSignal(input: {
    readonly dedupeKey?: string;
    readonly deliveryPolicy: TriggerDeliveryPolicy;
    readonly kind: SignalKind;
    readonly payload: JsonObject;
    readonly ref?: EntityRef;
    readonly source: SignalSource;
    readonly targetBotId: string;
  }): SignalRecord {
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

    const counts = this.#stateStore.getSignalCountsForTarget(
      "bot",
      input.targetBotId,
    );
    this.#eventBus.publish({
      kind: "signal_enqueued",
      botId: input.targetBotId,
      payload: {
        signalId: record.signalId,
        signalKind: record.kind,
        status: record.status,
        counts,
        ...(record.ref ? { ref: record.ref } : {}),
      },
    });

    if (input.deliveryPolicy === "notify") {
      this.notifyBotWake(input.targetBotId);
    }
    return record;
  }

  promoteSignal(signalId: number): SignalRecord {
    const promoted = this.#stateStore.promoteStagedSignal(signalId);
    if (promoted.targetKind === "bot") {
      const counts = this.#stateStore.getSignalCountsForTarget(
        "bot",
        promoted.targetId,
      );
      this.#eventBus.publish({
        kind: "signal_enqueued",
        botId: promoted.targetId,
        payload: {
          signalId: promoted.signalId,
          signalKind: promoted.kind,
          status: promoted.status,
          promoted: true,
          counts,
          ...(promoted.ref ? { ref: promoted.ref } : {}),
        },
      });
      this.notifyBotWake(promoted.targetId);
    }
    return promoted;
  }

  /**
   * Atomically drains all pending signals for a target and packs them into a single
   * `<trigger_batch>` XML envelope so concurrent arrivals share one parallel prefill.
   */
  drainBotTriggerBatchXml(botId: string): {
    readonly records: readonly SignalRecord[];
    readonly xml: string | null;
  } {
    const drained = this.#stateStore.drainPendingSignals("bot", botId);
    if (drained.length === 0) {
      return { records: [], xml: null };
    }

    const counts = this.#stateStore.getSignalCountsForTarget("bot", botId);
    this.#eventBus.publish({
      kind: "signal_enqueued",
      botId,
      payload: {
        status: "consumed",
        drainedCount: drained.length,
        counts,
      },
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

    return {
      records: drained,
      xml,
    };
  }

  requeueBotSignals(records: readonly SignalRecord[]): void {
    if (records.length === 0) return;
    this.#stateStore.requeueSignalsToPending(records.map((r) => r.signalId));
    const affectedBots = new Set<string>();
    for (const r of records) {
      if (r.targetKind === "bot") affectedBots.add(r.targetId);
    }
    for (const botId of affectedBots) {
      const counts = this.#stateStore.getSignalCountsForTarget("bot", botId);
      this.#eventBus.publish({
        kind: "signal_enqueued",
        botId,
        payload: {
          status: "requeued",
          counts,
        },
      });
    }
  }

  registerAdapter(adapter: TriggerSourceAdapter): void {
    if (this.#closed) return;
    const source: SignalSource = `sensor:${adapter.id}`;
    if (adapter.start) {
      const stop = adapter.start((candidate) => {
        if (this.#closed) return;
        const tracked = this.#ingestAdapterCandidate(source, candidate).finally(
          () => {
            this.#pendingIngestions.delete(tracked);
          },
        );
        this.#pendingIngestions.add(tracked);
      });
      this.#adapterCleanups.push(stop);
    }
  }

  async pollAdapter(adapter: TriggerSourceAdapter): Promise<number> {
    if (!adapter.poll || this.#closed) return 0;
    const source: SignalSource = `sensor:${adapter.id}`;
    const candidates = await adapter.poll();
    for (const candidate of candidates) {
      await this.#ingestAdapterCandidate(source, candidate);
    }
    return candidates.length;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const cleanups = this.#adapterCleanups.splice(0);
    await Promise.allSettled(cleanups.map((fn) => fn()));
    while (this.#pendingIngestions.size > 0) {
      await Promise.allSettled([...this.#pendingIngestions]);
    }
  }

  async #ingestAdapterCandidate(
    source: SignalSource,
    candidate: ExternalTriggerCandidate,
  ): Promise<void> {
    const policy = candidate.deliveryPolicy ?? "notify";
    if (candidate.scopeKey) {
      const msg =
        typeof candidate.payload.message === "string"
          ? candidate.payload.message
          : JSON.stringify(candidate.payload);
      await this.#router.routeScopeEvent(
        {
          scopeKey: candidate.scopeKey,
          source,
          message: msg,
          deliveryPolicy: policy,
          ...(candidate.ref ? { ref: candidate.ref } : {}),
        },
        (botId) => this.notifyBotWake(botId),
      );
    }
    if (candidate.targetBotId) {
      this.enqueueBotSignal({
        source,
        kind: candidate.kind ?? "sensor_event",
        targetBotId: candidate.targetBotId,
        deliveryPolicy: policy,
        ...(candidate.dedupeKey ? { dedupeKey: candidate.dedupeKey } : {}),
        payload: candidate.payload,
        ...(candidate.ref ? { ref: candidate.ref } : {}),
      });
    }
  }
}
