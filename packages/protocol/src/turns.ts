import type {
  JournalRecord,
  NativeItem,
  ResolvedTurn,
  SessionMetadata,
} from "./index.js";

export class TurnHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnHistoryError";
  }
}

export type ActiveTurnDisposition =
  | "attachable"
  | "unknown_continuation"
  | "unrecoverable";

/** Projects a validated journal; this function does not validate records. */
export function resolveTurns(records: readonly JournalRecord[]): ResolvedTurn[] {
  const turns: ResolvedTurn[] = [];
  const byId = new Map<string, ResolvedTurn>();
  let latestCompleted: string | null = null;

  for (const record of records) {
    switch (record.kind) {
      case "session.created":
      case "tool.result":
        break;
      case "turn.input": {
        const parentTurnId =
          record.lineage === undefined
            ? latestCompleted
            : record.lineage.parentTurnId;
        const turn: ResolvedTurn = {
          input: record,
          parentTurnId,
          status: "queued",
        };
        turns.push(turn);
        byId.set(record.turnId, turn);
        break;
      }
      case "interaction.input":
        byId.get(record.turnId)!.status = "queued";
        break;
      case "response.event": {
        byId.get(record.turnId)!.status = record.status;
        break;
      }
      case "turn.output": {
        const turn = byId.get(record.turnId)!;
        turn.output = record;
        turn.status = record.status;
        if (record.status === "completed") {
          latestCompleted = record.turnId;
        }
        break;
      }
      case "turn.aborted":
      case "turn.failed": {
        const turn = byId.get(record.turnId)!;
        turn.failure = record;
        turn.status = "failed";
        break;
      }
    }
  }

  return turns;
}

export function latestCompletedTurnIdFromTurns(
  turns: readonly ResolvedTurn[],
): string | null {
  return (
    turns.findLast((turn) => turn.output?.status === "completed")?.input
      .turnId ?? null
  );
}

export function latestCompletedTurnId(
  records: readonly JournalRecord[],
): string | null {
  return latestCompletedTurnIdFromTurns(resolveTurns(records));
}

export function turnPathFromTurns(
  turns: readonly ResolvedTurn[],
  headTurnId: string,
): ResolvedTurn[] {
  const byId = new Map(turns.map((turn) => [turn.input.turnId, turn]));
  const reversePath: ResolvedTurn[] = [];
  let turnId: string | null = headTurnId;

  // Storage has already checked references and parent ordering.
  while (turnId !== null) {
    const turn: ResolvedTurn = byId.get(turnId)!;
    reversePath.push(turn);
    turnId = turn.parentTurnId;
  }

  return reversePath.reverse();
}

export function buildTurnPath(
  records: readonly JournalRecord[],
  headTurnId: string,
): ResolvedTurn[] {
  return turnPathFromTurns(resolveTurns(records), headTurnId);
}

/** Both APIs replay native objects from the selected committed ancestry. */
export function buildNativeHistoryFromTurns(
  turns: readonly ResolvedTurn[],
  headTurnId?: string | null,
): NativeItem[] {
  let head = headTurnId;
  if (head === undefined) {
    const latest = turns.at(-1);
    head =
      latest?.status === "completed" ||
      latest?.status === "queued" ||
      latest?.status === "in_progress"
        ? latest.input.turnId
        : (latest?.parentTurnId ?? null);
  }
  if (head === null) return [];
  return turnPathFromTurns(turns, head).flatMap((turn) => {
    if (turn.status === "queued" || turn.status === "in_progress") {
      throw new TurnHistoryError(
        `Turn ${turn.input.turnId} is still active and cannot be replayed`,
      );
    }
    if (turn.status === "completed" && !turn.output) {
      throw new TurnHistoryError(
        `Turn ${turn.input.turnId} has no committed completed output`,
      );
    }
    return [
      ...turn.input.items,
      ...(turn.status === "completed" ? turn.output!.items : []),
    ];
  });
}

export function buildNativeHistory(
  records: readonly JournalRecord[],
  headTurnId?: string | null,
): NativeItem[] {
  return buildNativeHistoryFromTurns(resolveTurns(records), headTurnId);
}

/**
 * Classifies a persisted active turn that is not currently owned in-process:
 * - `attachable`: background task has a persisted provider ID and can be attached/cancelled.
 * - `unknown_continuation`: a continuation recorded intent without a provider ID; retain for explicit local stop.
 * - `unrecoverable`: foreground turn or initial background turn without a provider ID.
 */
export function classifyActiveTurn(
  metadata: SessionMetadata,
  turns: readonly ResolvedTurn[],
): ActiveTurnDisposition | undefined {
  if (metadata.activeTurnId === undefined) return undefined;
  const active = turns.find(
    (turn) => turn.input.turnId === metadata.activeTurnId,
  );
  if (!active || !active.input.configuration.background) {
    return "unrecoverable";
  }
  if (metadata.responseId !== undefined) {
    return "attachable";
  }
  if ((metadata.interactionIndex ?? 0) > 0) {
    return "unknown_continuation";
  }
  return "unrecoverable";
}
