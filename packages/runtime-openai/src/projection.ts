import {
  isJsonObject,
  type AssistantMessagePhase,
  type JsonObject,
  type JsonValue,
  type NativeItem,
  type NormalizedEvent,
  type RunStatus,
  type TerminalStatus,
  type ToolStatus,
} from "@mas-chat/protocol";

export interface AssistantMessageProjection {
  annotations: JsonObject[];
  id: string;
  outputIndex: number;
  phase: AssistantMessagePhase;
  status: "in_progress" | "completed" | "incomplete";
  text: string;
}

export interface ReasoningProjection {
  id: string;
  outputIndex: number;
  summary: string;
}

export interface ToolProjection {
  action?: JsonObject;
  argumentText?: string;
  callId?: string;
  id: string;
  name?: string;
  outputIndex: number;
  status: ToolStatus;
  toolType: string;
}

export interface ResponseProjection {
  assistantMessages: Record<string, AssistantMessageProjection>;
  lastSequenceNumber: number;
  reasoning: Record<string, ReasoningProjection>;
  responseId?: string;
  status: RunStatus;
  tools: Record<string, ToolProjection>;
  usage?: JsonObject;
}

export interface TerminalResponse {
  items: NativeItem[];
  response?: JsonObject;
  status: TerminalStatus;
}

export interface ReduceResult {
  duplicate: boolean;
  error?: Error;
  ignored?: boolean;
  normalized: NormalizedEvent[];
  state: ResponseProjection;
  terminal?: TerminalResponse;
  /** True when the provider event was handled without advancing its cursor. */
  unsequenced?: boolean;
}

export interface ExtractedFunctionCall {
  readonly callId: string;
  readonly itemId: string;
  readonly name: string;
  readonly rawArguments: unknown;
}

export interface EventEnvelopeBase {
  readonly responseId?: string;
  readonly sequenceNumber?: number;
  readonly sourceType: string;
}

export function arrayValue(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : [];
}

export function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function numberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : undefined;
}

export function parseToolArguments(raw: unknown): JsonObject | undefined {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function countVisibleMessageChars(items: readonly NativeItem[]): number {
  let total = 0;
  for (const item of items) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isJsonObject(part) && typeof part.text === "string") {
        total += part.text.length;
      }
    }
  }
  return total;
}

export function cloneProjection(state: ResponseProjection): ResponseProjection {
  return {
    status: state.status,
    lastSequenceNumber: state.lastSequenceNumber,
    assistantMessages: { ...state.assistantMessages },
    reasoning: { ...state.reasoning },
    tools: { ...state.tools },
    ...(state.responseId === undefined ? {} : { responseId: state.responseId }),
    ...(state.usage === undefined ? {} : { usage: state.usage }),
  };
}

export function createResponseProjection(): ResponseProjection {
  return {
    status: "idle",
    lastSequenceNumber: -1,
    assistantMessages: {},
    reasoning: {},
    tools: {},
  };
}

/** Converts live streaming ResponseProjection into display-ready NativeItems. */
export function partialItemsFromProjection(
  projection: ResponseProjection,
): NativeItem[] {
  const entries: Array<{ item: NativeItem; outputIndex: number }> = [];

  for (const reasoning of Object.values(projection.reasoning)) {
    entries.push({
      outputIndex: reasoning.outputIndex,
      item: {
        id: reasoning.id,
        type: "reasoning",
        summary: reasoning.summary
          ? [{ type: "summary_text", text: reasoning.summary }]
          : [],
      },
    });
  }

  for (const tool of Object.values(projection.tools)) {
    entries.push({
      outputIndex: tool.outputIndex,
      item: {
        id: tool.id,
        type: tool.toolType,
        status: tool.status,
        ...(tool.callId === undefined ? {} : { call_id: tool.callId }),
        ...(tool.name === undefined ? {} : { name: tool.name }),
        ...(tool.action === undefined ? {} : { action: tool.action }),
        ...(tool.argumentText === undefined
          ? {}
          : { arguments: tool.argumentText }),
      },
    });
  }

  for (const message of Object.values(projection.assistantMessages)) {
    entries.push({
      outputIndex: message.outputIndex,
      item: {
        id: message.id,
        type: "message",
        role: "assistant",
        phase: message.phase,
        status: message.status,
        content: [
          {
            type: "output_text",
            text: message.text,
            annotations: message.annotations,
          },
        ],
      },
    });
  }

  entries.sort((left, right) => left.outputIndex - right.outputIndex);
  return entries.map((entry) => entry.item);
}

export function serializeOpenAIState(
  projection: ResponseProjection,
  terminal?: TerminalResponse,
): JsonObject {
  return {
    projection: projection as unknown as JsonObject,
    ...(terminal === undefined
      ? {}
      : { terminal: terminal as unknown as JsonObject }),
  };
}

export function restoreOpenAIState(raw: JsonObject | undefined): {
  projection: ResponseProjection;
  terminal: TerminalResponse | undefined;
} {
  if (!raw || !isJsonObject(raw.projection)) {
    return { projection: createResponseProjection(), terminal: undefined };
  }
  const projection = structuredClone(
    raw.projection,
  ) as unknown as ResponseProjection;
  const terminal = isJsonObject(raw.terminal)
    ? (structuredClone(raw.terminal) as unknown as TerminalResponse)
    : undefined;
  return { projection, terminal };
}
