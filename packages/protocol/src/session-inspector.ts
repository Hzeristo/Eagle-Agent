import {
  analyzeTurn,
  plainCharsWithoutOpaqueState,
  type TurnAnatomy,
} from "./anatomy.js";
import {
  buildMechanicalToolStubsFromParts,
  DEFAULT_FOLD_TRIGGER_CHARS,
  evaluateFoldWatermarkWindow,
  foldColdTurn,
} from "./folding.js";
import type { ProtocolToolSpec } from "./tool-specs.js";
import {
  hiddenTransportAttempts,
  resolveTurns,
  turnPathFromTurns,
} from "./turns.js";
import type {
  BackendRunPolicy,
  InflightTurnSnapshot,
  JournalRecord,
  SessionBinding,
} from "./types.js";
import { sumTokenUsages, type TokenUsage } from "./usage.js";
import { buildSessionInstructions } from "./utils.js";

export type TurnRetentionReason =
  | "folded"
  | "hot_tail"
  | "heavy_working_set_anchor"
  | "below_trigger"
  | "disabled"
  | "non_completed";

export interface InspectedTurnContext extends TurnAnatomy {
  index: number;
  mechanicalToolStubs: string[];
  outboundChars: number;
  retentionReason: TurnRetentionReason;
  zone: "cold" | "hot";
}

export interface InspectSessionContextOptions extends BackendRunPolicy {
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>;
  headTurnId?: string | null;
  inflight?: InflightTurnSnapshot;
}

export interface SessionLedgerBucket extends TokenUsage {
  callCount: number;
}

export interface SessionBillingSummary {
  abandoned: SessionLedgerBucket;
  branch: SessionLedgerBucket;
  sessionTotal: TokenUsage;
  sidecars: SessionLedgerBucket;
}

export interface SessionContextInspection {
  billing: SessionBillingSummary;
  binding: SessionBinding;
  headTurnId: string | null;
  sessionId: string;
  systemInstructionChars: number;
  totals: {
    coldTurnCount: number;
    hotTurnCount: number;
    opaqueSignatureChars: number;
    outboundChars: number;
    rawPlainChars: number;
    savedChars: number;
    turnCount: number;
  };
  turns: InspectedTurnContext[];
  watermark: {
    candidateColdScaffoldingChars: number;
    foldTriggerChars: number | null;
    nextFoldedThroughTurnId: string | null;
    persistedFoldedThroughTurnId: string | null;
  };
}

/**
 * Full session context anatomy & folding watermark inspector (zero I/O, zero SQL),
 * sharing the exact `evaluateFoldWatermarkWindow` math used at turn start.
 */
export function inspectSessionContext(
  records: readonly JournalRecord[],
  binding: SessionBinding,
  options: InspectSessionContextOptions = {},
): SessionContextInspection {
  const sessionId = records[0]?.sessionId ?? "unknown";
  const allTurns = resolveTurns(records, options.inflight);
  const hidden = hiddenTransportAttempts(allTurns);
  const visibleTurns = allTurns.filter((turn) => !hidden.has(turn.turnId));

  let head = options.headTurnId;
  if (head === undefined) {
    head = visibleTurns.at(-1)?.turnId ?? null;
  }
  const pathTurns =
    head === null
      ? []
      : turnPathFromTurns(allTurns, head).filter(
          (turn) => !hidden.has(turn.turnId),
        );

  const instructions = buildSessionInstructions(options);
  const systemInstructionChars = instructions?.length ?? 0;

  const foldTriggerChars =
    options.foldTriggerChars === undefined
      ? DEFAULT_FOLD_TRIGGER_CHARS
      : options.foldTriggerChars;

  const anatomies = pathTurns.map((turn) =>
    analyzeTurn(turn, binding.provider),
  );

  const watermarkEval = evaluateFoldWatermarkWindow(
    pathTurns,
    binding.provider,
    foldTriggerChars,
    anatomies.map((a) => a.metrics),
  );

  let coldTurnCount = 0;
  let hotTurnCount = 0;
  let rawPlainChars = 0;
  let outboundChars = 0;
  let opaqueSignatureChars = 0;

  const inspectedTurns: InspectedTurnContext[] = pathTurns.map((turn, index) => {
    const anatomy = anatomies[index]!;
    const stubs = buildMechanicalToolStubsFromParts(
      anatomy.parts,
      options.customSpecs,
    );
    const isCompleted = turn.status === "completed";
    const isCold =
      isCompleted && index <= watermarkEval.effectiveWatermarkIdx;

    let retentionReason: TurnRetentionReason;
    if (!isCompleted) {
      retentionReason = "non_completed";
    } else if (foldTriggerChars === null) {
      retentionReason = "disabled";
    } else if (isCold) {
      retentionReason = "folded";
    } else if (index >= watermarkEval.hotTailStartIdx) {
      retentionReason = "hot_tail";
    } else if (index >= watermarkEval.heavyAnchorIdx) {
      retentionReason = "heavy_working_set_anchor";
    } else {
      retentionReason = "below_trigger";
    }

    const turnOutboundItems = isCold
      ? foldColdTurn(turn, binding.provider, options.customSpecs)
      : [
          ...turn.inputItems,
          ...(turn.status === "completed" ? turn.outputItems : []),
        ];
    const turnOutboundChars = plainCharsWithoutOpaqueState(turnOutboundItems);

    if (isCold) coldTurnCount += 1;
    else hotTurnCount += 1;

    rawPlainChars += anatomy.metrics.plainTotalChars;
    outboundChars += turnOutboundChars;
    opaqueSignatureChars += anatomy.metrics.opaqueSignatureChars;

    return {
      ...anatomy,
      index,
      zone: isCold ? "cold" : "hot",
      retentionReason,
      mechanicalToolStubs: stubs,
      outboundChars: turnOutboundChars,
    };
  });

  const pathTurnIds = new Set(pathTurns.map((turn) => turn.turnId));
  const branchUsages: TokenUsage[] = [];
  let branchCalls = 0;
  const abandonedUsages: TokenUsage[] = [];
  let abandonedCalls = 0;
  for (const turn of allTurns) {
    if (!turn.usage) continue;
    if (pathTurnIds.has(turn.turnId)) {
      branchUsages.push(turn.usage.totals);
      branchCalls += turn.usage.interactions.length;
    } else {
      abandonedUsages.push(turn.usage.totals);
      abandonedCalls += turn.usage.interactions.length;
    }
  }
  const sidecarUsages: TokenUsage[] = [];
  for (const record of records) {
    if (
      (record.kind === "session.titled" || record.kind === "turn.digest") &&
      record.usage !== undefined
    ) {
      sidecarUsages.push(record.usage);
    }
  }
  const branchTotals = sumTokenUsages(branchUsages);
  const abandonedTotals = sumTokenUsages(abandonedUsages);
  const sidecarTotals = sumTokenUsages(sidecarUsages);
  const billing: SessionBillingSummary = {
    branch: { ...branchTotals, callCount: branchCalls },
    abandoned: { ...abandonedTotals, callCount: abandonedCalls },
    sidecars: { ...sidecarTotals, callCount: sidecarUsages.length },
    sessionTotal: sumTokenUsages([branchTotals, abandonedTotals, sidecarTotals]),
  };

  return {
    sessionId,
    binding,
    headTurnId: head,
    systemInstructionChars,
    billing,
    watermark: {
      persistedFoldedThroughTurnId: watermarkEval.persistedFoldedThroughTurnId,
      nextFoldedThroughTurnId: watermarkEval.nextFoldedThroughTurnId,
      foldTriggerChars,
      candidateColdScaffoldingChars:
        watermarkEval.candidateColdScaffoldingChars,
    },
    totals: {
      turnCount: inspectedTurns.length,
      coldTurnCount,
      hotTurnCount,
      rawPlainChars,
      outboundChars,
      savedChars: Math.max(0, rawPlainChars - outboundChars),
      opaqueSignatureChars,
    },
    turns: inspectedTurns,
  };
}
