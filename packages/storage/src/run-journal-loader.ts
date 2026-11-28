import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  BackendProvider,
  InflightTurnSnapshot,
  SessionBinding,
  StoredSessionSnapshot,
  TurnCommittedRecord,
} from "@mas-chat/protocol";
import { assertSafeId, isErrorCode } from "./fs-atomic.js";
import type { JournalTurnEngine } from "./journal-turn-engine.js";
import { overlayInflightMetadata, rebuildSealedMetadata } from "./metadata.js";
import { parseInflight, parseJournal } from "./parse-journal.js";
import type { StateStore } from "./state-store.js";

export interface RunJournalLocation {
  readonly archived: boolean;
  readonly botId?: string;
  readonly directory: string;
  readonly kind: "epoch" | "job" | "ephemeral";
  readonly runId: string;
}

export interface RunTurnCommittedHookEvent {
  readonly assistantText: string;
  readonly botId?: string;
  readonly foldedThroughTurnId?: string | null;
  readonly kind: "epoch" | "job";
  readonly model: string;
  readonly provider: BackendProvider;
  readonly record: TurnCommittedRecord;
  readonly runId: string;
  readonly turnCount: number;
  readonly userText: string;
}

export interface RunJournalStoreOptions {
  readonly now?: () => Date;
  readonly onTurnCommitted?: (event: RunTurnCommittedHookEvent) => void;
  readonly stateStore: StateStore;
}

export function resolveRunJournalLocation(
  rootDirectory: string,
  stateStore: StateStore,
  ephemeralRuns: ReadonlyMap<string, string>,
  runId: string,
): RunJournalLocation {
  assertSafeId(runId);
  const ephemeralDir = ephemeralRuns.get(runId);
  if (ephemeralDir !== undefined) {
    return {
      runId,
      kind: "ephemeral",
      archived: false,
      directory: ephemeralDir,
    };
  }
  const epoch = stateStore.getEpoch(runId);
  if (epoch) {
    assertSafeId(epoch.botId);
    assertSafeId(epoch.epochId);
    return {
      runId,
      kind: "epoch",
      botId: epoch.botId,
      archived: epoch.status === "archived",
      directory: path.join(
        rootDirectory,
        "bots",
        epoch.botId,
        "epochs",
        epoch.epochId,
      ),
    };
  }
  const job = stateStore.getJob(runId);
  if (job) {
    assertSafeId(job.jobId);
    return {
      runId,
      kind: "job",
      archived: false,
      directory: path.join(rootDirectory, "jobs", job.jobId),
    };
  }
  throw Object.assign(new Error(`ENOENT: unknown v4 run '${runId}'`), {
    code: "ENOENT",
  });
}

export async function loadRunSnapshotReadOnly(
  location: RunJournalLocation,
  engine: JournalTurnEngine<RunJournalLocation>,
): Promise<{
  location: RunJournalLocation;
  snapshot: StoredSessionSnapshot;
}> {
  const { runId } = location;
  const journalPath = path.join(location.directory, "turns.jsonl");
  const inflightPath = path.join(location.directory, "inflight.json");
  const rawJournal = await readFile(journalPath, "utf8");
  const records = parseJournal(rawJournal, runId);
  const baseMetadata = rebuildSealedMetadata(runId, records);

  const active = engine.getActiveEntry(runId);
  let inflight: InflightTurnSnapshot | undefined;
  if (active) {
    active.baseMetadata = baseMetadata;
    inflight = active.snapshot;
  } else {
    const committedIds = new Set<string>();
    for (const r of records) {
      if (r.kind === "turn.committed") committedIds.add(r.turnId);
    }
    try {
      const rawInflight = await readFile(inflightPath, "utf8");
      inflight = parseInflight(
        rawInflight,
        runId,
        baseMetadata.binding.provider,
        committedIds,
      );
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
  }

  const metadata = inflight
    ? overlayInflightMetadata(baseMetadata, inflight)
    : baseMetadata;

  return {
    location,
    snapshot: {
      metadata,
      records,
      ...(inflight ? { inflight } : {}),
      archived: location.archived,
    },
  };
}

export function syncRunActiveTurnPointer(
  stateStore: StateStore,
  location: RunJournalLocation,
  turnId: string,
): void {
  if (!stateStore.isOpen || location.kind === "ephemeral") return;
  if (location.kind === "epoch") {
    stateStore.updateEpoch(location.runId, { activeTurnId: turnId });
  } else {
    stateStore.updateJob(location.runId, { activeTurnId: turnId });
  }
}

export function syncRunSealedTurnState(
  stateStore: StateStore,
  location: RunJournalLocation,
  binding: SessionBinding,
  committed: TurnCommittedRecord,
  turnCount: number,
  userText: string,
  assistantText: string,
): void {
  if (!stateStore.isOpen || location.kind === "ephemeral") return;
  if (location.kind === "epoch") {
    stateStore.updateEpoch(location.runId, {
      activeTurnId: null,
      turnCount,
      ...(committed.configuration.foldedThroughTurnId !== undefined
        ? { foldedThroughTurnId: committed.configuration.foldedThroughTurnId }
        : {}),
      updatedAt: committed.at,
    });
    if (location.botId) {
      stateStore.recordEpochTurn(
        location.botId,
        committed.turnId,
        location.runId,
        committed.at,
      );
    }
  } else {
    stateStore.updateJob(location.runId, {
      activeTurnId: null,
      turnCount,
      ...(committed.configuration.foldedThroughTurnId !== undefined
        ? { foldedThroughTurnId: committed.configuration.foldedThroughTurnId }
        : {}),
      updatedAt: committed.at,
    });
  }

  if (committed.status === "completed") {
    stateStore.indexCommittedTurn({
      ownerKind: location.kind,
      ownerId: location.runId,
      ...(location.botId ? { botId: location.botId } : {}),
      binding,
      turnId: committed.turnId,
      userText,
      assistantText,
      createdAt: committed.at,
      archived: location.archived,
    });
  }
}
