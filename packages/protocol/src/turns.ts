import * as Data from "effect/Data";
import { analyzeTurn } from "./anatomy.js";
import {
  assertNever,
  type CodedDomainError,
  type DomainErrorCategory,
} from "./domain-errors.js";
import type { RewindTarget } from "./thread-algebra.js";
import { parseComposedUserEnvelope } from "./turn-envelope.js";
import type {
  BackendProvider,
  InflightTurnSnapshot,
  JournalRecord,
  PersistedFramePlan,
  ResolvedTurn,
  TerminalStatus,
  TurnFrameCoordinates,
} from "./types.js";
import { summarizeTurnUsage } from "./usage.js";

export const TERMINAL_STATUSES = [
  "completed",
  "failed",
  "incomplete",
  "cancelled",
] as const satisfies readonly TerminalStatus[];

const TERMINAL_STATUS_SET: ReadonlySet<string> = new Set(TERMINAL_STATUSES);

export function isTerminalStatus(value: unknown): value is TerminalStatus {
  return typeof value === "string" && TERMINAL_STATUS_SET.has(value);
}

export function coerceCancelledIfNonTerminal(status: unknown): TerminalStatus {
  return isTerminalStatus(status) ? status : "cancelled";
}

export function frameCoordinatesFromPersistedPlan(
  plan: PersistedFramePlan,
): TurnFrameCoordinates {
  return plan.kind === "open_fresh"
    ? {
        startTurnId: plan.startTurnId,
        frozenInstructions: plan.frozenInstructions,
        foldedThroughTurnId: null,
        seenBoardRev: plan.seenBoardRev,
      }
    : {
        startTurnId: plan.startTurnId,
        frozenInstructions: plan.frozenInstructions,
        foldedThroughTurnId: plan.foldedThroughTurnId,
        seenBoardRev: plan.seenBoardRev,
      };
}

export type TurnHistoryErrorCode = "missing_turn_lineage" | "turn_lineage_cycle";

function categoryForTurnHistoryCode(code: TurnHistoryErrorCode): DomainErrorCategory {
  switch (code) {
    case "missing_turn_lineage":
    case "turn_lineage_cycle":
      return "bad_request";
    default:
      return assertNever(code);
  }
}

export class TurnHistoryError
  extends Data.TaggedError("TurnHistoryError")<{
    readonly code: TurnHistoryErrorCode;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message: string, code: TurnHistoryErrorCode) {
    super({ code, domainCategory: categoryForTurnHistoryCode(code), message });
  }
}

export type ActiveTurnDisposition = "attachable" | "suspended" | "unrecoverable";

/** Provider-agnostic plain text extractor backed by canonical `analyzeTurn` + envelope stripping. */
export function extractPlainTurnText(
  turn: Pick<ResolvedTurn, "inputItems" | "outputItems">,
  provider: BackendProvider,
): { assistantText: string; userText: string } {
  const anatomy = analyzeTurn(turn, provider);
  return {
    userText: parseComposedUserEnvelope(anatomy.userInput.text).cleanUserText,
    assistantText: anatomy.finalAnswers
      .map((answer) => answer.text)
      .filter((text) => text !== "")
      .join("\n\n")
      .trim(),
  };
}

export function hiddenCoalescedAttempts(turns: readonly ResolvedTurn[]): Set<string> {
  return new Set(
    turns.flatMap((turn) =>
      turn.lineage.fork?.kind === "coalesce"
        ? [turn.lineage.fork.sourceTurnId]
        : [],
    ),
  );
}

/** Projects validated sealed turns (`turn.committed`) plus optional active/suspended inflight turn. */
export function resolveTurns(
  records: readonly JournalRecord[],
  inflight?: InflightTurnSnapshot,
): ResolvedTurn[] {
  const turns: ResolvedTurn[] = [];
  const seenIds = new Set<string>();

  for (const record of records) {
    if (record.kind !== "turn.committed") continue;
    seenIds.add(record.turnId);
    const derivedUsage =
      record.stepUsages && record.stepUsages.length > 0
        ? summarizeTurnUsage(record.stepUsages.map((s) => s.usage))
        : undefined;
    turns.push({
      turnId: record.turnId,
      startedAt: record.startedAt,
      at: record.at,
      parentTurnId: record.lineage.parentTurnId,
      lineage: record.lineage,
      frame: record.frame,
      configuration: record.configuration,
      inputItems: record.inputItems,
      status: record.status,
      outputItems: record.outputItems,
      ...(derivedUsage === undefined ? {} : { usage: derivedUsage }),
      ...(record.responseId === undefined ? {} : { responseId: record.responseId }),
      ...(record.response === undefined ? {} : { response: record.response }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.aborted ? { aborted: true as const } : {}),
    });
  }

  if (inflight !== undefined && !seenIds.has(inflight.turnId)) {
    const inflightUsage =
      inflight.stepUsages.length > 0
        ? summarizeTurnUsage(inflight.stepUsages.map((s) => s.usage))
        : undefined;
    const phaseItems =
      inflight.draftPhase.kind === "awaiting_model"
        ? [...(inflight.draftPhase.reducedItems ?? [])]
        : [
            ...inflight.draftPhase.stepItems,
            ...inflight.draftPhase.toolResults.map((entry) => entry.item),
          ];
    const inflightResponseId = inflight.draftPhase.responseId ?? undefined;
    turns.push({
      turnId: inflight.turnId,
      startedAt: inflight.startedAt,
      at: inflight.updatedAt,
      parentTurnId: inflight.lineage.parentTurnId,
      lineage: inflight.lineage,
      frame: frameCoordinatesFromPersistedPlan(inflight.framePlan),
      configuration: inflight.configuration,
      inputItems: inflight.inputItems,
      status: "in_progress",
      outputItems: [...inflight.prefix, ...phaseItems],
      ...(inflightUsage === undefined ? {} : { usage: inflightUsage }),
      ...(inflightResponseId === undefined ? {} : { responseId: inflightResponseId }),
      ...(inflight.diagnostic === undefined ? {} : { error: inflight.diagnostic }),
    });
  }

  return turns;
}

export function turnPathFromTurns(
  turns: readonly ResolvedTurn[],
  headTurnId: string,
): ResolvedTurn[] {
  const byId = new Map(turns.map((turn) => [turn.turnId, turn]));
  const visited = new Set<string>();
  const reversePath: ResolvedTurn[] = [];
  let turnId: string | null = headTurnId;

  while (turnId !== null) {
    if (visited.has(turnId)) {
      throw new TurnHistoryError(`Cycle detected in turn lineage at '${turnId}'`, "turn_lineage_cycle");
    }
    const turn = byId.get(turnId);
    if (!turn) {
      const msg =
        turnId === headTurnId
          ? `Unknown head turn '${headTurnId}'`
          : `Broken parentTurnId '${turnId}' while resolving '${headTurnId}'`;
      throw new TurnHistoryError(msg, "missing_turn_lineage");
    }
    visited.add(turnId);
    reversePath.push(turn);
    turnId = turn.parentTurnId;
  }

  return reversePath.reverse();
}

export function sliceTurnPathFromContextStart(
  pathTurns: readonly ResolvedTurn[],
  contextStartTurnId: string | null,
): ResolvedTurn[] {
  if (!contextStartTurnId) return [...pathTurns];
  const startIdx = pathTurns.findIndex((turn) => turn.turnId === contextStartTurnId);
  return startIdx >= 0 ? pathTurns.slice(startIdx) : [];
}

/** Classifies a persisted uncommitted `inflight.json` checkpoint strictly from single-source `draftPhase`. */
export function classifyInflightTurn(
  inflight?: InflightTurnSnapshot,
): ActiveTurnDisposition | undefined {
  if (inflight === undefined) return undefined;
  if (inflight.pendingDeferredCall !== undefined) return "suspended";
  if (!inflight.configuration.background) return "unrecoverable";
  return inflight.draftPhase.responseId !== null ? "attachable" : "unrecoverable";
}

/**
 * Validates `toTurnId` against `turns.jsonl` records and extracts its exact `RewindTarget`,
 * rejecting unknown, `cancelled`, `failed`, or `incomplete` turns (and any non-completed lineage).
 */
export function resolveRewindTargetFromJournal(
  records: readonly JournalRecord[],
  toTurnId: string,
): RewindTarget | null {
  if (!toTurnId) return null;
  const turns = resolveTurns(records);
  const target = turns.find((t) => t.turnId === toTurnId);
  if (!target || target.status !== "completed") return null;
  const path = turnPathFromTurns(turns, toTurnId);
  if (path.some((t) => t.status !== "completed")) return null;
  return {
    turnId: target.turnId,
    turnCount: path.length,
    frame: { ...target.frame },
  };
}
