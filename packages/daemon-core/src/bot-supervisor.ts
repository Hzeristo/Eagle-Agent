import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  assertEntityRef,
  buildTurnDigestPromptSlice,
  encodeNeutralReviewPacket,
  extractPlainTurnText,
  inspectSessionContext,
  isErrnoCode,
  resolveTurns,
  sanitizeGeneratedDigest,
  shouldPrewarmTurnDigest,
  type BackendProvider,
  type EntityRef,
  type InterruptOutcome,
  type InterruptRequest,
  type LiveTurnState,
  type LocalToolHost,
  type NormalizedEvent,
  type RunBackend,
  type SessionBinding,
  type SteerReceipt,
  type StoredSessionSnapshot,
  type TurnCommittedRecord,
  type TurnDigestPromptSlice,
  type TurnExecution,
} from "@mas-chat/protocol";
import type { SidecarGeneratorReturn } from "@mas-chat/backends";
import type { AppConfig, PromptProfile } from "@mas-chat/config";
import type { BoardStore, MemoryStore } from "@mas-chat/memory";
import {
  assertSafeId,
  writeJsonAtomically,
  type BotRecord,
  type EpochCarryoverTurn,
  type EpochRecord,
  type EpochRolloverReason,
  type RunJournalStore,
  type SignalRecord,
  type StateStore,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./effect-kernel.js";
import { KeyedMutex, sameSessionBinding, TurnStreamTap } from "./keyed-mutex.js";
import {
  assembleFrozenEpochInstructions,
  buildLiveStateXml,
  composeTurnInputWithTail,
  steerTextItems,
} from "./live-state.js";
import { estimateUsageCostUsd, type ModelRateCard } from "./pricing.js";
import type { KernelEventBus, TriggerBatcher } from "./trigger-bus.js";

export interface RegisterBotInput {
  readonly binding: SessionBinding;
  readonly botId: string;
  readonly displayName?: string;
  readonly maxToolRounds?: number;
  readonly workerBinding?: SessionBinding;
}

export interface BotSupervisorDependencies {
  readonly boardStore: BoardStore;
  readonly config: AppConfig;
  readonly createBotToolHost: (
    botId: string,
    provider: BackendProvider,
  ) => LocalToolHost | undefined;
  readonly customRates?: Readonly<Record<string, ModelRateCard>>;
  readonly eventBus: KernelEventBus;
  readonly generateTurnDigest?: (
    provider: BackendProvider,
    slice: TurnDigestPromptSlice,
  ) => Promise<SidecarGeneratorReturn>;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly now?: () => Date;
  readonly resolveBackend: (binding: SessionBinding) => RunBackend;
  readonly stateStore: StateStore;
  readonly triggerBatcher: TriggerBatcher;
}

export interface NeutralReviewRequest {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly string[];
  readonly reviewerBotId: string;
}

export function buildNeutralReviewPrompt(input: {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly EntityRef[];
}): string {
  return encodeNeutralReviewPacket(input);
}

const PREPARED_BOT_TURN_BRAND: unique symbol = Symbol("PreparedBotTurn");

type EpochStartPlan =
  | {
      readonly kind: "open_fresh";
      readonly previousEpoch: EpochRecord | undefined;
    }
  | {
      readonly kind: "rollover";
      readonly previousEpoch: EpochRecord;
      readonly reason: Exclude<EpochRolloverReason, "migrated_v3">;
    }
  | {
      readonly epoch: EpochRecord;
      readonly kind: "reuse";
      readonly snapshot?: StoredSessionSnapshot;
    };

interface PreparedBotTurn {
  readonly [PREPARED_BOT_TURN_BRAND]: true;
  readonly backend: RunBackend;
  readonly bot: BotRecord;
  readonly cleanPrompt: string;
  readonly epochPlan: EpochStartPlan;
  readonly preEncodedPrompt?: boolean;
  readonly promptProfile: PromptProfile;
  readonly reviewGroupRef?: EntityRef;
  readonly signal?: AbortSignal;
}

interface ActiveBotRun {
  readonly epochId: string;
  readonly execution: TurnExecution;
  priorSeenBoardRev?: number;
  readonly provider: BackendProvider;
  readonly runToken: symbol;
  readonly settled: Promise<void>;
  readonly stagedSignals: SignalRecord[];
  readonly tap: TurnStreamTap;
}

function recordDeliveredWorkerEdges(
  stateStore: StateStore,
  botId: string,
  turnId: string | undefined,
  records: readonly SignalRecord[],
): void {
  if (!turnId || records.length === 0) return;
  const targetRef: EntityRef = `turn:${botId}/${turnId}`;
  const edges = records
    .filter(
      (sig): sig is SignalRecord & { ref: EntityRef } =>
        sig.source === "worker" &&
        typeof sig.ref === "string" &&
        sig.ref.startsWith("job:"),
    )
    .map((sig) => ({
      fromRef: sig.ref,
      relation: "delivers_to" as const,
      toRef: targetRef,
    }));
  if (edges.length > 0) {
    stateStore.recordEntityEdges(edges);
  }
}

/**
 * Resident Multi-Bot Supervisor (`docs/daemon-architecture-design.md` §§2.2, 4.2, 5.1):
 * - Serializes per-`botId` lifecycle transitions via `KeyedMutex<string>`;
 * - Executes `PreparedBotTurn` two-phase commit (`P1-8`) before rolling over epochs or draining signals;
 * - Pumps `execution.events` eagerly (`P0-5`) so unconsumed or disconnected callers never wedge `bot_busy`.
 */
export class BotSupervisor {
  readonly #deps: BotSupervisorDependencies;
  readonly #mutex = new KeyedMutex<string>();
  readonly #activeRuns = new Map<string, ActiveBotRun>();
  readonly #sidecars = new Set<Promise<void>>();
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

  inspectLiveBotState(botId: string): LiveTurnState | undefined {
    return this.#activeRuns.get(botId)?.execution.inspectState();
  }

  async ensureBot(input: RegisterBotInput): Promise<BotRecord> {
    assertSafeId(input.botId);
    return this.#mutex.runExclusive(input.botId, () =>
      this.#ensureBotUnlocked(input),
    );
  }

  async rolloverEpoch(
    botId: string,
    reason: Exclude<EpochRolloverReason, "migrated_v3"> = "manual",
  ): Promise<EpochRecord> {
    return this.#mutex.runExclusive(botId, async () => {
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
      return this.#openFreshOrRolloverEpoch({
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
      preEncodedPrompt: true,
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
    return this.#mutex.runExclusive(botId, async () => {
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
    const bot = this.#requireBot(botId);
    const preState = active.execution.inspectState();
    const backend = this.#deps.resolveBackend(bot.binding);

    let rawRequest: InterruptRequest;
    if (request.kind === "coalesce") {
      rawRequest = {
        kind: "coalesce",
        mergedInput: backend.promptInput(request.mergedPrompt.trim()),
      };
    } else if (request.kind === "preempt_step") {
      rawRequest = {
        kind: "preempt_step",
        steerItems: steerTextItems(request.steerPrompt.trim(), active.provider),
      };
    } else {
      rawRequest = {
        kind: "abort_turn",
        ...(request.reason ? { reason: request.reason } : {}),
      };
    }

    const outcome = await active.execution.interrupt(rawRequest);
    if (outcome.kind === "coalesced") {
      this.#deps.stateStore.recordFrictionEvent({
        kind: "turn_coalesced",
        actorId: bot.botId,
        targetRef: `turn:${bot.botId}/${outcome.turnId}`,
        detail: {
          previousTurnId: preState.turnId ?? null,
          mergedPrompt:
            request.kind === "coalesce" ? request.mergedPrompt.trim() : "",
        },
      });
    } else if (outcome.kind === "preempted_step") {
      this.#deps.stateStore.recordFrictionEvent({
        kind: "step_preempted",
        actorId: bot.botId,
        ...(preState.turnId
          ? { targetRef: `turn:${bot.botId}/${preState.turnId}` }
          : {}),
        detail: {
          phase: preState.phase,
          interactionIndex: outcome.interactionIndex,
          visibleChars: preState.visibleChars,
          steerPrompt:
            request.kind === "preempt_step" ? request.steerPrompt.trim() : "",
        },
      });
    }
    return outcome;
  }

  async flushSidecars(): Promise<void> {
    while (this.#sidecars.size > 0) {
      await Promise.allSettled([...this.#sidecars]);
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

  async #ensureBotUnlocked(input: RegisterBotInput): Promise<BotRecord> {
    const isRunning = this.#activeRuns.has(input.botId);
    const now = this.#now();
    const existing = this.#deps.stateStore.getBot(input.botId);
    if (
      existing &&
      isRunning &&
      !sameSessionBinding(existing.binding, input.binding)
    ) {
      throw new DaemonKernelError(
        "bot_busy",
        `Cannot change binding of bot '${input.botId}' while a turn is active`,
      );
    }

    const maxToolRounds =
      input.maxToolRounds ?? this.#deps.config.daemon.botMaxToolRounds;
    const displayName =
      input.displayName ?? `${input.botId} (${input.binding.model})`;
    const bot = this.#deps.stateStore.upsertBot({
      botId: input.botId,
      displayName,
      binding: input.binding,
      ...(input.workerBinding ? { workerBinding: input.workerBinding } : {}),
      maxToolRounds,
      status: existing?.status ?? "idle",
      updatedAt: now.toISOString(),
    });

    const botDir = path.join(this.#deps.stateStore.rootDirectory, "bots", bot.botId);
    await mkdir(path.join(botDir, "epochs"), { recursive: true });
    await writeJsonAtomically(path.join(botDir, "bot.json"), {
      botId: bot.botId,
      displayName: bot.displayName,
      binding: bot.binding,
      ...(bot.workerBinding ? { workerBinding: bot.workerBinding } : {}),
      maxToolRounds: bot.maxToolRounds,
      createdAt: bot.createdAt,
    });

    const activeEpoch = bot.activeEpochId
      ? this.#deps.stateStore.getEpoch(bot.activeEpochId)
      : undefined;

    if (!activeEpoch || activeEpoch.status !== "active") {
      const opened = await this.#openFreshOrRolloverEpoch({
        bot,
        previousEpoch: activeEpoch,
        emitRolloverEvent: false,
        now,
      });
      return (
        this.#deps.stateStore.getBot(bot.botId) ?? {
          ...bot,
          activeEpochId: opened.epochId,
          updatedAt: now.toISOString(),
        }
      );
    }

    if (!isRunning && !sameSessionBinding(activeEpoch.binding, bot.binding)) {
      const rolled = await this.#openFreshOrRolloverEpoch({
        bot,
        previousEpoch: activeEpoch,
        reason: "manual",
        emitRolloverEvent: true,
        now,
      });
      return (
        this.#deps.stateStore.getBot(bot.botId) ?? {
          ...bot,
          activeEpochId: rolled.epochId,
          updatedAt: now.toISOString(),
        }
      );
    }

    return bot;
  }

  /**
   * Creates `turns.jsonl` FIRST on disk before archiving any prior active epoch or updating
   * `bots.active_epoch_id` inside a single SQLite `SAVEPOINT` transaction (`P1-8`).
   */
  async #openFreshOrRolloverEpoch(options: {
    readonly bot: BotRecord;
    readonly emitRolloverEvent: boolean;
    readonly now: Date;
    readonly previousEpoch?: EpochRecord | undefined;
    readonly reason?: Exclude<EpochRolloverReason, "migrated_v3"> | undefined;
  }): Promise<EpochRecord> {
    const { bot, emitRolloverEvent, now, previousEpoch, reason } = options;
    let carryover: EpochCarryoverTurn[] = [];

    if (previousEpoch && emitRolloverEvent) {
      try {
        const records = await this.#deps.journalStore.readJournal(
          previousEpoch.epochId,
        );
        const committed = records.filter(
          (r): r is TurnCommittedRecord =>
            r.kind === "turn.committed" && r.status === "completed",
        );
        carryover = committed.slice(-2).map((rec) => {
          const plain = extractPlainTurnText(rec, previousEpoch.binding.provider);
          return {
            turnId: rec.turnId,
            userText: plain.userText.slice(0, 600),
            assistantText: plain.assistantText.slice(0, 1_200),
          };
        });
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }
    }

    const epochId = `ep-${bot.botId}-${randomUUID().slice(0, 8)}`;
    const epochDir = this.#deps.journalStore.epochDirectory(bot.botId, epochId);
    const nowIso = now.toISOString();

    await this.#deps.journalStore.createRunJournal(epochId, bot.binding, {
      directory: epochDir,
      now,
    });

    const nextEpoch = this.#deps.stateStore.runInTransaction(() => {
      if (previousEpoch && previousEpoch.status === "active") {
        this.#deps.stateStore.archiveActiveEpoch(previousEpoch.epochId, {
          status: "rolled_over",
          ...(reason ? { rolloverReason: reason } : {}),
          closedAt: nowIso,
          updatedAt: nowIso,
        });
      }
      const boardRev = this.#deps.stateStore.getCurrentBoardRevision();
      const created = this.#deps.stateStore.createEpoch({
        epochId,
        botId: bot.botId,
        binding: bot.binding,
        status: "active",
        initialBoardRev: boardRev,
        seenBoardRev: boardRev,
        ...(previousEpoch ? { previousEpochId: previousEpoch.epochId } : {}),
        ...(carryover.length > 0 ? { carryover } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
        setAsActive: true,
      });
      if (previousEpoch && emitRolloverEvent) {
        this.#deps.stateStore.recordEntityEdges([
          {
            fromRef: `epoch:${created.epochId}`,
            relation: "supersedes",
            toRef: `epoch:${previousEpoch.epochId}`,
          },
        ]);
      }
      return created;
    });

    if (emitRolloverEvent) {
      this.#deps.eventBus.publish({
        kind: "epoch_rolled_over",
        botId: bot.botId,
        epochId: nextEpoch.epochId,
        payload: {
          reason: reason ?? "manual",
          previousEpochId: previousEpoch?.epochId ?? null,
          seq: nextEpoch.seq,
        },
      });
    }

    return nextEpoch;
  }

  async #startBotTurn(
    botId: string,
    prompt: string,
    options?: {
      preEncodedPrompt?: boolean;
      reviewGroupRef?: EntityRef;
      signal?: AbortSignal;
    },
  ): Promise<{
    epochId: string;
    events: AsyncIterable<NormalizedEvent>;
    turnId: string;
  }> {
    return this.#mutex.runExclusive(botId, async () => {
      const prepared = await this.#prepareBotTurn(botId, prompt, options);
      const started = await this.#commitBotTurnStart(prepared);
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

  /**
   * Phase 1 of two-phase turn start (`P1-8`): validates prompt, bot availability, rollover plan,
   * and resolves the provider `RunBackend` (API credentials check) BEFORE mutating epochs or draining signals.
   */
  async #prepareBotTurn(
    botId: string,
    prompt: string,
    options?: {
      preEncodedPrompt?: boolean;
      reviewGroupRef?: EntityRef;
      signal?: AbortSignal;
    },
  ): Promise<PreparedBotTurn> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      throw new DaemonKernelError(
        "invalid_arguments",
        "Bot prompt must not be empty",
      );
    }
    const bot = this.#requireBot(botId);
    if (this.#activeRuns.has(botId)) {
      throw new DaemonKernelError(
        "bot_busy",
        `Bot '${botId}' is already executing a turn; use steer() or interrupt() for full-duplex course correction`,
      );
    }

    const now = this.#now();
    const existingEpoch = bot.activeEpochId
      ? this.#deps.stateStore.getEpoch(bot.activeEpochId)
      : undefined;
    const promptProfile = this.#deps.config.readPrompt();
    let epochPlan: EpochStartPlan;
    let targetBinding: SessionBinding = bot.binding;

    if (!existingEpoch || existingEpoch.status !== "active") {
      epochPlan = { kind: "open_fresh", previousEpoch: existingEpoch };
    } else if (!sameSessionBinding(existingEpoch.binding, bot.binding)) {
      epochPlan = {
        kind: "rollover",
        previousEpoch: existingEpoch,
        reason: "manual",
      };
    } else if (existingEpoch.turnCount === 0) {
      epochPlan = { kind: "reuse", epoch: existingEpoch };
      targetBinding = existingEpoch.binding;
    } else {
      const nowMs = now.getTime();
      const lastMs = Date.parse(existingEpoch.updatedAt);
      const currentBoardRev = this.#deps.stateStore.getCurrentBoardRevision();
      if (
        Number.isFinite(lastMs) &&
        nowMs - lastMs >= this.#deps.config.daemon.epochIdleRolloverMs &&
        existingEpoch.seenBoardRev < currentBoardRev
      ) {
        epochPlan = {
          kind: "rollover",
          previousEpoch: existingEpoch,
          reason: "idle",
        };
      } else {
        const snapshot = await this.#deps.journalStore.inspectRun(
          existingEpoch.epochId,
        );
        const probeSpecs = this.#deps.createBotToolHost(
          bot.botId,
          snapshot.metadata.binding.provider,
        )?.specs;
        const inspection = inspectSessionContext(
          snapshot.records,
          snapshot.metadata.binding,
          {
            foldTriggerChars: this.#deps.config.foldTriggerChars,
            ...(existingEpoch.frozenInstructions
              ? { developerPrompt: existingEpoch.frozenInstructions }
              : {}),
            ...(promptProfile.sessionFollowingInstruction
              ? {
                  sessionFollowingInstruction:
                    promptProfile.sessionFollowingInstruction,
                }
              : {}),
            ...(probeSpecs ? { customSpecs: probeSpecs } : {}),
          },
        );
        if (
          inspection.systemInstructionChars + inspection.totals.outboundChars >=
          this.#deps.config.daemon.epochCeilingChars
        ) {
          epochPlan = {
            kind: "rollover",
            previousEpoch: existingEpoch,
            reason: "ceiling",
          };
        } else {
          epochPlan = { kind: "reuse", epoch: existingEpoch, snapshot };
          targetBinding = existingEpoch.binding;
        }
      }
    }

    const backend = this.#deps.resolveBackend(targetBinding);

    return {
      [PREPARED_BOT_TURN_BRAND]: true,
      bot,
      cleanPrompt,
      epochPlan,
      backend,
      promptProfile,
      ...(options?.preEncodedPrompt ? { preEncodedPrompt: true } : {}),
      ...(options?.reviewGroupRef ? { reviewGroupRef: options.reviewGroupRef } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    };
  }

  /**
   * Phase 2 of two-phase turn start (`P1-8`): commits epoch transition, freezes instructions,
   * drains signals right before `backend.start`, and losslessly requeues signals if `start` throws synchronously.
   */
  async #commitBotTurnStart(prepared: PreparedBotTurn): Promise<{
    readonly bot: BotRecord;
    readonly epoch: EpochRecord;
    readonly execution: TurnExecution;
    readonly turnId: string;
  }> {
    void prepared[PREPARED_BOT_TURN_BRAND];
    const { backend, bot, cleanPrompt, epochPlan, promptProfile } = prepared;
    let epoch: EpochRecord;

    if (epochPlan.kind === "open_fresh") {
      epoch = await this.#openFreshOrRolloverEpoch({
        bot,
        previousEpoch: epochPlan.previousEpoch,
        emitRolloverEvent: false,
        now: this.#now(),
      });
    } else if (epochPlan.kind === "rollover") {
      epoch = await this.#openFreshOrRolloverEpoch({
        bot,
        previousEpoch: epochPlan.previousEpoch,
        reason: epochPlan.reason,
        emitRolloverEvent: true,
        now: this.#now(),
      });
    } else {
      epoch = epochPlan.epoch;
    }

    let frozenInstructions = epoch.frozenInstructions;
    const priorTurnSeenBoardRev = epoch.seenBoardRev;
    let seenBoardRev = epoch.seenBoardRev;
    let boardDelta: string | null = null;

    if (frozenInstructions === undefined) {
      const [memPromptBlock, boardSnap] = await Promise.all([
        this.#deps.memoryStore.buildEpochMemorySnapshot(),
        this.#deps.boardStore.buildEpochBoardSnapshot(),
      ]);
      frozenInstructions = assembleFrozenEpochInstructions({
        developerPrompt: promptProfile.developerPrompt,
        memoryPromptBlock: memPromptBlock,
        boardPromptBlock: boardSnap.promptBlock,
      });
      seenBoardRev = boardSnap.revision;
      epoch = this.#deps.stateStore.updateEpoch(epoch.epochId, {
        frozenInstructions,
        seenBoardRev,
        updatedAt: this.#now().toISOString(),
      });
    } else {
      const currentBoardSnap = await this.#deps.boardStore.read();
      boardDelta =
        seenBoardRev < currentBoardSnap.revision
          ? await this.#deps.boardStore.computeDeltaSince(seenBoardRev)
          : null;
      if (seenBoardRev !== currentBoardSnap.revision) {
        seenBoardRev = currentBoardSnap.revision;
        epoch = this.#deps.stateStore.updateEpoch(epoch.epochId, {
          seenBoardRev,
          updatedAt: this.#now().toISOString(),
        });
      }
    }

    const snapshot =
      (epochPlan.kind === "reuse" ? epochPlan.snapshot : undefined) ??
      (await this.#deps.journalStore.inspectRun(epoch.epochId));
    const toolHost = this.#deps.createBotToolHost(
      bot.botId,
      epoch.binding.provider,
    );
    const liveState = buildLiveStateXml(this.#deps.stateStore, {
      viewerKind: "bot",
      viewerId: bot.botId,
    });

    const drainedSignals = this.#deps.triggerBatcher.drainBotTriggerBatchXml(
      bot.botId,
    );
    const isFirstTurnOfEpoch = epoch.turnCount === 0;
    const composedPrompt = composeTurnInputWithTail({
      userPrompt: cleanPrompt,
      ...(prepared.preEncodedPrompt ? { preEncodedPrompt: true } : {}),
      ...(isFirstTurnOfEpoch && epoch.carryover.length > 0
        ? {
            carryover: epoch.carryover,
            ...(epoch.previousEpochId
              ? { previousEpochId: epoch.previousEpochId }
              : {}),
          }
        : {}),
      boardDelta,
      triggerBatch: drainedSignals.xml,
      liveState,
    });

    let execution: TurnExecution;
    try {
      execution = backend.start(backend.promptInput(composedPrompt), {
        session: snapshot,
        developerPrompt: frozenInstructions,
        sessionFollowingInstruction: promptProfile.sessionFollowingInstruction,
        foldTriggerChars: this.#deps.config.foldTriggerChars,
        maxToolRounds: bot.maxToolRounds,
        ...(prepared.signal ? { signal: prepared.signal } : {}),
        ...(toolHost ? { toolHost } : {}),
        toolContext: {
          actor: "bot",
          actorId: bot.botId,
        },
      });
    } catch (error) {
      this.#deps.triggerBatcher.requeueBotSignals(drainedSignals.records);
      if (boardDelta !== null && epoch.seenBoardRev !== priorTurnSeenBoardRev) {
        this.#deps.stateStore.updateEpoch(epoch.epochId, {
          seenBoardRev: priorTurnSeenBoardRev,
          updatedAt: this.#now().toISOString(),
        });
      }
      throw error;
    }

    const turnId = execution.turnId ?? "";
    recordDeliveredWorkerEdges(
      this.#deps.stateStore,
      bot.botId,
      turnId,
      drainedSignals.records,
    );
    if (prepared.reviewGroupRef && turnId) {
      this.#deps.stateStore.recordEntityEdges([
        {
          fromRef: `turn:${bot.botId}/${turnId}`,
          relation: "related_to",
          toRef: prepared.reviewGroupRef,
        },
      ]);
    }

    return { bot, epoch, execution, turnId };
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

    void this.#pumpBotExecution(bot, activeRun, resolveSettled);
    return tap;
  }

  /**
   * Eager self-draining pump (`P0-5`): drives `execution.events` to completion inside a single
   * outer `try / catch / finally` regardless of whether external callers consume `tap`.
   */
  async #pumpBotExecution(
    bot: BotRecord,
    activeRun: ActiveBotRun,
    resolveSettled: () => void,
  ): Promise<void> {
    const { botId } = bot;
    const { epochId, execution, tap } = activeRun;
    let completed = false;

    const commitConsumedMidTurnState = (): void => {
      if (!this.#deps.stateStore.isOpen) return;
      if (execution.inspectState().pendingSteerCount !== 0) return;
      if (activeRun.stagedSignals.length > 0) {
        recordDeliveredWorkerEdges(
          this.#deps.stateStore,
          botId,
          execution.turnId,
          activeRun.stagedSignals.splice(0),
        );
      }
      delete activeRun.priorSeenBoardRev;
    };

    try {
      for await (const event of execution.events) {
        commitConsumedMidTurnState();
        this.#deps.eventBus.publish({
          kind: "bot_turn_event",
          botId,
          epochId,
          payload: event,
        });
        if (event.kind === "terminal" && event.status === "completed") {
          completed = true;
        }
        tap.push(event);
      }
      tap.close();
    } catch (error) {
      tap.fail(error);
    } finally {
      try {
        commitConsumedMidTurnState();
        if (this.#deps.stateStore.isOpen) {
          if (activeRun.stagedSignals.length > 0) {
            this.#deps.triggerBatcher.requeueBotSignals(
              activeRun.stagedSignals.splice(0),
            );
          }
          if (activeRun.priorSeenBoardRev !== undefined) {
            this.#deps.stateStore.updateEpoch(epochId, {
              seenBoardRev: activeRun.priorSeenBoardRev,
              updatedAt: this.#now().toISOString(),
            });
            delete activeRun.priorSeenBoardRev;
          }
        }
      } finally {
        if (this.#activeRuns.get(botId)?.runToken === activeRun.runToken) {
          this.#activeRuns.delete(botId);
          if (this.#deps.stateStore.isOpen) {
            this.#deps.stateStore.updateBotState(botId, {
              status: "idle",
              updatedAt: this.#now().toISOString(),
            });
          }
        }
        if (
          completed &&
          !this.#closing &&
          this.#deps.generateTurnDigest &&
          this.#deps.stateStore.isOpen
        ) {
          this.#trackSidecar(this.#maybePrewarmEpochDigest(bot, epochId));
        }
        resolveSettled();
      }
    }
  }

  async #maybePrewarmEpochDigest(
    bot: BotRecord,
    epochId: string,
  ): Promise<void> {
    if (!this.#deps.generateTurnDigest || this.#deps.config.foldTriggerChars === null) {
      return;
    }
    try {
      const records = await this.#deps.journalStore.readJournal(epochId);
      const turns = resolveTurns(records);
      const target = turns.findLast((t) => t.status === "completed");
      if (!target || !shouldPrewarmTurnDigest(target, bot.binding.provider)) {
        return;
      }

      const customSpecs = this.#deps.createBotToolHost(
        bot.botId,
        bot.binding.provider,
      )?.specs;
      const slice = buildTurnDigestPromptSlice(
        target,
        bot.binding.provider,
        customSpecs,
      );
      const generated = await this.#deps.generateTurnDigest(
        bot.binding.provider,
        slice,
      );
      const clean =
        typeof generated === "string"
          ? sanitizeGeneratedDigest(generated)
          : generated?.text;
      const usage =
        typeof generated === "object" && generated !== null
          ? generated.usage
          : undefined;
      if (!clean || !this.#deps.stateStore.isOpen) return;

      const wrote = await this.#deps.journalStore.setTurnDigest(
        epochId,
        target.turnId,
        clean,
        { ...(usage ? { usage } : {}) },
      );
      if (wrote && usage && this.#deps.stateStore.isOpen) {
        const model =
          this.#deps.config.providers[bot.binding.provider].titleModel ??
          bot.binding.model;
        this.#deps.stateStore.recordUsage({
          role: "sidecar",
          ownerId: bot.botId,
          turnId: target.turnId,
          provider: bot.binding.provider,
          model,
          usage,
          estimatedCostUsd: estimateUsageCostUsd(
            bot.binding.provider,
            model,
            usage,
            this.#deps.customRates,
          ),
          createdAt: this.#now().toISOString(),
        });
      }
    } catch {
      // Sidecar prewarm failures never fail user-facing foreground turns.
    }
  }

  #trackSidecar(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      this.#sidecars.delete(tracked);
    });
    this.#sidecars.add(tracked);
  }

  #requireBot(botId: string): BotRecord {
    const bot = this.#deps.stateStore.getBot(botId);
    if (!bot) {
      throw new DaemonKernelError("unknown_bot", `Unknown bot '${botId}'`);
    }
    return bot;
  }
}
