import {
  analyzeTurn,
  analyzeTurnScaffoldingOnly,
  type SteerTurnPart,
  type ToolExchangeTurnPart,
  type TurnPart,
} from "./anatomy.js";
import * as Optic from "effect/Optic";
import * as Result from "effect/Result";
import * as SchemaIssue from "effect/SchemaIssue";
import {
  formatToolMechanicalStub,
  PROTOCOL_TOOL_SPECS,
  type ProtocolToolSpec,
} from "./tool-specs.js";
import {
  extractPlainTurnText,
  TurnHistoryError,
  turnPathFromTurns,
} from "./turns.js";
import type { BackendProvider, NativeItem, ResolvedTurn } from "./types.js";

export const DEFAULT_FOLD_TRIGGER_CHARS = 180_000;
export const HOT_TURNS = 2;
export const HEAVY_WORKING_SET_CHARS = 20_000;
export const MAX_ANCHOR_AGE_TURNS = 6;
export const DIGEST_PREWARM_MIN_CHARS = 12_000;
export const DIGEST_PREWARM_MIN_CALLS = 3;
export const MAX_TURN_DIGEST_CHARS = 600;

const MAX_STUB_CALL_LINES = 24;
const MAX_DIGEST_INPUT_EXCERPT_CHARS = 16_000;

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

export const TURN_DIGEST_INSTRUCTIONS = [
  "你是严格的客观文献核查档案员。请根据给定的「用户提问」「工具调用轨迹与返回摘录」以及「已成文的最终回答」，整理一份简短的差量客观事实札记，供后续轮次在原始工具返回被折叠后备查。",
  "硬性规则：",
  "1. 只记差量客观事实：仅记录（a）核查过的具体篇章/页面与行号坐标，（b）检索后确认未命中或已排除的支线/页面，（c）工具返回或中间核查中发现、但未写进「最终回答」的具体客观信息（如角色原词、注音、编号对位关系）。",
  "2. 严禁复述与点评：凡「最终回答」已经写明的论点与引文一律不再重复；严禁输出任何文学赏析、心理归因、人物评价或修辞发挥。",
  "3. 格式精炼：使用与用户提问相同的语言，输出 2～5 条平实紧凑的单行要点（总字数不超过 500 字），直接输出要点本身，不要加标题、寒暄或代码块围栏；若无额外差量事实，仅用一行概括已核查范围与排除项。",
].join("\n");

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

export interface TurnDigestPromptSlice {
  finalAnswerText: string;
  mechanicalCalls: string[];
  scaffoldingExcerpts: string;
  steerUpdates?: string[];
  userText: string;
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
 * Layer 1 deterministic mechanical provenance extractor backed by canonical `analyzeTurn`.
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
  digest?: string,
  options: {
    readonly foldHints?: readonly string[];
    readonly geminiUserArchival?: boolean;
  } = {},
): string | undefined {
  if (stubs.length === 0 && !digest?.trim()) {
    return undefined;
  }

  const lines: string[] = ["<folded_tool_trace>"];
  if (options.geminiUserArchival) {
    lines.push("[Archived tool trace from this historical turn]");
  }
  if (stubs.length > 0) {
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
  }
  if (digest?.trim()) {
    lines.push(`Notes:\n${digest.trim()}`);
  }
  const hints = (options.foldHints ?? [])
    .map((hint) => hint.trim())
    .filter((hint) => hint.length > 0);
  if (hints.length > 0) {
    lines.push(`(Raw tool payloads folded; ${hints.join("; ")}.)`);
  } else {
    lines.push(
      "(Raw tool payloads folded; re-read the referenced source range if exact unquoted lines are needed.)",
    );
  }
  lines.push("</folded_tool_trace>");
  return lines.join("\n");
}

/**
 * Projects a single completed turn into its cold, protocol-valid, voice-safe representation.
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
    const trace = formatFoldedToolTrace(stubs, turn.digest, { foldHints });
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

  const trace = formatFoldedToolTrace(stubs, turn.digest, {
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
  const path = turnPathFromTurns(turns, head);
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
): NativeItem[] {
  const pathTurns = resolveReplayTurnPath(turns, headTurnId);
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
): FoldedHistoryPlan {
  const pathTurns = resolveReplayTurnPath(turns, headTurnId);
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

export function shouldPrewarmTurnDigest(
  turn: ResolvedTurn,
  provider: BackendProvider,
): boolean {
  if (turn.status !== "completed" || turn.digest !== undefined) return false;
  const metrics = measureTurnScaffolding(turn, provider);
  return (
    metrics.toolPayloadChars >= DIGEST_PREWARM_MIN_CHARS ||
    metrics.toolCallCount >= DIGEST_PREWARM_MIN_CALLS
  );
}

function collectScaffoldingExcerpts(parts: readonly TurnPart[]): string {
  const chunks: string[] = [];
  let remaining = MAX_DIGEST_INPUT_EXCERPT_CHARS;

  const pushChunk = (label: string, body: string) => {
    const clean = body.trim();
    if (!clean || remaining <= 0) return;
    const budget = Math.min(remaining, 2_400);
    const slice =
      clean.length <= budget ? clean : `${clean.slice(0, budget)}…[truncated]`;
    const formatted = `[${label}]\n${slice}`;
    chunks.push(formatted);
    remaining -= formatted.length;
  };

  for (const part of parts) {
    if (remaining <= 0) break;
    if (part.kind === "reasoning")
      pushChunk("reasoning_summary", part.summaryText);
    else if (part.kind === "commentary") pushChunk("commentary", part.text);
    else if (part.kind === "tool_exchange" && part.result !== undefined) {
      pushChunk(
        `tool_result:${part.toolName}`,
        typeof part.result === "string"
          ? part.result
          : JSON.stringify(part.result),
      );
    }
  }
  return chunks.join("\n\n");
}

export function buildTurnDigestPromptSlice(
  turn: ResolvedTurn,
  provider: BackendProvider,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): TurnDigestPromptSlice {
  const anatomy = analyzeTurn(turn, provider);
  const { assistantText } = extractPlainTurnText(turn, provider);
  const mechanicalCalls = buildMechanicalToolStubsFromParts(
    anatomy.parts,
    customSpecs,
  );
  const scaffoldingExcerpts = collectScaffoldingExcerpts(anatomy.parts);
  const steerUpdates = anatomy.parts
    .filter((part): part is SteerTurnPart => part.kind === "steer")
    .map((part) => part.text.slice(0, 600))
    .filter((text) => text.length > 0);

  return {
    userText: anatomy.userInput.text.slice(0, 1_000),
    ...(steerUpdates.length > 0 ? { steerUpdates } : {}),
    mechanicalCalls,
    scaffoldingExcerpts,
    finalAnswerText: assistantText.slice(0, 4_000),
  };
}

export function formatTurnDigestPrompt(slice: TurnDigestPromptSlice): string {
  const callsBlock =
    slice.mechanicalCalls.length > 0
      ? slice.mechanicalCalls
          .map((call, index) => `${index + 1}. ${call}`)
          .join("\n")
      : "(none)";
  const steerBlock =
    slice.steerUpdates && slice.steerUpdates.length > 0
      ? `## 轮内转向指令\n${slice.steerUpdates.map((item, idx) => `${idx + 1}. ${item}`).join("\n")}`
      : undefined;

  return [
    `## 用户提问\n${slice.userText || "(空)"}`,
    ...(steerBlock ? [steerBlock] : []),
    `## 工具调用清单\n${callsBlock}`,
    `## 中间核查与返回摘录\n${slice.scaffoldingExcerpts || "(无)"}`,
    `## 已成文的最终回答（以下内容已在正文中保留，严禁重复）\n${slice.finalAnswerText || "(空)"}`,
  ].join("\n\n");
}

export function sanitizeGeneratedDigest(raw: string): string | undefined {
  const withoutFence = raw
    .trim()
    .replace(/^```[a-zA-Z0-9_-]*\r?\n/, "")
    .replace(/\r?\n```$/, "")
    .trim();
  if (!withoutFence) return undefined;

  const lines = withoutFence
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;

  const joined = lines.join("\n");
  if (joined.length <= MAX_TURN_DIGEST_CHARS) return joined;

  const kept: string[] = [];
  let total = 0;
  for (const line of lines) {
    const nextLen = total + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextLen <= MAX_TURN_DIGEST_CHARS) {
      kept.push(line);
      total = nextLen;
    } else {
      const remaining =
        MAX_TURN_DIGEST_CHARS - total - (kept.length > 0 ? 1 : 0);
      if (remaining >= 24)
        kept.push(`${line.slice(0, remaining - 1).trimEnd()}…`);
      break;
    }
  }
  return kept.join("\n") || undefined;
}
