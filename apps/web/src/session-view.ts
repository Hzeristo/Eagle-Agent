import {
  classifyActiveTurn,
  hiddenTransportAttempts,
  resolveTurns,
  turnPathFromTurns,
  type AssistantMessagePhase,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
  type ResolvedTurn,
  type RunStatus,
  type SessionForkMetadata,
  type SessionMetadata,
  type SessionTitleSource,
  type SourceCitation,
} from "@mas-chat/protocol";
import type { SessionListedItem } from "@mas-chat/application";
import { NotFoundError } from "./http.js";
import {
  projectTurnForWeb,
  type TurnProcessStep,
  type WebTurnProjection,
} from "./process-format.js";

export type SessionRecovery = "attachable" | "running";

export type TurnProjector = (
  turn: ResolvedTurn,
  provider: BackendProvider,
) => WebTurnProjection;

export interface TurnVersionView {
  headTurnId: string;
  status: RunStatus;
  turnId: string;
}

export interface SessionMessageView {
  citations?: SourceCitation[];
  detail?: string;
  forkable?: boolean;
  id: string;
  kind?: "status" | "process";
  phase?: AssistantMessagePhase;
  processSteps?: TurnProcessStep[];
  retryable?: boolean;
  role: "user" | "assistant" | "process";
  text: string;
  turnId: string;
  turnStatus?: RunStatus;
  versionIndex?: number;
  versions?: TurnVersionView[];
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

/** O(T) reverse-order computation of the latest visible descendant for every turn. */
function latestDescendantHeads(
  visibleTurns: readonly ResolvedTurn[],
): Map<string, string> {
  const byId = new Map(
    visibleTurns.map((turn) => [turn.turnId, turn] as const),
  );
  const latest = new Map<string, string>();
  for (let i = visibleTurns.length - 1; i >= 0; i -= 1) {
    const candidate = visibleTurns[i]!;
    const candidateId = candidate.turnId;
    let current: ResolvedTurn | undefined = candidate;
    while (current !== undefined) {
      const id = current.turnId;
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
  if (turn.status === "failed" && turn.error) {
    const raw = turn.error.message;
    if (typeof raw === "string" && raw.trim()) {
      const clean = raw.replace(/\s+/g, " ").trim();
      return clean.length <= 84 ? clean : `${clean.slice(0, 83)}…`;
    }
  }
  if (
    turn.status === "incomplete" &&
    turn.response?.localTermination === "tool_round_limit"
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
  project: TurnProjector = projectTurnForWeb,
  inflight?: InflightTurnSnapshot,
): SessionView {
  const turns = resolveTurns(records, inflight);
  const hidden = hiddenTransportAttempts(turns);
  const visibleTurns = turns.filter((turn) => !hidden.has(turn.turnId));
  const defaultHead = visibleTurns.at(-1)?.turnId ?? null;
  const headTurnId = selectedHeadTurnId ?? defaultHead;
  if (
    headTurnId !== null &&
    !visibleTurns.some((turn) => turn.turnId === headTurnId)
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
          (turn) => !hidden.has(turn.turnId),
        );
  const messages: SessionMessageView[] = [];
  const provider = metadata.binding.provider;

  for (const turn of path) {
    const siblings = siblingsByParent.get(turn.parentTurnId) ?? [];
    const versions = siblings.map((sibling) => ({
      turnId: sibling.turnId,
      headTurnId: latestHeads.get(sibling.turnId) ?? sibling.turnId,
      status: sibling.status,
    }));
    const projected = project(turn, provider);
    messages.push({
      id: `${turn.turnId}:user`,
      role: "user",
      text: projected.userText,
      turnId: turn.turnId,
      turnStatus: turn.status,
      versions,
      versionIndex: versions.findIndex(
        (version) => version.turnId === turn.turnId,
      ),
      retryable:
        metadata.activeTurnId === undefined ||
        (recovery === "attachable" && metadata.activeTurnId === turn.turnId),
      forkable:
        metadata.activeTurnId === undefined && turn.status === "completed",
    });

    if (projected.processSteps && projected.processSteps.length > 0) {
      messages.push({
        id: `${turn.turnId}:process`,
        kind: "process",
        role: "process",
        text: "",
        turnId: turn.turnId,
        turnStatus: turn.status,
        processSteps: projected.processSteps,
      });
    }

    for (const assistant of projected.assistantMessages) {
      messages.push({
        id: assistant.id,
        role: "assistant",
        phase: assistant.phase,
        text: assistant.text,
        ...(assistant.citations?.length
          ? { citations: assistant.citations }
          : {}),
        turnId: turn.turnId,
      });
    }

    const notice = statusNotice(turn.status);
    if (notice !== undefined) {
      const detail = statusDetail(turn);
      messages.push({
        id: `${turn.turnId}:status`,
        kind: "status",
        role: "assistant",
        text: notice,
        ...(detail ? { detail } : {}),
        turnId: turn.turnId,
        turnStatus: turn.status,
      });
    }
  }

  const head = path.at(-1);
  const status = head?.status ?? "idle";
  const canSupersedeActiveHead =
    recovery === "attachable" && head?.turnId === metadata.activeTurnId;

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

/** O(1) list-view summary backed directly by SQLite session index metadata. */
export function summarizeSession(summary: SessionListedItem): SessionListItem {
  return {
    archived: summary.archived,
    ...(summary.fork === undefined ? {} : { fork: summary.fork }),
    provider: summary.binding.provider,
    sessionId: summary.sessionId,
    status: summary.status,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    ...(summary.title === undefined ? {} : { title: summary.title }),
    ...(summary.titleSource === undefined
      ? {}
      : { titleSource: summary.titleSource }),
    ...(summary.preview === undefined ? {} : { preview: summary.preview }),
  };
}
