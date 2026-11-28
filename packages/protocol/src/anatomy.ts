import type { SourceCitation } from "./citations.js";
import { analyzeGeminiTurnSteps } from "./anatomy-gemini.js";
import { analyzeOpenAITurnItems } from "./anatomy-openai.js";
import type {
  AssistantMessagePhase,
  BackendProvider,
  JsonObject,
  JsonValue,
  NativeItem,
  ResolvedTurn,
  RunStatus,
  ToolStatus,
} from "./types.js";
import type { TokenUsage, TurnUsage } from "./usage.js";
import { isJsonObject } from "./utils.js";

/**
 * Whitelisted, UI-free structured tool telemetry safe for both live SSE events
 * (never leaks raw code, credentials, signatures, or large text bodies)
 * and presentation-layer formatting.
 */
export interface ToolActivityDescriptor {
  action?: string;
  artifactRefs?: string[];
  bridgeCallCount?: number;
  category?: string;
  documentTitle?: string;
  endLine?: number;
  errorCode?: string;
  errorMessage?: string;
  failedCount?: number;
  failedTargets?: string[];
  failureKind?: string;
  hitDocCount?: number;
  jobId?: string;
  lineCount?: number;
  matchCount?: number;
  ok?: boolean;
  page?: string;
  pages?: string[];
  path?: string;
  queries?: string[];
  query?: string;
  ref?: string;
  refs?: string[];
  resultCount?: number;
  scope?: string;
  sectionCount?: number;
  sourceCount?: number;
  spilledChars?: number;
  startLine?: number;
  subpageCount?: number;
  url?: string;
  urls?: string[];
  view?: string;
  workspaceFiles?: string[];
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

export interface SteerTurnPart {
  chars: number;
  id: string;
  kind: "steer";
  rawText: string;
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
  | SteerTurnPart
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
  steerChars: number;
  steerCount: number;
  toolCallCount: number;
  toolPayloadChars: number;
  userChars: number;
}

export interface TurnAnatomy {
  at: string;
  digest?: string;
  digestUsage?: TokenUsage;
  finalAnswers: FinalAnswerTurnPart[];
  metrics: TurnAnatomyMetrics;
  parentTurnId: string | null;
  parts: TurnPart[];
  provider: BackendProvider;
  startedAt: string;
  status: RunStatus;
  turnId: string;
  usage?: TurnUsage;
  userInput: {
    chars: number;
    text: string;
  };
}

export interface TurnAnalysisTarget {
  aborted?: true;
  at?: string;
  digest?: string;
  digestUsage?: TokenUsage;
  error?: JsonObject;
  inputItems: NativeItem[];
  outputItems: NativeItem[];
  parentTurnId?: string | null;
  response?: JsonObject;
  startedAt?: string;
  status?: RunStatus;
  turnId?: string;
  usage?: TurnUsage;
}

export function extractAnatomyText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractAnatomyText).join("");
  if (isJsonObject(value) && typeof value.text === "string") return value.text;
  return "";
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

export function opaqueCharsInObject(value: unknown): number {
  if (!isJsonObject(value)) return 0;
  let total = 0;
  if (typeof value.signature === "string") total += value.signature.length;
  if (typeof value.encrypted_content === "string") {
    total += value.encrypted_content.length;
  }
  return total;
}

export function parseJsonObjectSafe(raw: unknown): JsonObject | undefined {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Single canonical parser from native persisted turn items into strongly-typed,
 * UI-free `TurnAnatomy`. Used by FTS indexing, Context Folding, CLI diagnostics,
 * and Web UI presentation mapping.
 */
export function analyzeTurn(
  turn: TurnAnalysisTarget,
  provider: BackendProvider,
): TurnAnatomy {
  const normalizedTarget = {
    turnId: turn.turnId ?? "",
    status: turn.status ?? "completed",
    inputItems: turn.inputItems,
    outputItems: turn.outputItems,
    ...(turn.response === undefined ? {} : { response: turn.response }),
  };
  const analyzed =
    provider === "openai"
      ? analyzeOpenAITurnItems(normalizedTarget)
      : analyzeGeminiTurnSteps(normalizedTarget);

  return {
    turnId: normalizedTarget.turnId,
    parentTurnId: turn.parentTurnId ?? null,
    startedAt: turn.startedAt ?? "",
    at: turn.at ?? "",
    status: normalizedTarget.status,
    provider,
    userInput: analyzed.userInput,
    parts: analyzed.parts,
    finalAnswers: analyzed.finalAnswers,
    ...(turn.digest === undefined ? {} : { digest: turn.digest }),
    ...(turn.digestUsage === undefined
      ? {}
      : { digestUsage: turn.digestUsage }),
    ...(turn.usage === undefined ? {} : { usage: turn.usage }),
    metrics: analyzed.metrics,
  };
}

export function analyzeTurnScaffoldingOnly(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
): TurnAnatomyMetrics {
  return analyzeTurn(
    { inputItems: [], outputItems: turn.outputItems },
    provider,
  ).metrics;
}
