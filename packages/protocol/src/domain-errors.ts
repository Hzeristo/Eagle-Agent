import type {
  RecallActorKind,
  ToolActorKind,
  ToolCapabilityScope,
} from "./tool-host.js";
import type { JsonObject } from "./types.js";

/**
 * HTTP/transport-neutral semantic error taxonomy carried directly by domain exceptions
 * across Layers 0–4 so HTTP/CLI adapters map statuses via exhaustive `switch` + `assertNever`
 * without cross-layer `instanceof` coupling.
 */
export type DomainErrorCategory =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "unprocessable"
  | "rate_limited"
  | "upstream_failure";

export interface CodedDomainError extends Error {
  readonly code: string;
  readonly domainCategory: DomainErrorCategory;
}

/**
 * Compile-time exhaustiveness guard for discriminated unions and enums.
 */
export function assertNever(value: never, message?: string): never {
  throw new Error(
    message ?? `Unhandled discriminated union member: ${JSON.stringify(value)}`,
  );
}

/**
 * Bidirectional compile-time union-complete tuple builder:
 * 1. Rejects any element not assignable to `U`;
 * 2. Rejects any tuple omitting one or more members of `U` (`Exclude<U, T[number]> extends never`).
 */
export function exhaustiveTuple<U>() {
  return <const T extends readonly U[]>(
    tuple: [Exclude<U, T[number]>] extends [never]
      ? T
      : readonly ["Missing union members:", Exclude<U, T[number]>],
  ): T => tuple as T;
}

export const DOMAIN_ERROR_CATEGORIES = exhaustiveTuple<DomainErrorCategory>()([
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "payload_too_large",
  "unprocessable",
  "rate_limited",
  "upstream_failure",
]);

const DOMAIN_ERROR_CATEGORY_SET: ReadonlySet<string> = new Set<string>(
  DOMAIN_ERROR_CATEGORIES,
);

export function isCodedDomainError(err: unknown): err is CodedDomainError {
  if (!(err instanceof Error)) return false;
  const candidate = err as Partial<CodedDomainError>;
  return (
    typeof candidate.code === "string" &&
    candidate.code.length > 0 &&
    typeof candidate.domainCategory === "string" &&
    DOMAIN_ERROR_CATEGORY_SET.has(candidate.domainCategory)
  );
}

export const TOOL_CAPABILITY_SCOPES = exhaustiveTuple<ToolCapabilityScope>()([
  "public_web",
  "personal_memory",
  "working_board",
  "worker_control",
  "graph_recall",
  "local_vault_ro",
  "academic_api",
  "sandbox_artifact",
  "state_kg",
  "skill_bank",
]);

export const TOOL_ACTOR_KINDS = exhaustiveTuple<ToolActorKind>()([
  "bot",
  "worker",
  "dream",
]);

export const RECALL_ACTOR_KINDS = exhaustiveTuple<RecallActorKind>()([
  "user",
  "dream",
  "bot",
  "worker",
]);

/**
 * Only active task-executing agents (`bot` | `worker`) contribute to `recall_hit`
 * telemetry; human (`user`) inspection and `dream` consolidation reads never pollute
 * zero-hit pruning signals.
 */
export function shouldRecordRecallHit(
  actor: RecallActorKind,
): actor is "bot" | "worker" {
  return actor === "bot" || actor === "worker";
}

export type InboxCategory = "user" | "feedback" | "project" | "reference";

export const INBOX_CATEGORIES = exhaustiveTuple<InboxCategory>()([
  "user",
  "feedback",
  "project",
  "reference",
]);

export type EpochRolloverReason =
  | "idle"
  | "ceiling"
  | "manual"
  | "migrated_v3";

export const EPOCH_ROLLOVER_REASONS = exhaustiveTuple<EpochRolloverReason>()([
  "idle",
  "ceiling",
  "manual",
  "migrated_v3",
]);

export type UsageLedgerRole =
  | "bot"
  | "worker"
  | "handover"
  | "dream"
  | "sidecar";

export const USAGE_LEDGER_ROLES = exhaustiveTuple<UsageLedgerRole>()([
  "bot",
  "worker",
  "handover",
  "dream",
  "sidecar",
]);

/** Reading stopped, but the remote task still owns this turn and may be attached. */
export class RunInterruptedError extends Error implements CodedDomainError {
  readonly code = "run_interrupted" as const;
  readonly domainCategory: DomainErrorCategory = "conflict";

  constructor(readonly diagnostic: JsonObject) {
    super(String(diagnostic.message));
    this.name = "RunInterruptedError";
  }
}

export class ConsumerDetachedError extends Error implements CodedDomainError {
  readonly code = "consumer_detached" as const;
  readonly domainCategory: DomainErrorCategory = "conflict";

  constructor() {
    super("Turn event consumer detached");
    this.name = "ConsumerDetachedError";
  }
}
