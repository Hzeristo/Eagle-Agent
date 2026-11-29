import { collectCitations, type SourceCitation } from "./citations.js";
import { analyzeGeminiTurnSteps } from "./anatomy-gemini.js";
import { analyzeOpenAITurnItems } from "./anatomy-openai.js";
import { extractMidTurnSteerText } from "./steer-codec.js";
import {
  extractToolActivityDescriptor,
  resolveCanonicalToolName,
} from "./tool-specs.js";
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
  userInput: { chars: number; text: string };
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

export interface AnalyzedProviderTurn {
  finalAnswers: FinalAnswerTurnPart[];
  metrics: TurnAnatomyMetrics;
  parts: TurnPart[];
  userInput: { chars: number; text: string };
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
  return (
    (typeof value.signature === "string" ? value.signature.length : 0) +
    (typeof value.encrypted_content === "string"
      ? value.encrypted_content.length
      : 0)
  );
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

export function createTurnPartAccumulator(
  provider: BackendProvider,
  userText: string,
) {
  const parts: TurnPart[] = [];
  const openCalls = new Map<string, number>();
  let reasoningSummaryChars = 0;
  let commentaryChars = 0;
  let steerCount = 0;
  let steerChars = 0;
  let toolCallCount = 0;
  let toolPayloadChars = 0;
  let finalAnswerChars = 0;
  let opaqueSignatureChars = 0;

  return {
    addOpaque(chars: number): void {
      opaqueSignatureChars += chars;
    },
    addSteer(item: NativeItem, id: string): void {
      const steer = extractMidTurnSteerText(item, provider);
      if (!steer) return;
      steerCount += 1;
      steerChars += steer.cleanText.length;
      parts.push({
        kind: "steer",
        id,
        text: steer.cleanText,
        rawText: steer.rawText,
        chars: steer.cleanText.length,
      });
    },
    addReasoning(
      id: string,
      summary: unknown,
      opaqueStateChars: number,
      expandable: boolean,
    ): void {
      const summaryText = extractAnatomyText(summary).trim();
      reasoningSummaryChars += summaryText.length;
      if (summaryText || opaqueStateChars > 0) {
        parts.push({
          kind: "reasoning",
          id,
          provider,
          summaryText,
          summaryChars: summaryText.length,
          expandable,
          hasOpaqueState: opaqueStateChars > 0,
          opaqueStateChars,
        });
      }
    },
    addAssistant(
      id: string,
      content: unknown,
      isCommentary: boolean,
      phase: AssistantMessagePhase,
    ): void {
      const text = extractAnatomyText(content);
      if (!text) return;
      if (isCommentary) {
        commentaryChars += text.length;
        parts.push({ kind: "commentary", id, text, chars: text.length });
      } else {
        finalAnswerChars += text.length;
        parts.push({
          kind: "final_answer",
          id,
          phase,
          text,
          chars: text.length,
          citations: collectCitations(content),
        });
      }
    },
    addToolCall(options: {
      argChars: number;
      args?: JsonObject;
      callId: string;
      explicitName?: string;
      id: string;
      opaqueStateChars: number;
      origin: "local" | "hosted";
      registerKey?: string;
      status: ToolStatus;
      toolType: string;
    }): void {
      toolCallCount += 1;
      toolPayloadChars += options.argChars;
      const toolName = resolveCanonicalToolName(
        options.toolType,
        options.explicitName,
      );
      const listIndex = parts.length;
      parts.push({
        kind: "tool_exchange",
        id: options.id,
        callId: options.callId,
        origin: options.origin,
        toolType: options.toolType,
        toolName,
        status: options.status,
        isError: options.status === "failed",
        ...(options.args ? { arguments: options.args } : {}),
        argChars: options.argChars,
        resultChars: 0,
        opaqueStateChars: options.opaqueStateChars,
        descriptor: extractToolActivityDescriptor({
          toolType: options.toolType,
          ...(options.explicitName ? { name: options.explicitName } : {}),
          ...(options.args ? { arguments: options.args } : {}),
        }),
      });
      if (options.registerKey) openCalls.set(options.registerKey, listIndex);
    },
    addToolResult(options: {
      callId: string | undefined;
      descriptorResult: unknown;
      explicitName?: string;
      fallbackId: string;
      failed: boolean;
      opaqueStateChars: number;
      origin: "local" | "hosted";
      preservePrevName?: boolean;
      rawResult: JsonValue | undefined;
      resultChars: number;
      toolType: string;
    }): void {
      toolPayloadChars += options.resultChars;
      const pairedIdx = options.callId ? openCalls.get(options.callId) : undefined;
      if (options.callId) openCalls.delete(options.callId);

      if (pairedIdx !== undefined) {
        const prev = parts[pairedIdx] as ToolExchangeTurnPart;
        const nameForDesc = options.explicitName ?? prev.toolName;
        parts[pairedIdx] = {
          ...prev,
          toolType: options.toolType,
          toolName: options.preservePrevName
            ? nameForDesc
            : resolveCanonicalToolName(options.toolType, nameForDesc),
          status: options.failed ? "failed" : "completed",
          isError: options.failed,
          ...(options.rawResult === undefined
            ? {}
            : { result: options.rawResult }),
          resultChars: options.resultChars,
          opaqueStateChars: prev.opaqueStateChars + options.opaqueStateChars,
          descriptor: extractToolActivityDescriptor({
            toolType: options.toolType,
            name: nameForDesc,
            ...(prev.arguments ? { arguments: prev.arguments } : {}),
            result: options.descriptorResult,
          }),
        };
      } else {
        const toolName = resolveCanonicalToolName(
          options.toolType,
          options.explicitName,
        );
        parts.push({
          kind: "tool_exchange",
          id: options.fallbackId,
          callId: options.callId || options.fallbackId,
          origin: options.origin,
          toolType: options.toolType,
          toolName,
          status: options.failed ? "failed" : "completed",
          isError: options.failed,
          ...(options.rawResult === undefined
            ? {}
            : { result: options.rawResult }),
          argChars: 0,
          resultChars: options.resultChars,
          opaqueStateChars: options.opaqueStateChars,
          descriptor: extractToolActivityDescriptor({
            toolType: options.toolType,
            ...(options.preservePrevName
              ? { name: toolName }
              : options.explicitName
                ? { name: options.explicitName }
                : {}),
            result: options.descriptorResult,
          }),
        });
      }
    },
    finish(): AnalyzedProviderTurn {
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
          steerCount,
          steerChars,
          reasoningSummaryChars,
          commentaryChars,
          toolCallCount,
          toolPayloadChars,
          scaffoldingChars,
          finalAnswerChars,
          plainTotalChars:
            userText.length + steerChars + scaffoldingChars + finalAnswerChars,
          opaqueSignatureChars,
          hasTools: toolCallCount > 0 || toolPayloadChars > 0,
        },
      };
    },
  };
}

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
