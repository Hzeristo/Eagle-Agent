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
  SessionForkMetadata,
  SessionMetadata,
} from "./types.js";
import { summarizeTurnUsage, type TokenUsage } from "./usage.js";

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

export type ActiveTurnDisposition = "attachable" | "unrecoverable";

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

export function deriveSessionPreview(
  turns: readonly ResolvedTurn[],
  provider: BackendProvider,
  fork?: SessionForkMetadata,
): string | undefined {
  const hidden = hiddenTransportAttempts(turns);
  const visibleTurns = turns.filter((turn) => !hidden.has(turn.turnId));
  const headTurn = visibleTurns.at(-1);
  const rootTurn =
    headTurn === undefined
      ? undefined
      : turnPathFromTurns(turns, headTurn.turnId).find(
          (turn) => !hidden.has(turn.turnId),
        );
  const previewTurn = fork
    ? (visibleTurns.find((turn) => turn.parentTurnId === fork.sourceTurnId) ??
      headTurn ??
      rootTurn)
    : rootTurn;
  if (!previewTurn) return undefined;
  const raw = extractPlainTurnText(previewTurn, provider)
    .userText.replace(/\s+/g, " ")
    .trim();
  return raw === "" ? undefined : raw.slice(0, 96);
}

/** Projects validated sealed turns plus optional active inflight turn. */
export function resolveTurns(
  records: readonly JournalRecord[],
  inflight?: InflightTurnSnapshot,
): ResolvedTurn[] {
  const digestsByTurnId = new Map<
    string,
    { digest: string; usage?: TokenUsage }
  >();
  for (const record of records) {
    if (record.kind === "turn.digest") {
      digestsByTurnId.set(record.turnId, {
        digest: record.digest,
        ...(record.usage === undefined ? {} : { usage: record.usage }),
      });
    }
  }

  const turns: ResolvedTurn[] = [];
  const seenIds = new Set<string>();

  for (const record of records) {
    if (record.kind !== "turn.committed") continue;
    seenIds.add(record.turnId);
    const digestEntry = digestsByTurnId.get(record.turnId);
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
      ...(digestEntry === undefined
        ? {}
        : {
            digest: digestEntry.digest,
            ...(digestEntry.usage === undefined
              ? {}
              : { digestUsage: digestEntry.usage }),
          }),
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

/**
 * Classifies a persisted active turn that is not currently owned in-process:
 * - `attachable`: background task has a persisted provider ID and can be attached/cancelled.
 * - `unrecoverable`: foreground turn or background turn/continuation without a provider ID.
 */
export function classifyActiveTurn(
  metadata: SessionMetadata,
  turns: readonly ResolvedTurn[],
): ActiveTurnDisposition | undefined {
  if (metadata.activeTurnId === undefined) return undefined;
  const active = turns.find((turn) => turn.turnId === metadata.activeTurnId);
  if (!active || !active.configuration.background) {
    return "unrecoverable";
  }
  return metadata.responseId !== undefined ? "attachable" : "unrecoverable";
}
