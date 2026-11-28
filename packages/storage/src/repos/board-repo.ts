import { SessionStateError } from "../errors.js";
import type { SqliteKernelDb } from "../sqlite-kernel-db.js";
import {
  storageBoundaryDecoders,
  type BoardSqlRevisionState,
} from "../state-types.js";

const MAX_BOARD_REVISION_RING = 32;

export class BoardRepo {
  readonly #kernelDb: SqliteKernelDb;
  readonly #now: () => Date;

  constructor(kernelDb: SqliteKernelDb, now: () => Date) {
    this.#kernelDb = kernelDb;
    this.#now = now;
  }

  readBoardRevisionState(): BoardSqlRevisionState | undefined {
    const db = this.#kernelDb.openReadable();
    if (!db) return undefined;
    const head = db
      .prepare("SELECT current_revision FROM board_state WHERE singleton = 1")
      .get() as { current_revision: number } | undefined;
    if (!head) return undefined;

    const rows = db
      .prepare(
        "SELECT revision, content, author, updated_at FROM board_revisions ORDER BY revision ASC",
      )
      .all() as Array<{
      author: string | null;
      content: string;
      revision: number;
      updated_at: string;
    }>;

    return {
      currentRevision: Number(head.current_revision),
      history: rows.map((r) => ({
        revision: Number(r.revision),
        content: r.content,
        updatedAt: r.updated_at,
        ...(r.author ? { author: r.author } : {}),
      })),
    };
  }

  writeBoardRevisionState(
    state: BoardSqlRevisionState,
    expectedPriorRevision?: number,
  ): void {
    const validatedExpected = storageBoundaryDecoders.optSafeInt(
      expectedPriorRevision,
      "expectedPriorRevision",
      { min: 0 },
    );
    const db = this.#kernelDb.writable();
    const bounded = state.history.slice(-MAX_BOARD_REVISION_RING);
    const latest = bounded.at(-1);
    const nowIso = latest?.updatedAt ?? this.#now().toISOString();
    const headContent = latest?.content ?? "";

    this.#kernelDb.runInTransaction(() => {
      if (validatedExpected !== undefined) {
        const currentHead = db
          .prepare(
            "SELECT current_revision FROM board_state WHERE singleton = 1",
          )
          .get() as { current_revision: number } | undefined;
        const actualPrior = currentHead
          ? Number(currentHead.current_revision)
          : 0;
        if (actualPrior !== validatedExpected) {
          throw new SessionStateError(
            `Board revision conflict: expected revision ${validatedExpected}, actual ${actualPrior}`,
            "conflict",
          );
        }
        if (currentHead) {
          const updated = db
            .prepare(
              `UPDATE board_state
               SET current_revision = ?, content = ?, updated_at = ?
               WHERE singleton = 1 AND current_revision = ?`,
            )
            .run(state.currentRevision, headContent, nowIso, validatedExpected);
          if (Number(updated.changes) !== 1) {
            throw new SessionStateError(
              `Board revision conflict: expected revision ${validatedExpected}`,
              "conflict",
            );
          }
        } else {
          db.prepare(
            `INSERT INTO board_state (singleton, current_revision, content, updated_at)
             VALUES (1, ?, ?, ?)`,
          ).run(state.currentRevision, headContent, nowIso);
        }
      } else {
        db.prepare(
          `INSERT INTO board_state (singleton, current_revision, content, updated_at)
           VALUES (1, ?, ?, ?)
           ON CONFLICT(singleton) DO UPDATE SET
             current_revision = excluded.current_revision,
             content = excluded.content,
             updated_at = excluded.updated_at`,
        ).run(state.currentRevision, headContent, nowIso);
      }

      const upsertRev = db.prepare(
        `INSERT INTO board_revisions (revision, content, author, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(revision) DO UPDATE SET
           content = excluded.content,
           author = excluded.author,
           updated_at = excluded.updated_at`,
      );
      for (const entry of bounded) {
        upsertRev.run(
          entry.revision,
          entry.content,
          entry.author ?? null,
          entry.updatedAt,
        );
      }

      if (bounded.length > 0) {
        db.prepare("DELETE FROM board_revisions WHERE revision < ?").run(
          bounded[0]!.revision,
        );
      }
    });
  }

  createBoardRevisionBackend(): {
    readState(): BoardSqlRevisionState | undefined;
    writeState(
      state: BoardSqlRevisionState,
      expectedPriorRevision?: number,
    ): void;
  } {
    return {
      readState: () => this.readBoardRevisionState(),
      writeState: (state, expectedPriorRevision) =>
        this.writeBoardRevisionState(state, expectedPriorRevision),
    };
  }

  getCurrentBoardRevision(): number {
    return this.readBoardRevisionState()?.currentRevision ?? 0;
  }
}
