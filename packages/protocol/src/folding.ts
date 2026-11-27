import type {
  BackendProvider,
  JsonObject,
  JsonValue,
  NativeItem,
  ResolvedTurn,
} from "./index.js";
import { extractPlainTurnText, TurnHistoryError, turnPathFromTurns } from "./turns.js";
import { isJsonObject } from "./utils.js";

/** Default candidate cold-zone scaffolding watermark (~120k–150k tokens after dehydration). */
export const DEFAULT_FOLD_TRIGGER_CHARS = 320_000;

/** Unconditionally keep the latest N completed turns in full native form. */
export const HOT_TURNS = 2;

/** Minimum plaintext tool payload chars to qualify a turn as a heavy working-set anchor. */
export const HEAVY_WORKING_SET_CHARS = 20_000;

/** Maximum completed-turn age for a heavy working-set anchor to stay pinned in the hot zone. */
export const MAX_ANCHOR_AGE_TURNS = 6;

/** Post-turn async Layer-2 digest prewarm thresholds. */
export const DIGEST_PREWARM_MIN_CHARS = 12_000;
export const DIGEST_PREWARM_MIN_CALLS = 3;
export const MAX_TURN_DIGEST_CHARS = 600;

const MAX_STUB_CALL_LINES = 24;
const MAX_DIGEST_INPUT_EXCERPT_CHARS = 16_000;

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
  userText: string;
}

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

function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractTextContent).join("");
  if (isJsonObject(value) && typeof value.text === "string") return value.text;
  return "";
}

function extractSummaryText(summary: unknown): string {
  if (!Array.isArray(summary)) return "";
  return summary
    .map((part) =>
      isJsonObject(part) && typeof part.text === "string" ? part.text : "",
    )
    .filter((part) => part.length > 0)
    .join("\n");
}

/**
 * Counts plaintext characters in structured payloads while strictly excluding
 * opaque cryptographic blobs (`signature` and `encrypted_content`).
 */
function plainCharsExcludingSignatures(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).length;
  }
  if (Array.isArray(value)) {
    let total = 0;
    for (const entry of value) {
      total += plainCharsExcludingSignatures(entry);
    }
    return total;
  }
  if (isJsonObject(value)) {
    let total = 0;
    for (const [key, child] of Object.entries(value)) {
      if (key === "signature" || key === "encrypted_content") continue;
      total += key.length + plainCharsExcludingSignatures(child);
    }
    return total;
  }
  return 0;
}

function isGeminiToolStep(step: NativeItem): boolean {
  return (
    typeof step.type === "string" &&
    (GEMINI_TOOL_CALL_TYPES.has(step.type) ||
      GEMINI_TOOL_RESULT_TYPES.has(step.type))
  );
}

function isOpenAIHostedToolItem(item: NativeItem): boolean {
  return (
    typeof item.type === "string" &&
    item.type !== "function_call" &&
    item.type !== "function_call_output" &&
    item.type.endsWith("_call")
  );
}

export function measureTurnScaffolding(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
): TurnScaffoldingMetrics {
  let toolCallCount = 0;
  let toolPayloadChars = 0;
  let thoughtAndCommentaryChars = 0;

  if (provider === "openai") {
    for (const item of turn.outputItems) {
      if (item.type === "function_call") {
        toolCallCount += 1;
        toolPayloadChars +=
          plainCharsExcludingSignatures(item.name) +
          plainCharsExcludingSignatures(item.arguments);
      } else if (item.type === "function_call_output") {
        toolPayloadChars += plainCharsExcludingSignatures(item.output);
      } else if (isOpenAIHostedToolItem(item)) {
        toolCallCount += 1;
        toolPayloadChars += plainCharsExcludingSignatures(item);
      } else if (item.type === "reasoning") {
        thoughtAndCommentaryChars += extractSummaryText(item.summary).length;
      } else if (item.type === "message" && item.phase === "commentary") {
        thoughtAndCommentaryChars += extractTextContent(item.content).length;
      }
    }
  } else {
    const lastToolIdx = turn.outputItems.findLastIndex(isGeminiToolStep);
    for (let index = 0; index < turn.outputItems.length; index += 1) {
      const step = turn.outputItems[index]!;
      if (typeof step.type === "string" && GEMINI_TOOL_CALL_TYPES.has(step.type)) {
        toolCallCount += 1;
        toolPayloadChars +=
          plainCharsExcludingSignatures(step.name) +
          plainCharsExcludingSignatures(step.arguments);
      } else if (
        typeof step.type === "string" &&
        GEMINI_TOOL_RESULT_TYPES.has(step.type)
      ) {
        toolPayloadChars += plainCharsExcludingSignatures(step.result);
      } else if (step.type === "thought") {
        thoughtAndCommentaryChars += extractSummaryText(step.summary).length;
      } else if (step.type === "model_output" && index < lastToolIdx) {
        thoughtAndCommentaryChars += extractTextContent(step.content).length;
      }
    }
  }

  return {
    hasTools: toolCallCount > 0 || toolPayloadChars > 0,
    toolCallCount,
    toolPayloadChars,
    scaffoldingChars: toolPayloadChars + thoughtAndCommentaryChars,
  };
}

function parseJsonObject(raw: unknown): JsonObject | undefined {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function stringList(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function clampInline(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function describeErrorOutcome(result: JsonObject | undefined): string {
  const errObj = result && isJsonObject(result.error) ? result.error : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : "error";
  const message =
    typeof errObj?.message === "string" ? clampInline(errObj.message, 64) : "";
  return message ? `FAILED (${code}: ${message})` : `FAILED (${code})`;
}

function summarizeSearchResultStub(
  scopeLabel: string,
  queries: readonly string[],
  result: JsonObject | undefined,
): string {
  const qText = queries
    .slice(0, 4)
    .map((q) => JSON.stringify(clampInline(q, 24)))
    .join(", ");
  const queryClause =
    queries.length > 4 ? `[${qText}, +${queries.length - 4}]` : `[${qText}]`;

  if (!result || result.ok === false) {
    return `${scopeLabel}, queries=${queryClause}) -> ${describeErrorOutcome(result)}`;
  }

  const docs = Array.isArray(result.results) ? result.results : [];
  if (docs.length === 0) {
    const skipped = Array.isArray(result.errors) ? result.errors.length : 0;
    return `${scopeLabel}, queries=${queryClause}) -> 0 hits${skipped > 0 ? ` (${skipped} unavailable)` : ""}`;
  }

  const docSummaries: string[] = [];
  for (const doc of docs.slice(0, 6)) {
    if (!isJsonObject(doc)) continue;
    const docMeta = isJsonObject(doc.document) ? doc.document : doc;
    const label =
      (typeof docMeta.title === "string" && docMeta.title.trim()) ||
      (typeof docMeta.url === "string" && docMeta.url.trim()) ||
      "doc";
    const lineNums: number[] = [];
    if (Array.isArray(doc.matches)) {
      for (const match of doc.matches) {
        if (isJsonObject(match) && Array.isArray(match.match_lines)) {
          for (const ln of match.match_lines) {
            if (typeof ln === "number") lineNums.push(ln);
          }
        }
      }
    }
    const lineText =
      lineNums.length > 0
        ? ` lines ${lineNums.slice(0, 6).join(",")}${lineNums.length > 6 ? "…" : ""}`
        : "";
    docSummaries.push(`${clampInline(label, 48)}${lineText}`);
  }
  const extra = docs.length > 6 ? `, +${docs.length - 6} more docs` : "";
  return `${scopeLabel}, queries=${queryClause}) -> hits in ${docSummaries.join("; ")}${extra}`;
}

function summarizeReadSpanOutcome(
  args: JsonObject | undefined,
  result: JsonObject | undefined,
): string {
  if (!result || result.ok === false) {
    return describeErrorOutcome(result);
  }
  const view = typeof args?.view === "string" ? args.view : "content";
  if (view !== "content") {
    const count = Array.isArray(result[view]) ? (result[view] as unknown[]).length : undefined;
    return count !== undefined ? `view=${view} (${count} items)` : `view=${view}`;
  }
  const start =
    typeof result.start_line === "number"
      ? result.start_line
      : typeof args?.start_line === "number"
        ? args.start_line
        : undefined;
  const end =
    typeof result.end_line === "number"
      ? result.end_line
      : typeof args?.end_line === "number"
        ? args.end_line
        : undefined;
  const total =
    isJsonObject(result.document) && typeof result.document.line_count === "number"
      ? result.document.line_count
      : typeof result.line_count === "number"
        ? result.line_count
        : undefined;
  const hasMore = result.has_more === true;
  const rangePart =
    start !== undefined && end !== undefined
      ? `lines ${start}-${end}${total !== undefined ? ` of ${total}` : ""}`
      : total !== undefined
        ? `${total} lines`
        : "ok";
  return `${rangePart}, ${hasMore ? "has_more=true" : "complete"}`;
}

function formatFunctionStub(
  name: string,
  args: JsonObject | undefined,
  result: JsonObject | undefined,
  isError = false,
): string {
  const failed = isError || result?.ok === false;

  if (name === "baka_tsuki") {
    const action = typeof args?.action === "string" ? args.action : "read";
    if (action === "search") {
      const q = typeof args?.query === "string" ? clampInline(args.query, 40) : "";
      if (failed) {
        return `baka_tsuki.search(query=${JSON.stringify(q)}) -> ${describeErrorOutcome(result)}`;
      }
      const count = Array.isArray(result?.results) ? result.results.length : 0;
      return `baka_tsuki.search(query=${JSON.stringify(q)}) -> ${count} title matches`;
    }
    if (action === "index") {
      const page = typeof args?.page === "string" ? clampInline(args.page, 56) : "";
      if (failed) {
        return `baka_tsuki.index(page=${JSON.stringify(page)}) -> ${describeErrorOutcome(result)}`;
      }
      const subpages = Array.isArray(result?.subpages) ? result.subpages.length : 0;
      const sections = Array.isArray(result?.sections) ? result.sections.length : 0;
      return `baka_tsuki.index(page=${JSON.stringify(page)}) -> ${subpages} subpages, ${sections} sections`;
    }
    const pages = stringList(args?.pages);
    const queries = stringList(args?.queries);
    if (queries.length > 0) {
      const scope =
        pages.length === 1
          ? `baka_tsuki.read(page=${JSON.stringify(clampInline(pages[0]!, 56))}`
          : `baka_tsuki.read(pages=${pages.length}`;
      return summarizeSearchResultStub(
        scope,
        queries,
        failed ? { ok: false, ...result } : result,
      );
    }
    const canonicalTitle =
      result &&
      isJsonObject(result.document) &&
      typeof result.document.title === "string"
        ? result.document.title
        : (pages[0] ?? "");
    return `baka_tsuki.read(page=${JSON.stringify(clampInline(canonicalTitle, 64))}) -> ${summarizeReadSpanOutcome(args, failed ? { ok: false, ...result } : result)}`;
  }

  if (name === "read_web") {
    const urls = stringList(args?.urls);
    const queries = stringList(args?.queries);
    if (queries.length > 0) {
      const scope =
        urls.length === 1
          ? `read_web(url=${JSON.stringify(clampInline(urls[0]!, 64))}`
          : `read_web(urls=${urls.length}`;
      return summarizeSearchResultStub(
        scope,
        queries,
        failed ? { ok: false, ...result } : result,
      );
    }
    const targetUrl = urls[0] ?? "";
    return `read_web(url=${JSON.stringify(clampInline(targetUrl, 72))}) -> ${summarizeReadSpanOutcome(args, failed ? { ok: false, ...result } : result)}`;
  }

  const argPreview = args ? clampInline(JSON.stringify(args), 72) : "{}";
  if (failed) {
    return `${name}(${argPreview}) -> ${describeErrorOutcome(result)}`;
  }
  return `${name}(${argPreview}) -> ok`;
}

/**
 * Layer 1 deterministic mechanical provenance extractor.
 * Preserves exact tool names, page/URL targets, line ranges, and search hit coordinates.
 */
export function buildMechanicalToolStubs(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
): string[] {
  const stubs: string[] = [];

  if (provider === "openai") {
    const outputsByCallId = new Map<string, JsonObject | undefined>();
    for (const item of turn.outputItems) {
      if (
        item.type === "function_call_output" &&
        typeof item.call_id === "string"
      ) {
        outputsByCallId.set(item.call_id, parseJsonObject(item.output));
      }
    }
    for (const item of turn.outputItems) {
      if (item.type === "function_call" && typeof item.name === "string") {
        const callId = typeof item.call_id === "string" ? item.call_id : "";
        const args = parseJsonObject(item.arguments);
        const result = outputsByCallId.get(callId);
        stubs.push(formatFunctionStub(item.name, args, result));
      } else if (item.type === "web_search_call") {
        const action = isJsonObject(item.action) ? item.action : undefined;
        const queries = [
          ...stringList(action?.queries),
          ...(typeof action?.query === "string" && action.query.trim()
            ? [action.query.trim()]
            : []),
        ];
        const qPreview =
          queries.length > 0
            ? `queries=${JSON.stringify(queries.slice(0, 3))}`
            : "completed";
        stubs.push(`web_search(${qPreview})`);
      } else if (item.type === "code_interpreter_call") {
        stubs.push("code_interpreter() -> executed");
      }
    }
    return stubs;
  }

  const resultsByCallId = new Map<
    string,
    { isError: boolean; result: JsonObject | undefined }
  >();
  for (const step of turn.outputItems) {
    if (
      typeof step.type === "string" &&
      GEMINI_TOOL_RESULT_TYPES.has(step.type) &&
      typeof step.call_id === "string"
    ) {
      resultsByCallId.set(step.call_id, {
        isError: step.is_error === true,
        result: parseJsonObject(step.result),
      });
    }
  }

  for (const step of turn.outputItems) {
    if (step.type === "function_call" && typeof step.name === "string") {
      const callId = typeof step.id === "string" ? step.id : "";
      const args = parseJsonObject(step.arguments);
      const outcome = resultsByCallId.get(callId);
      stubs.push(
        formatFunctionStub(
          step.name,
          args,
          outcome?.result,
          outcome?.isError ?? false,
        ),
      );
    } else if (step.type === "google_search_call") {
      const args = parseJsonObject(step.arguments);
      const queries = stringList(args?.queries);
      stubs.push(
        queries.length > 0
          ? `google_search(queries=${JSON.stringify(queries.slice(0, 3))})`
          : "google_search()",
      );
    } else if (step.type === "url_context_call") {
      const args = parseJsonObject(step.arguments);
      const urls = stringList(args?.urls);
      stubs.push(
        urls.length > 0
          ? `url_context(urls=${JSON.stringify(urls.slice(0, 2))})`
          : "url_context()",
      );
    } else if (step.type === "code_execution_call") {
      stubs.push("code_execution() -> executed");
    }
  }

  return stubs;
}

export function formatFoldedToolTrace(
  stubs: readonly string[],
  digest?: string,
  options: { geminiUserArchival?: boolean } = {},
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
  lines.push(
    "(Raw tool payloads folded; local snapshots remain cached—call baka_tsuki or read_web with page/url and start_line/end_line if exact unquoted lines are needed.)",
  );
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
): NativeItem[] {
  if (turn.status !== "completed") {
    return [...turn.inputItems];
  }

  const stubs = buildMechanicalToolStubs(turn, provider);

  if (provider === "openai") {
    const trace = formatFoldedToolTrace(stubs, turn.digest);
    const messages = turn.outputItems.filter((item) => item.type === "message");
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

    return [...turn.inputItems, ...commentaryItems, ...finalMessages];
  }

  // Gemini Interactions:
  // 1. Strip all ThoughtStep, FunctionCallStep, FunctionResultStep, and hosted tool steps.
  // 2. Keep final ModelOutputStep 100% pure (no <folded_tool_trace> inside model_output).
  // 3. Attach <folded_tool_trace> as an archival block on this turn's user_input when tools ran.
  const trace = formatFoldedToolTrace(stubs, turn.digest, {
    geminiUserArchival: true,
  });

  let coldInputs = turn.inputItems;
  if (trace !== undefined && coldInputs.length > 0) {
    const lastUserIdx = coldInputs.findLastIndex(
      (step) => step.type === "user_input",
    );
    if (lastUserIdx >= 0) {
      const target = coldInputs[lastUserIdx]!;
      const updatedUserStep: NativeItem = Array.isArray(target.content)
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
            };
      coldInputs = coldInputs.map((step, index) =>
        index === lastUserIdx ? updatedUserStep : step,
      );
    }
  }

  const lastToolIdx = turn.outputItems.findLastIndex(isGeminiToolStep);
  const afterTools = turn.outputItems
    .slice(lastToolIdx + 1)
    .filter((step) => step.type === "model_output");
  const allModelOutputs = turn.outputItems.filter(
    (step) => step.type === "model_output",
  );
  const finalModelOutputs =
    afterTools.length > 0 ? afterTools : allModelOutputs.slice(-1);

  return [...coldInputs, ...finalModelOutputs];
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
      );
    }
  }
  return path;
}

/**
 * Evaluates the monotonic Epoch folding watermark (`foldedThroughTurnId`) at turn start.
 */
export function computeNextFoldWatermark(
  pathTurns: readonly ResolvedTurn[],
  provider: BackendProvider,
  foldTriggerChars: number | null = DEFAULT_FOLD_TRIGGER_CHARS,
): string | null {
  if (foldTriggerChars === null || pathTurns.length === 0) {
    return null;
  }

  const indexById = new Map(
    pathTurns.map((turn, index) => [turn.turnId, index] as const),
  );
  let prevWatermarkIdx = -1;
  for (const turn of pathTurns) {
    const recorded = turn.configuration.foldedThroughTurnId;
    if (typeof recorded === "string") {
      const idx = indexById.get(recorded);
      if (idx !== undefined && idx > prevWatermarkIdx) {
        prevWatermarkIdx = idx;
      }
    }
  }

  const completedPositions: number[] = [];
  for (let index = 0; index < pathTurns.length; index += 1) {
    if (pathTurns[index]!.status === "completed") {
      completedPositions.push(index);
    }
  }

  if (completedPositions.length <= HOT_TURNS) {
    return prevWatermarkIdx >= 0 ? pathTurns[prevWatermarkIdx]!.turnId : null;
  }

  const metricsByIndex = new Map<number, TurnScaffoldingMetrics>();
  for (const pos of completedPositions) {
    metricsByIndex.set(pos, measureTurnScaffolding(pathTurns[pos]!, provider));
  }

  const hotTailStartIdx =
    completedPositions[completedPositions.length - HOT_TURNS]!;

  // Working-set anchor protection: keep the latest heavy-payload turn within the
  // last MAX_ANCHOR_AGE_TURNS completed turns (and everything after it) hot.
  let heavyAnchorIdx = Number.POSITIVE_INFINITY;
  const recentWindow = completedPositions.slice(-MAX_ANCHOR_AGE_TURNS);
  for (let i = recentWindow.length - 1; i >= 0; i -= 1) {
    const pos = recentWindow[i]!;
    const metrics = metricsByIndex.get(pos)!;
    if (metrics.toolPayloadChars >= HEAVY_WORKING_SET_CHARS) {
      heavyAnchorIdx = pos;
      break;
    }
  }

  const protectedStartIdx = Math.max(
    prevWatermarkIdx + 1,
    Math.min(hotTailStartIdx, heavyAnchorIdx),
  );

  if (protectedStartIdx - 1 <= prevWatermarkIdx) {
    return prevWatermarkIdx >= 0 ? pathTurns[prevWatermarkIdx]!.turnId : null;
  }

  let candidateColdChars = 0;
  for (
    let index = prevWatermarkIdx + 1;
    index < protectedStartIdx;
    index += 1
  ) {
    const metrics = metricsByIndex.get(index);
    if (metrics) {
      candidateColdChars += metrics.scaffoldingChars;
    }
  }

  const nextWatermarkIdx =
    candidateColdChars >= foldTriggerChars
      ? protectedStartIdx - 1
      : prevWatermarkIdx;

  return nextWatermarkIdx >= 0 ? pathTurns[nextWatermarkIdx]!.turnId : null;
}

/**
 * Deterministically renders replay history at a locked `foldedThroughTurnId` watermark
 * (used both at `start()` and during `attach` / `cancel` recovery).
 */
export function renderHistoryAtWatermark(
  turns: readonly ResolvedTurn[],
  provider: BackendProvider,
  headTurnId?: string | null,
  foldedThroughTurnId?: string | null,
): NativeItem[] {
  const pathTurns = resolveReplayTurnPath(turns, headTurnId);
  if (pathTurns.length === 0) return [];

  const watermarkIdx =
    typeof foldedThroughTurnId === "string"
      ? pathTurns.findIndex((turn) => turn.turnId === foldedThroughTurnId)
      : -1;

  return pathTurns.flatMap((turn, index) => {
    if (index <= watermarkIdx && turn.status === "completed") {
      return foldColdTurn(turn, provider);
    }
    return [
      ...turn.inputItems,
      ...(turn.status === "completed" ? turn.outputItems : []),
    ];
  });
}

/**
 * Evaluates the Epoch watermark and renders the corresponding outbound history in one pass.
 */
export function buildFoldedHistoryFromTurns(
  turns: readonly ResolvedTurn[],
  provider: BackendProvider,
  headTurnId?: string | null,
  foldTriggerChars: number | null = DEFAULT_FOLD_TRIGGER_CHARS,
): FoldedHistoryPlan {
  const pathTurns = resolveReplayTurnPath(turns, headTurnId);
  if (pathTurns.length === 0) {
    return { foldedThroughTurnId: null, history: [] };
  }

  const foldedThroughTurnId = computeNextFoldWatermark(
    pathTurns,
    provider,
    foldTriggerChars,
  );
  const watermarkIdx =
    foldedThroughTurnId === null
      ? -1
      : pathTurns.findIndex((turn) => turn.turnId === foldedThroughTurnId);

  const history = pathTurns.flatMap((turn, index) => {
    if (index <= watermarkIdx && turn.status === "completed") {
      return foldColdTurn(turn, provider);
    }
    return [
      ...turn.inputItems,
      ...(turn.status === "completed" ? turn.outputItems : []),
    ];
  });

  return { foldedThroughTurnId, history };
}

export function shouldPrewarmTurnDigest(
  turn: ResolvedTurn,
  provider: BackendProvider,
): boolean {
  if (turn.status !== "completed" || turn.digest !== undefined) {
    return false;
  }
  const metrics = measureTurnScaffolding(turn, provider);
  return (
    metrics.toolPayloadChars >= DIGEST_PREWARM_MIN_CHARS ||
    metrics.toolCallCount >= DIGEST_PREWARM_MIN_CALLS
  );
}

function collectScaffoldingExcerpts(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
): string {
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

  if (provider === "openai") {
    for (const item of turn.outputItems) {
      if (remaining <= 0) break;
      if (item.type === "reasoning") {
        pushChunk("reasoning_summary", extractSummaryText(item.summary));
      } else if (item.type === "message" && item.phase === "commentary") {
        pushChunk("commentary", extractTextContent(item.content));
      } else if (
        item.type === "function_call_output" &&
        typeof item.output === "string"
      ) {
        pushChunk("tool_output", item.output);
      }
    }
  } else {
    const lastToolIdx = turn.outputItems.findLastIndex(isGeminiToolStep);
    for (let index = 0; index < turn.outputItems.length; index += 1) {
      if (remaining <= 0) break;
      const step = turn.outputItems[index]!;
      if (step.type === "thought") {
        pushChunk("thought_summary", extractSummaryText(step.summary));
      } else if (step.type === "model_output" && index < lastToolIdx) {
        pushChunk("transitional_note", extractTextContent(step.content));
      } else if (
        typeof step.type === "string" &&
        GEMINI_TOOL_RESULT_TYPES.has(step.type) &&
        step.result !== undefined
      ) {
        pushChunk("tool_result", JSON.stringify(step.result));
      }
    }
  }

  return chunks.join("\n\n");
}

export function buildTurnDigestPromptSlice(
  turn: ResolvedTurn,
  provider: BackendProvider,
): TurnDigestPromptSlice {
  const { userText, assistantText } = extractPlainTurnText(turn, provider);
  const mechanicalCalls = buildMechanicalToolStubs(turn, provider);
  const scaffoldingExcerpts = collectScaffoldingExcerpts(turn, provider);

  return {
    userText: userText.slice(0, 1_000),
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

  return [
    `## 用户提问\n${slice.userText || "(空)"}`,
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
  if (joined.length <= MAX_TURN_DIGEST_CHARS) {
    return joined;
  }

  const kept: string[] = [];
  let total = 0;
  for (const line of lines) {
    const nextLen = total + (kept.length > 0 ? 1 : 0) + line.length;
    if (nextLen <= MAX_TURN_DIGEST_CHARS) {
      kept.push(line);
      total = nextLen;
    } else {
      const remaining = MAX_TURN_DIGEST_CHARS - total - (kept.length > 0 ? 1 : 0);
      if (remaining >= 24) {
        kept.push(`${line.slice(0, remaining - 1).trimEnd()}…`);
      }
      break;
    }
  }
  return kept.join("\n") || undefined;
}
