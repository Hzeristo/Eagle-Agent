import * as Data from "effect/Data";
import {
  assertNever,
  createSchemaDecoders,
  EPOCH_ROLLOVER_REASONS,
  exhaustiveTuple,
  USAGE_LEDGER_ROLES,
  type BackendProvider,
  type CodedDomainError,
  type DomainErrorCategory,
  type EntityRef,
  type EpochRolloverReason,
  type JsonObject,
  type SchemaBoundaryDecoders,
  type SessionBinding,
  type TokenUsage,
  type UsageLedgerRole,
} from "@mas-chat/protocol";

export class InvalidSessionIdError
  extends Data.TaggedError("InvalidSessionIdError")<{
    readonly code: "invalid_session_id";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(id: string) {
    super({
      code: "invalid_session_id",
      domainCategory: "bad_request",
      message: `Invalid session identifier: ${JSON.stringify(id)}`,
    });
  }
}

export type SessionStateErrorCode =
  | "not_found"
  | "conflict"
  | "corrupt_state"
  | "migration_required"
  | "turn_ownership_lost"
  | "invalid_input";

export const SESSION_STATE_ERROR_CODES =
  exhaustiveTuple<SessionStateErrorCode>()([
    "not_found",
    "conflict",
    "corrupt_state",
    "migration_required",
    "turn_ownership_lost",
    "invalid_input",
  ]);

function classifySessionStateErrorCode(
  code: SessionStateErrorCode,
): DomainErrorCategory {
  switch (code) {
    case "not_found":
      return "not_found";
    case "conflict":
    case "migration_required":
    case "turn_ownership_lost":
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
    super({
      code,
      domainCategory: classifySessionStateErrorCode(code),
      message,
    });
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

export {
  EPOCH_ROLLOVER_REASONS,
  USAGE_LEDGER_ROLES,
  type EpochRolloverReason,
  type UsageLedgerRole,
};

export const SCHEMA_VERSION_V4 = 4 as const;

export type DataDirectoryFormatState = "empty" | 3 | 4;

export type BotSeatStatus = "idle" | "running" | "failed";

export const BOT_SEAT_STATUSES = exhaustiveTuple<BotSeatStatus>()([
  "idle",
  "running",
  "failed",
]);

export interface BotRecord {
  readonly activeEpochId?: string;
  readonly binding: SessionBinding;
  readonly botId: string;
  readonly createdAt: string;
  readonly displayName: string;
  readonly maxToolRounds: number;
  readonly status: BotSeatStatus;
  readonly updatedAt: string;
  readonly workerBinding?: SessionBinding;
}

export type EpochStatus = "active" | "rolled_over" | "archived";

export const EPOCH_STATUSES = exhaustiveTuple<EpochStatus>()([
  "active",
  "rolled_over",
  "archived",
]);

export interface EpochCarryoverTurn {
  readonly assistantText: string;
  readonly turnId: string;
  readonly userText: string;
}

export interface EpochRecord {
  readonly activeTurnId?: string;
  readonly binding: SessionBinding;
  readonly botId: string;
  readonly carryover: readonly EpochCarryoverTurn[];
  readonly closedAt?: string;
  readonly createdAt: string;
  readonly epochId: string;
  readonly foldedThroughTurnId?: string;
  readonly frozenInstructions?: string;
  readonly initialBoardRev: number;
  readonly previousEpochId?: string;
  readonly rolloverReason?: EpochRolloverReason;
  readonly seenBoardRev: number;
  readonly seq: number;
  readonly status: EpochStatus;
  readonly summary?: string;
  readonly turnCount: number;
  readonly updatedAt: string;
}

export type WorkerJobStatus =
  | "queued"
  | "running"
  | "blocked"
  | "completed"
  | "incomplete"
  | "failed"
  | "cancelled";

export const WORKER_JOB_STATUSES = exhaustiveTuple<WorkerJobStatus>()([
  "queued",
  "running",
  "blocked",
  "completed",
  "incomplete",
  "failed",
  "cancelled",
]);

export type TriggerDeliveryPolicy = "notify" | "stage_silent";
export type WorkerVisibility = "standard" | "isolated";

export type DeliverableDisposition =
  | "pending"
  | "adopted"
  | "archived"
  | "dismissed";

export const DELIVERABLE_DISPOSITIONS =
  exhaustiveTuple<DeliverableDisposition>()([
    "pending",
    "adopted",
    "archived",
    "dismissed",
  ]);

export type TerminalDeliverableDisposition = Exclude<
  DeliverableDisposition,
  "pending"
>;

export const TERMINAL_DELIVERABLE_DISPOSITIONS =
  exhaustiveTuple<TerminalDeliverableDisposition>()([
    "adopted",
    "archived",
    "dismissed",
  ]);

export interface JobBrief {
  readonly allowedCapabilities?: readonly string[];
  readonly maxToolRounds?: number;
  readonly objective: string;
  readonly refs: readonly EntityRef[];
  readonly rubricRefs?: readonly EntityRef[];
  readonly scopeKeys?: readonly string[];
  readonly uncachedTokenBudget?: number;
}

export interface WorkerJobRecord {
  readonly activeTurnId?: string;
  readonly binding: SessionBinding;
  readonly blockedReason?: string;
  readonly blockerQuestion?: string;
  readonly brief: JobBrief;
  readonly completedAt?: string;
  readonly createdAt: string;
  readonly deliverableRef?: string;
  readonly deliverableSpilledChars: number;
  readonly deliverableSummary?: string;
  readonly deliveryPolicy: TriggerDeliveryPolicy;
  readonly disposition: DeliverableDisposition;
  readonly error?: JsonObject;
  readonly foldedThroughTurnId?: string;
  readonly groupId?: string;
  readonly jobId: string;
  readonly ownerBotId?: string;
  readonly seenBoardRev: number;
  readonly sourceTurnRef?: EntityRef;
  readonly startedAt?: string;
  readonly status: WorkerJobStatus;
  readonly turnCount: number;
  readonly updatedAt: string;
  readonly usage?: TokenUsage;
  readonly visibility: WorkerVisibility;
}

export type JobRecord = WorkerJobRecord;

export interface UpdateJobMetadataPatch {
  readonly activeTurnId?: string | null;
  readonly blockedReason?: string | null;
  readonly blockerQuestion?: string | null;
  readonly deliverableRef?: string | null;
  readonly deliverableSpilledChars?: number;
  readonly deliverableSummary?: string | null;
  readonly foldedThroughTurnId?: string | null;
  readonly seenBoardRev?: number;
  readonly turnCount?: number;
  readonly updatedAt?: string;
  readonly usage?: TokenUsage | null;
}

export type TerminalWorkerJobStatus = Exclude<
  WorkerJobStatus,
  "queued" | "running"
>;

export interface SettleRunningJobPatch {
  readonly activeTurnId?: null;
  readonly blockedReason?: string | null;
  readonly blockerQuestion?: string | null;
  readonly completedAt?: string;
  readonly deliverableRef?: string | null;
  readonly deliverableSpilledChars?: number;
  readonly deliverableSummary?: string | null;
  readonly error?: JsonObject | null;
  readonly status: TerminalWorkerJobStatus;
  readonly turnCount?: number;
  readonly updatedAt?: string;
  readonly usage?: TokenUsage | null;
}

export interface ListJobsOptions {
  readonly groupId?: string;
  readonly limit: number;
  readonly ownerBotId?: string;
  readonly status?: WorkerJobStatus;
  readonly statuses?: readonly WorkerJobStatus[];
}

export interface ExportJobsFilter {
  readonly groupId?: string;
  readonly ownerBotId?: string;
  readonly status?: WorkerJobStatus;
}

export type SignalSource =
  | "user"
  | "worker"
  | "board"
  | "system"
  | `sensor:${string}`;

export type SignalKind =
  | "user_message"
  | "worker_deliverable"
  | "worker_blocked"
  | "board_changed"
  | "scope_event"
  | "sensor_event";

export type SignalTargetKind = "bot" | "job" | "scope";
export type SignalStatus = "pending" | "staged" | "consumed";

export const SIGNAL_STATUSES = exhaustiveTuple<SignalStatus>()([
  "pending",
  "staged",
  "consumed",
]);

export interface SignalRecord {
  readonly consumedAt?: string;
  readonly createdAt: string;
  readonly dedupeKey?: string;
  readonly deliveryPolicy: TriggerDeliveryPolicy;
  readonly kind: SignalKind;
  readonly payload: JsonObject;
  readonly ref?: EntityRef;
  readonly signalId: number;
  readonly source: SignalSource;
  readonly status: SignalStatus;
  readonly targetId: string;
  readonly targetKind: SignalTargetKind;
}

export type SubscriberKind = "bot" | "job";

export interface SubscriptionRecord {
  readonly createdAt: string;
  readonly scopeKey: string;
  readonly subscriberId: string;
  readonly subscriberKind: SubscriberKind;
}

export type EntityEdgeRelation =
  | "spawned_by"
  | "cites"
  | "uses_rubric"
  | "delivers_to"
  | "supersedes"
  | "archives"
  | "related_to";

export interface EntityEdgeRecord {
  readonly createdAt: string;
  readonly fromRef: EntityRef;
  readonly relation: EntityEdgeRelation;
  readonly toRef: EntityRef;
}

export type FrictionEventKind =
  | "turn_coalesced"
  | "step_preempted"
  | "board_user_override"
  | "deliverable_disposition"
  | "recall_hit";

export interface FrictionEventRecord {
  readonly actorId?: string;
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
  readonly ownerId: string;
  readonly provider: BackendProvider;
  readonly role: UsageLedgerRole;
  readonly turnId?: string;
  readonly usage: TokenUsage;
}

export interface UsageRoleRollup {
  readonly cachedInputTokens: number;
  readonly callCount: number;
  readonly estimatedCostUsd: number;
  readonly inputTokens: number;
  readonly reasoningTokens: number;
  readonly role: UsageLedgerRole;
  readonly toolUseTokens: number;
  readonly totalTokens: number;
  readonly visibleOutputTokens: number;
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

export function toSessionBinding(
  provider: string,
  api: string,
  model: string,
): SessionBinding {
  if (provider === "openai") {
    return { provider: "openai", api: "responses", model };
  }
  return { provider: "gemini", api: "interactions", model };
}

export const storageBoundaryDecoders: SchemaBoundaryDecoders =
  createSchemaDecoders((message) => {
    throw new SessionStateError(message, "invalid_input");
  });
