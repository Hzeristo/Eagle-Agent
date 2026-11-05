import type { JournalRecord, ResolvedTurn, NativeItem } from "./index.js";

export class TurnHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayHistoryError";
  }
}

/** Projects a validated journal; this function does not validate records. */
export function resolveTurns(records: JournalRecord[]): ResolvedTurn[] {
  const turns: ResolvedTurn[] = [];
  const byId = new Map<string, ResolvedTurn>();
  let latestCompletedTurnId: string | null = null;

  for (const record of records) {
    switch (record.kind) {
      case "session.created":
        break;
      case "turn.input": {
        const parentTurnId =
          record.lineage === undefined
            ? latestCompletedTurnId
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
      case "response.event": {
        const turn = byId.get(record.turnId)!;
        turn.status = record.status;
        break;
      }
      case "interaction.input":
        byId.get(record.turnId)!.status = "queued";
        break;
      case "tool.result":
        break;
      case "turn.output": {
        const turn = byId.get(record.turnId)!;
        turn.output = record;
        turn.status = record.status;
        if (record.status === "completed") {
          latestCompletedTurnId = record.turnId;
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
  let turnId: string | null = headTurnId;

  // Storage has already checked references and parent ordering.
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
    head =
      latest?.status === "completed" || latest?.status === "queued" || latest?.status === "in_progress"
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
