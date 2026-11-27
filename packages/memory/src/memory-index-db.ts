import { DatabaseSync } from "node:sqlite";

export type IndexedMemoryKind =
  | "index"
  | "user"
  | "topic"
  | "rubric"
  | "inbox";

export interface IndexedMemoryDocument {
  readonly bodyText: string;
  readonly entityRef: string;
  readonly headings: readonly string[];
  readonly kind: IndexedMemoryKind;
  readonly lineCount: number;
  readonly mtimeMs: number;
  readonly rawContent: string;
  readonly relPath: string;
  readonly relatedRefs: readonly string[];
  readonly size: number;
  readonly summary: string;
  readonly updatedAt: string;
}

export interface MemoryLineMatch {
  readonly excerpt: string;
  readonly line: number;
}

export interface MemorySearchPanoramaCard {
  readonly headings: readonly string[];
  readonly kind: IndexedMemoryKind;
  readonly lineCount: number;
  readonly matchLines: readonly MemoryLineMatch[];
  readonly matchedQueries: readonly string[];
  readonly path: string;
  readonly ref: string;
  readonly relatedRefs: readonly string[];
  readonly source: "memory";
  readonly summary: string;
  readonly updatedAt: string;
}

interface RawMemoryDbRow {
  body_text: string;
  entity_ref: string;
  headings_json: string;
  kind: IndexedMemoryKind;
  line_count: number;
  mtime_ms: number;
  raw_content: string;
  rel_path: string;
  related_refs_json: string;
  size: number;
  summary: string;
  updated_at: string;
}

const MEMORY_INDEX_SCHEMA_VERSION = "4.1";

function escapeFtsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

function escapeLikeSubstring(query: string): string {
  return `%${query.replace(/[\\%_]/g, "\\$&")}%`;
}

function clampSingleLine(text: string, maxChars = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = [...clean];
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function extractMatchingLines(
  rawContent: string,
  queries: readonly string[],
  maxMatches = 4,
): MemoryLineMatch[] {
  const loweredQueries = queries
    .map((q) => q.trim().toLowerCase())
    .filter((q) => q.length > 0);
  if (loweredQueries.length === 0) return [];

  const lines = rawContent.split("\n");
  const matches: MemoryLineMatch[] = [];
  for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
    const lineText = lines[i]!;
    const lower = lineText.toLowerCase();
    if (loweredQueries.some((q) => lower.includes(q))) {
      matches.push({
        line: i + 1,
        excerpt: clampSingleLine(lineText, 140),
      });
    }
  }
  return matches;
}

/**
 * Disposable, zero-idle-RAM `node:sqlite` (WAL + FTS5 `trigram`) derived index
 * stored at `memory/.dream/memory-index.sqlite`.
 */
export class MemoryIndexDb {
  static readonly #openInstances = new Set<MemoryIndexDb>();

  static closeAll(): void {
    for (const instance of [...MemoryIndexDb.#openInstances]) {
      instance.close();
    }
  }

  readonly #dbPath: string;
  #db: DatabaseSync | undefined;

  constructor(dbPath: string) {
    this.#dbPath = dbPath;
  }

  get isOpen(): boolean {
    return this.#db !== undefined;
  }

  close(): void {
    if (!this.#db) return;
    try {
      this.#db.close();
    } finally {
      this.#db = undefined;
      MemoryIndexDb.#openInstances.delete(this);
    }
  }

  #open(): DatabaseSync {
    if (this.#db) return this.#db;
    const db = new DatabaseSync(this.#dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
    `);
    this.#ensureSchema(db);
    this.#db = db;
    MemoryIndexDb.#openInstances.add(this);
    return db;
  }

  #ensureSchema(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const versionRow = db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get() as { value?: string } | undefined;

    if (versionRow?.value !== MEMORY_INDEX_SCHEMA_VERSION) {
      db.exec(`
        DROP TABLE IF EXISTS memory_fts;
        DROP TABLE IF EXISTS memory_files;
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_files (
        rel_path TEXT PRIMARY KEY,
        entity_ref TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        headings_json TEXT NOT NULL,
        related_refs_json TEXT NOT NULL,
        line_count INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL,
        size INTEGER NOT NULL,
        body_text TEXT NOT NULL,
        raw_content TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        rel_path UNINDEXED,
        summary,
        headings_text,
        body_text,
        tokenize = 'trigram'
      );
      INSERT INTO meta(key, value) VALUES ('schema_version', '${MEMORY_INDEX_SCHEMA_VERSION}')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    `);
  }

  /**
   * Returns currently indexed `(mtimeMs, size)` watermarks keyed by `relPath`
   * so callers only parse files whose disk metadata actually changed.
   */
  inspectWatermarks(): Map<string, { mtimeMs: number; size: number }> {
    const rows = this.#open()
      .prepare("SELECT rel_path, mtime_ms, size FROM memory_files")
      .all() as Array<{ mtime_ms: number; rel_path: string; size: number }>;
    return new Map(
      rows.map((r) => [r.rel_path, { mtimeMs: r.mtime_ms, size: r.size }]),
    );
  }

  applyDiff(options: {
    removedPaths: readonly string[];
    upserts: readonly IndexedMemoryDocument[];
  }): void {
    if (options.removedPaths.length === 0 && options.upserts.length === 0) {
      return;
    }
    const db = this.#open();
    db.exec("BEGIN IMMEDIATE");
    try {
      const delFile = db.prepare("DELETE FROM memory_files WHERE rel_path = ?");
      const delFts = db.prepare("DELETE FROM memory_fts WHERE rel_path = ?");
      const insFile = db.prepare(`
        INSERT INTO memory_files (
          rel_path, entity_ref, kind, summary, headings_json, related_refs_json,
          line_count, updated_at, mtime_ms, size, body_text, raw_content
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(rel_path) DO UPDATE SET
          entity_ref = excluded.entity_ref,
          kind = excluded.kind,
          summary = excluded.summary,
          headings_json = excluded.headings_json,
          related_refs_json = excluded.related_refs_json,
          line_count = excluded.line_count,
          updated_at = excluded.updated_at,
          mtime_ms = excluded.mtime_ms,
          size = excluded.size,
          body_text = excluded.body_text,
          raw_content = excluded.raw_content
      `);
      const insFts = db.prepare(`
        INSERT INTO memory_fts (rel_path, summary, headings_text, body_text)
        VALUES (?, ?, ?, ?)
      `);

      for (const relPath of options.removedPaths) {
        delFile.run(relPath);
        delFts.run(relPath);
      }
      for (const doc of options.upserts) {
        delFts.run(doc.relPath);
        insFile.run(
          doc.relPath,
          doc.entityRef,
          doc.kind,
          doc.summary,
          JSON.stringify(doc.headings),
          JSON.stringify(doc.relatedRefs),
          doc.lineCount,
          doc.updatedAt,
          doc.mtimeMs,
          doc.size,
          doc.bodyText,
          doc.rawContent,
        );
        insFts.run(
          doc.relPath,
          doc.summary,
          doc.headings.join(" "),
          doc.bodyText,
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Broad Panorama Search (`agent-memory-design.md` §4.2 & `LoongDoc` breadth guard):
   * - Supports 1..8 queries across CJK 1-2 char (`LIKE`) and >=3 char (`FTS5 trigram`);
   * - Never searches `MEMORY.md` router lines redundantly unless nothing else matches;
   * - Returns Top-K full-abstract panorama cards (`summary` + `headings` + `matchLines` + 1-hop `relatedRefs`).
   */
  searchPanorama(
    rawQueries: readonly string[],
    limit = 12,
  ): MemorySearchPanoramaCard[] {
    const cleanQueries = [
      ...new Set(
        rawQueries
          .map((q) => q.trim())
          .filter((q) => q.length > 0)
          .slice(0, 8),
      ),
    ];
    if (cleanQueries.length === 0) return [];

    const db = this.#open();
    const aggregated = new Map<
      string,
      { matchedQueries: Set<string>; row: RawMemoryDbRow; score: number }
    >();

    const ftsStmt = db.prepare(`
      SELECT m.*
      FROM memory_fts f
      JOIN memory_files m ON m.rel_path = f.rel_path
      WHERE memory_fts MATCH ? AND m.kind != 'index'
      LIMIT 40
    `);
    const likeStmt = db.prepare(`
      SELECT m.*
      FROM memory_files m
      WHERE m.kind != 'index'
        AND (
          m.rel_path LIKE ? ESCAPE '\\'
          OR m.summary LIKE ? ESCAPE '\\'
          OR m.headings_json LIKE ? ESCAPE '\\'
          OR m.body_text LIKE ? ESCAPE '\\'
        )
      LIMIT 40
    `);

    for (const query of cleanQueries) {
      const charCount = [...query].length;
      const rows = (
        charCount >= 3
          ? ftsStmt.all(escapeFtsPhrase(query))
          : (() => {
              const pat = escapeLikeSubstring(query);
              return likeStmt.all(pat, pat, pat, pat);
            })()
      ) as unknown as RawMemoryDbRow[];

      const lowerQ = query.toLowerCase();
      for (const row of rows) {
        let entry = aggregated.get(row.rel_path);
        if (!entry) {
          entry = { row, matchedQueries: new Set(), score: 0 };
          aggregated.set(row.rel_path, entry);
        }
        if (!entry.matchedQueries.has(query)) {
          entry.matchedQueries.add(query);
          entry.score += 10;
        }
        if (row.rel_path.toLowerCase().includes(lowerQ)) {
          entry.score += 6;
        }
        if (row.summary.toLowerCase().includes(lowerQ)) {
          entry.score += 4;
        }
      }
    }

    return [...aggregated.values()]
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.row.updated_at.localeCompare(a.row.updated_at);
      })
      .slice(0, Math.max(1, Math.min(limit, 50)))
      .map(({ row, matchedQueries }) => {
        const matchedList = [...matchedQueries];
        return {
          source: "memory" as const,
          path: row.rel_path,
          ref: row.entity_ref,
          kind: row.kind,
          summary: row.summary,
          headings: JSON.parse(row.headings_json) as string[],
          matchedQueries: matchedList,
          matchLines: extractMatchingLines(row.raw_content, matchedList, 4),
          lineCount: row.line_count,
          updatedAt: row.updated_at,
          relatedRefs: JSON.parse(row.related_refs_json) as string[],
        };
      });
  }
}
