import * as Optic from "effect/Optic";
import * as Result from "effect/Result";
import * as SchemaIssue from "effect/SchemaIssue";
import {
  analyzeTurn,
  analyzeTurnScaffoldingOnly,
  type ToolExchangeTurnPart,
  type TurnPart,
} from "./anatomy.js";
import {
  formatToolMechanicalStub,
  PROTOCOL_TOOL_SPECS,
  type ProtocolToolSpec,
} from "./tool-specs.js";
import {
  sliceTurnPathFromContextStart,
  TurnHistoryError,
  turnPathFromTurns,
} from "./turns.js";
import type { BackendProvider, NativeItem, ResolvedTurn } from "./types.js";

export const DEFAULT_FOLD_TRIGGER_CHARS = 180_000;
export const HOT_TURNS = 2;
export const HEAVY_WORKING_SET_CHARS = 20_000;
export const MAX_ANCHOR_AGE_TURNS = 6;

const MAX_STUB_CALL_LINES = 24;

const GEMINI_TOOL_CALL_TYPES = new Set([
  "function_call",
  "google_search_call",
  "url_context_call",
  "code_execution_call",
]);

const GEMINI_TOOL_RESULT_TYPES = new Set([
  "function_result",
  "google_search_result",
  "url_context_result",
  "code_execution_result",
]);

export interface TurnScaffoldingMetrics {
  hasTools: boolean;
  scaffoldingChars: number;
  toolCallCount: number;
  toolPayloadChars: number;
}

export interface FoldedHistoryPlan {
  foldedThroughTurnId: string | null;
  history: NativeItem[];
}

export interface FoldWatermarkEvaluation {
  readonly candidateColdScaffoldingChars: number;
  readonly effectiveWatermarkIdx: number;
  readonly heavyAnchorIdx: number;
  readonly hotTailStartIdx: number;
  readonly nextFoldedThroughTurnId: string | null;
  readonly persistedFoldedThroughTurnId: string | null;
  readonly persistedWatermarkIdx: number;
  readonly protectedStartIdx: number;
}

function isGeminiToolStep(step: NativeItem): boolean {
  return (
    typeof step.type === "string" &&
    (GEMINI_TOOL_CALL_TYPES.has(step.type) ||
      GEMINI_TOOL_RESULT_TYPES.has(step.type))
  );
}

export function buildMechanicalToolStubsFromParts(
  parts: readonly TurnPart[],
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): string[] {
  return parts
    .filter(
      (part): part is ToolExchangeTurnPart => part.kind === "tool_exchange",
    )
    .map((part) => formatToolMechanicalStub(part, customSpecs));
}

export function collectFoldHintsFromParts(
  parts: readonly TurnPart[],
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): string[] {
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const part of parts) {
    if (part.kind !== "tool_exchange") continue;
    const spec =
      customSpecs?.[part.toolName] ?? PROTOCOL_TOOL_SPECS[part.toolName];
    const hint = spec?.foldHint?.trim();
    if (hint && !seen.has(hint)) {
      seen.add(hint);
      hints.push(hint);
    }
  }
  return hints;
}

/**
 * Deterministic 0-token mechanical provenance extractor backed by canonical `analyzeTurn`.
 */
export function buildMechanicalToolStubs(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): string[] {
  return buildMechanicalToolStubsFromParts(
    analyzeTurn({ inputItems: [], outputItems: turn.outputItems }, provider)
      .parts,
    customSpecs,
  );
}

export function formatFoldedToolTrace(
  stubs: readonly string[],
  options: {
    readonly foldHints?: readonly string[];
    readonly geminiUserArchival?: boolean;
  } = {},
): string | undefined {
  if (stubs.length === 0) {
    return undefined;
  }

  const lines: string[] = ["<folded_tool_trace>"];
  if (options.geminiUserArchival) {
    lines.push("[Archived tool trace from this historical turn]");
  }
  lines.push("Calls:");
  const shown = stubs.slice(0, MAX_STUB_CALL_LINES);
  for (let index = 0; index < shown.length; index += 1) {
    lines.push(`- [${index + 1}] ${shown[index]}`);
  }
  if (stubs.length > MAX_STUB_CALL_LINES) {
    lines.push(
      `- ... (+${stubs.length - MAX_STUB_CALL_LINES} additional calls omitted)`,
    );
  }
  const hints = (options.foldHints ?? [])
    .map((hint) => hint.trim())
    .filter((hint) => hint.length > 0);
  if (hints.length > 0) {
    lines.push(`(Raw tool payloads folded; ${hints.join("; ")}.)`);
  } else {
    lines.push(
      "(Raw tool payloads folded; re-read the referenced source range via recall if exact unquoted lines are needed.)",
    );
  }
  lines.push("</folded_tool_trace>");
  return lines.join("\n");
}

/**
 * Projects a single completed turn into its cold, protocol-valid, voice-safe representation
 * using 100% deterministic mechanical tool stubs (zero sidecar LLM digests).
 * Never mutates the input `ResolvedTurn`.
 */
export function foldColdTurn(
  turn: ResolvedTurn,
  provider: BackendProvider,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): NativeItem[] {
  if (turn.status !== "completed") {
    return [...turn.inputItems];
  }

  const parts = analyzeTurn(
    { inputItems: [], outputItems: turn.outputItems },
    provider,
  ).parts;
  const stubs = buildMechanicalToolStubsFromParts(parts, customSpecs);
  const foldHints = collectFoldHintsFromParts(parts, customSpecs);

  if (provider === "openai") {
    const trace = formatFoldedToolTrace(stubs, { foldHints });
    const lastSteerIdx = turn.outputItems.findLastIndex(
      (item) => item.role === "user",
    );
    const steerItems = turn.outputItems.filter((item) => item.role === "user");
    const postSteerMessages = turn.outputItems.filter(
      (item, index) => item.type === "message" && index > lastSteerIdx,
    );
    const messages =
      postSteerMessages.length > 0
        ? postSteerMessages
        : turn.outputItems.filter((item) => item.type === "message");
    const explicitFinals = messages.filter(
      (item) => item.phase === "final_answer",
    );
    const nonCommentary = messages.filter(
      (item) => item.phase !== "commentary",
    );
    const finalMessages =
      explicitFinals.length > 0
        ? explicitFinals
        : nonCommentary.length > 0
          ? nonCommentary
          : messages.slice(-1);

    const commentaryItems: NativeItem[] = trace
      ? [
          {
            type: "message",
            role: "assistant",
            phase: "commentary",
            content: trace,
          },
        ]
      : [];

    return [
      ...turn.inputItems,
      ...steerItems,
      ...commentaryItems,
      ...finalMessages,
    ];
  }

  const trace = formatFoldedToolTrace(stubs, {
    geminiUserArchival: true,
    foldHints,
  });

  const steerSteps = turn.outputItems.filter(
    (step) => step.type === "user_input",
  );
  const baseColdInputs: readonly NativeItem[] = [
    ...turn.inputItems,
    ...steerSteps,
  ];
  const lastUserInputStepOpt = Optic.makeOptional<
    readonly NativeItem[],
    NativeItem
  >(
    (items) => {
      const idx = items.findLastIndex((step) => step.type === "user_input");
      return idx >= 0
        ? Result.succeed(items[idx]!)
        : Result.fail(new SchemaIssue.MissingKey(undefined));
    },
    (nextItem, items) => {
      const idx = items.findLastIndex((step) => step.type === "user_input");
      if (idx < 0) {
        return Result.fail(new SchemaIssue.MissingKey(undefined));
      }
      if (Object.is(items[idx], nextItem)) return Result.succeed(items);
      const clone = [...items];
      clone[idx] = nextItem;
      return Result.succeed(clone);
    },
  );
  const coldInputs =
    trace !== undefined && baseColdInputs.length > 0
      ? lastUserInputStepOpt.modify((target): NativeItem =>
          Array.isArray(target.content)
            ? {
                ...target,
                content: [
                  ...target.content,
                  { type: "text", text: `\n\n${trace}` },
                ],
              }
            : typeof target.content === "string"
              ? { ...target, content: `${target.content}\n\n${trace}` }
              : {
                  ...target,
                  content: [{ type: "text", text: trace }],
                },
        )(baseColdInputs)
      : baseColdInputs;

  const lastBoundaryIdx = turn.outputItems.findLastIndex(
    (step) => step.type === "user_input" || isGeminiToolStep(step),
  );
  const afterBoundary = turn.outputItems
    .slice(lastBoundaryIdx + 1)
    .filter((step) => step.type === "model_output");
  const allModelOutputs = turn.outputItems.filter(
    (step) => step.type === "model_output",
  );
  const finalModelOutputs =
    afterBoundary.length > 0 ? afterBoundary : allModelOutputs.slice(-1);

  return [...coldInputs, ...finalModelOutputs];
}

export function measureTurnScaffolding(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
): TurnScaffoldingMetrics {
  const metrics = analyzeTurnScaffoldingOnly(turn, provider);
  return {
    hasTools: metrics.hasTools,
    toolCallCount: metrics.toolCallCount,
    toolPayloadChars: metrics.toolPayloadChars,
    scaffoldingChars: metrics.scaffoldingChars,
  };
}

function resolveReplayTurnPath(
  turns: readonly ResolvedTurn[],
  headTurnId?: string | null,
  contextStartTurnId?: string | null,
): ResolvedTurn[] {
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
  const path = sliceTurnPathFromContextStart(
    turnPathFromTurns(turns, head),
    contextStartTurnId,
  );
  for (const turn of path) {
    if (turn.status === "queued" || turn.status === "in_progress") {
      throw new TurnHistoryError(
        `Turn ${turn.turnId} is still active and cannot be replayed`,
        "active_turn_conflict",
      );
    }
  }
  return path;
}

/**
 * Single authoritative cold-watermark & hot-working-set evaluator shared between
 * `computeNextFoldWatermark` and `inspectSessionContext` (zero duplicate math).
 */
export function evaluateFoldWatermarkWindow(
  pathTurns: readonly ResolvedTurn[],
  provider: BackendProvider,
  foldTriggerChars: number | null = DEFAULT_FOLD_TRIGGER_CHARS,
  precomputedMetrics?: readonly TurnScaffoldingMetrics[],
): FoldWatermarkEvaluation {
  const indexById = new Map(
    pathTurns.map((turn, index) => [turn.turnId, index] as const),
  );
  let persistedWatermarkIdx = -1;
  for (const turn of pathTurns) {
    const recorded = turn.configuration.foldedThroughTurnId;
    if (typeof recorded === "string") {
      const idx = indexById.get(recorded);
      if (idx !== undefined && idx > persistedWatermarkIdx)
        persistedWatermarkIdx = idx;
    }
  }
  const persistedFoldedThroughTurnId =
    persistedWatermarkIdx >= 0 ? pathTurns[persistedWatermarkIdx]!.turnId : null;

  const completedPositions: number[] = [];
  for (let index = 0; index < pathTurns.length; index += 1) {
    if (pathTurns[index]!.status === "completed") completedPositions.push(index);
  }

  const hotTailStartIdx =
    completedPositions.length <= HOT_TURNS
      ? 0
      : completedPositions[completedPositions.length - HOT_TURNS]!;

  const metricsAt = (pos: number): TurnScaffoldingMetrics =>
    precomputedMetrics?.[pos] ??
    measureTurnScaffolding(pathTurns[pos]!, provider);

  let heavyAnchorIdx = Number.POSITIVE_INFINITY;
  const recentWindow = completedPositions.slice(-MAX_ANCHOR_AGE_TURNS);
  for (let i = recentWindow.length - 1; i >= 0; i -= 1) {
    const pos = recentWindow[i]!;
    if (metricsAt(pos).toolPayloadChars >= HEAVY_WORKING_SET_CHARS) {
      heavyAnchorIdx = pos;
      break;
    }
  }

  const protectedStartIdx = Math.max(
    persistedWatermarkIdx + 1,
    Math.min(hotTailStartIdx, heavyAnchorIdx),
  );

  let candidateColdScaffoldingChars = 0;
  for (
    let index = persistedWatermarkIdx + 1;
    index < protectedStartIdx;
    index += 1
  ) {
    if (pathTurns[index]!.status === "completed") {
      candidateColdScaffoldingChars += metricsAt(index).scaffoldingChars;
    }
  }

  if (foldTriggerChars === null || pathTurns.length === 0) {
    return {
      persistedWatermarkIdx,
      persistedFoldedThroughTurnId,
      nextFoldedThroughTurnId: null,
      effectiveWatermarkIdx: -1,
      hotTailStartIdx,
      heavyAnchorIdx,
      protectedStartIdx,
      candidateColdScaffoldingChars,
    };
  }

  const lastCandidateCompletedIdx =
    completedPositions.findLast((pos) => pos < protectedStartIdx) ?? -1;

  const effectiveWatermarkIdx =
    completedPositions.length > HOT_TURNS &&
    lastCandidateCompletedIdx > persistedWatermarkIdx &&
    candidateColdScaffoldingChars >= foldTriggerChars
      ? lastCandidateCompletedIdx
      : persistedWatermarkIdx;

  return {
    persistedWatermarkIdx,
    persistedFoldedThroughTurnId,
    nextFoldedThroughTurnId:
      effectiveWatermarkIdx >= 0
        ? pathTurns[effectiveWatermarkIdx]!.turnId
        : null,
    effectiveWatermarkIdx,
    hotTailStartIdx,
    heavyAnchorIdx,
    protectedStartIdx,
    candidateColdScaffoldingChars,
  };
}

export function computeNextFoldWatermark(
  pathTurns: readonly ResolvedTurn[],
  provider: BackendProvider,
  foldTriggerChars: number | null = DEFAULT_FOLD_TRIGGER_CHARS,
): string | null {
  return evaluateFoldWatermarkWindow(pathTurns, provider, foldTriggerChars)
    .nextFoldedThroughTurnId;
}

export function renderHistoryAtWatermark(
  turns: readonly ResolvedTurn[],
  provider: BackendProvider,
  headTurnId?: string | null,
  foldedThroughTurnId?: string | null,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
  contextStartTurnId?: string | null,
): NativeItem[] {
  const pathTurns = resolveReplayTurnPath(
    turns,
    headTurnId,
    contextStartTurnId,
  );
  if (pathTurns.length === 0) return [];

  const watermarkIdx =
    typeof foldedThroughTurnId === "string"
      ? pathTurns.findIndex((turn) => turn.turnId === foldedThroughTurnId)
      : -1;

  return pathTurns.flatMap((turn, index) =>
    index <= watermarkIdx && turn.status === "completed"
      ? foldColdTurn(turn, provider, customSpecs)
      : [
          ...turn.inputItems,
          ...(turn.status === "completed" ? turn.outputItems : []),
        ],
  );
}

export function buildFoldedHistoryFromTurns(
  turns: readonly ResolvedTurn[],
  provider: BackendProvider,
  headTurnId?: string | null,
  foldTriggerChars: number | null = DEFAULT_FOLD_TRIGGER_CHARS,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
  contextStartTurnId?: string | null,
): FoldedHistoryPlan {
  const pathTurns = resolveReplayTurnPath(
    turns,
    headTurnId,
    contextStartTurnId,
  );
  if (pathTurns.length === 0) return { foldedThroughTurnId: null, history: [] };

  const evalResult = evaluateFoldWatermarkWindow(
    pathTurns,
    provider,
    foldTriggerChars,
  );
  const watermarkIdx = evalResult.effectiveWatermarkIdx;
  const history = pathTurns.flatMap((turn, index) =>
    index <= watermarkIdx && turn.status === "completed"
      ? foldColdTurn(turn, provider, customSpecs)
      : [
          ...turn.inputItems,
          ...(turn.status === "completed" ? turn.outputItems : []),
        ],
  );
  return { foldedThroughTurnId: evalResult.nextFoldedThroughTurnId, history };
}
