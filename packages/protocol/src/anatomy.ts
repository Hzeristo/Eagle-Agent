import { collectCitations, type SourceCitation } from "./citations.js";
import {
  buildMechanicalToolStubsFromParts,
  computeNextFoldWatermark,
  DEFAULT_FOLD_TRIGGER_CHARS,
  foldColdTurn,
  HEAVY_WORKING_SET_CHARS,
  HOT_TURNS,
  MAX_ANCHOR_AGE_TURNS,
} from "./folding.js";
import type {
  AssistantMessagePhase,
  BackendProvider,
  BackendRunPolicy,
  InflightTurnSnapshot,
  JournalRecord,
  JsonObject,
  JsonValue,
  NativeItem,
  ResolvedTurn,
  RunStatus,
  SessionBinding,
  ToolStatus,
} from "./index.js";
import {
  hiddenTransportAttempts,
  resolveTurns,
  turnPathFromTurns,
} from "./turns.js";
import { buildSessionInstructions, isJsonObject } from "./utils.js";

/**
 * Whitelisted, UI-free structured tool telemetry safe for both live SSE events
 * (never leaks raw code, credentials, signatures, or 40k-char chapter bodies)
 * and presentation-layer formatting.
 */
export interface ToolActivityDescriptor {
  action?: string;
  documentIdCount?: number;
  documentTitle?: string;
  endLine?: number;
  errorCode?: string;
  errorMessage?: string;
  failedCount?: number;
  failedTargets?: string[];
  hasMore?: boolean;
  hitDocCount?: number;
  lineCount?: number;
  matchCount?: number;
  ok?: boolean;
  page?: string;
  pages?: string[];
  queries?: string[];
  query?: string;
  resultCount?: number;
  sectionCount?: number;
  sourceCount?: number;
  startLine?: number;
  subpageCount?: number;
  url?: string;
  urls?: string[];
  view?: string;
}

export interface ReasoningTurnPart {
  expandable: boolean;
  hasOpaqueState: boolean;
  id: string;
  kind: "reasoning";
  opaqueStateChars: number;
  provider: BackendProvider;
  summaryChars: number;
  summaryText: string;
}

export interface CommentaryTurnPart {
  chars: number;
  id: string;
  kind: "commentary";
  text: string;
}

export interface ToolExchangeTurnPart {
  argChars: number;
  arguments?: JsonObject;
  callId: string;
  descriptor: ToolActivityDescriptor;
  id: string;
  isError: boolean;
  kind: "tool_exchange";
  opaqueStateChars: number;
  origin: "local" | "hosted";
  result?: JsonValue;
  resultChars: number;
  status: ToolStatus;
  toolName: string;
  toolType: string;
}

export interface FinalAnswerTurnPart {
  chars: number;
  citations: SourceCitation[];
  id: string;
  kind: "final_answer";
  phase: AssistantMessagePhase;
  text: string;
}

export type TurnPart =
  | ReasoningTurnPart
  | CommentaryTurnPart
  | ToolExchangeTurnPart
  | FinalAnswerTurnPart;

export interface TurnAnatomyMetrics {
  commentaryChars: number;
  finalAnswerChars: number;
  hasTools: boolean;
  opaqueSignatureChars: number;
  plainTotalChars: number;
  reasoningSummaryChars: number;
  scaffoldingChars: number;
  toolCallCount: number;
  toolPayloadChars: number;
  userChars: number;
}

export interface TurnAnatomy {
  at: string;
  digest?: string;
  finalAnswers: FinalAnswerTurnPart[];
  metrics: TurnAnatomyMetrics;
  parentTurnId: string | null;
  parts: TurnPart[];
  provider: BackendProvider;
  startedAt: string;
  status: RunStatus;
  turnId: string;
  userInput: {
    chars: number;
    text: string;
  };
}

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
  headTurnId?: string | null;
  inflight?: InflightTurnSnapshot;
}

export interface SessionContextInspection {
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

const GEMINI_TOOL_TYPES = new Set([
  "google_search_call",
  "google_search_result",
  "code_execution_call",
  "code_execution_result",
  "url_context_call",
  "url_context_result",
  "function_call",
  "function_result",
]);

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).join("");
  if (isJsonObject(value) && typeof value.text === "string") return value.text;
  return "";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function plainCharsWithoutOpaqueState(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).length;
  }
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += plainCharsWithoutOpaqueState(item);
    return sum;
  }
  if (isJsonObject(value)) {
    let sum = 0;
    for (const [key, child] of Object.entries(value)) {
      if (key === "signature" || key === "encrypted_content") continue;
      sum += key.length + plainCharsWithoutOpaqueState(child);
    }
    return sum;
  }
  return 0;
}

function opaqueCharsInObject(value: unknown): number {
  if (!isJsonObject(value)) return 0;
  let total = 0;
  if (typeof value.signature === "string") total += value.signature.length;
  if (typeof value.encrypted_content === "string") {
    total += value.encrypted_content.length;
  }
  return total;
}

function parseJsonObjectSafe(raw: unknown): JsonObject | undefined {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function inferToolName(toolType: string, explicitName?: string): string {
  if (explicitName && explicitName.trim()) return explicitName.trim();
  if (
    toolType === "google_search_call" ||
    toolType === "google_search_result"
  ) {
    return "google_search";
  }
  if (toolType === "web_search_call") return "web_search";
  if (toolType === "url_context_call" || toolType === "url_context_result") {
    return "url_context";
  }
  if (
    toolType === "code_execution_call" ||
    toolType === "code_execution_result"
  ) {
    return "code_execution";
  }
  if (toolType === "code_interpreter_call") return "code_interpreter";
  return toolType;
}

/**
 * Extracts compact, whitelisted structured telemetry from tool arguments and results.
 * Safe to attach to live `ToolNormalizedEvent` without leaking code, raw text bodies, or secrets.
 */
export function extractToolActivityDescriptor(options: {
  arguments?: JsonObject;
  name?: string;
  result?: unknown;
  toolType: string;
}): ToolActivityDescriptor {
  const { toolType, name, arguments: args } = options;
  const result = isJsonObject(options.result) ? options.result : undefined;
  const descriptor: ToolActivityDescriptor = {};

  if (typeof args?.action === "string" && args.action.trim()) {
    descriptor.action = args.action.trim();
  }
  if (typeof args?.view === "string" && args.view.trim()) {
    descriptor.view = args.view.trim();
  }
  if (typeof args?.page === "string" && args.page.trim()) {
    descriptor.page = args.page.trim();
  }
  if (typeof args?.url === "string" && args.url.trim()) {
    descriptor.url = args.url.trim();
  }
  if (typeof args?.query === "string" && args.query.trim()) {
    descriptor.query = args.query.trim();
  }

  const pages = stringList(args?.pages);
  if (pages.length > 0) descriptor.pages = pages.slice(0, 24);

  const isHostedUrlContext =
    toolType === "url_context_call" || toolType === "url_context_result";
  if (!isHostedUrlContext) {
    const urls = stringList(args?.urls);
    if (urls.length > 0) descriptor.urls = urls.slice(0, 16);
  } else if (Array.isArray(args?.urls)) {
    descriptor.resultCount = args.urls.length;
  }

  const queries = stringList(args?.queries);
  if (queries.length > 0) descriptor.queries = queries.slice(0, 8);
  if (Array.isArray(args?.document_ids)) {
    descriptor.documentIdCount = args.document_ids.length;
  }

  if (Array.isArray(args?.sources)) {
    descriptor.sourceCount = args.sources.length;
  }

  const argStart =
    typeof args?.start_line === "number" ? args.start_line : undefined;
  const argEnd = typeof args?.end_line === "number" ? args.end_line : undefined;
  if (argStart !== undefined) descriptor.startLine = argStart;
  if (argEnd !== undefined) descriptor.endLine = argEnd;

  // Never inspect raw hosted code_execution / url_context result payloads for live events.
  if (
    !result ||
    toolType === "code_execution_result" ||
    toolType === "url_context_result"
  ) {
    void name;
    return descriptor;
  }

  if (typeof result.ok === "boolean") {
    descriptor.ok = result.ok;
  }
  if (typeof result.has_more === "boolean") {
    descriptor.hasMore = result.has_more;
  }
  if (typeof result.start_line === "number") {
    descriptor.startLine = result.start_line;
  }
  if (typeof result.end_line === "number") {
    descriptor.endLine = result.end_line;
  } else if (Array.isArray(result.lines) && result.lines.length > 0) {
    const first = result.lines[0];
    const last = result.lines.at(-1);
    if (isJsonObject(first) && typeof first.line === "number") {
      descriptor.startLine = first.line;
    }
    if (isJsonObject(last) && typeof last.line === "number") {
      descriptor.endLine = last.line;
    }
  }

  if (isJsonObject(result.document)) {
    if (
      typeof result.document.title === "string" &&
      result.document.title.trim()
    ) {
      descriptor.documentTitle = result.document.title.trim();
    }
    if (typeof result.document.line_count === "number") {
      descriptor.lineCount = result.document.line_count;
    }
  } else if (typeof result.line_count === "number") {
    descriptor.lineCount = result.line_count;
  }

  if (Array.isArray(result.subpages)) {
    descriptor.subpageCount = result.subpages.length;
  }
  if (Array.isArray(result.sections)) {
    descriptor.sectionCount = result.sections.length;
  }

  if (Array.isArray(result.results)) {
    descriptor.resultCount = result.results.length;
    let matchCount = 0;
    let sawMatchStructure = false;
    for (const docResult of result.results) {
      if (!isJsonObject(docResult)) continue;
      if (Array.isArray(docResult.matches)) {
        sawMatchStructure = true;
        for (const block of docResult.matches) {
          if (isJsonObject(block) && Array.isArray(block.match_lines)) {
            matchCount += block.match_lines.length;
          } else {
            matchCount += 1;
          }
        }
      } else if (Array.isArray(docResult.links)) {
        sawMatchStructure = true;
        matchCount += docResult.links.length;
      }
    }
    if (sawMatchStructure || descriptor.queries !== undefined) {
      descriptor.hitDocCount = result.results.length;
      descriptor.matchCount = matchCount;
    }
  }

  if (isJsonObject(result.error)) {
    if (typeof result.error.code === "string") {
      descriptor.errorCode = result.error.code;
    }
    if (typeof result.error.message === "string") {
      descriptor.errorMessage = result.error.message.trim();
    }
  }

  if (Array.isArray(result.errors) && result.errors.length > 0) {
    descriptor.failedCount = result.errors.length;
    const targets = result.errors
      .map((entry) =>
        isJsonObject(entry) && typeof entry.target === "string"
          ? entry.target
          : undefined,
      )
      .filter((entry): entry is string => Boolean(entry));
    if (targets.length > 0) {
      descriptor.failedTargets = targets.slice(0, 12);
    }
  }

  return descriptor;
}

function openAIToolStatus(
  item: NativeItem,
  fallbackCompleted: boolean,
): ToolStatus {
  const status = typeof item.status === "string" ? item.status : undefined;
  if (
    status === "searching" ||
    status === "completed" ||
    status === "failed" ||
    status === "in_progress"
  ) {
    return status;
  }
  return fallbackCompleted ? "completed" : "in_progress";
}

function analyzeOpenAITurnItems(
  turn: Pick<ResolvedTurn, "inputItems" | "outputItems" | "response" | "status" | "turnId">,
): {
  finalAnswers: FinalAnswerTurnPart[];
  metrics: TurnAnatomyMetrics;
  parts: TurnPart[];
  userInput: { chars: number; text: string };
} {
  const userText = turn.inputItems
    .filter((item) => item.role === "user")
    .map((item) => extractText(item.content))
    .join("\n")
    .trim();

  const turnActive = turn.status === "queued" || turn.status === "in_progress";
  const fallbackCompleted =
    turn.status === "completed" && turn.response?.localStop !== true;

  const parts: TurnPart[] = [];
  const openCalls = new Map<string, number>();

  // Identify which message items represent final answers vs intermediate commentary.
  const messageIndices: number[] = [];
  const explicitFinalIndices = new Set<number>();
  const nonCommentaryIndices = new Set<number>();
  for (let i = 0; i < turn.outputItems.length; i += 1) {
    const item = turn.outputItems[i]!;
    if (item.type !== "message") continue;
    messageIndices.push(i);
    if (item.phase === "final_answer") explicitFinalIndices.add(i);
    if (item.phase !== "commentary") nonCommentaryIndices.add(i);
  }
  const finalIndexSet =
    explicitFinalIndices.size > 0
      ? explicitFinalIndices
      : nonCommentaryIndices.size > 0
        ? nonCommentaryIndices
        : new Set(messageIndices.slice(-1));

  let reasoningSummaryChars = 0;
  let commentaryChars = 0;
  let toolCallCount = 0;
  let toolPayloadChars = 0;
  let finalAnswerChars = 0;
  let opaqueSignatureChars = 0;

  for (const [index, item] of turn.outputItems.entries()) {
    opaqueSignatureChars += opaqueCharsInObject(item);
    const itemType = typeof item.type === "string" ? item.type : "";

    if (itemType === "reasoning") {
      const summaryText = extractText(item.summary).trim();
      const encLen =
        typeof item.encrypted_content === "string"
          ? item.encrypted_content.length
          : 0;
      reasoningSummaryChars += summaryText.length;
      if (summaryText || encLen > 0) {
        parts.push({
          kind: "reasoning",
          id:
            typeof item.id === "string"
              ? item.id
              : `${turn.turnId}:reasoning:${index}`,
          provider: "openai",
          summaryText,
          summaryChars: summaryText.length,
          expandable: false,
          hasOpaqueState: encLen > 0,
          opaqueStateChars: encLen,
        });
      }
      continue;
    }

    if (itemType === "message") {
      const text = extractText(item.content);
      if (text === "") continue;
      const id =
        typeof item.id === "string"
          ? item.id
          : `${turn.turnId}:assistant:${index}`;
      const phase: AssistantMessagePhase =
        item.phase === "commentary" || item.phase === "final_answer"
          ? item.phase
          : "unknown";
      if (!finalIndexSet.has(index) || phase === "commentary") {
        commentaryChars += text.length;
        parts.push({
          kind: "commentary",
          id,
          text,
          chars: text.length,
        });
      } else {
        finalAnswerChars += text.length;
        parts.push({
          kind: "final_answer",
          id,
          phase,
          text,
          chars: text.length,
          citations: collectCitations(item.content),
        });
      }
      continue;
    }

    if (itemType === "function_call_output") {
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const resultChars = plainCharsWithoutOpaqueState(item.output);
      toolPayloadChars += resultChars;
      const parsedResult = parseJsonObjectSafe(item.output);
      const rawResult: JsonValue | undefined =
        parsedResult ??
        (typeof item.output === "string" ? item.output : undefined);
      const failed = parsedResult?.ok === false;
      const pairedIdx = callId ? openCalls.get(callId) : undefined;
      if (callId) openCalls.delete(callId);

      if (pairedIdx !== undefined) {
        const prev = parts[pairedIdx] as ToolExchangeTurnPart;
        const explicitName =
          typeof item.name === "string" ? item.name : prev.toolName;
        parts[pairedIdx] = {
          ...prev,
          toolName: explicitName,
          toolType: "function_result",
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(rawResult === undefined ? {} : { result: rawResult }),
          resultChars,
          descriptor: extractToolActivityDescriptor({
            toolType: "function_result",
            name: explicitName,
            ...(prev.arguments ? { arguments: prev.arguments } : {}),
            result: parsedResult,
          }),
        };
      } else {
        const toolName = inferToolName(
          "function_result",
          typeof item.name === "string" ? item.name : undefined,
        );
        parts.push({
          kind: "tool_exchange",
          id: `${turn.turnId}:tool:${index}`,
          callId: callId || `${turn.turnId}:tool:${index}`,
          origin: "local",
          toolType: "function_result",
          toolName,
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(rawResult === undefined ? {} : { result: rawResult }),
          argChars: 0,
          resultChars,
          opaqueStateChars: 0,
          descriptor: extractToolActivityDescriptor({
            toolType: "function_result",
            name: toolName,
            result: parsedResult,
          }),
        });
      }
      continue;
    }

    if (itemType.endsWith("_call")) {
      const isFunction = itemType === "function_call";
      toolCallCount += 1;
      const argChars = isFunction
        ? plainCharsWithoutOpaqueState(item.name) +
          plainCharsWithoutOpaqueState(item.arguments)
        : plainCharsWithoutOpaqueState(item);
      toolPayloadChars += argChars;

      const status: ToolStatus = isFunction
        ? item.status === "failed"
          ? "failed"
          : turnActive
            ? "in_progress"
            : fallbackCompleted
              ? "completed"
              : "in_progress"
        : openAIToolStatus(item, fallbackCompleted);
      const args = isJsonObject(item.action)
        ? item.action
        : parseJsonObjectSafe(item.arguments);
      const explicitName =
        typeof item.name === "string" ? item.name : undefined;
      const toolName = inferToolName(itemType, explicitName);
      const stepId =
        (typeof item.id === "string" && item.id) ||
        (typeof item.call_id === "string" && item.call_id) ||
        `${turn.turnId}:tool:${index}`;
      const callId =
        (typeof item.call_id === "string" && item.call_id) || stepId;
      const listIndex = parts.length;
      parts.push({
        kind: "tool_exchange",
        id: stepId,
        callId,
        origin: isFunction ? "local" : "hosted",
        toolType: itemType,
        toolName,
        status,
        isError: status === "failed",
        ...(args ? { arguments: args } : {}),
        argChars,
        resultChars: 0,
        opaqueStateChars: opaqueCharsInObject(item),
        descriptor: extractToolActivityDescriptor({
          toolType: itemType,
          ...(explicitName ? { name: explicitName } : {}),
          ...(args ? { arguments: args } : {}),
        }),
      });
      if (isFunction) {
        openCalls.set(callId, listIndex);
      }
    }
  }

  const finalAnswers = parts.filter(
    (part): part is FinalAnswerTurnPart => part.kind === "final_answer",
  );
  const scaffoldingChars =
    toolPayloadChars + reasoningSummaryChars + commentaryChars;
  return {
    userInput: { text: userText, chars: userText.length },
    parts,
    finalAnswers,
    metrics: {
      userChars: userText.length,
      reasoningSummaryChars,
      commentaryChars,
      toolCallCount,
      toolPayloadChars,
      scaffoldingChars,
      finalAnswerChars,
      plainTotalChars: userText.length + scaffoldingChars + finalAnswerChars,
      opaqueSignatureChars,
      hasTools: toolCallCount > 0 || toolPayloadChars > 0,
    },
  };
}

function analyzeGeminiTurnSteps(
  turn: Pick<ResolvedTurn, "inputItems" | "outputItems" | "status" | "turnId">,
): {
  finalAnswers: FinalAnswerTurnPart[];
  metrics: TurnAnatomyMetrics;
  parts: TurnPart[];
  userInput: { chars: number; text: string };
} {
  const userText = turn.inputItems
    .filter((step) => step.type === "user_input")
    .map((step) => extractText(step.content))
    .join("\n")
    .trim();

  const turnActive = turn.status === "queued" || turn.status === "in_progress";
  const lastToolIdx = turn.outputItems.findLastIndex(
    (step) => typeof step.type === "string" && GEMINI_TOOL_TYPES.has(step.type),
  );
  const allModelIndices = turn.outputItems
    .map((step, idx) => (step.type === "model_output" ? idx : -1))
    .filter((idx) => idx >= 0);
  const afterToolModelIndices = allModelIndices.filter(
    (idx) => idx > lastToolIdx,
  );
  const finalModelIndexSet = new Set(
    afterToolModelIndices.length > 0
      ? afterToolModelIndices
      : allModelIndices.slice(-1),
  );

  const parts: TurnPart[] = [];
  const openCalls = new Map<string, number>();

  let reasoningSummaryChars = 0;
  let commentaryChars = 0;
  let toolCallCount = 0;
  let toolPayloadChars = 0;
  let finalAnswerChars = 0;
  let opaqueSignatureChars = 0;

  for (const [index, step] of turn.outputItems.entries()) {
    const stepSigLen = opaqueCharsInObject(step);
    opaqueSignatureChars += stepSigLen;
    const stepType = typeof step.type === "string" ? step.type : "";

    if (stepType === "thought") {
      const summaryText = extractText(step.summary).trim();
      reasoningSummaryChars += summaryText.length;
      if (summaryText || stepSigLen > 0) {
        parts.push({
          kind: "reasoning",
          id: `${turn.turnId}:step:${index}`,
          provider: "gemini",
          summaryText,
          summaryChars: summaryText.length,
          expandable: true,
          hasOpaqueState: stepSigLen > 0,
          opaqueStateChars: stepSigLen,
        });
      }
      continue;
    }

    if (stepType === "model_output") {
      const text = extractText(step.content);
      if (!text) continue;
      const id = `${turn.turnId}:step:${index}`;
      if (!finalModelIndexSet.has(index)) {
        commentaryChars += text.length;
        parts.push({
          kind: "commentary",
          id,
          text,
          chars: text.length,
        });
      } else {
        finalAnswerChars += text.length;
        parts.push({
          kind: "final_answer",
          id,
          phase: "unknown",
          text,
          chars: text.length,
          citations: collectCitations(step.content),
        });
      }
      continue;
    }

    if (!GEMINI_TOOL_TYPES.has(stepType)) continue;

    if (stepType.endsWith("_result")) {
      const callId =
        typeof step.call_id === "string" && step.call_id
          ? step.call_id
          : undefined;
      const resultChars = plainCharsWithoutOpaqueState(step.result);
      toolPayloadChars += resultChars;
      const failed = step.is_error === true;
      const pairedIdx = callId ? openCalls.get(callId) : undefined;
      if (callId) openCalls.delete(callId);

      if (pairedIdx !== undefined) {
        const prev = parts[pairedIdx] as ToolExchangeTurnPart;
        const explicitName =
          typeof step.name === "string" ? step.name : prev.toolName;
        parts[pairedIdx] = {
          ...prev,
          toolType: stepType,
          toolName: inferToolName(stepType, explicitName),
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(step.result === undefined ? {} : { result: step.result }),
          resultChars,
          opaqueStateChars: prev.opaqueStateChars + stepSigLen,
          descriptor: extractToolActivityDescriptor({
            toolType: stepType,
            name: explicitName,
            ...(prev.arguments ? { arguments: prev.arguments } : {}),
            result: step.result,
          }),
        };
      } else {
        const explicitName =
          typeof step.name === "string" ? step.name : undefined;
        const toolName = inferToolName(stepType, explicitName);
        parts.push({
          kind: "tool_exchange",
          id: `${turn.turnId}:step:${index}`,
          callId: callId ?? `${turn.turnId}:step:${index}`,
          origin: stepType === "function_result" ? "local" : "hosted",
          toolType: stepType,
          toolName,
          status: failed ? "failed" : "completed",
          isError: failed,
          ...(step.result === undefined ? {} : { result: step.result }),
          argChars: 0,
          resultChars,
          opaqueStateChars: stepSigLen,
          descriptor: extractToolActivityDescriptor({
            toolType: stepType,
            ...(explicitName ? { name: explicitName } : {}),
            result: step.result,
          }),
        });
      }
      continue;
    }

    // *_call step
    toolCallCount += 1;
    const argChars =
      plainCharsWithoutOpaqueState(step.name) +
      plainCharsWithoutOpaqueState(step.arguments);
    toolPayloadChars += argChars;
    const isFunction = stepType === "function_call";
    const isError = step.is_error === true;
    const status: ToolStatus = isError
      ? "failed"
      : isFunction && turnActive
        ? "in_progress"
        : "completed";
    const args = isJsonObject(step.arguments) ? step.arguments : undefined;
    const explicitName = typeof step.name === "string" ? step.name : undefined;
    const toolName = inferToolName(stepType, explicitName);
    const rawId =
      typeof step.id === "string" && step.id
        ? step.id
        : `${turn.turnId}:step:${index}`;
    const listIndex = parts.length;
    parts.push({
      kind: "tool_exchange",
      id: `${turn.turnId}:step:${index}`,
      callId: rawId,
      origin: isFunction ? "local" : "hosted",
      toolType: stepType,
      toolName,
      status,
      isError,
      ...(args ? { arguments: args } : {}),
      argChars,
      resultChars: 0,
      opaqueStateChars: stepSigLen,
      descriptor: extractToolActivityDescriptor({
        toolType: stepType,
        ...(explicitName ? { name: explicitName } : {}),
        ...(args ? { arguments: args } : {}),
      }),
    });
    if (typeof step.id === "string" && step.id) {
      openCalls.set(step.id, listIndex);
    }
  }

  const finalAnswers = parts.filter(
    (part): part is FinalAnswerTurnPart => part.kind === "final_answer",
  );
  const scaffoldingChars =
    toolPayloadChars + reasoningSummaryChars + commentaryChars;
  return {
    userInput: { text: userText, chars: userText.length },
    parts,
    finalAnswers,
    metrics: {
      userChars: userText.length,
      reasoningSummaryChars,
      commentaryChars,
      toolCallCount,
      toolPayloadChars,
      scaffoldingChars,
      finalAnswerChars,
      plainTotalChars: userText.length + scaffoldingChars + finalAnswerChars,
      opaqueSignatureChars,
      hasTools: toolCallCount > 0 || toolPayloadChars > 0,
    },
  };
}

/**
 * Single canonical parser from native persisted turn items into strongly-typed,
 * UI-free `TurnAnatomy`. Used by FTS indexing, Context Folding, CLI diagnostics,
 * coding-agent inspection, and Web UI presentation mapping.
 */
export function analyzeTurn(
  turn: ResolvedTurn,
  provider: BackendProvider,
): TurnAnatomy {
  const analyzed =
    provider === "openai"
      ? analyzeOpenAITurnItems(turn)
      : analyzeGeminiTurnSteps(turn);

  return {
    turnId: turn.turnId,
    parentTurnId: turn.parentTurnId,
    startedAt: turn.startedAt,
    at: turn.at,
    status: turn.status,
    provider,
    userInput: analyzed.userInput,
    parts: analyzed.parts,
    finalAnswers: analyzed.finalAnswers,
    ...(turn.digest === undefined ? {} : { digest: turn.digest }),
    metrics: analyzed.metrics,
  };
}

export function analyzeTurnScaffoldingOnly(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
): TurnAnatomyMetrics {
  const synthetic: Pick<
    ResolvedTurn,
    "inputItems" | "outputItems" | "response" | "status" | "turnId"
  > = {
    turnId: "scaffolding",
    status: "completed",
    inputItems: [],
    outputItems: turn.outputItems,
  };
  return provider === "openai"
    ? analyzeOpenAITurnItems(synthetic).metrics
    : analyzeGeminiTurnSteps(synthetic).metrics;
}

/**
 * Full session context anatomy & folding watermark inspector (zero I/O, zero SQL).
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

  const instructions = buildSessionInstructions(pathTurns.length > 0, options);
  const systemInstructionChars = instructions?.length ?? 0;

  const foldTriggerChars =
    options.foldTriggerChars === undefined
      ? DEFAULT_FOLD_TRIGGER_CHARS
      : options.foldTriggerChars;

  const anatomies = pathTurns.map((turn) =>
    analyzeTurn(turn, binding.provider),
  );

  // Determine persisted watermark along pathTurns
  const indexById = new Map(
    pathTurns.map((turn, index) => [turn.turnId, index] as const),
  );
  let persistedIdx = -1;
  for (const turn of pathTurns) {
    const recorded = turn.configuration.foldedThroughTurnId;
    if (typeof recorded === "string") {
      const idx = indexById.get(recorded);
      if (idx !== undefined && idx > persistedIdx) {
        persistedIdx = idx;
      }
    }
  }
  const persistedFoldedThroughTurnId =
    persistedIdx >= 0 ? pathTurns[persistedIdx]!.turnId : null;

  const completedOnly = pathTurns.filter((turn) => turn.status === "completed");
  const nextFoldedThroughTurnId = computeNextFoldWatermark(
    completedOnly,
    binding.provider,
    foldTriggerChars,
  );
  const effectiveWatermarkIdx =
    nextFoldedThroughTurnId === null
      ? -1
      : (indexById.get(nextFoldedThroughTurnId) ?? -1);

  // Compute hot-tail & heavy-anchor positions for clear retentionReason attribution
  const completedPositions = pathTurns
    .map((turn, idx) => (turn.status === "completed" ? idx : -1))
    .filter((idx) => idx >= 0);
  const hotTailStartIdx =
    completedPositions.length <= HOT_TURNS
      ? 0
      : completedPositions[completedPositions.length - HOT_TURNS]!;

  let heavyAnchorIdx = Number.POSITIVE_INFINITY;
  const recentWindow = completedPositions.slice(-MAX_ANCHOR_AGE_TURNS);
  for (let i = recentWindow.length - 1; i >= 0; i -= 1) {
    const pos = recentWindow[i]!;
    if (anatomies[pos]!.metrics.toolPayloadChars >= HEAVY_WORKING_SET_CHARS) {
      heavyAnchorIdx = pos;
      break;
    }
  }
  const protectedStartIdx = Math.max(
    persistedIdx + 1,
    Math.min(hotTailStartIdx, heavyAnchorIdx),
  );

  let candidateColdScaffoldingChars = 0;
  for (let i = persistedIdx + 1; i < protectedStartIdx; i += 1) {
    if (pathTurns[i]!.status === "completed") {
      candidateColdScaffoldingChars += anatomies[i]!.metrics.scaffoldingChars;
    }
  }

  let coldTurnCount = 0;
  let hotTurnCount = 0;
  let rawPlainChars = 0;
  let outboundChars = 0;
  let opaqueSignatureChars = 0;

  const inspectedTurns: InspectedTurnContext[] = pathTurns.map((turn, index) => {
    const anatomy = anatomies[index]!;
    const stubs = buildMechanicalToolStubsFromParts(anatomy.parts);
    const isCompleted = turn.status === "completed";
    const isCold = isCompleted && index <= effectiveWatermarkIdx;

    let retentionReason: TurnRetentionReason;
    if (!isCompleted) {
      retentionReason = "non_completed";
    } else if (foldTriggerChars === null) {
      retentionReason = "disabled";
    } else if (isCold) {
      retentionReason = "folded";
    } else if (index >= hotTailStartIdx) {
      retentionReason = "hot_tail";
    } else if (index >= heavyAnchorIdx) {
      retentionReason = "heavy_working_set_anchor";
    } else {
      retentionReason = "below_trigger";
    }

    const turnOutboundItems = isCold
      ? foldColdTurn(turn, binding.provider)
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

  return {
    sessionId,
    binding,
    headTurnId: head,
    systemInstructionChars,
    watermark: {
      persistedFoldedThroughTurnId,
      nextFoldedThroughTurnId,
      foldTriggerChars,
      candidateColdScaffoldingChars,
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
