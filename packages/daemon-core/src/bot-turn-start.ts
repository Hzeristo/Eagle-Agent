import {
  inspectSessionContext,
  type BackendProvider,
  type EntityRef,
  type RunBackend,
  type SessionBinding,
  type StoredSessionSnapshot,
  type TurnExecution,
} from "@mas-chat/protocol";
import type { PromptProfile } from "@mas-chat/config";
import type {
  BotRecord,
  EpochRecord,
  EpochRolloverReason,
  SignalRecord,
} from "@mas-chat/storage";
import {
  maybePrewarmEpochDigest,
  openFreshOrRolloverEpoch,
  recordDeliveredWorkerEdges,
  type BotSupervisorDependencies,
} from "./bot-epoch-lifecycle.js";
import { DaemonKernelError } from "./errors.js";
import { sameSessionBinding, type TurnStreamTap } from "./keyed-mutex.js";
import {
  assembleFrozenEpochInstructions,
  buildLiveStateXml,
  composeTurnInputWithTail,
} from "./live-state.js";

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

export interface PreparedBotTurn {
  readonly [PREPARED_BOT_TURN_BRAND]: true;
  readonly backend: RunBackend;
  readonly bot: BotRecord;
  readonly cleanPrompt: string;
  readonly epochPlan: EpochStartPlan;
  readonly promptProfile: PromptProfile;
  readonly reviewGroupRef?: EntityRef;
  readonly signal?: AbortSignal;
}

export interface ActiveBotRun {
  readonly epochId: string;
  readonly execution: TurnExecution;
  priorSeenBoardRev?: number;
  readonly provider: BackendProvider;
  readonly runToken: symbol;
  readonly settled: Promise<void>;
  readonly stagedSignals: SignalRecord[];
  readonly tap: TurnStreamTap;
}

/**
 * Phase 1 of two-phase turn start (`P1-8`): validates prompt, bot availability, rollover plan,
 * and resolves the provider `RunBackend` (API credentials check) BEFORE mutating epochs or draining signals.
 */
export async function prepareBotTurn(
  deps: BotSupervisorDependencies,
  options: {
    readonly botId: string;
    readonly isRunning: boolean;
    readonly now: Date;
    readonly prompt: string;
    readonly reviewGroupRef?: EntityRef;
    readonly signal?: AbortSignal;
  },
): Promise<PreparedBotTurn> {
  const cleanPrompt = options.prompt.trim();
  if (!cleanPrompt) {
    throw new DaemonKernelError(
      "invalid_arguments",
      "Bot prompt must not be empty",
    );
  }
  const bot = deps.stateStore.getBot(options.botId);
  if (!bot) {
    throw new DaemonKernelError(
      "unknown_bot",
      `Unknown bot '${options.botId}'`,
    );
  }
  if (options.isRunning) {
    throw new DaemonKernelError(
      "bot_busy",
      `Bot '${options.botId}' is already executing a turn; use steer() or interrupt() for full-duplex course correction`,
    );
  }

  const existingEpoch = bot.activeEpochId
    ? deps.stateStore.getEpoch(bot.activeEpochId)
    : undefined;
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
    const nowMs = options.now.getTime();
    const lastMs = Date.parse(existingEpoch.updatedAt);
    const currentBoardRev = deps.stateStore.getCurrentBoardRevision();
    if (
      Number.isFinite(lastMs) &&
      nowMs - lastMs >= deps.config.daemon.epochIdleRolloverMs &&
      existingEpoch.seenBoardRev < currentBoardRev
    ) {
      epochPlan = {
        kind: "rollover",
        previousEpoch: existingEpoch,
        reason: "idle",
      };
    } else {
      const snapshot = await deps.journalStore.inspectRun(
        existingEpoch.epochId,
      );
      const inspection = inspectSessionContext(
        snapshot.records,
        snapshot.metadata.binding,
        { foldTriggerChars: deps.config.foldTriggerChars },
      );
      if (
        inspection.totals.outboundChars >= deps.config.daemon.epochCeilingChars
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

  const backend = deps.resolveBackend(targetBinding);
  const promptProfile = deps.config.readPrompt();

  return {
    [PREPARED_BOT_TURN_BRAND]: true,
    bot,
    cleanPrompt,
    epochPlan,
    backend,
    promptProfile,
    ...(options.reviewGroupRef ? { reviewGroupRef: options.reviewGroupRef } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/**
 * Phase 2 of two-phase turn start (`P1-8`): commits epoch transition, freezes instructions,
 * drains signals right before `backend.start`, and losslessly requeues signals if `start` throws synchronously.
 */
export async function commitBotTurnStart(
  deps: BotSupervisorDependencies,
  prepared: PreparedBotTurn,
  nowFn: () => Date,
): Promise<{
  readonly bot: BotRecord;
  readonly epoch: EpochRecord;
  readonly execution: TurnExecution;
  readonly turnId: string;
}> {
  const { backend, bot, cleanPrompt, epochPlan, promptProfile } = prepared;
  let epoch: EpochRecord;

  if (epochPlan.kind === "open_fresh") {
    epoch = await openFreshOrRolloverEpoch(deps, {
      bot,
      previousEpoch: epochPlan.previousEpoch,
      emitRolloverEvent: false,
      now: nowFn(),
    });
  } else if (epochPlan.kind === "rollover") {
    epoch = await openFreshOrRolloverEpoch(deps, {
      bot,
      previousEpoch: epochPlan.previousEpoch,
      reason: epochPlan.reason,
      emitRolloverEvent: true,
      now: nowFn(),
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
      deps.memoryStore.buildEpochMemorySnapshot(),
      deps.boardStore.buildEpochBoardSnapshot(),
    ]);
    frozenInstructions = assembleFrozenEpochInstructions({
      developerPrompt: promptProfile.developerPrompt,
      memoryPromptBlock: memPromptBlock,
      boardPromptBlock: boardSnap.promptBlock,
    });
    seenBoardRev = boardSnap.revision;
    epoch = deps.stateStore.updateEpoch(epoch.epochId, {
      frozenInstructions,
      seenBoardRev,
      updatedAt: nowFn().toISOString(),
    });
  } else {
    const currentBoardSnap = await deps.boardStore.read();
    boardDelta =
      seenBoardRev < currentBoardSnap.revision
        ? await deps.boardStore.computeDeltaSince(seenBoardRev)
        : null;
    if (seenBoardRev !== currentBoardSnap.revision) {
      seenBoardRev = currentBoardSnap.revision;
      epoch = deps.stateStore.updateEpoch(epoch.epochId, {
        seenBoardRev,
        updatedAt: nowFn().toISOString(),
      });
    }
  }

  const snapshot =
    (epochPlan.kind === "reuse" ? epochPlan.snapshot : undefined) ??
    (await deps.journalStore.inspectRun(epoch.epochId));
  const toolHost = deps.createBotToolHost(bot.botId, epoch.binding.provider);
  const liveState = buildLiveStateXml(deps.stateStore, {
    viewerKind: "bot",
    viewerId: bot.botId,
  });

  const drainedSignals = deps.triggerBatcher.drainBotTriggerBatchXml(bot.botId);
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

  let execution: TurnExecution;
  try {
    execution = backend.start(backend.promptInput(composedPrompt), {
      session: snapshot,
      developerPrompt: frozenInstructions,
      sessionFollowingInstruction: promptProfile.sessionFollowingInstruction,
      foldTriggerChars: deps.config.foldTriggerChars,
      maxToolRounds: bot.maxToolRounds,
      ...(prepared.signal ? { signal: prepared.signal } : {}),
      ...(toolHost ? { toolHost } : {}),
      toolContext: {
        actor: "bot",
        actorId: bot.botId,
      },
    });
  } catch (error) {
    deps.triggerBatcher.requeueBotSignals(drainedSignals.records);
    if (boardDelta !== null && epoch.seenBoardRev !== priorTurnSeenBoardRev) {
      deps.stateStore.updateEpoch(epoch.epochId, {
        seenBoardRev: priorTurnSeenBoardRev,
        updatedAt: nowFn().toISOString(),
      });
    }
    throw error;
  }

  const turnId = execution.turnId ?? "";
  recordDeliveredWorkerEdges(
    deps.stateStore,
    bot.botId,
    turnId,
    drainedSignals.records,
  );
  if (prepared.reviewGroupRef && turnId) {
    deps.stateStore.recordEntityEdges([
      {
        fromRef: `turn:${bot.botId}/${turnId}`,
        relation: "related_to",
        toRef: prepared.reviewGroupRef,
      },
    ]);
  }

  return { bot, epoch, execution, turnId };
}

/**
 * Eager self-draining pump (`P0-5`): drives `execution.events` to completion inside a single
 * outer `try / catch / finally` regardless of whether external callers consume `tap`.
 */
export async function pumpBotExecution(options: {
  readonly activeRun: ActiveBotRun;
  readonly activeRuns: Map<string, ActiveBotRun>;
  readonly bot: BotRecord;
  readonly deps: BotSupervisorDependencies;
  readonly isClosing: () => boolean;
  readonly nowFn: () => Date;
  readonly resolveSettled: () => void;
  readonly trackSidecar: (promise: Promise<void>) => void;
}): Promise<void> {
  const {
    activeRun,
    activeRuns,
    bot,
    deps,
    isClosing,
    nowFn,
    resolveSettled,
    trackSidecar,
  } = options;
  const { botId } = bot;
  const { epochId, execution, tap } = activeRun;
  let completed = false;

  const commitConsumedMidTurnState = (): void => {
    if (!deps.stateStore.isOpen) return;
    if (execution.inspectState().pendingSteerCount !== 0) return;
    if (activeRun.stagedSignals.length > 0) {
      recordDeliveredWorkerEdges(
        deps.stateStore,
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
      deps.eventBus.publish({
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
      if (deps.stateStore.isOpen) {
        if (activeRun.stagedSignals.length > 0) {
          deps.triggerBatcher.requeueBotSignals(
            activeRun.stagedSignals.splice(0),
          );
        }
        if (activeRun.priorSeenBoardRev !== undefined) {
          deps.stateStore.updateEpoch(epochId, {
            seenBoardRev: activeRun.priorSeenBoardRev,
            updatedAt: nowFn().toISOString(),
          });
          delete activeRun.priorSeenBoardRev;
        }
      }
    } finally {
      if (activeRuns.get(botId)?.runToken === activeRun.runToken) {
        activeRuns.delete(botId);
        if (deps.stateStore.isOpen) {
          deps.stateStore.updateBotState(botId, {
            status: "idle",
            updatedAt: nowFn().toISOString(),
          });
        }
      }
      if (
        completed &&
        !isClosing() &&
        deps.generateTurnDigest &&
        deps.stateStore.isOpen
      ) {
        trackSidecar(maybePrewarmEpochDigest(deps, bot, epochId, nowFn));
      }
      resolveSettled();
    }
  }
}
