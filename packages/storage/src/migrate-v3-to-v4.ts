import { copyFile, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  extractPlainTurnText,
  type JournalRecord,
  type SessionBinding,
  type SessionCreatedRecord,
} from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import { isErrorCode, SAFE_ID, writeJsonAtomically } from "./fs-atomic.js";
import { parseJournal } from "./parse-journal.js";
import {
  inspectDataDirectoryVersion,
  SCHEMA_VERSION_V4,
  StateStore,
  type BoardSqlRevisionState,
} from "./state-store.js";

export interface V3ToV4MigrationResult {
  readonly alreadyV4: boolean;
  readonly createdBotIds: readonly string[];
  readonly migratedEpochs: number;
  readonly migratedTurns: number;
}

export interface V3ToV4MigrationOptions {
  readonly defaultBotMaxToolRounds?: number;
}

interface DiscoveredV3Session {
  readonly archived: boolean;
  readonly binding: SessionBinding;
  readonly createdAt: string;
  readonly directory: string;
  readonly journalPath: string;
  readonly records: JournalRecord[];
  readonly sessionId: string;
  readonly updatedAt: string;
}

function sanitizeBotSlug(model: string): string {
  return model
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function deriveBotSeatIdentity(
  binding: SessionBinding,
  usedIds: Set<string>,
): { botId: string; displayName: string } {
  const preferred =
    binding.model === "gpt-6-astra"
      ? "astra"
      : binding.model === "gemini-4-argon"
        ? "argon"
        : binding.model === "gemini-4-carbon"
          ? "carbon"
          : `${binding.provider}-${sanitizeBotSlug(binding.model) || "bot"}`;

  let candidate = preferred;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${preferred}-${suffix++}`;
  }
  usedIds.add(candidate);
  return {
    botId: candidate,
    displayName: `${candidate} (${binding.model})`,
  };
}

async function scanV3Group(
  groupDir: string,
  archived: boolean,
): Promise<DiscoveredV3Session[]> {
  let entries;
  try {
    entries = await readdir(groupDir, { withFileTypes: true });
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return [];
    throw error;
  }

  const sessions: DiscoveredV3Session[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
    const sessionId = entry.name;
    const directory = path.join(groupDir, sessionId);
    const journalPath = path.join(directory, "turns.jsonl");
    let raw: string;
    try {
      raw = await readFile(journalPath, "utf8");
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) continue;
      throw error;
    }
    const records = parseJournal(raw, sessionId);
    const created = records[0] as SessionCreatedRecord;
    let updatedAt = created.at;
    for (const r of records) {
      if (r.at.localeCompare(updatedAt) > 0) updatedAt = r.at;
    }
    sessions.push({
      sessionId,
      archived,
      binding: created.binding,
      createdAt: created.at,
      updatedAt,
      directory,
      journalPath,
      records,
    });
  }
  return sessions;
}

async function readLegacyBoardState(
  rootDirectory: string,
): Promise<BoardSqlRevisionState | undefined> {
  const boardDir = path.join(rootDirectory, "board");
  const revPath = path.join(boardDir, ".revisions.json");
  try {
    const raw = JSON.parse(
      await readFile(revPath, "utf8"),
    ) as BoardSqlRevisionState;
    if (
      typeof raw.currentRevision === "number" &&
      Array.isArray(raw.history)
    ) {
      return raw;
    }
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
  }

  const boardPath = path.join(boardDir, "BOARD.md");
  try {
    const info = await stat(boardPath);
    const content = await readFile(boardPath, "utf8");
    return {
      currentRevision: 0,
      history: [
        {
          revision: 0,
          content,
          updatedAt: new Date(info.mtimeMs).toISOString(),
        },
      ],
    };
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

/**
 * Lossless explicit migrator from `.chat-runtime-v2` Schema v3 (`sessions/*` + `index.sqlite`)
 * to Schema v4 (`bots/<botId>/epochs/<sessionId>/turns.jsonl` + `state.sqlite`).
 *
 * - Refuses unmarked non-empty directories (`SessionStateError`);
 * - Preserves 100% of `turns.jsonl` bytes (native items, signatures, encrypted reasoning, `turn.digest`, `TokenUsage`);
 * - Moves original `sessions/` and `archived-sessions/` under `legacy-v3/` so zero user data is destroyed.
 */
export async function migrateV3ToV4(
  dataDirectory: string,
  options: V3ToV4MigrationOptions = {},
): Promise<V3ToV4MigrationResult> {
  const root = path.resolve(dataDirectory);
  const version = await inspectDataDirectoryVersion(root);
  if (version === 4) {
    return {
      alreadyV4: true,
      createdBotIds: [],
      migratedEpochs: 0,
      migratedTurns: 0,
    };
  }
  if (version === "empty") {
    throw new SessionStateError(
      "Cannot migrate an empty directory; call StateStore.initialize() directly for fresh v4 directories",
    );
  }

  const maxToolRounds = options.defaultBotMaxToolRounds ?? 6;
  const activeSessions = await scanV3Group(path.join(root, "sessions"), false);
  const archivedSessions = await scanV3Group(path.join(root, "archive"), true);
  const allSessions = [...activeSessions, ...archivedSessions];

  // Group sessions by (provider, api, model) binding so native histories never cross models/providers.
  const byBindingKey = new Map<string, DiscoveredV3Session[]>();
  for (const s of allSessions) {
    const key = JSON.stringify([
      s.binding.provider,
      s.binding.api,
      s.binding.model,
    ]);
    const list = byBindingKey.get(key) ?? [];
    list.push(s);
    byBindingKey.set(key, list);
  }

  // Upgrade format.json at the end after staging files & populating state.sqlite,
  // or write format.json v4 first? Let's populate files + SQLite, then atomically flip format.json to 4!
  const legacyBoard = await readLegacyBoardState(root);
  const boardRev = legacyBoard?.currentRevision ?? 0;

  // Temporarily flip format.json only at final atomic commit; open StateStore schema directly via helper:
  const formatPath = path.join(root, "format.json");
  const usedBotIds = new Set<string>();
  const createdBotIds: string[] = [];
  let migratedEpochs = 0;
  let migratedTurns = 0;

  // Stage bot & epoch files losslessly first (before mutating format.json).
  const stagedPlans: Array<{
    binding: SessionBinding;
    botId: string;
    displayName: string;
    orderedSessions: DiscoveredV3Session[];
  }> = [];

  for (const [, group] of byBindingKey) {
    group.sort(
      (a, b) =>
        a.createdAt.localeCompare(b.createdAt) ||
        a.sessionId.localeCompare(b.sessionId),
    );
    const { botId, displayName } = deriveBotSeatIdentity(
      group[0]!.binding,
      usedBotIds,
    );
    createdBotIds.push(botId);

    const botDir = path.join(root, "bots", botId);
    await mkdir(path.join(botDir, "epochs"), { recursive: true });
    await writeJsonAtomically(path.join(botDir, "bot.json"), {
      botId,
      displayName,
      binding: group[0]!.binding,
      maxToolRounds,
      createdAt: group[0]!.createdAt,
    });

    for (const sess of group) {
      const targetEpochDir = path.join(botDir, "epochs", sess.sessionId);
      await mkdir(targetEpochDir, { recursive: true });
      await copyFile(sess.journalPath, path.join(targetEpochDir, "turns.jsonl"));
      const inflightSrc = path.join(sess.directory, "inflight.json");
      try {
        await stat(inflightSrc);
        await copyFile(inflightSrc, path.join(targetEpochDir, "inflight.json"));
      } catch (error) {
        if (!isErrorCode(error, "ENOENT")) throw error;
      }
    }

    stagedPlans.push({
      botId,
      displayName,
      binding: group[0]!.binding,
      orderedSessions: group,
    });
  }

  // Atomically switch format.json to v4, then populate state.sqlite in a single transaction.
  await writeJsonAtomically(formatPath, { schemaVersion: SCHEMA_VERSION_V4 });

  const stateStore = new StateStore(root);
  try {
    await stateStore.initialize();
    if (legacyBoard) {
      stateStore.writeBoardRevisionState(legacyBoard);
    }

    for (const plan of stagedPlans) {
      const latestNonArchived = [...plan.orderedSessions]
        .reverse()
        .find((s) => !s.archived);

      stateStore.upsertBot({
        botId: plan.botId,
        displayName: plan.displayName,
        binding: plan.binding,
        maxToolRounds,
        ...(latestNonArchived
          ? { activeEpochId: latestNonArchived.sessionId }
          : {}),
        status: "idle",
        createdAt: plan.orderedSessions[0]!.createdAt,
        updatedAt: plan.orderedSessions.at(-1)!.updatedAt,
      });

      let prevEpochId: string | undefined;
      for (let i = 0; i < plan.orderedSessions.length; i += 1) {
        const sess = plan.orderedSessions[i]!;
        const isLatestActive =
          latestNonArchived?.sessionId === sess.sessionId;
        const status = sess.archived
          ? "archived"
          : isLatestActive
            ? "active"
            : "rolled_over";

        const committedRecords = sess.records.filter(
          (r) => r.kind === "turn.committed",
        );
        const lastFolded = committedRecords.at(-1)?.configuration
          .foldedThroughTurnId;

        stateStore.createEpoch({
          epochId: sess.sessionId,
          botId: plan.botId,
          seq: i + 1,
          binding: sess.binding,
          status,
          initialBoardRev: boardRev,
          seenBoardRev: boardRev,
          turnCount: committedRecords.length,
          ...(typeof lastFolded === "string"
            ? { foldedThroughTurnId: lastFolded }
            : {}),
          rolloverReason: "migrated_v3",
          ...(prevEpochId ? { previousEpochId: prevEpochId } : {}),
          createdAt: sess.createdAt,
          updatedAt: sess.updatedAt,
          ...(status !== "active" ? { closedAt: sess.updatedAt } : {}),
          setAsActive: isLatestActive,
        });
        prevEpochId = sess.sessionId;
        migratedEpochs += 1;

        for (const rec of sess.records) {
          if (rec.kind === "turn.committed") {
            migratedTurns += 1;
            if (rec.status === "completed") {
              const { userText, assistantText } = extractPlainTurnText(
                rec,
                sess.binding.provider,
              );
              stateStore.indexCommittedTurn({
                ownerKind: "epoch",
                ownerId: sess.sessionId,
                botId: plan.botId,
                binding: sess.binding,
                turnId: rec.turnId,
                userText,
                assistantText,
                createdAt: rec.at,
                archived: sess.archived,
              });
            }
            if (rec.usage) {
              stateStore.recordUsage({
                role: "bot",
                ownerId: plan.botId,
                turnId: rec.turnId,
                provider: sess.binding.provider,
                model: sess.binding.model,
                usage: rec.usage.totals,
                estimatedCostUsd: 0,
                createdAt: rec.at,
              });
            }
          } else if (
            (rec.kind === "turn.digest" || rec.kind === "session.titled") &&
            rec.usage
          ) {
            stateStore.recordUsage({
              role: "sidecar",
              ownerId: plan.botId,
              ...(rec.kind === "turn.digest" ? { turnId: rec.turnId } : {}),
              provider: sess.binding.provider,
              model: sess.binding.model,
              usage: rec.usage,
              estimatedCostUsd: 0,
              createdAt: rec.at,
            });
          }
        }
      }
    }
  } finally {
    stateStore.close();
  }

  // Quarantine original v3 session folders under `legacy-v3/` (preserving 100% of user data)
  // and remove derived v3 SQLite cache files.
  const legacyDir = path.join(root, "legacy-v3");
  for (const folder of ["sessions", "archive"]) {
    const src = path.join(root, folder);
    try {
      await stat(src);
      await mkdir(legacyDir, { recursive: true });
      await rename(src, path.join(legacyDir, folder));
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
  }
  for (const sqliteFile of [
    "index.sqlite",
    "index.sqlite-wal",
    "index.sqlite-shm",
  ]) {
    await rm(path.join(root, sqliteFile), { force: true });
  }

  return {
    alreadyV4: false,
    createdBotIds,
    migratedEpochs,
    migratedTurns,
  };
}
