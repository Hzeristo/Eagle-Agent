import {
  analyzeTurn,
  type ToolActivityDescriptor,
  type TurnPart,
} from "./anatomy.js";
import type { SourceCitation } from "./citations.js";
import {
  hiddenTransportAttempts,
  resolveTurns,
  turnPathFromTurns,
} from "./turns.js";
import type {
  AssistantMessagePhase,
  BackendProvider,
  InflightTurnSnapshot,
  JournalRecord,
  JsonObject,
  ResolvedTurn,
  RunStatus,
  ToolStatus,
} from "./types.js";
import type { TurnUsage } from "./usage.js";

export type SanitizedTurnPart =
  | {
      readonly expandable: boolean;
      readonly id: string;
      readonly kind: "reasoning";
      readonly summaryText: string;
    }
  | {
      readonly callId: string;
      readonly descriptor: ToolActivityDescriptor;
      readonly id: string;
      readonly isError: boolean;
      readonly kind: "tool_exchange";
      readonly origin: "local" | "hosted";
      readonly status: ToolStatus;
      readonly toolName: string;
      readonly toolType: string;
    }
  | {
      readonly id: string;
      readonly kind: "steer";
      readonly text: string;
    }
  | {
      readonly id: string;
      readonly kind: "commentary";
      readonly text: string;
    }
  | {
      readonly citations: readonly SourceCitation[];
      readonly id: string;
      readonly kind: "final_answer";
      readonly phase: AssistantMessagePhase;
      readonly text: string;
    };

export type SanitizedTurnPartDto = SanitizedTurnPart;

export interface ProjectedTurn {
  readonly at: string;
  readonly error?: JsonObject;
  readonly localTermination?: string;
  readonly parts: readonly SanitizedTurnPart[];
  readonly provider: BackendProvider;
  readonly startedAt: string;
  readonly status: RunStatus;
  readonly threadId: string;
  readonly turnId: string;
  readonly usage?: TurnUsage;
  readonly userText: string;
}

export type ProjectedTurnDto = ProjectedTurn;

export function sanitizeTurnPartsForClient(
  parts: readonly TurnPart[],
): SanitizedTurnPart[] {
  const out: SanitizedTurnPart[] = [];
  for (const part of parts) {
    switch (part.kind) {
      case "reasoning":
        if (!part.summaryText) continue;
        out.push({
          kind: "reasoning",
          id: part.id,
          summaryText: part.summaryText,
          expandable: part.expandable,
        });
        break;
      case "tool_exchange":
        out.push({
          kind: "tool_exchange",
          id: part.id,
          callId: part.callId,
          origin: part.origin,
          toolType: part.toolType,
          toolName: part.toolName,
          status: part.status,
          isError: part.isError,
          descriptor: part.descriptor,
        });
        break;
      case "steer":
        out.push({
          kind: "steer",
          id: part.id,
          text: part.text,
        });
        break;
      case "commentary":
        out.push({
          kind: "commentary",
          id: part.id,
          text: part.text,
        });
        break;
      case "final_answer":
        out.push({
          kind: "final_answer",
          id: part.id,
          phase: part.phase,
          text: part.text,
          citations: part.citations,
        });
        break;
    }
  }
  return out;
}

export function projectSingleTurn(
  threadId: string,
  provider: BackendProvider,
  turn: ResolvedTurn,
): ProjectedTurn {
  const anatomy = analyzeTurn(turn, provider);
  const localTermination =
    typeof turn.response?.localTermination === "string"
      ? turn.response.localTermination
      : undefined;
  return {
    turnId: turn.turnId,
    threadId,
    provider,
    startedAt: turn.startedAt,
    at: turn.at,
    status: turn.status,
    ...(turn.error ? { error: turn.error } : {}),
    ...(localTermination ? { localTermination } : {}),
    userText: anatomy.userInput.text,
    parts: sanitizeTurnPartsForClient(anatomy.parts),
    ...(turn.usage ? { usage: turn.usage } : {}),
  };
}

export function projectSanitizedTurns(
  threadId: string,
  provider: BackendProvider,
  records: readonly JournalRecord[],
  inflight?: InflightTurnSnapshot,
  headTurnId?: string | null,
): ProjectedTurn[] {
  const turns = resolveTurns(records, inflight);
  const hidden = hiddenTransportAttempts(turns);
  const visibleTurns = turns.filter((t) => !hidden.has(t.turnId));
  const resolvedHead =
    headTurnId === undefined
      ? (visibleTurns.at(-1)?.turnId ?? null)
      : headTurnId;
  if (resolvedHead === null) return [];

  const activePath = turnPathFromTurns(turns, resolvedHead).filter(
    (t) => !hidden.has(t.turnId),
  );

  return activePath.map((turn) => projectSingleTurn(threadId, provider, turn));
}
