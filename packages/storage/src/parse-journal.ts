import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  isJsonObject,
  JOURNAL_SCHEMA_VERSION,
  SessionBindingSchema,
  SuspendReasonSchema,
  TERMINAL_STATUSES,
  TokenUsageSchema,
  TurnUsageSchema,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
} from "@mas-chat/protocol";
import { JournalCorruptionError, SessionStateError } from "./state-types.js";

const JsonObjectSchema = Schema.Unknown.pipe(Schema.refine(isJsonObject));
const NonEmptyStr = Schema.String.check(Schema.isMinLength(1));
const SafeNonNegInt = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
);
const SafeSignedCursor = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(-1),
);
const TerminalStatusSchema = Schema.Literals(TERMINAL_STATUSES);
const InflightStatusSchema = Schema.Literals([
  "queued",
  "in_progress",
  ...TERMINAL_STATUSES,
] as const);

const LineageSchema = Schema.Struct({
  parentTurnId: Schema.NullOr(NonEmptyStr),
  fork: Schema.optional(
    Schema.Struct({
      kind: Schema.Literals([
        "edit",
        "retry",
        "coalesce",
        "transport_fallback",
      ] as const),
      sourceTurnId: NonEmptyStr,
    }),
  ),
});

const TurnCommittedPayloadSchema = Schema.Struct({
  startedAt: Schema.String,
  inputItems: Schema.Array(JsonObjectSchema),
  outputItems: Schema.Array(JsonObjectSchema),
  status: TerminalStatusSchema,
  responseId: Schema.optional(Schema.String),
  response: Schema.optional(JsonObjectSchema),
  usage: Schema.optional(TurnUsageSchema),
  error: Schema.optional(JsonObjectSchema),
  aborted: Schema.optional(Schema.Literal(true)),
});

const PendingDeferredCallSchema = Schema.Struct({
  callId: NonEmptyStr,
  reason: SuspendReasonSchema,
  deadlineAt: Schema.optional(Schema.String),
});

const InflightPayloadSchema = Schema.Struct({
  startedAt: Schema.String,
  updatedAt: Schema.String,
  status: InflightStatusSchema,
  interactionIndex: SafeNonNegInt,
  eventIndex: SafeSignedCursor,
  lastSequenceNumber: SafeSignedCursor,
  inputItems: Schema.Array(JsonObjectSchema),
  prefix: Schema.Array(JsonObjectSchema),
  reducedItems: Schema.Array(JsonObjectSchema),
  toolResults: Schema.Array(
    Schema.Struct({ callId: NonEmptyStr, item: JsonObjectSchema }),
  ),
  responseId: Schema.optional(Schema.String),
  providerEventId: Schema.optional(Schema.String),
  providerState: Schema.optional(JsonObjectSchema),
  diagnostic: Schema.optional(JsonObjectSchema),
  interactionUsages: Schema.optional(
    Schema.Array(Schema.NullOr(TokenUsageSchema)),
  ),
  pendingDeferredCall: Schema.optional(PendingDeferredCallSchema),
});

function matchesSchema<A>(schema: Schema.Decoder<A>, value: unknown): boolean {
  return Option.isSome(Schema.decodeUnknownOption(schema)(value));
}

function isValidLineage(value: unknown, turnIds: ReadonlySet<string>): boolean {
  const decoded = Schema.decodeUnknownOption(LineageSchema)(value);
  if (Option.isNone(decoded)) return false;
  const parent = decoded.value.parentTurnId;
  return parent === null || turnIds.has(parent);
}

export function isValidRunConfig(
  value: unknown,
  provider: BackendProvider,
  turnIds: ReadonlySet<string>,
): boolean {
  if (!isJsonObject(value)) return false;
  if (
    value.foldedThroughTurnId !== undefined &&
    value.foldedThroughTurnId !== null &&
    (typeof value.foldedThroughTurnId !== "string" ||
      !turnIds.has(value.foldedThroughTurnId))
  ) {
    return false;
  }
  return (
    typeof value.background === "boolean" &&
    typeof value.model === "string" &&
    value.stream === true &&
    (value.store === false ||
      (provider === "gemini" &&
        value.background === true &&
        value.store === true))
  );
}

function failCorrupt(message: string): never {
  throw new SessionStateError(message, "corrupt_state");
}

/** Sole `Effect.Schema` validation boundary for Schema v5 `turns.jsonl` (`session.created` + `turn.committed` only). */
export function parseJournal(
  text: string,
  expectedThreadId?: string,
): JournalRecord[] {
  const hasCompleteLastLine = text.length === 0 || text.endsWith("\n");
  const lines = text.split("\n");
  const records: JournalRecord[] = [];
  const turnIds = new Set<string>();
  let threadId = expectedThreadId;
  let provider: BackendProvider | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim() === "") continue;

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      if (index === lines.length - 1 && !hasCompleteLastLine) break;
      throw new JournalCorruptionError(index + 1, error);
    }

    if (!isJsonObject(value) || value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
      throw new SessionStateError(
        `Unsupported journal format (expected schemaVersion ${JOURNAL_SCHEMA_VERSION}); choose a fresh MAS_CHAT_DATA_DIR`,
        "migration_required",
      );
    }
    if (typeof value.sessionId !== "string" || typeof value.at !== "string") {
      failCorrupt("Invalid persisted record header");
    }
    threadId ??= value.sessionId;
    if (value.sessionId !== threadId) {
      failCorrupt(
        `Journal for ${threadId} contains record for ${value.sessionId}`,
      );
    }

    if (value.kind === "session.created") {
      if (records.length !== 0) failCorrupt("Duplicate thread creation record");
      const binding = Schema.decodeUnknownOption(SessionBindingSchema)(
        value.binding,
      );
      if (Option.isNone(binding)) failCorrupt("Invalid persisted session binding");
      provider = binding.value.provider;
      records.push(value as unknown as JournalRecord);
      continue;
    }

    if (records.length === 0 || provider === undefined) {
      failCorrupt(`Thread ${threadId} has no creation record`);
    }

    if (value.kind === "turn.committed") {
      if (typeof value.turnId !== "string" || !value.turnId) {
        failCorrupt("Invalid persisted turn ID");
      }
      if (turnIds.has(value.turnId)) {
        failCorrupt(`Turn ${value.turnId} has duplicate commit`);
      }
      if (!isValidLineage(value.lineage, turnIds)) {
        failCorrupt(`Turn ${value.turnId} references an unknown parent`);
      }
      if (!isValidRunConfig(value.configuration, provider, turnIds)) {
        failCorrupt("Invalid persisted request configuration");
      }
      if (!matchesSchema(TurnCommittedPayloadSchema, value)) {
        failCorrupt("Invalid persisted committed turn");
      }
      turnIds.add(value.turnId);
      records.push(value as unknown as JournalRecord);
      continue;
    }

    failCorrupt(`Unknown journal record kind ${String(value.kind)}`);
  }

  if (records.length === 0) {
    failCorrupt(`Thread ${threadId ?? "journal"} has no creation record`);
  }
  return records;
}

/** Validates an ephemeral Schema v5 `inflight.json` recovery checkpoint via `Effect.Schema`. */
export function parseInflight(
  text: string,
  expectedThreadId: string,
  provider: BackendProvider,
  committedTurnIds: ReadonlySet<string>,
): InflightTurnSnapshot | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new JournalCorruptionError(1, error);
  }

  if (!isJsonObject(value) || value.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    throw new SessionStateError(
      `Unsupported inflight format (expected schemaVersion ${JOURNAL_SCHEMA_VERSION}); choose a fresh MAS_CHAT_DATA_DIR`,
      "migration_required",
    );
  }
  if (value.sessionId !== expectedThreadId) {
    failCorrupt(
      `Inflight checkpoint for ${expectedThreadId} contains ${String(value.sessionId)}`,
    );
  }
  if (typeof value.turnId !== "string" || !value.turnId) {
    failCorrupt("Invalid persisted inflight turn ID");
  }
  if (committedTurnIds.has(value.turnId)) return undefined;
  if (!isValidLineage(value.lineage, committedTurnIds)) {
    failCorrupt(`Inflight turn ${value.turnId} references an unknown parent`);
  }
  if (!isValidRunConfig(value.configuration, provider, committedTurnIds)) {
    failCorrupt("Invalid persisted request configuration");
  }
  if (!matchesSchema(InflightPayloadSchema, value)) {
    failCorrupt("Invalid persisted inflight turn state");
  }

  return value as unknown as InflightTurnSnapshot;
}
