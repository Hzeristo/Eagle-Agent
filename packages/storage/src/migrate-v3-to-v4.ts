import { copyFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { extractPlainTurnText, type SessionBinding } from "@mas-chat/protocol";
import { SessionStateError } from "./errors.js";
import { isErrorCode, writeJsonAtomically } from "./fs-atomic.js";
import {
  deriveBotSeatIdentity,
  quarantineLegacyV3Folders,
  readLegacyBoardState,
  removeStateSqliteFiles,
  scanV3Group,
  type DiscoveredV3Session,
} from "./migrate-v3-scanner.js";
import {
  inspectDataDirectoryVersion,
  SCHEMA_VERSION_V4,
  StateStore,
} from "./state-store.js";

export interface V3ToV4MigrationResult {
  readonly alreadyV4: boolean;
  readonly createdBotIds: readonly string[];
  readonly migratedEpochs: number;
  readonly migratedTurns: number;
}

export interface V3ToV4MigrationOptions {
  readonly defaultBotMaxToolRounds?: number;
  /** Optional fault-injection hook for atomic rollback verification in tests. */
  readonly onBeforeFormatSwitch?: () => Promise<void> | void;
}

/**
 * Lossless transactional migrator from `.chat-runtime-v2` Schema v3 (`sessions/*` + `index.sqlite`)
 * to Schema v4 (`bots/<botId>/epochs/<sessionId>/turns.jsonl` + `state.sqlite`).
 *
 * `format.json` (`schemaVersion: 4`) is written ONLY as the final atomic commit step (`P1-9`)
 * after all journal copies and the single SQLite transaction succeed.
 */
export async function migrateV3ToV4(
  dataDirectory: string,
  options: V3ToV4MigrationOptions = {},
): Promise<V3ToV4MigrationResult> {
  const root = path.resolve(dataDirectory);
  const version = await inspectDataDirectoryVersion(root);
  if (version === 4) {
    await quarantineLegacyV3Folders(root);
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
      "migration_required",
    );
  }

  const maxToolRounds = options.defaultBotMaxToolRounds ?? 6;
  const seenSessionIds = new Set<string>();
  const activeSessions = [
    ...(await scanV3Group(path.join(root, "sessions"), false, seenSessionIds)),
    ...(await scanV3Group(
      path.join(root, "legacy-v3", "sessions"),
      false,
      seenSessionIds,
    )),
  ];
  const archivedSessions = [
    ...(await scanV3Group(path.join(root, "archive"), true, seenSessionIds)),
    ...(await scanV3Group(
      path.join(root, "legacy-v3", "archive"),
      true,
      seenSessionIds,
    )),
  ];
  const allSessions = [...activeSessions, ...archivedSessions];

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

  const legacyBoard = await readLegacyBoardState(root);
  const boardRev = legacyBoard?.currentRevision ?? 0;
  const usedBotIds = new Set<string>();
  const createdBotIds: string[] = [];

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

  await removeStateSqliteFiles(root);
  let migratedEpochs = 0;
  let migratedTurns = 0;

  const stateStore = new StateStore(root);
  try {
    stateStore.openForV3Migration();
    stateStore.runInTransaction(() => {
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
              stateStore.recordEpochTurn(
                plan.botId,
                rec.turnId,
                sess.sessionId,
                rec.at,
              );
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
    });
  } catch (error) {
    stateStore.close();
    await removeStateSqliteFiles(root);
    throw error;
  } finally {
    stateStore.close();
  }

  if (options.onBeforeFormatSwitch) {
    await options.onBeforeFormatSwitch();
  }

  await quarantineLegacyV3Folders(root);
  await writeJsonAtomically(path.join(root, "format.json"), {
    schemaVersion: SCHEMA_VERSION_V4,
  });

  return {
    alreadyV4: false,
    createdBotIds,
    migratedEpochs,
    migratedTurns,
  };
}
