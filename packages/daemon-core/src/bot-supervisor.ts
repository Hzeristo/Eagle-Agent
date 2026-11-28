import {
  assertEntityRef,
  type BackendProvider,
  type EntityRef,
  type InterruptOutcome,
  type NormalizedEvent,
  type SteerReceipt,
  type StoredSessionSnapshot,
  type TurnExecution,
} from "@mas-chat/protocol";
import {
  assertSafeId,
  type BotRecord,
  type EpochRecord,
  type EpochRolloverReason,
} from "@mas-chat/storage";
import {
  buildNeutralReviewPrompt,
  ensureBotUnlocked,
  interruptBotExecution,
  openFreshOrRolloverEpoch,
  type BotSupervisorDependencies,
  type RegisterBotInput,
} from "./bot-epoch-lifecycle.js";
import {
  commitBotTurnStart,
  prepareBotTurn,
  pumpBotExecution,
  type ActiveBotRun,
} from "./bot-turn-start.js";
import { DaemonKernelError } from "./errors.js";
import { KeyedMutex, TurnStreamTap } from "./keyed-mutex.js";
import { steerTextItems } from "./live-state.js";

export {
  buildNeutralReviewPrompt,
  type BotSupervisorDependencies,
  type RegisterBotInput,
};

export interface NeutralReviewRequest {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly string[];
  readonly reviewerBotId: string;
}

/**
 * Resident Multi-Bot Supervisor (`docs/daemon-architecture-design.md` §§2.2, 4.2, 5.1):
 * - Serializes per-`botId` lifecycle transitions via `KeyedMutex<string>`;
 * - Executes `PreparedBotTurn` two-phase commit (`P1-8`) before rolling over epochs or draining signals;
 * - Pumps `execution.events` eagerly (`P0-5`) so unconsumed or disconnected callers never wedge `bot_busy`.
 */
export class BotSupervisor {
  readonly #deps: BotSupervisorDependencies;
  readonly #botMutex = new KeyedMutex<string>();
  readonly #activeRuns = new Map<string, ActiveBotRun>();
  readonly #pendingSidecars = new Set<Promise<void>>();
  #closing = false;

  constructor(deps: BotSupervisorDependencies) {
    this.#deps = deps;
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  isBotRunning(botId: string): boolean {
    return this.#activeRuns.has(botId);
  }

  async ensureBot(input: RegisterBotInput): Promise<BotRecord> {
    assertSafeId(input.botId);
    return this.#botMutex.runExclusive(input.botId, () =>
      ensureBotUnlocked(
        this.#deps,
        input,
        this.#activeRuns.has(input.botId),
        this.#now(),
      ),
    );
  }

  async rolloverEpoch(
    botId: string,
    reason: Exclude<EpochRolloverReason, "migrated_v3"> = "manual",
  ): Promise<EpochRecord> {
    return this.#botMutex.runExclusive(botId, async () => {
      const bot = this.#requireBot(botId);
      if (this.#activeRuns.has(botId)) {
        throw new DaemonKernelError(
          "bot_busy",
          `Cannot roll over epoch while bot '${botId}' has an active turn`,
        );
      }
      const prevEpoch = bot.activeEpochId
        ? this.#deps.stateStore.getEpoch(bot.activeEpochId)
        : undefined;
      return openFreshOrRolloverEpoch(this.#deps, {
        bot,
        previousEpoch: prevEpoch,
        reason,
        emitRolloverEvent: true,
        now: this.#now(),
      });
    });
  }

  async say(
    botId: string,
    prompt: string,
    options?: { signal?: AbortSignal },
  ): Promise<{
    epochId: string;
    events: AsyncIterable<NormalizedEvent>;
    turnId: string;
  }> {
    return this.#startBotTurn(botId, prompt, options);
  }

  async sayNeutralReview(request: NeutralReviewRequest): Promise<{
    epochId: string;
    events: AsyncIterable<NormalizedEvent>;
    turnId: string;
  }> {
    const cleanQuestion = request.question.trim();
    if (!cleanQuestion) {
      throw new DaemonKernelError(
        "invalid_arguments",
        "Neutral review question must not be empty",
      );
    }
    const refs = request.refs.map((r) => assertEntityRef(r));
    let groupId: string | undefined;
    let reviewGroupRef: EntityRef | undefined;
    if (request.groupId !== undefined) {
      const trimmedGroup = request.groupId.trim();
      if (!trimmedGroup) {
        throw new DaemonKernelError(
          "invalid_arguments",
          "groupId must not be empty when provided",
        );
      }
      reviewGroupRef = assertEntityRef(`group:${trimmedGroup}`);
      groupId = trimmedGroup;
    }

    const packet = buildNeutralReviewPrompt({
      question: cleanQuestion,
      refs,
      ...(groupId ? { groupId } : {}),
    });
    return this.#startBotTurn(request.reviewerBotId, packet, {
      ...(reviewGroupRef ? { reviewGroupRef } : {}),
    });
  }

  tryDeliverPendingTriggersMidTurn(botId: string): boolean {
    const active = this.#activeRuns.get(botId);
    if (!active) return false;

    const drained = this.#deps.triggerBatcher.drainBotTriggerBatchXml(botId);
    if (!drained.xml) return false;

    const receipt = active.execution.steer(
      steerTextItems(drained.xml, active.provider),
    );
    if (!receipt.accepted) {
      this.#deps.triggerBatcher.requeueBotSignals(drained.records);
      return false;
    }

    active.stagedSignals.push(...drained.records);
    return true;
  }

  tryDeliverBoardDeltaMidTurn(
    botId: string,
    toRevision: number,
    deltaXml: string,
  ): boolean {
    const active = this.#activeRuns.get(botId);
    if (!active || !deltaXml.trim()) return false;

    const epoch = this.#deps.stateStore.getEpoch(active.epochId);
    if (!epoch || epoch.seenBoardRev >= toRevision) return false;

    const receipt = active.execution.steer(
      steerTextItems(deltaXml.trim(), active.provider),
    );
    if (!receipt.accepted) return false;

    if (active.priorSeenBoardRev === undefined) {
      active.priorSeenBoardRev = epoch.seenBoardRev;
    }
    this.#deps.stateStore.updateEpoch(epoch.epochId, {
      seenBoardRev: toRevision,
      updatedAt: this.#now().toISOString(),
    });
    return true;
  }

  async reattachOrphanedEpoch(
    botId: string,
    epochId: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    return this.#botMutex.runExclusive(botId, async () => {
      const bot = this.#requireBot(botId);
      if (this.#activeRuns.has(botId)) {
        throw new DaemonKernelError(
          "bot_busy",
          `Bot '${botId}' already has an active run`,
        );
      }
      const backend = this.#deps.resolveBackend(snapshot.metadata.binding);
      if (!backend.attach) {
        throw new DaemonKernelError(
          "invalid_arguments",
          `Backend '${snapshot.metadata.binding.provider}' does not support attach`,
        );
      }
      const toolHost = this.#deps.createBotToolHost(
        botId,
        snapshot.metadata.binding.provider,
      );
      const execution = backend.attach(snapshot, {
        maxToolRounds: bot.maxToolRounds,
        ...(toolHost ? { toolHost } : {}),
        toolContext: { actor: "bot", actorId: botId },
      });
      return this.#startActiveBotPump(
        bot,
        epochId,
        snapshot.metadata.binding.provider,
        execution,
      );
    });
  }

  async reattachAndDrainOrphanedEpoch(
    botId: string,
    epochId: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<void> {
    await this.reattachOrphanedEpoch(botId, epochId, snapshot);
    const active = this.#activeRuns.get(botId);
    if (active) this.#trackSidecar(active.settled);
  }

  steer(botId: string, text: string): SteerReceipt {
    const clean = text.trim();
    if (!clean) {
      throw new DaemonKernelError(
        "invalid_arguments",
        "Steer text must not be empty",
      );
    }
    const active = this.#activeRuns.get(botId);
    if (!active) {
      throw new DaemonKernelError(
        "bot_busy",
        `Bot '${botId}' has no active turn to steer`,
      );
    }
    return active.execution.steer(steerTextItems(clean, active.provider));
  }

  async interrupt(
    botId: string,
    request:
      | { kind: "coalesce"; mergedPrompt: string }
      | { kind: "preempt_step"; steerPrompt: string }
      | { kind: "abort_turn"; reason?: string },
  ): Promise<InterruptOutcome> {
    const active = this.#activeRuns.get(botId);
    if (!active) {
      throw new DaemonKernelError(
        "bot_busy",
        `Bot '${botId}' has no active turn to interrupt`,
      );
    }
    return interruptBotExecution(
      this.#deps,
      this.#requireBot(botId),
      active.provider,
      active.execution,
      request,
    );
  }

  async flushSidecars(): Promise<void> {
    while (this.#pendingSidecars.size > 0) {
      await Promise.allSettled([...this.#pendingSidecars]);
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    while (this.#activeRuns.size > 0) {
      const running = [...this.#activeRuns.values()];
      await Promise.allSettled(
        running.map((r) =>
          r.execution.interrupt({
            kind: "abort_turn",
            reason: "daemon_shutdown",
          }),
        ),
      );
      await Promise.allSettled(running.map((r) => r.settled));
    }
    await this.flushSidecars();
  }

  async #startBotTurn(
    botId: string,
    prompt: string,
    options?: { reviewGroupRef?: EntityRef; signal?: AbortSignal },
  ): Promise<{
    epochId: string;
    events: AsyncIterable<NormalizedEvent>;
    turnId: string;
  }> {
    return this.#botMutex.runExclusive(botId, async () => {
      const prepared = await prepareBotTurn(this.#deps, {
        botId,
        prompt,
        isRunning: this.#activeRuns.has(botId),
        now: this.#now(),
        ...(options?.reviewGroupRef
          ? { reviewGroupRef: options.reviewGroupRef }
          : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const started = await commitBotTurnStart(this.#deps, prepared, () =>
        this.#now(),
      );
      const events = this.#startActiveBotPump(
        started.bot,
        started.epoch.epochId,
        started.epoch.binding.provider,
        started.execution,
      );
      return {
        epochId: started.epoch.epochId,
        turnId: started.turnId,
        events,
      };
    });
  }

  #startActiveBotPump(
    bot: BotRecord,
    epochId: string,
    provider: BackendProvider,
    execution: TurnExecution,
  ): TurnStreamTap {
    const runToken = Symbol(`bot-run:${bot.botId}:${epochId}`);
    const tap = new TurnStreamTap();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const activeRun: ActiveBotRun = {
      runToken,
      epochId,
      execution,
      provider,
      stagedSignals: [],
      tap,
      settled,
    };
    this.#activeRuns.set(bot.botId, activeRun);
    this.#deps.stateStore.updateBotState(bot.botId, {
      status: "running",
      updatedAt: this.#now().toISOString(),
    });

    void pumpBotExecution({
      deps: this.#deps,
      bot,
      activeRun,
      activeRuns: this.#activeRuns,
      isClosing: () => this.#closing,
      nowFn: () => this.#now(),
      resolveSettled,
      trackSidecar: (p) => this.#trackSidecar(p),
    });
    return tap;
  }

  #trackSidecar(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      this.#pendingSidecars.delete(tracked);
    });
    this.#pendingSidecars.add(tracked);
  }

  #requireBot(botId: string): BotRecord {
    const bot = this.#deps.stateStore.getBot(botId);
    if (!bot) {
      throw new DaemonKernelError("unknown_bot", `Unknown bot '${botId}'`);
    }
    return bot;
  }
}
