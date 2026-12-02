import * as Data from "effect/Data";
import {
  assertNever,
  committedBaseCoords,
  createSchemaDecoders,
  FRAME_ROLLOVER_REASONS,
  InvalidSafeIdError,
  omitUndefined,
  projectStaticMountPolicy,
  threadTitleColumns,
  type ActiveTurnDisposition,
  type BackendProvider,
  type CodedDomainError,
  type DomainErrorCategory,
  type EntityRef,
  type FrameRolloverReason,
  type InflightTurnSnapshot,
  type JsonObject,
  type PersistedThreadSnapshot,
  type SchemaBoundaryDecoders,
  type SessionBinding,
  type Thread,
  type ThreadGateSpec,
  type ThreadMountPolicy,
  type ThreadSummarySnapshot,
  type TokenUsage,
} from "@mas-chat/protocol";

export {
  FRAME_ROLLOVER_REASONS,
  InvalidSafeIdError as InvalidSessionIdError,
  type FrameRolloverReason,
};

export const SCHEMA_VERSION_V5 = 5 as const;

export type DataDirectoryFormatState = "empty" | 5;

export const SESSION_STATE_ERROR_CODES = [
  "not_found",
  "conflict",
  "corrupt_state",
  "migration_required",
  "invalid_input",
] as const;
export type SessionStateErrorCode = (typeof SESSION_STATE_ERROR_CODES)[number];

function classifySessionStateErrorCode(code: SessionStateErrorCode): DomainErrorCategory {
  switch (code) {
    case "not_found":
      return "not_found";
    case "conflict":
    case "migration_required":
      return "conflict";
    case "corrupt_state":
      return "unprocessable";
    case "invalid_input":
      return "bad_request";
    default:
      return assertNever(code);
  }
}

export class SessionStateError
  extends Data.TaggedError("SessionStateError")<{
    readonly code: SessionStateErrorCode;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message: string, code: SessionStateErrorCode) {
    super({ code, domainCategory: classifySessionStateErrorCode(code), message });
  }
}

export class JournalCorruptionError
  extends Data.TaggedError("JournalCorruptionError")<{
    readonly cause: unknown;
    readonly code: "journal_corrupt";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(lineNumber: number, cause: unknown) {
    super({
      code: "journal_corrupt",
      domainCategory: "unprocessable",
      message: `Invalid JSONL journal record at line ${lineNumber}`,
      cause,
    });
  }
}

export const storageBoundaryDecoders: SchemaBoundaryDecoders = createSchemaDecoders((msg) => {
  throw new SessionStateError(msg, "invalid_input");
});

export function toSessionBinding(provider: string, api: string, model: string): SessionBinding {
  if (provider === "openai" && api === "responses") {
    return { provider: "openai", api: "responses", model };
  }
  if (provider === "gemini" && api === "interactions") {
    return { provider: "gemini", api: "interactions", model };
  }
  throw new SessionStateError(`Invalid persisted SessionBinding (${provider}/${api}/${model})`, "corrupt_state");
}

/**
 * Full coupled SQLite thread snapshot decoded from `state.sqlite` `threads` table.
 */
export type PersistedThreadRecord = PersistedThreadSnapshot;

declare const OWNED_CHILD_WITNESS: unique symbol;

/**
 * Unforgeable SQL-verified witness minted solely by `ThreadsRepo.getOwnedChildThread(parentId, childId)`
 * after proving `threads.parent_thread_id = parentId` in SQLite.
 */
export interface OwnedChildThreadRecord extends PersistedThreadRecord {
  readonly [OWNED_CHILD_WITNESS]: true;
  readonly parentThreadId: string;
}

export function toThreadSummarySnapshot(row: PersistedThreadRecord): ThreadSummarySnapshot {
  const { headTurnId, sealed } = committedBaseCoords(row.base);
  const { title, titleSource } = threadTitleColumns(row.titleState);
  const mountPolicy: ThreadMountPolicy = omitUndefined({
    ...projectStaticMountPolicy(row.capabilities),
    allowedRefs: row.authorizedRefs === null ? undefined : [...row.authorizedRefs].sort(),
  });
  return omitUndefined({
    threadId: row.threadId,
    parentThreadId: row.parentThreadId,
    title: title ?? undefined,
    titleSource: titleSource ?? undefined,
    objective: row.objective ?? undefined,
    binding: row.binding,
    state: row.state,
    headTurnId,
    contextStartTurnId: sealed?.startTurnId ?? null,
    seenBoardRev: sealed?.seenBoardRev ?? 0,
    mountPolicy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export interface ThreadWatchRecord {
  readonly callId: string;
  readonly createdAt: string;
  readonly deadlineAt?: string;
  readonly gate: ThreadGateSpec;
  readonly watchEpoch: number;
  readonly watcherThreadId: string;
  readonly watchId: string;
}

export interface ReconciledThreadEntry {
  readonly hydratedThread: Thread;
  readonly inflight: InflightTurnSnapshot | null;
  readonly inflightDisposition: ActiveTurnDisposition | null;
  readonly record: PersistedThreadRecord;
  readonly rolledForwardTurnId: string | null;
  readonly watch: ThreadWatchRecord | null;
}

export interface BoardSqlRevisionEntry {
  readonly author?: string;
  readonly content: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface BoardSqlRevisionState {
  readonly currentRevision: number;
  readonly history: readonly BoardSqlRevisionEntry[];
}

export type EntityEdgeRelation = "cites" | "reads" | "produces" | "updates" | "spawns";

export interface EntityEdgeRecord {
  readonly createdAt: string;
  readonly fromRef: EntityRef;
  readonly relation: EntityEdgeRelation;
  readonly toRef: EntityRef;
}

export const FRICTION_EVENT_KINDS = [
  "user_interrupt_coalesce",
  "user_interrupt_preempt",
  "user_rewind",
  "board_user_override",
  "subagent_rejected",
  "approval_rejected",
] as const;
export type FrictionEventKind = (typeof FRICTION_EVENT_KINDS)[number];

export interface FrictionEventRecord {
  readonly actorId?: string;
  readonly consumedByDreamId?: string;
  readonly createdAt: string;
  readonly detail: JsonObject;
  readonly eventId: number;
  readonly kind: FrictionEventKind;
  readonly targetRef?: EntityRef;
}

export interface UsageLedgerEntry {
  readonly createdAt: string;
  readonly dayUtc: string;
  readonly estimatedCostUsd: number;
  readonly ledgerId: number;
  readonly model: string;
  readonly provider: BackendProvider;
  readonly stepEpoch?: number;
  readonly threadId: string;
  readonly turnId?: string;
  readonly usage: TokenUsage;
}
