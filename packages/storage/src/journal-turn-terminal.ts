import {
  JOURNAL_SCHEMA_VERSION,
  stripRedundantResponseItems,
  type JsonObject,
  type SessionMetadata,
  type TurnOutputCommit,
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import {
  sealActiveJournalTurn,
  type ActiveJournalTurn,
  type JournalTurnEngineAdapter,
} from "./journal-turn-sealer.js";

export async function commitJournalTurnOutput<TContext>(
  adapter: JournalTurnEngineAdapter<TContext>,
  activeMap: Map<string, ActiveJournalTurn<TContext>>,
  id: string,
  turnId: string,
  entry: ActiveJournalTurn<TContext>,
  output: TurnOutputCommit,
  now: Date,
): Promise<SessionMetadata> {
  const current = entry.snapshot;
  if (
    output.interactionIndex !== undefined &&
    output.interactionIndex !== current.interactionIndex
  ) {
    throw new SessionStateError(
      "Output commit lost interaction ownership",
      "turn_ownership_lost",
    );
  }
  const responseId = output.responseId ?? current.responseId;
  const slimResponse = stripRedundantResponseItems(output.response);
  return sealActiveJournalTurn(
    adapter,
    activeMap,
    id,
    entry,
    {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "turn.committed",
      sessionId: id,
      turnId,
      startedAt: current.startedAt,
      at: (output.now ?? now).toISOString(),
      lineage: current.lineage,
      configuration: current.configuration,
      inputItems: current.inputItems,
      status: output.status,
      outputItems: output.items,
      ...(responseId === undefined ? {} : { responseId }),
      ...(slimResponse === undefined ? {} : { response: slimResponse }),
      ...(current.diagnostic === undefined
        ? {}
        : { error: current.diagnostic }),
    },
    output.usage,
  );
}

export async function sealStoppedJournalTurn<TContext>(
  adapter: JournalTurnEngineAdapter<TContext>,
  activeMap: Map<string, ActiveJournalTurn<TContext>>,
  id: string,
  turnId: string,
  entry: ActiveJournalTurn<TContext>,
  now: Date,
): Promise<SessionMetadata> {
  const current = entry.snapshot;
  const partialItems = [
    ...current.prefix,
    ...current.reducedItems,
    ...current.toolResults.map((tool) => tool.item),
  ];
  return sealActiveJournalTurn(adapter, activeMap, id, entry, {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: "turn.committed",
    sessionId: id,
    turnId,
    startedAt: current.startedAt,
    at: now.toISOString(),
    lineage: current.lineage,
    configuration: current.configuration,
    inputItems: current.inputItems,
    status: "cancelled",
    outputItems: partialItems,
    response: { localStop: true },
    ...(current.responseId === undefined
      ? {}
      : { responseId: current.responseId }),
  });
}

export async function sealAbortedJournalTurn<TContext>(
  adapter: JournalTurnEngineAdapter<TContext>,
  activeMap: Map<string, ActiveJournalTurn<TContext>>,
  id: string,
  turnId: string,
  entry: ActiveJournalTurn<TContext>,
  error: JsonObject,
  now: Date,
): Promise<SessionMetadata> {
  const current = entry.snapshot;
  if (current.responseId !== undefined) {
    throw new SessionStateError(
      `Cannot abort ${turnId} after response ${current.responseId} was created`,
      "conflict",
    );
  }
  return sealActiveJournalTurn(adapter, activeMap, id, entry, {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: "turn.committed",
    sessionId: id,
    turnId,
    startedAt: current.startedAt,
    at: now.toISOString(),
    lineage: current.lineage,
    configuration: current.configuration,
    inputItems: current.inputItems,
    status: "failed",
    outputItems: [],
    error,
    aborted: true,
  });
}

export async function sealFailedJournalTurn<TContext>(
  adapter: JournalTurnEngineAdapter<TContext>,
  activeMap: Map<string, ActiveJournalTurn<TContext>>,
  id: string,
  turnId: string,
  entry: ActiveJournalTurn<TContext>,
  error: JsonObject,
  now: Date,
): Promise<SessionMetadata> {
  const current = entry.snapshot;
  const partialItems = [
    ...current.prefix,
    ...current.reducedItems,
    ...current.toolResults.map((tool) => tool.item),
  ];
  return sealActiveJournalTurn(adapter, activeMap, id, entry, {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    kind: "turn.committed",
    sessionId: id,
    turnId,
    startedAt: current.startedAt,
    at: now.toISOString(),
    lineage: current.lineage,
    configuration: current.configuration,
    inputItems: current.inputItems,
    status: "failed",
    outputItems: partialItems,
    error,
    ...(current.responseId === undefined
      ? {}
      : { responseId: current.responseId }),
  });
}
