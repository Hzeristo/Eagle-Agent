import * as Data from "effect/Data";
import { analyzeTurn } from "./anatomy.js";
import {
  assertNever,
  type CodedDomainError,
  type DomainErrorCategory,
} from "./domain-errors.js";
import type {
  BackendProvider,
  InflightTurnSnapshot,
  JournalRecord,
  ResolvedTurn,
  SessionMetadata,
} from "./types.js";
import { summarizeTurnUsage } from "./usage.js";

export type TurnHistoryErrorCode =
  | "active_turn_conflict"
  | "missing_turn_lineage"
  | "turn_lineage_cycle";

function categoryForTurnHistoryCode(
  code: TurnHistoryErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "active_turn_conflict":
      return "conflict";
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
  constructor(
    message: string,
    code: TurnHistoryErrorCode = "active_turn_conflict",
  ) {
    super({
      code,
      domainCategory: categoryForTurnHistoryCode(code),
      message,
    });
  }
}

export type ActiveTurnDisposition = "attachable" | "suspended" | "unrecoverable";

/** Provider-agnostic plain text extractor backed by canonical `analyzeTurn`. */
export function extractPlainTurnText(
  turn: Pick<ResolvedTurn, "inputItems" | "outputItems">,
  provider: BackendProvider,
): { assistantText: string; userText: string } {
  const anatomy = analyzeTurn(turn, provider);
  return {
    userText: anatomy.userInput.text,
    assistantText: anatomy.finalAnswers
      .map((answer) => answer.text)
      .filter((text) => text !== "")
      .join("\n\n")
      .trim(),
  };
}

export function hiddenTransportAttempts(
  turns: readonly ResolvedTurn[],
): Set<string> {
  return new Set(
    turns.flatMap((turn) =>
      turn.lineage.fork?.kind === "transport_fallback" ||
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
    turns.push({
      turnId: record.turnId,
      startedAt: record.startedAt,
      at: record.at,
      parentTurnId: record.lineage.parentTurnId,
      lineage: record.lineage,
      configuration: record.configuration,
      inputItems: record.inputItems,
      status: record.status,
      outputItems: record.outputItems,
      ...(record.usage === undefined ? {} : { usage: record.usage }),
      ...(record.responseId === undefined
        ? {}
        : { responseId: record.responseId }),
      ...(record.response === undefined ? {} : { response: record.response }),
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(record.aborted ? { aborted: true as const } : {}),
    });
  }

  if (inflight !== undefined && !seenIds.has(inflight.turnId)) {
    const inflightUsage = inflight.interactionUsages
      ? summarizeTurnUsage(inflight.interactionUsages)
      : undefined;
    turns.push({
      turnId: inflight.turnId,
      startedAt: inflight.startedAt,
      at: inflight.updatedAt,
      parentTurnId: inflight.lineage.parentTurnId,
      lineage: inflight.lineage,
      configuration: inflight.configuration,
      inputItems: inflight.inputItems,
      status:
        inflight.status === "queued" || inflight.status === "in_progress"
          ? inflight.status
          : "in_progress",
      outputItems: [
        ...inflight.prefix,
        ...inflight.reducedItems,
        ...inflight.toolResults.map((entry) => entry.item),
      ],
      ...(inflightUsage === undefined ? {} : { usage: inflightUsage }),
      ...(inflight.responseId === undefined
        ? {}
        : { responseId: inflight.responseId }),
      ...(inflight.diagnostic === undefined
        ? {}
        : { error: inflight.diagnostic }),
    });
  }

  return turns;
}

export function latestCompletedTurnIdFromTurns(
  turns: readonly ResolvedTurn[],
): string | null {
  return (
    turns.findLast((turn) => turn.status === "completed")?.turnId ?? null
  );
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
      throw new TurnHistoryError(
        `Cycle detected in turn lineage at '${turnId}'`,
        "turn_lineage_cycle",
      );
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
  contextStartTurnId?: string | null,
): ResolvedTurn[] {
  if (!contextStartTurnId) return [...pathTurns];
  const startIdx = pathTurns.findIndex(
    (turn) => turn.turnId === contextStartTurnId,
  );
  return startIdx >= 0 ? pathTurns.slice(startIdx) : [...pathTurns];
}

/**
 * Classifies a persisted active/inflight turn that is not currently owned in-process:
 * - `suspended`: awaiting an external `ResolveCall` (`pendingDeferredCall` persisted in `inflight.json`).
 * - `attachable`: background task has a persisted provider ID and can be resumed/cancelled.
 * - `unrecoverable`: foreground turn or background turn/continuation without a provider ID.
 */
export function classifyActiveTurn(
  metadata: SessionMetadata,
  turns: readonly ResolvedTurn[],
  inflight?: InflightTurnSnapshot,
): ActiveTurnDisposition | undefined {
  if (inflight?.pendingDeferredCall !== undefined) {
    return "suspended";
  }
  if (metadata.activeTurnId === undefined) return undefined;
  const active = turns.find((turn) => turn.turnId === metadata.activeTurnId);
  if (!active || !active.configuration.background) {
    return "unrecoverable";
  }
  return metadata.responseId !== undefined ? "attachable" : "unrecoverable";
}
