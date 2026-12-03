import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  EntityRefSchema,
  isJsonObject,
  JOURNAL_SCHEMA_VERSION,
  RetiredWorkSchema,
  SessionBindingSchema,
  SuspendReasonSchema,
  TERMINAL_STATUSES,
  ThreadCommand,
  ThreadCommandSchema,
  TokenUsageSchema,
  WaitChannelSchema,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
} from "@mas-chat/protocol";
import { JournalCorruptionError, SessionStateError } from "./state-types.js";

const JsonObjectSchema = Schema.Unknown.pipe(Schema.refine(isJsonObject));
const NonEmptyStr = Schema.String.check(Schema.isMinLength(1));
const SafeNonNegInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const SafePosInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
const SafeSignedCursor = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(-1));
const TerminalStatusSchema = Schema.Literals(TERMINAL_STATUSES);

const LineageSchema = Schema.Struct({
  parentTurnId: Schema.NullOr(NonEmptyStr),
  fork: Schema.optional(
    Schema.Struct({
      kind: Schema.Literal("coalesce"),
      sourceTurnId: NonEmptyStr,
    }),
  ),
});

const TurnFrameCoordinatesSchema = Schema.Struct({
  startTurnId: NonEmptyStr,
  frozenInstructions: Schema.String,
  foldedThroughTurnId: Schema.NullOr(NonEmptyStr),
  seenBoardRev: SafeNonNegInt,
});

const PersistedFramePlanSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("open_fresh"),
    startTurnId: NonEmptyStr,
    frozenInstructions: Schema.String,
    seenBoardRev: SafeNonNegInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("advance_sealed"),
    startTurnId: NonEmptyStr,
    frozenInstructions: Schema.String,
    foldedThroughTurnId: Schema.NullOr(NonEmptyStr),
    seenBoardRev: SafeNonNegInt,
  }),
]);

const StepUsageRecordSchema = Schema.Struct({
  stepEpoch: SafePosInt,
  usage: TokenUsageSchema,
});

const TurnCommittedPayloadSchema = Schema.Struct({
  startedAt: Schema.String,
  frame: TurnFrameCoordinatesSchema,
  inputItems: Schema.Array(JsonObjectSchema),
  outputItems: Schema.Array(JsonObjectSchema),
  status: TerminalStatusSchema,
  responseId: Schema.optional(Schema.String),
  response: Schema.optional(JsonObjectSchema),
  stepUsages: Schema.optional(Schema.Array(StepUsageRecordSchema)),
  error: Schema.optional(JsonObjectSchema),
  aborted: Schema.optional(Schema.Literal(true)),
});

const SubmitCommandSchema = ThreadCommandSchema.pipe(
  Schema.refine(
    (cmd): cmd is Extract<ThreadCommand, { readonly _tag: "Submit" }> =>
      ThreadCommand.$is("Submit")(cmd),
  ),
);

const InflightToolResultSchema = Schema.Struct({
  callId: NonEmptyStr,
  item: JsonObjectSchema,
});

const ProviderFunctionCallSchema = Schema.Struct({
  callId: NonEmptyStr,
  itemId: NonEmptyStr,
  name: NonEmptyStr,
  rawArguments: Schema.Unknown,
  nativeCallItem: JsonObjectSchema,
});

const PersistedDraftPhaseSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("awaiting_model"),
    responseId: Schema.NullOr(NonEmptyStr),
    visibleTextEmitted: Schema.Boolean,
    reducedItems: Schema.optional(Schema.Array(JsonObjectSchema)),
  }),
  Schema.Struct({
    kind: Schema.Literal("awaiting_tools"),
    responseId: NonEmptyStr,
    pendingCalls: Schema.Array(ProviderFunctionCallSchema),
    stepItems: Schema.Array(JsonObjectSchema),
    toolResults: Schema.Array(InflightToolResultSchema),
  }),
]);

const PersistedLoopStateSchema = Schema.Struct({
  lastKey: Schema.NullOr(Schema.String),
  streak: SafeNonNegInt,
  seenCallIds: Schema.Array(Schema.String),
});

const PendingDeferredCallSchema = Schema.Struct({
  callId: NonEmptyStr,
  reason: SuspendReasonSchema,
  deadlineAt: Schema.optional(Schema.String),
  watchEpoch: Schema.optional(SafePosInt),
  parkedFollowUps: Schema.Array(SubmitCommandSchema),
});

const InflightPayloadSchema = Schema.Struct({
  startedAt: Schema.String,
  updatedAt: Schema.String,
  authorizedRefs: Schema.NullOr(Schema.Array(EntityRefSchema)),
  stepEpoch: SafePosInt,
  framePlan: PersistedFramePlanSchema,
  draftPhase: PersistedDraftPhaseSchema,
  interactionIndex: SafeNonNegInt,
  lastSequenceNumber: SafeSignedCursor,
  inputItems: Schema.Array(JsonObjectSchema),
  prefix: Schema.Array(JsonObjectSchema),
  providerEventId: Schema.optional(Schema.String),
  providerState: Schema.optional(JsonObjectSchema),
  diagnostic: Schema.optional(JsonObjectSchema),
  stepUsages: Schema.Array(StepUsageRecordSchema),
  pendingDeferredCall: Schema.optional(PendingDeferredCallSchema),
  retired: RetiredWorkSchema,
  seenDocRefs: Schema.Array(Schema.String),
  loopState: PersistedLoopStateSchema,
  pendingSteers: Schema.Array(JsonObjectSchema),
  pendingFollowUps: Schema.Array(SubmitCommandSchema),
  wchan: WaitChannelSchema,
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

function isValidFrameCoordinates(
  value: unknown,
  currentTurnId: string,
  committedTurnIds: ReadonlySet<string>,
): boolean {
  const decoded = Schema.decodeUnknownOption(TurnFrameCoordinatesSchema)(value);
  if (Option.isNone(decoded)) return false;
  const { foldedThroughTurnId, startTurnId } = decoded.value;
  if (startTurnId !== currentTurnId && !committedTurnIds.has(startTurnId)) return false;
  if (foldedThroughTurnId !== null && !committedTurnIds.has(foldedThroughTurnId)) return false;
  return true;
}

export function isValidRunConfig(
  value: unknown,
  provider: BackendProvider,
): boolean {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.background === "boolean" &&
    typeof value.model === "string" &&
    value.stream === true &&
    (value.store === false || (provider === "gemini" && value.background === true && value.store === true))
  );
}

function failCorrupt(message: string): never {
  throw new SessionStateError(message, "corrupt_state");
}

/** Sole `Effect.Schema` validation boundary for Schema v5 `turns.jsonl` (`session.created` + `turn.committed` only). */
export function parseJournal(text: string, expectedThreadId?: string): JournalRecord[] {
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
      failCorrupt(`Journal for ${threadId} contains record for ${value.sessionId}`);
    }

    if (value.kind === "session.created") {
      if (records.length !== 0) failCorrupt("Duplicate thread creation record");
      const binding = Schema.decodeUnknownOption(SessionBindingSchema)(value.binding);
      if (Option.isNone(binding)) failCorrupt("Invalid persisted session binding");
      provider = binding.value.provider;
      records.push(value as unknown as JournalRecord);
      continue;
    }

    if (records.length === 0 || provider === undefined) {
      failCorrupt(`Thread ${threadId} has no creation record`);
    }

    if (value.kind === "turn.committed") {
      if (typeof value.turnId !== "string" || !value.turnId) failCorrupt("Invalid persisted turn ID");
      if (turnIds.has(value.turnId)) failCorrupt(`Turn ${value.turnId} has duplicate commit`);
      if (!isValidLineage(value.lineage, turnIds)) failCorrupt(`Turn ${value.turnId} references an unknown parent`);
      if (!isValidRunConfig(value.configuration, provider)) failCorrupt("Invalid persisted request configuration");
      if (!matchesSchema(TurnCommittedPayloadSchema, value)) failCorrupt("Invalid persisted committed turn");
      if (!isValidFrameCoordinates(value.frame, value.turnId, turnIds)) {
        failCorrupt(`Turn ${value.turnId} has invalid self-contained frame coordinates`);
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
    failCorrupt(`Inflight checkpoint for ${expectedThreadId} contains ${String(value.sessionId)}`);
  }
  if (typeof value.turnId !== "string" || !value.turnId) failCorrupt("Invalid persisted inflight turn ID");
  if (committedTurnIds.has(value.turnId)) return undefined;
  if (!isValidLineage(value.lineage, committedTurnIds)) {
    failCorrupt(`Inflight turn ${value.turnId} references an unknown parent`);
  }
  if (!isValidRunConfig(value.configuration, provider)) {
    failCorrupt("Invalid persisted request configuration");
  }
  const decoded = Schema.decodeUnknownOption(InflightPayloadSchema)(value);
  if (Option.isNone(decoded)) failCorrupt("Invalid persisted inflight turn state");
  if (decoded.value.pendingDeferredCall !== undefined) {
    if (decoded.value.draftPhase.kind !== "awaiting_tools") {
      failCorrupt(`Suspended inflight turn ${value.turnId} must have awaiting_tools phase`);
    }
    const def = decoded.value.pendingDeferredCall;
    const isWatch = Match.value(def.reason).pipe(
      Match.tagsExhaustive({
        AwaitingThreads: () => true,
        AskingParent: () => false,
        AskingUser: () => false,
        AwaitingApproval: () => false,
      }),
    );
    if (isWatch !== (def.watchEpoch !== undefined)) {
      failCorrupt(
        `Suspended inflight turn ${value.turnId} has mismatched watchEpoch for ${def.reason._tag}`,
      );
    }
  }
  const plan = decoded.value.framePlan;
  if (plan.startTurnId !== value.turnId && !committedTurnIds.has(plan.startTurnId)) {
    failCorrupt(`Inflight turn ${value.turnId} references unknown frame startTurnId`);
  }
  if (plan.kind === "advance_sealed" && plan.foldedThroughTurnId !== null && !committedTurnIds.has(plan.foldedThroughTurnId)) {
    failCorrupt(`Inflight turn ${value.turnId} references unknown foldedThroughTurnId`);
  }

  return value as unknown as InflightTurnSnapshot;
}
