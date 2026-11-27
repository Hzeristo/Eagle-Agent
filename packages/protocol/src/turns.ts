import { analyzeTurn } from "./anatomy.js";
import type {
  BackendProvider,
  InflightTurnSnapshot,
  JournalRecord,
  NativeItem,
  ResolvedTurn,
  SessionForkMetadata,
  SessionMetadata,
} from "./index.js";
import { summarizeTurnUsage, type TokenUsage } from "./usage.js";

export class TurnHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnHistoryError";
  }
}

export type ActiveTurnDisposition = "attachable" | "unrecoverable";

/** Provider-agnostic plain text extractor backed by canonical `analyzeTurn`. */
export function extractPlainTurnText(
  turn: Pick<ResolvedTurn, "inputItems" | "outputItems">,
  provider: BackendProvider,
): { assistantText: string; userText: string } {
  const synthetic: ResolvedTurn = {
    turnId: "plain",
    startedAt: "",
    at: "",
    parentTurnId: null,
    lineage: { parentTurnId: null },
    configuration: {
      model: "",
      background: true,
      stream: true,
      store: provider === "gemini",
      tools: [],
    },
    inputItems: turn.inputItems,
    outputItems: turn.outputItems,
    status: "completed",
  };
  const anatomy = analyzeTurn(synthetic, provider);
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

export function latestCompletedTurnId(
  records: readonly JournalRecord[],
  inflight?: InflightTurnSnapshot,
): string | null {
  return latestCompletedTurnIdFromTurns(resolveTurns(records, inflight));
}

export function turnPathFromTurns(
  turns: readonly ResolvedTurn[],
  headTurnId: string,
): ResolvedTurn[] {
  const byId = new Map(turns.map((turn) => [turn.turnId, turn]));
  const reversePath: ResolvedTurn[] = [];
  let turnId: string | null = headTurnId;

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
  inflight?: InflightTurnSnapshot,
): ResolvedTurn[] {
  return turnPathFromTurns(resolveTurns(records, inflight), headTurnId);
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
        ? latest.turnId
        : (latest?.parentTurnId ?? null);
  }
  if (head === null) return [];
  return turnPathFromTurns(turns, head).flatMap((turn) => {
    if (turn.status === "queued" || turn.status === "in_progress") {
      throw new TurnHistoryError(
        `Turn ${turn.turnId} is still active and cannot be replayed`,
      );
    }
    return [
      ...turn.inputItems,
      ...(turn.status === "completed" ? turn.outputItems : []),
    ];
  });
}

export function buildNativeHistory(
  records: readonly JournalRecord[],
  headTurnId?: string | null,
  inflight?: InflightTurnSnapshot,
): NativeItem[] {
  return buildNativeHistoryFromTurns(
    resolveTurns(records, inflight),
    headTurnId,
  );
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
