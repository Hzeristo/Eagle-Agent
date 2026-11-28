import {
  analyzeTurn,
  hiddenTransportAttempts,
  isErrnoCode,
  resolveTurns,
  turnPathFromTurns,
  type AssistantMessagePhase,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
  type JsonObject,
  type RunStatus,
  type SourceCitation,
  type ToolActivityDescriptor,
  type ToolStatus,
  type TurnPart,
  type TurnUsage,
} from "@mas-chat/protocol";
import type { RunJournalStore } from "@mas-chat/storage";

export type SanitizedTurnPartDto =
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

export interface ProjectedTurnDto {
  readonly at: string;
  readonly digest?: string;
  readonly epochOrRunId: string;
  readonly error?: JsonObject;
  readonly localTermination?: string;
  readonly parts: readonly SanitizedTurnPartDto[];
  readonly provider: BackendProvider;
  readonly startedAt: string;
  readonly status: RunStatus;
  readonly turnId: string;
  readonly usage?: TurnUsage;
  readonly userText: string;
}

export function sanitizeTurnPartsForClient(
  parts: readonly TurnPart[],
): SanitizedTurnPartDto[] {
  const out: SanitizedTurnPartDto[] = [];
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

export function projectSanitizedTurns(
  epochOrRunId: string,
  provider: BackendProvider,
  records: JournalRecord[],
  inflight?: InflightTurnSnapshot,
): ProjectedTurnDto[] {
  const turns = resolveTurns(records, inflight);
  const hidden = hiddenTransportAttempts(turns);
  const visibleTurns = turns.filter((t) => !hidden.has(t.turnId));
  const headTurnId = visibleTurns.at(-1)?.turnId ?? null;
  if (headTurnId === null) return [];

  const activePath = turnPathFromTurns(turns, headTurnId).filter(
    (t) => !hidden.has(t.turnId),
  );

  return activePath.map((turn) => {
    const anatomy = analyzeTurn(turn, provider);
    const localTermination =
      typeof turn.response?.localTermination === "string"
        ? turn.response.localTermination
        : undefined;
    return {
      turnId: turn.turnId,
      epochOrRunId,
      provider,
      startedAt: turn.startedAt,
      at: turn.at,
      status: turn.status,
      ...(turn.error ? { error: turn.error } : {}),
      ...(localTermination ? { localTermination } : {}),
      userText: anatomy.userInput.text,
      parts: sanitizeTurnPartsForClient(anatomy.parts),
      ...(turn.usage ? { usage: turn.usage } : {}),
      ...(turn.digest ? { digest: turn.digest } : {}),
    };
  });
}

export async function loadProjectedTurnsForRun(
  journalStore: RunJournalStore,
  runId: string,
  fallbackProvider: BackendProvider,
): Promise<ProjectedTurnDto[]> {
  try {
    const snapshot = await journalStore.inspectRun(runId);
    return projectSanitizedTurns(
      runId,
      snapshot.metadata.binding.provider,
      snapshot.records,
      snapshot.inflight,
    );
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return [];
    }
    void fallbackProvider;
    throw error;
  }
}
