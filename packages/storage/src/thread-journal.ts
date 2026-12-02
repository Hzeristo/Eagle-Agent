import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  EntityRefSchema,
  JOURNAL_SCHEMA_VERSION,
  omitUndefined,
  type EntityRef,
  type InflightTurnSnapshot,
  type RunSession,
  type SessionBinding,
  type SessionCreatedRecord,
  type TurnCommittedRecord,
} from "@mas-chat/protocol";
import {
  appendAndSync,
  assertSafeId,
  isErrorCode,
  writeJsonAtomically,
} from "./fs-atomic.js";
import { parseInflight, parseJournal } from "./parse-journal.js";
import { SessionStateError } from "./state-types.js";

export interface RawInflightRecoveryMeta {
  readonly authorizedRefs: readonly EntityRef[] | null;
  readonly existsOnDisk: boolean;
  readonly stepEpoch: number;
  readonly turnId: string | null;
}

/**
 * Stateless disk manager for `<MAS_CHAT_DATA_DIR>/threads/<threadId>/{turns.jsonl, inflight.json}`.
 * Holds ZERO in-memory `#active` or `#lastSealed` caches and ZERO observer callbacks.
 */
export class ThreadJournalFiles {
  readonly rootDirectory: string;

  constructor(rootDirectory: string) {
    this.rootDirectory = path.resolve(rootDirectory);
  }

  threadDirectory(threadId: string): string {
    assertSafeId(threadId);
    return path.join(this.rootDirectory, "threads", threadId);
  }

  journalPath(threadId: string): string {
    return path.join(this.threadDirectory(threadId), "turns.jsonl");
  }

  inflightPath(threadId: string): string {
    return path.join(this.threadDirectory(threadId), "inflight.json");
  }

  async ensureCreated(threadId: string, binding: SessionBinding, createdAt: string): Promise<void> {
    assertSafeId(threadId);
    const file = this.journalPath(threadId);
    try {
      const raw = await readFile(file, "utf8");
      parseJournal(raw, threadId);
      return;
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }
    await mkdir(this.threadDirectory(threadId), { recursive: true });
    const created: SessionCreatedRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      kind: "session.created",
      sessionId: threadId,
      at: createdAt,
      binding,
    };
    await appendAndSync(file, created);
  }

  async writeInflightAtomic(threadId: string, snapshot: InflightTurnSnapshot): Promise<void> {
    assertSafeId(threadId);
    if (snapshot.sessionId !== threadId) {
      throw new SessionStateError(`Inflight snapshot sessionId '${snapshot.sessionId}' mismatches '${threadId}'`, "invalid_input");
    }
    await mkdir(this.threadDirectory(threadId), { recursive: true });
    await writeJsonAtomically(this.inflightPath(threadId), snapshot);
  }

  async removeInflight(threadId: string): Promise<void> {
    assertSafeId(threadId);
    await rm(this.inflightPath(threadId), { force: true });
  }

  /**
   * Reads raw recovery metadata (`existsOnDisk`, `turnId`, `stepEpoch`, `authorizedRefs`) directly from `inflight.json`
   * BEFORE `parseInflight` suppresses already-committed `turnId`s, preserving `authorizedRefs` and `stepEpoch` across
   * crashes between `appendCommittedTurn` / `runInTransaction` / `removeInflight`.
   */
  async peekRawInflightRecoveryMeta(threadId: string): Promise<RawInflightRecoveryMeta> {
    assertSafeId(threadId);
    let raw: string;
    try {
      raw = await readFile(this.inflightPath(threadId), "utf8");
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) {
        return { existsOnDisk: false, turnId: null, stepEpoch: 0, authorizedRefs: null };
      }
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as {
        authorizedRefs?: unknown;
        sessionId?: unknown;
        stepEpoch?: unknown;
        turnId?: unknown;
      };
      if (parsed.sessionId !== threadId) {
        return { existsOnDisk: true, turnId: null, stepEpoch: 0, authorizedRefs: null };
      }
      const stepEpoch =
        typeof parsed.stepEpoch === "number" && Number.isInteger(parsed.stepEpoch) && parsed.stepEpoch >= 1
          ? parsed.stepEpoch
          : 0;
      const turnId = typeof parsed.turnId === "string" && parsed.turnId.length > 0 ? parsed.turnId : null;
      const decodedRefs = Schema.decodeUnknownOption(Schema.NullOr(Schema.Array(EntityRefSchema)))(
        parsed.authorizedRefs ?? null,
      );
      const authorizedRefs = Option.isSome(decodedRefs) ? decodedRefs.value : null;
      return { existsOnDisk: true, turnId, stepEpoch, authorizedRefs };
    } catch {
      return { existsOnDisk: true, turnId: null, stepEpoch: 0, authorizedRefs: null };
    }
  }

  async appendCommittedTurn(threadId: string, record: TurnCommittedRecord): Promise<void> {
    assertSafeId(threadId);
    if (record.sessionId !== threadId) {
      throw new SessionStateError(`Committed turn sessionId '${record.sessionId}' mismatches '${threadId}'`, "invalid_input");
    }
    await appendAndSync(this.journalPath(threadId), record);
  }

  /** Pure CQS read: zero mkdir, zero file writes, zero RAM cache. */
  async readSession(threadId: string): Promise<RunSession> {
    assertSafeId(threadId);
    let rawJournal: string;
    try {
      rawJournal = await readFile(this.journalPath(threadId), "utf8");
    } catch (error) {
      if (isErrorCode(error, "ENOENT")) {
        throw new SessionStateError(`Thread '${threadId}' journal does not exist`, "not_found");
      }
      throw error;
    }
    const records = parseJournal(rawJournal, threadId);
    const first = records[0] as SessionCreatedRecord;
    const committedIds = new Set<string>();
    for (const r of records) {
      if (r.kind === "turn.committed") committedIds.add(r.turnId);
    }

    let inflight: InflightTurnSnapshot | undefined;
    try {
      const rawInflight = await readFile(this.inflightPath(threadId), "utf8");
      inflight = parseInflight(rawInflight, threadId, first.binding.provider, committedIds);
    } catch (error) {
      if (!isErrorCode(error, "ENOENT")) throw error;
    }

    return omitUndefined({ records, inflight });
  }
}
