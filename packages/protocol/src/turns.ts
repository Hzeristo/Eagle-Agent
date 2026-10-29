import type { JournalRecord, ResolvedTurn, NativeItem } from "./index.js";

export class TurnHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayHistoryError";
  }
}

export function resolveTurns(records: JournalRecord[]): ResolvedTurn[] {
  const turns: ResolvedTurn[] = [];
  const byId = new Map<string, ResolvedTurn>();
  let latestCompletedTurnId: string | null = null;

  for (const record of records) {
    switch (record.kind) {
      case "session.created":
        break;
      case "turn.input": {
        if (byId.has(record.turnId)) {
          throw new TurnHistoryError(
            `Turn ${record.turnId} has duplicate input`,
          );
        }
        const parentTurnId =
          record.lineage === undefined
            ? latestCompletedTurnId
            : record.lineage.parentTurnId;
        if (parentTurnId !== null && !byId.has(parentTurnId)) {
          throw new TurnHistoryError(
            `Turn ${record.turnId} references unknown parent ${parentTurnId}`,
          );
        }
        const turn: ResolvedTurn = {
          input: record,
          parentTurnId,
          status: "queued",
        };
        turns.push(turn);
        byId.set(record.turnId, turn);
        break;
      }
      case "response.event": {
        const turn = byId.get(record.turnId);
        if (turn === undefined) {
          throw new TurnHistoryError(
            `Response event references unknown turn ${record.turnId}`,
          );
        }
        turn.status = record.status;
        break;
      }
      case "turn.output": {
        const turn = byId.get(record.turnId);
        if (turn === undefined) {
          throw new TurnHistoryError(
            `Output references unknown turn ${record.turnId}`,
          );
        }
        turn.output = record;
        turn.status = record.status;
        if (record.status === "completed") {
          latestCompletedTurnId = record.turnId;
        }
        break;
      }
      case "turn.aborted":
      case "turn.failed": {
        const turn = byId.get(record.turnId);
        if (turn === undefined) {
          throw new TurnHistoryError(
            `Failure references unknown turn ${record.turnId}`,
          );
        }
        turn.failure = record;
        turn.status = "failed";
        break;
      }
    }
  }

  return turns;
}

export function latestCompletedTurnId(records: JournalRecord[]): string | null {
  return (
    resolveTurns(records).findLast(
      (turn) => turn.output?.status === "completed",
    )?.input.turnId ?? null
  );
}

export function buildTurnPath(
  records: JournalRecord[],
  headTurnId: string,
): ResolvedTurn[] {
  return turnPath(resolveTurns(records), headTurnId);
}

function turnPath(turns: ResolvedTurn[], headTurnId: string): ResolvedTurn[] {
  const byId = new Map(turns.map((turn) => [turn.input.turnId, turn]));
  const reversePath: ResolvedTurn[] = [];
  if (!byId.has(headTurnId))
    throw new TurnHistoryError(`Unknown turn ${headTurnId}`);
  let turnId: string | null = headTurnId;

  // resolveTurns accepts only parents already present earlier in the journal.
  // Ancestors therefore exist and cannot form a cycle.
  while (turnId !== null) {
    const turn: ResolvedTurn = byId.get(turnId)!;
    reversePath.push(turn);
    turnId = turn.parentTurnId;
  }

  return reversePath.reverse();
}

/** Both APIs replay native objects from the selected committed ancestry. */
export function buildNativeHistory(
  records: JournalRecord[],
  headTurnId?: string | null,
): NativeItem[] {
  const turns = resolveTurns(records);
  let head = headTurnId;
  if (head === undefined) {
    const latest = turns.at(-1);
    if (latest?.status === "queued" || latest?.status === "in_progress") {
      throw new TurnHistoryError(
        `Cannot build next-turn history while ${latest.input.turnId} is still active`,
      );
    }
    head =
      latest?.status === "completed"
        ? latest.input.turnId
        : (latest?.parentTurnId ?? null);
  }
  if (head === null) return [];
  return turnPath(turns, head).flatMap((turn) => {
    if (turn.status === "queued" || turn.status === "in_progress")
      throw new TurnHistoryError(
        `Turn ${turn.input.turnId} is still active and cannot be replayed`,
      );
    if (turn.status === "completed" && !turn.output)
      throw new TurnHistoryError(
        `Turn ${turn.input.turnId} has no committed completed output`,
      );
    return [
      ...turn.input.items,
      ...(turn.status === "completed" ? turn.output!.items : []),
    ];
  });
}
