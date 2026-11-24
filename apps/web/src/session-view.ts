import {
  classifyActiveTurn,
  resolveTurns,
  turnPathFromTurns,
  type AssistantMessagePhase,
  type BackendProvider,
  type JournalRecord,
  type ResolvedTurn,
  type RunStatus,
  type SessionForkMetadata,
  type SessionMetadata,
  type SessionTitleSource,
  type SourceCitation,
  type TurnProcessStep,
  type TurnTextProjection,
} from "@mas-chat/protocol";
import type { SessionSnapshot } from "@mas-chat/application";
import { NotFoundError } from "./http.js";

export type SessionRecovery = "attachable" | "running";

export type TurnProjector = (
  turn: ResolvedTurn,
  records: JournalRecord[],
  provider: BackendProvider,
) => TurnTextProjection;

export interface TurnVersionView {
  headTurnId: string;
  status: RunStatus;
  turnId: string;
}

export interface SessionMessageView {
  detail?: string;
  id: string;
  kind?: "status" | "process";
  partial?: boolean;
  phase?: AssistantMessagePhase;
  processSteps?: TurnProcessStep[];
  role: "user" | "assistant" | "process";
  text: string;
  citations?: SourceCitation[];
  turnId: string;
  turnStatus?: RunStatus;
  versions?: TurnVersionView[];
  versionIndex?: number;
  retryable?: boolean;
  forkable?: boolean;
}

export interface SessionView {
  canContinue: boolean;
  fork?: SessionForkMetadata;
  headTurnId: string | null;
  messages: SessionMessageView[];
  provider: BackendProvider;
  recovery?: SessionRecovery;
  sessionId: string;
  status: RunStatus;
  title?: string;
  titleSource?: SessionTitleSource;
}

export interface SessionListItem {
  archived: boolean;
  createdAt: string;
  fork?: SessionForkMetadata;
  preview?: string;
  provider: BackendProvider;
  sessionId: string;
  status: RunStatus;
  title?: string;
  titleSource?: SessionTitleSource;
  updatedAt: string;
}

function hiddenTransportAttempts(turns: readonly ResolvedTurn[]): Set<string> {
  return new Set(
    turns.flatMap((turn) =>
      turn.input.lineage?.fork?.kind === "transport_fallback"
        ? [turn.input.lineage.fork.sourceTurnId]
        : [],
    ),
  );
}

/** O(T) reverse-order computation of the latest visible descendant for every turn. */
function latestDescendantHeads(
  visibleTurns: readonly ResolvedTurn[],
): Map<string, string> {
  const byId = new Map(
    visibleTurns.map((turn) => [turn.input.turnId, turn] as const),
  );
  const latest = new Map<string, string>();
  for (let i = visibleTurns.length - 1; i >= 0; i -= 1) {
    const candidate = visibleTurns[i]!;
    const candidateId = candidate.input.turnId;
    let current: ResolvedTurn | undefined = candidate;
    while (current !== undefined) {
      const id = current.input.turnId;
      if (latest.has(id)) break;
      latest.set(id, candidateId);
      current =
        current.parentTurnId === null
          ? undefined
          : byId.get(current.parentTurnId);
    }
  }
  return latest;
}

function statusDetail(turn: ResolvedTurn): string | undefined {
  if (turn.status === "failed" && turn.failure) {
    const raw = turn.failure.error.message;
    if (typeof raw === "string" && raw.trim()) {
      const clean = raw.replace(/\s+/g, " ").trim();
      return clean.length <= 84 ? clean : `${clean.slice(0, 83)}…`;
    }
  }
  if (
    turn.status === "incomplete" &&
    turn.output?.response?.localTermination === "tool_round_limit"
  ) {
    return "已达单轮本地工具翻阅上限";
  }
  return undefined;
}

function statusNotice(status: RunStatus): string | undefined {
  switch (status) {
    case "queued":
    case "in_progress":
      return "响应尚未完成";
    case "failed":
      return "响应生成失败";
    case "incomplete":
      return "响应未完成";
    case "cancelled":
      return "响应已停止";
    default:
      return undefined;
  }
}

export function createSessionView(
  sessionId: string,
  metadata: SessionMetadata,
  records: JournalRecord[],
  selectedHeadTurnId: string | undefined,
  locallyActive: boolean,
  project: TurnProjector,
): SessionView {
  const turns = resolveTurns(records);
  const hidden = hiddenTransportAttempts(turns);
  const visibleTurns = turns.filter((turn) => !hidden.has(turn.input.turnId));
  const defaultHead = visibleTurns.at(-1)?.input.turnId ?? null;
  const headTurnId = selectedHeadTurnId ?? defaultHead;
  if (
    headTurnId !== null &&
    !visibleTurns.some((turn) => turn.input.turnId === headTurnId)
  ) {
    throw new NotFoundError(`Unknown visible turn ${headTurnId}`);
  }

  const disposition = classifyActiveTurn(metadata, turns);
  const recovery: SessionRecovery | undefined =
    metadata.activeTurnId === undefined
      ? undefined
      : locallyActive
        ? "running"
        : disposition === "attachable"
          ? "attachable"
          : undefined;

  const latestHeads = latestDescendantHeads(visibleTurns);
  const siblingsByParent = new Map<string | null, ResolvedTurn[]>();
  for (const candidate of visibleTurns) {
    const group = siblingsByParent.get(candidate.parentTurnId);
    if (group) group.push(candidate);
    else siblingsByParent.set(candidate.parentTurnId, [candidate]);
  }

  const path =
    headTurnId === null
      ? []
      : turnPathFromTurns(turns, headTurnId).filter(
          (turn) => !hidden.has(turn.input.turnId),
        );
  const messages: SessionMessageView[] = [];
  const provider = metadata.binding.provider;

  for (const turn of path) {
    const siblings = siblingsByParent.get(turn.parentTurnId) ?? [];
    const versions = siblings.map((sibling) => ({
      turnId: sibling.input.turnId,
      headTurnId: latestHeads.get(sibling.input.turnId) ?? sibling.input.turnId,
      status: sibling.status,
    }));
    const projected = project(turn, records, provider);
    messages.push({
      id: `${turn.input.turnId}:user`,
      role: "user",
      text: projected.userText,
      turnId: turn.input.turnId,
      turnStatus: turn.status,
      versions,
      versionIndex: versions.findIndex(
        (version) => version.turnId === turn.input.turnId,
      ),
      retryable:
        metadata.activeTurnId === undefined ||
        (recovery === "attachable" &&
          metadata.activeTurnId === turn.input.turnId),
      forkable:
        metadata.activeTurnId === undefined && turn.status === "completed",
    });

    if (projected.processSteps && projected.processSteps.length > 0) {
      messages.push({
        id: `${turn.input.turnId}:process`,
        kind: "process",
        role: "process",
        text: "",
        turnId: turn.input.turnId,
        turnStatus: turn.status,
        processSteps: projected.processSteps,
      });
    }

    const partial = turn.status !== "completed";
    for (const assistant of projected.assistantMessages) {
      messages.push({
        id: assistant.id,
        role: "assistant",
        phase: assistant.phase,
        text: assistant.text,
        ...(assistant.citations?.length
          ? { citations: assistant.citations }
          : {}),
        turnId: turn.input.turnId,
        ...(partial ? { partial: true } : {}),
      });
    }

    const notice = statusNotice(turn.status);
    if (notice !== undefined) {
      const detail = statusDetail(turn);
      messages.push({
        id: `${turn.input.turnId}:status`,
        kind: "status",
        role: "assistant",
        text: notice,
        ...(detail ? { detail } : {}),
        turnId: turn.input.turnId,
        turnStatus: turn.status,
      });
    }
  }

  const head = path.at(-1);
  const status = head?.status ?? "idle";
  const canSupersedeActiveHead =
    recovery === "attachable" && head?.input.turnId === metadata.activeTurnId;

  return {
    sessionId,
    provider: metadata.binding.provider,
    headTurnId,
    status,
    messages,
    canContinue: canSupersedeActiveHead || metadata.activeTurnId === undefined,
    ...(metadata.fork === undefined ? {} : { fork: metadata.fork }),
    ...(metadata.title === undefined ? {} : { title: metadata.title }),
    ...(metadata.titleSource === undefined
      ? {}
      : { titleSource: metadata.titleSource }),
    ...(recovery === undefined ? {} : { recovery }),
  };
}

/** Lightweight list-view summary: avoids projecting every turn in every session. */
export function summarizeSession(
  snapshot: SessionSnapshot,
  project: TurnProjector,
): SessionListItem {
  const { metadata, records } = snapshot;
  const turns = resolveTurns(records);
  const hidden = hiddenTransportAttempts(turns);
  const visibleTurns = turns.filter((turn) => !hidden.has(turn.input.turnId));
  const headTurn = visibleTurns.at(-1);
  const rootTurn =
    headTurn === undefined
      ? undefined
      : turnPathFromTurns(turns, headTurn.input.turnId).find(
          (turn) => !hidden.has(turn.input.turnId),
        );
  const previewTurn = metadata.fork
    ? (visibleTurns.find(
        (turn) => turn.parentTurnId === metadata.fork!.sourceTurnId,
      ) ??
      headTurn ??
      rootTurn)
    : rootTurn;
  const rawPreview = previewTurn
    ? project(previewTurn, records, metadata.binding.provider)
        .userText.trim()
        .replace(/\s+/g, " ")
    : "";

  return {
    archived: snapshot.archived,
    ...(metadata.fork === undefined ? {} : { fork: metadata.fork }),
    provider: metadata.binding.provider,
    sessionId: metadata.sessionId,
    status:
      metadata.activeTurnId !== undefined
        ? metadata.status
        : (headTurn?.status ?? "idle"),
    createdAt: metadata.createdAt,
    updatedAt: metadata.updatedAt,
    ...(metadata.title === undefined ? {} : { title: metadata.title }),
    ...(metadata.titleSource === undefined
      ? {}
      : { titleSource: metadata.titleSource }),
    ...(rawPreview === "" ? {} : { preview: rawPreview.slice(0, 96) }),
  };
}
