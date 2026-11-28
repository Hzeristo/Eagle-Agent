import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  buildTurnDigestPromptSlice,
  extractPlainTurnText,
  isErrnoCode,
  resolveTurns,
  sanitizeGeneratedDigest,
  shouldPrewarmTurnDigest,
  type BackendProvider,
  type EntityRef,
  type InterruptOutcome,
  type InterruptRequest,
  type LocalToolHost,
  type RunBackend,
  type SessionBinding,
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
import { sameSessionBinding } from "./keyed-mutex.js";
import { steerTextItems } from "./live-state.js";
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
 * Creates `turns.jsonl` FIRST on disk before archiving any prior active epoch or updating
 * `bots.active_epoch_id` inside a single SQLite `SAVEPOINT` transaction (`P1-8`).
 */
export async function openFreshOrRolloverEpoch(
  deps: BotSupervisorDependencies,
  options: {
    readonly bot: BotRecord;
    readonly emitRolloverEvent: boolean;
    readonly now: Date;
    readonly previousEpoch?: EpochRecord | undefined;
    readonly reason?: Exclude<EpochRolloverReason, "migrated_v3"> | undefined;
  },
): Promise<EpochRecord> {
  const { bot, emitRolloverEvent, now, previousEpoch, reason } = options;
  let carryover: EpochCarryoverTurn[] = [];

  if (previousEpoch && emitRolloverEvent) {
    try {
      const records = await deps.journalStore.readJournal(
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
  const epochDir = deps.journalStore.epochDirectory(bot.botId, epochId);
  const nowIso = now.toISOString();

  await deps.journalStore.createRunJournal(epochId, bot.binding, {
    directory: epochDir,
    now,
  });

  const nextEpoch = deps.stateStore.runInTransaction(() => {
    if (previousEpoch && previousEpoch.status === "active") {
      deps.stateStore.archiveActiveEpoch(previousEpoch.epochId, {
        status: "rolled_over",
        ...(reason ? { rolloverReason: reason } : {}),
        closedAt: nowIso,
        updatedAt: nowIso,
      });
    }
    const boardRev = deps.stateStore.getCurrentBoardRevision();
    const created = deps.stateStore.createEpoch({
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
      deps.stateStore.recordEntityEdges([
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
    deps.eventBus.publish({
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

export async function ensureBotUnlocked(
  deps: BotSupervisorDependencies,
  input: RegisterBotInput,
  isRunning: boolean,
  now: Date,
): Promise<BotRecord> {
  const existing = deps.stateStore.getBot(input.botId);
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
    input.maxToolRounds ?? deps.config.daemon.botMaxToolRounds;
  const displayName =
    input.displayName ?? `${input.botId} (${input.binding.model})`;
  const bot = deps.stateStore.upsertBot({
    botId: input.botId,
    displayName,
    binding: input.binding,
    ...(input.workerBinding ? { workerBinding: input.workerBinding } : {}),
    maxToolRounds,
    status: existing?.status ?? "idle",
    updatedAt: now.toISOString(),
  });

  const botDir = path.join(deps.stateStore.rootDirectory, "bots", bot.botId);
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
    ? deps.stateStore.getEpoch(bot.activeEpochId)
    : undefined;

  if (!activeEpoch || activeEpoch.status !== "active") {
    const opened = await openFreshOrRolloverEpoch(deps, {
      bot,
      previousEpoch: activeEpoch,
      emitRolloverEvent: false,
      now,
    });
    return (
      deps.stateStore.getBot(bot.botId) ?? {
        ...bot,
        activeEpochId: opened.epochId,
        updatedAt: now.toISOString(),
      }
    );
  }

  if (!isRunning && !sameSessionBinding(activeEpoch.binding, bot.binding)) {
    const rolled = await openFreshOrRolloverEpoch(deps, {
      bot,
      previousEpoch: activeEpoch,
      reason: "manual",
      emitRolloverEvent: true,
      now,
    });
    return (
      deps.stateStore.getBot(bot.botId) ?? {
        ...bot,
        activeEpochId: rolled.epochId,
        updatedAt: now.toISOString(),
      }
    );
  }

  return bot;
}

export async function interruptBotExecution(
  deps: BotSupervisorDependencies,
  bot: BotRecord,
  provider: BackendProvider,
  execution: TurnExecution,
  request:
    | { kind: "coalesce"; mergedPrompt: string }
    | { kind: "preempt_step"; steerPrompt: string }
    | { kind: "abort_turn"; reason?: string },
): Promise<InterruptOutcome> {
  const preState = execution.inspectState();
  const backend = deps.resolveBackend(bot.binding);

  let rawRequest: InterruptRequest;
  if (request.kind === "coalesce") {
    rawRequest = {
      kind: "coalesce",
      mergedInput: backend.promptInput(request.mergedPrompt.trim()),
    };
  } else if (request.kind === "preempt_step") {
    rawRequest = {
      kind: "preempt_step",
      steerItems: steerTextItems(request.steerPrompt.trim(), provider),
    };
  } else {
    rawRequest = {
      kind: "abort_turn",
      ...(request.reason ? { reason: request.reason } : {}),
    };
  }

  const outcome = await execution.interrupt(rawRequest);
  if (outcome.kind === "coalesced") {
    deps.stateStore.recordFrictionEvent({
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
    deps.stateStore.recordFrictionEvent({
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

export function recordDeliveredWorkerEdges(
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

export async function maybePrewarmEpochDigest(
  deps: BotSupervisorDependencies,
  bot: BotRecord,
  epochId: string,
  nowFn: () => Date,
): Promise<void> {
  if (!deps.generateTurnDigest || deps.config.foldTriggerChars === null) return;
  try {
    const records = await deps.journalStore.readJournal(epochId);
    const turns = resolveTurns(records);
    const target = turns.findLast((t) => t.status === "completed");
    if (!target || !shouldPrewarmTurnDigest(target, bot.binding.provider)) {
      return;
    }

    const slice = buildTurnDigestPromptSlice(target, bot.binding.provider);
    const generated = await deps.generateTurnDigest(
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
    if (!clean || !deps.stateStore.isOpen) return;

    const wrote = await deps.journalStore.setTurnDigest(
      epochId,
      target.turnId,
      clean,
      { ...(usage ? { usage } : {}) },
    );
    if (wrote && usage && deps.stateStore.isOpen) {
      const model =
        deps.config.providers[bot.binding.provider].titleModel ??
        bot.binding.model;
      deps.stateStore.recordUsage({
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
          deps.customRates,
        ),
        createdAt: nowFn().toISOString(),
      });
    }
  } catch {
    // Sidecar prewarm failures never fail user-facing foreground turns.
  }
}
