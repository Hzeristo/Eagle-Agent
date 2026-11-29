import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  isJsonObject,
  JOURNAL_SCHEMA_VERSION,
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
const TrimmedNonEmpty = Schema.String.pipe(
  Schema.refine((s): s is string => s.trim().length > 0),
);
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

const SessionBindingSchema = Schema.Union([
  Schema.Struct({
    provider: Schema.Literal("openai"),
    api: Schema.Literal("responses"),
    model: TrimmedNonEmpty,
  }),
  Schema.Struct({
    provider: Schema.Literal("gemini"),
    api: Schema.Literal("interactions"),
    model: TrimmedNonEmpty,
  }),
]);

const SessionTitledSchema = Schema.Struct({
  title: TrimmedNonEmpty.check(Schema.isMaxLength(200)),
  source: Schema.Literals(["auto", "user"] as const),
  usage: Schema.optional(TokenUsageSchema),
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

const TurnDigestSchema = Schema.Struct({
  turnId: NonEmptyStr,
  digest: TrimmedNonEmpty.check(Schema.isMaxLength(4000)),
  usage: Schema.optional(TokenUsageSchema),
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

/** Sole `Effect.Schema` validation boundary for persisted `turns.jsonl` data. */
export function parseJournal(
  text: string,
  expectedSessionId?: string,
): JournalRecord[] {
  const hasCompleteLastLine = text.length === 0 || text.endsWith("\n");
  const lines = text.split("\n");
  const records: JournalRecord[] = [];
  const turnIds = new Set<string>();
  let sessionId = expectedSessionId;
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
        "Unsupported journal format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
        "migration_required",
      );
    }
    if (typeof value.sessionId !== "string" || typeof value.at !== "string") {
      failCorrupt("Invalid persisted record header");
    }
    sessionId ??= value.sessionId;
    if (value.sessionId !== sessionId) {
      failCorrupt(
        `Journal for ${sessionId} contains record for ${value.sessionId}`,
      );
    }

    if (value.kind === "session.created") {
      if (records.length !== 0) failCorrupt("Duplicate session creation record");
      const binding = Schema.decodeUnknownOption(SessionBindingSchema)(
        value.binding,
      );
      if (Option.isNone(binding)) failCorrupt("Invalid persisted session binding");
      provider = binding.value.provider;
      records.push(value as unknown as JournalRecord);
      continue;
    }

    if (records.length === 0 || provider === undefined) {
      failCorrupt(`Session ${sessionId} has no creation record`);
    }

    if (value.kind === "session.titled") {
      if (!matchesSchema(SessionTitledSchema, value)) {
        failCorrupt("Invalid persisted session title");
      }
      records.push(value as unknown as JournalRecord);
      continue;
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

    if (value.kind === "turn.digest") {
      const digest = Schema.decodeUnknownOption(TurnDigestSchema)(value);
      if (Option.isNone(digest) || !turnIds.has(digest.value.turnId)) {
        failCorrupt("Invalid persisted turn digest");
      }
      records.push(value as unknown as JournalRecord);
      continue;
    }

    failCorrupt(`Unknown journal record kind ${String(value.kind)}`);
  }

  if (records.length === 0) {
    failCorrupt(`Session ${sessionId ?? "journal"} has no creation record`);
  }
  return records;
}

/** Validates an ephemeral `inflight.json` recovery checkpoint via `Effect.Schema`. */
export function parseInflight(
  text: string,
  expectedSessionId: string,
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
      "Unsupported inflight format; choose a new MAS_CHAT_DATA_DIR (.chat-runtime-v2)",
      "migration_required",
    );
  }
  if (value.sessionId !== expectedSessionId) {
    failCorrupt(
      `Inflight checkpoint for ${expectedSessionId} contains ${String(value.sessionId)}`,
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
