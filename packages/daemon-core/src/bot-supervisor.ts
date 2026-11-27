import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  assertEntityRef,
  buildTurnDigestPromptSlice,
  extractPlainTurnText,
  inspectSessionContext,
  resolveTurns,
  sanitizeGeneratedDigest,
  shouldPrewarmTurnDigest,
  type BackendProvider,
  type EntityRef,
  type InterruptOutcome,
  type InterruptRequest,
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
import type { AppConfig } from "@mas-chat/config";
import type { BoardStore, MemoryStore } from "@mas-chat/memory";
import {
  writeJsonAtomically,
  type BotRecord,
  type EpochCarryoverTurn,
  type EpochRecord,
  type EpochRolloverReason,
  type RunJournalStore,
  type SignalRecord,
  type StateStore,
} from "@mas-chat/storage";
import { DaemonKernelError } from "./errors.js";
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

export interface NeutralReviewRequest {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly string[];
  readonly reviewerBotId: string;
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

export function buildNeutralReviewPrompt(input: {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly EntityRef[];
}): string {
  const groupAttr = input.groupId
    ? ` group=${JSON.stringify(input.groupId)}`
    : "";
  const lines = [
    `<neutral_review_packet${groupAttr}>`,
    "Evaluate the following question independently from primary evidence without assuming prior conclusions.",
    `Question: ${input.question.trim()}`,
  ];
  if (input.refs.length > 0) {
    lines.push(
      `Primary Evidence Refs (inspect via recall): ${input.refs.join(", ")}`,
    );
  }
  lines.push("</neutral_review_packet>");
  return lines.join("\n");
}

/**
 * Resident Multi-Bot Supervisor (`docs/daemon-architecture-design.md` §§2.2, 4.2, 5.1):
 * - Enforces foreground `maxToolRounds = 6` to prevent delegation reluctance;
 * - Freezes top-level `instructions` byte-for-byte across all turns of a single Epoch;
 * - Injects `<board_delta>`, `<trigger_batch>`, and `<live_state>` on the turn tail (and mid-turn at `STEP_BOUNDARY`);
 * - Performs automatic Idle & Ceiling Epoch rollovers with 1–2 turn carryover cushions;
 * - Captures Gear 1 `turn_coalesced` & Gear 3 `step_preempted` into `state.sqlite` `friction_events`.
 */
export class BotSupervisor {
  readonly #deps: BotSupervisorDependencies;
  readonly #activeExecutions = new Map<
    string,
    {
      epochId: string;
      execution: TurnExecution;
      priorSeenBoardRev?: number;
      provider: BackendProvider;
      stagedSignals: SignalRecord[];
    }
  >();
  readonly #pendingSidecars = new Set<Promise<void>>();

  constructor(deps: BotSupervisorDependencies) {
    this.#deps = deps;
  }

  #now(): Date {
    return this.#deps.now ? this.#deps.now() : new Date();
  }

  isBotRunning(botId: string): boolean {
    return this.#activeExecutions.has(botId);
  }

  async ensureBot(input: RegisterBotInput): Promise<BotRecord> {
    const existing = this.#deps.stateStore.getBot(input.botId);
    const maxToolRounds =
      input.maxToolRounds ?? this.#deps.config.daemon.botMaxToolRounds;
    const displayName =
      input.displayName ?? `${input.botId} (${input.binding.model})`;
    const now = this.#now();

    const bot = this.#deps.stateStore.upsertBot({
      botId: input.botId,
      displayName,
      binding: input.binding,
      ...(input.workerBinding ? { workerBinding: input.workerBinding } : {}),
      maxToolRounds,
      status: existing?.status ?? "idle",
      updatedAt: now.toISOString(),
    });

    const botDir = path.join(
      this.#deps.stateStore.rootDirectory,
      "bots",
      bot.botId,
    );
    await mkdir(path.join(botDir, "epochs"), { recursive: true });
    await writeJsonAtomically(path.join(botDir, "bot.json"), {
      botId: bot.botId,
      displayName: bot.displayName,
      binding: bot.binding,
      ...(bot.workerBinding ? { workerBinding: bot.workerBinding } : {}),
      maxToolRounds: bot.maxToolRounds,
      createdAt: bot.createdAt,
    });

    if (!bot.activeEpochId) {
      const opened = await this.#openFreshEpoch(bot, undefined, undefined, now);
      return {
        ...bot,
        activeEpochId: opened.epochId,
        updatedAt: now.toISOString(),
      };
    }

    return bot;
  }

  async rolloverEpoch(
    botId: string,
    reason: Exclude<EpochRolloverReason, "migrated_v3"> = "manual",
  ): Promise<EpochRecord> {
    const bot = this.#requireBot(botId);
    if (this.#activeExecutions.has(botId)) {
      throw new DaemonKernelError(
        "bot_busy",
        `Cannot roll over epoch while bot '${botId}' has an active turn`,
      );
    }

    const now = this.#now();
    let prevEpoch: EpochRecord | undefined;
    let carryover: EpochCarryoverTurn[] = [];

    if (bot.activeEpochId) {
      prevEpoch = this.#deps.stateStore.getEpoch(bot.activeEpochId);
      if (prevEpoch) {
        const records = await this.#deps.journalStore.readJournal(
          prevEpoch.epochId,
        );
        const committed = records.filter(
          (r): r is TurnCommittedRecord =>
            r.kind === "turn.committed" && r.status === "completed",
        );
        carryover = committed.slice(-2).map((rec) => {
          const plain = extractPlainTurnText(rec, prevEpoch!.binding.provider);
          return {
            turnId: rec.turnId,
            userText: plain.userText.slice(0, 600),
            assistantText: plain.assistantText.slice(0, 1_200),
          };
        });

        this.#deps.stateStore.updateEpoch(prevEpoch.epochId, {
          status: "rolled_over",
          rolloverReason: reason,
          closedAt: now.toISOString(),
          updatedAt: now.toISOString(),
        });
      }
    }

    const nextEpoch = await this.#openFreshEpoch(
      bot,
      prevEpoch?.epochId,
      carryover,
      now,
    );

    if (prevEpoch) {
      this.#deps.stateStore.recordEntityEdges([
        {
          fromRef: `epoch:${nextEpoch.epochId}`,
          relation: "supersedes",
          toRef: `epoch:${prevEpoch.epochId}`,
        },
      ]);
    }

    this.#deps.eventBus.publish({
      kind: "epoch_rolled_over",
      botId,
      epochId: nextEpoch.epochId,
      payload: {
        reason,
        previousEpochId: prevEpoch?.epochId ?? null,
        seq: nextEpoch.seq,
      },
    });

    return nextEpoch;
  }

  /**
   * Starts a foreground turn on Resident Bot `botId`, returning an AsyncIterable of events
   * while exposing live Gear 1–4 control via `steer()` and `interrupt()`.
   */
  async say(
    botId: string,
    prompt: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ epochId: string; events: AsyncIterable<NormalizedEvent>; turnId: string }> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      throw new DaemonKernelError(
        "invalid_arguments",
        "Bot prompt must not be empty",
      );
    }
    const bot = this.#requireBot(botId);
    if (this.#activeExecutions.has(botId)) {
      throw new DaemonKernelError(
        "bot_busy",
        `Bot '${botId}' is already executing a turn; use steer() or interrupt() for full-duplex course correction`,
      );
    }

    const ensured = await this.#ensureActiveEpochAndCheckRollover(bot);
    let epoch = ensured.epoch;
    const promptProfile = this.#deps.config.readPrompt();

    // Freeze top-level instructions on Turn 1 of the epoch; reuse byte-for-byte on Turn 2..N!
    let frozenInstructions = epoch.frozenInstructions;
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

    const drainedSignals = this.#deps.triggerBatcher.drainBotTriggerBatchXml(
      botId,
    );
    const liveState = buildLiveStateXml(this.#deps.stateStore, {
      viewerKind: "bot",
      viewerId: botId,
    });

    const isFirstTurnOfEpoch = epoch.turnCount === 0;
    const composedPrompt = composeTurnInputWithTail({
      userPrompt: cleanPrompt,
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

    const snapshot =
      ensured.snapshot ??
      (await this.#deps.journalStore.inspectRun(epoch.epochId));
    const backend = this.#deps.resolveBackend(epoch.binding);
    const toolHost = this.#deps.createBotToolHost(
      botId,
      epoch.binding.provider,
    );

    const execution = backend.start(backend.promptInput(composedPrompt), {
      session: snapshot,
      developerPrompt: frozenInstructions,
      sessionFollowingInstruction: promptProfile.sessionFollowingInstruction,
      foldTriggerChars: this.#deps.config.foldTriggerChars,
      maxToolRounds: bot.maxToolRounds,
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(toolHost ? { toolHost } : {}),
      toolContext: {
        actor: "bot",
        actorId: botId,
      },
    });

    const turnId = execution.turnId ?? "";
    this.#recordDeliveredWorkerEdges(botId, turnId, drainedSignals.records);

    return {
      epochId: epoch.epochId,
      turnId,
      events: this.#wrapBotExecution(bot, epoch.epochId, execution),
    };
  }

  /**
   * Injects newly arrived `notify` triggers into a currently executing Resident Bot turn
   * at the next `STEP_BOUNDARY` (`docs/daemon-architecture-design.md` §3.1.2).
   * If the turn finishes its final step without entering another `STEP_BOUNDARY`, `#wrapBotExecution`
   * losslessly requeues the unconsumed signals for the next turn tail.
   */
  tryDeliverPendingTriggersMidTurn(botId: string): boolean {
    const active = this.#activeExecutions.get(botId);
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

  /**
   * Injects `<board_delta>` into a currently executing Resident Bot turn at the next
   * `STEP_BOUNDARY` (`docs/daemon-architecture-design.md` §2.2.3). If the turn closes without
   * another `STEP_BOUNDARY`, `seenBoardRev` rolls back to `priorSeenBoardRev` so the delta
   * lands losslessly on the next turn tail.
   */
  tryDeliverBoardDeltaMidTurn(
    botId: string,
    toRevision: number,
    deltaXml: string,
  ): boolean {
    const active = this.#activeExecutions.get(botId);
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

  async sayNeutralReview(
    request: NeutralReviewRequest,
  ): Promise<{ epochId: string; events: AsyncIterable<NormalizedEvent>; turnId: string }> {
    const refs = request.refs.map((r) => assertEntityRef(r));
    const packet = buildNeutralReviewPrompt({
      question: request.question,
      refs,
      ...(request.groupId ? { groupId: request.groupId } : {}),
    });
    const started = await this.say(request.reviewerBotId, packet);
    if (request.groupId && started.turnId) {
      this.#deps.stateStore.recordEntityEdges([
        {
          fromRef: `turn:${request.reviewerBotId}/${started.turnId}`,
          relation: "related_to",
          toRef: `group:${request.groupId}`,
        },
      ]);
    }
    return started;
  }

  async reattachOrphanedEpoch(
    botId: string,
    epochId: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<AsyncIterable<NormalizedEvent>> {
    const bot = this.#requireBot(botId);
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
      toolContext: {
        actor: "bot",
        actorId: botId,
      },
    });
    return this.#wrapBotExecution(bot, epochId, execution);
  }

  /**
   * Reattaches an orphaned background epoch and tracks its drain loop inside `#pendingSidecars`
   * so `close()` deterministically awaits stream settlement before `StateStore` closes.
   */
  async reattachAndDrainOrphanedEpoch(
    botId: string,
    epochId: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<void> {
    const events = await this.reattachOrphanedEpoch(botId, epochId, snapshot);
    this.#trackSidecar(
      (async () => {
        try {
          for await (const _ev of events) {
            // Events are broadcast onto `eventBus` inside `#wrapBotExecution`.
          }
        } catch {
          // Terminal error state is recorded into journal & `bots.status`.
        }
      })(),
    );
  }

  steer(botId: string, text: string): SteerReceipt {
    const clean = text.trim();
    if (!clean) {
      throw new DaemonKernelError(
        "invalid_arguments",
        "Steer text must not be empty",
      );
    }
    const active = this.#activeExecutions.get(botId);
    if (!active) {
      throw new DaemonKernelError(
        "bot_busy",
        `Bot '${botId}' has no active turn to steer`,
      );
    }
    const items = steerTextItems(clean, active.provider);
    return active.execution.steer(items);
  }

  async interrupt(
    botId: string,
    request:
      | { kind: "coalesce"; mergedPrompt: string }
      | { kind: "preempt_step"; steerPrompt: string }
      | { kind: "abort_turn"; reason?: string },
  ): Promise<InterruptOutcome> {
    const active = this.#activeExecutions.get(botId);
    if (!active) {
      throw new DaemonKernelError(
        "bot_busy",
        `Bot '${botId}' has no active turn to interrupt`,
      );
    }

    const preState = active.execution.inspectState();
    const backend = this.#deps.resolveBackend(
      this.#requireBot(botId).binding,
    );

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
        actorId: botId,
        targetRef: `turn:${botId}/${outcome.turnId}`,
        detail: {
          previousTurnId: preState.turnId ?? null,
          mergedPrompt:
            request.kind === "coalesce" ? request.mergedPrompt.trim() : "",
        },
      });
    } else if (outcome.kind === "preempted_step") {
      this.#deps.stateStore.recordFrictionEvent({
        kind: "step_preempted",
        actorId: botId,
        ...(preState.turnId
          ? { targetRef: `turn:${botId}/${preState.turnId}` }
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
    while (this.#pendingSidecars.size > 0) {
      await Promise.allSettled([...this.#pendingSidecars]);
    }
  }

  async close(): Promise<void> {
    const running = [...this.#activeExecutions.values()];
    await Promise.allSettled(
      running.map((r) =>
        r.execution.interrupt({ kind: "abort_turn", reason: "daemon_shutdown" }),
      ),
    );
    await this.flushSidecars();
  }

  #recordDeliveredWorkerEdges(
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
      this.#deps.stateStore.recordEntityEdges(edges);
    }
  }

  #requireBot(botId: string): BotRecord {
    const bot = this.#deps.stateStore.getBot(botId);
    if (!bot) {
      throw new DaemonKernelError("unknown_bot", `Unknown bot '${botId}'`);
    }
    return bot;
  }

  async #openFreshEpoch(
    bot: BotRecord,
    previousEpochId: string | undefined,
    carryover: readonly EpochCarryoverTurn[] | undefined,
    now: Date,
  ): Promise<EpochRecord> {
    const epochId = `ep-${bot.botId}-${randomUUID().slice(0, 8)}`;
    const boardRev = this.#deps.stateStore.getCurrentBoardRevision();
    const epoch = this.#deps.stateStore.createEpoch({
      epochId,
      botId: bot.botId,
      binding: bot.binding,
      status: "active",
      initialBoardRev: boardRev,
      seenBoardRev: boardRev,
      ...(previousEpochId ? { previousEpochId } : {}),
      ...(carryover && carryover.length > 0 ? { carryover } : {}),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      setAsActive: true,
    });
    await this.#deps.journalStore.createRunJournal(epochId, bot.binding, now);
    return epoch;
  }

  async #ensureActiveEpochAndCheckRollover(
    bot: BotRecord,
  ): Promise<{ epoch: EpochRecord; snapshot?: StoredSessionSnapshot }> {
    const epoch = bot.activeEpochId
      ? this.#deps.stateStore.getEpoch(bot.activeEpochId)
      : undefined;
    if (!epoch || epoch.status !== "active") {
      return {
        epoch: await this.#openFreshEpoch(
          bot,
          epoch?.epochId,
          undefined,
          this.#now(),
        ),
      };
    }

    if (epoch.turnCount === 0) {
      return { epoch };
    }

    // 1. Idle Rollover check (`>= epochIdleRolloverMs` AND board updated since `seenBoardRev`)
    const nowMs = this.#now().getTime();
    const lastMs = Date.parse(epoch.updatedAt);
    const currentBoardRev = this.#deps.stateStore.getCurrentBoardRevision();
    if (
      Number.isFinite(lastMs) &&
      nowMs - lastMs >= this.#deps.config.daemon.epochIdleRolloverMs &&
      epoch.seenBoardRev < currentBoardRev
    ) {
      return { epoch: await this.rolloverEpoch(bot.botId, "idle") };
    }

    // 2. Post-folding Ceiling Rollover check (`>= epochCeilingChars`, default 240,000)
    const snapshot = await this.#deps.journalStore.inspectRun(epoch.epochId);
    const inspection = inspectSessionContext(
      snapshot.records,
      snapshot.metadata.binding,
      { foldTriggerChars: this.#deps.config.foldTriggerChars },
    );
    if (inspection.totals.outboundChars >= this.#deps.config.daemon.epochCeilingChars) {
      return { epoch: await this.rolloverEpoch(bot.botId, "ceiling") };
    }

    return { epoch, snapshot };
  }

  #wrapBotExecution(
    bot: BotRecord,
    epochId: string,
    execution: TurnExecution,
  ): AsyncIterable<NormalizedEvent> {
    const { botId } = bot;
    const provider = bot.binding.provider;
    const activeRecord: {
      epochId: string;
      execution: TurnExecution;
      priorSeenBoardRev?: number;
      provider: BackendProvider;
      stagedSignals: SignalRecord[];
    } = {
      epochId,
      execution,
      provider,
      stagedSignals: [],
    };
    this.#activeExecutions.set(botId, activeRecord);
    this.#deps.stateStore.updateBotState(botId, {
      status: "running",
      updatedAt: this.#now().toISOString(),
    });

    const commitConsumedMidTurnState = () => {
      if (execution.inspectState().pendingSteerCount !== 0) return;
      if (activeRecord.stagedSignals.length > 0) {
        this.#recordDeliveredWorkerEdges(
          botId,
          execution.turnId,
          activeRecord.stagedSignals.splice(0),
        );
      }
      delete activeRecord.priorSeenBoardRev;
    };

    const self = this;
    return {
      async *[Symbol.asyncIterator]() {
        let completed = false;
        try {
          for await (const event of execution.events) {
            commitConsumedMidTurnState();
            self.#deps.eventBus.publish({
              kind: "bot_turn_event",
              botId,
              epochId,
              payload: event,
            });
            if (event.kind === "terminal" && event.status === "completed") {
              completed = true;
            }
            yield event;
          }
        } finally {
          commitConsumedMidTurnState();
          // Any mid-turn steers still sitting unconsumed in `steerQueue` when the turn terminated
          // never entered a `STEP_BOUNDARY`; requeue them losslessly for the next turn tail!
          if (activeRecord.stagedSignals.length > 0) {
            self.#deps.triggerBatcher.requeueBotSignals(
              activeRecord.stagedSignals.splice(0),
            );
          }
          if (activeRecord.priorSeenBoardRev !== undefined) {
            self.#deps.stateStore.updateEpoch(epochId, {
              seenBoardRev: activeRecord.priorSeenBoardRev,
              updatedAt: self.#now().toISOString(),
            });
            delete activeRecord.priorSeenBoardRev;
          }

          self.#activeExecutions.delete(botId);
          self.#deps.stateStore.updateBotState(botId, {
            status: "idle",
            updatedAt: self.#now().toISOString(),
          });
          if (completed && self.#deps.generateTurnDigest) {
            self.#trackSidecar(
              self.#maybePrewarmEpochDigest(bot, epochId),
            );
          }
        }
      },
    };
  }

  #trackSidecar(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      this.#pendingSidecars.delete(tracked);
    });
    this.#pendingSidecars.add(tracked);
  }

  async #maybePrewarmEpochDigest(
    bot: BotRecord,
    epochId: string,
  ): Promise<void> {
    if (!this.#deps.generateTurnDigest) return;
    if (this.#deps.config.foldTriggerChars === null) return;
    try {
      const records = await this.#deps.journalStore.readJournal(epochId);
      const turns = resolveTurns(records);
      const target = turns.findLast((t) => t.status === "completed");
      if (!target || !shouldPrewarmTurnDigest(target, bot.binding.provider)) {
        return;
      }

      const slice = buildTurnDigestPromptSlice(target, bot.binding.provider);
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
      if (!clean) return;

      const wrote = await this.#deps.journalStore.setTurnDigest(
        epochId,
        target.turnId,
        clean,
        { ...(usage ? { usage } : {}) },
      );
      if (wrote && usage) {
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
}
