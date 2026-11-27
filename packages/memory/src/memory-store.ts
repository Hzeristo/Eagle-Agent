import { lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  EntityRef,
  JsonObject,
  SessionSearchHit,
  ToolActorKind,
  TurnSearchFilter,
} from "@mas-chat/protocol";
import { MemorySandboxError } from "./errors.js";
import {
  extractMarkdownHeadings,
  extractRelatedEntityRefs,
  formatInboxNoteMarkdown,
  parseInboxNoteDocument,
  parseTopicDocument,
  parseTopicDocumentLenient,
  sanitizeNoteSlug,
  validateNeutralMemoryIndex,
  type InboxCategory,
  type ParsedInboxNoteMetadata,
  type ParsedTopicMetadata,
  type TopicKind,
} from "./frontmatter.js";
import {
  MemoryIndexDb,
  type IndexedMemoryDocument,
  type MemorySearchPanoramaCard,
} from "./memory-index-db.js";
import {
  countLines,
  createMemorySnapshotBackup,
  isErrnoCode,
  normalizeNewlines,
  resolveContainedSandboxPath,
  resolveMemoryFileTarget,
  restoreMemorySnapshotBackup,
  writeTextAtomically,
  writeTextExclusiveNew,
} from "./sandbox-fs.js";

export interface TranscriptSearchCard {
  readonly excerpt: string;
  readonly matchedQueries: readonly string[];
  readonly ref: string;
  readonly sessionId: string;
  readonly source: "transcript";
  readonly title?: string;
  readonly turnId: string;
  readonly updatedAt: string;
}

export type TranscriptSearchPort = (
  queries: readonly string[],
  limit: number,
) => Promise<readonly TranscriptSearchCard[]> | readonly TranscriptSearchCard[];

/**
 * Pure adapter converting a `TurnRunStore` / `SessionStore` FTS turn-search function
 * into a deduplicated `TranscriptSearchPort` for `MemoryStore`.
 */
export function createTranscriptSearchPort(
  searchTurns:
    | ((
        query: string,
        filter?: TurnSearchFilter,
      ) => Promise<SessionSearchHit[]>)
    | undefined,
): TranscriptSearchPort | undefined {
  if (!searchTurns) return undefined;

  return async (
    queries: readonly string[],
    limit: number,
  ): Promise<readonly TranscriptSearchCard[]> => {
    const byTurnKey = new Map<
      string,
      { hit: SessionSearchHit; matchedQueries: Set<string> }
    >();

    for (const query of queries) {
      const hits = await searchTurns(query, { includeArchived: true, limit });
      for (const hit of hits) {
        const key = `${hit.sessionId}/${hit.turnId}`;
        let entry = byTurnKey.get(key);
        if (!entry) {
          entry = { hit, matchedQueries: new Set() };
          byTurnKey.set(key, entry);
        }
        entry.matchedQueries.add(query);
      }
    }

    return [...byTurnKey.values()]
      .slice(0, limit)
      .map(({ hit, matchedQueries }) => {
        const combined = `${hit.userText} — ${hit.assistantText}`
          .replace(/\s+/g, " ")
          .trim();
        const chars = [...combined];
        const excerpt =
          chars.length <= 160
            ? combined
            : `${chars.slice(0, 159).join("")}…`;
        return {
          source: "transcript" as const,
          ref: `turn:${hit.sessionId}/${hit.turnId}`,
          sessionId: hit.sessionId,
          turnId: hit.turnId,
          ...(hit.title ? { title: hit.title } : {}),
          excerpt,
          matchedQueries: [...matchedQueries],
          updatedAt: hit.updatedAt,
        };
      });
  };
}

export interface MemoryRecallTelemetryEvent {
  readonly actor: ToolActorKind;
  readonly kind: string;
  readonly path: string;
  readonly ref: string;
}

export interface MemoryStoreOptions {
  /** Root `<MAS_CHAT_DATA_DIR>` (memory sandbox lives at `<dataDirectory>/memory`). */
  readonly dataDirectory: string;
  readonly onRecallHit?: (event: MemoryRecallTelemetryEvent) => void;
  /** Optional path to seed `prompts/topics/reading-craft.md` on first initialization. */
  readonly seedReadingCraftPath?: string;
  /** Optional read-only port into `turns_fts` for `scope: "transcripts" | "all"`. */
  readonly transcriptSearch?: TranscriptSearchPort;
}

export interface TopicIndexEntry {
  readonly frontmatterValid: boolean;
  readonly headings: readonly string[];
  readonly kind: TopicKind;
  readonly lineCount: number;
  readonly path: string;
  readonly ref: string;
  readonly relatedRefs: readonly string[];
  readonly summary: string;
  readonly updatedAt: string;
}

export interface InboxIndexEntry {
  readonly category: InboxCategory;
  readonly createdAt: string;
  readonly lineCount: number;
  readonly path: string;
  readonly ref: string;
  readonly sourceTurnRef?: EntityRef;
  readonly summary: string;
}

export interface MemoryIndexOverview {
  readonly inbox: readonly InboxIndexEntry[];
  readonly memoryIndex: {
    readonly byteLength: number;
    readonly exists: boolean;
    readonly lineCount: number;
    readonly path: "MEMORY.md";
  };
  readonly topics: readonly TopicIndexEntry[];
  readonly userProfile: {
    readonly exists: boolean;
    readonly headings: readonly string[];
    readonly lineCount: number;
    readonly path: "user.md";
    readonly ref: "mem:user.md";
  };
}

const DEFAULT_NEUTRAL_MEMORY_INDEX = `# Memory Directory

本目录仅记录受管记忆页的议题范围与按需查阅条件，不在此直写具体个人偏好结论。

## 个人背景与协作约定
- \`user.md\` — 持续性的个人背景、工作环境与长期协作边界（涉及个人习惯或长期项目约定时查阅）。

## 领域方法论与专题页
- \`topics/reading-craft.md\` (\`rubric\`) — 文学、戏剧、诗歌与视觉小说台本的目录先行顺读核查闭环、人物当时认知边界分析法及去解释词平实白描标尺（讨论具体文学作品或台本时查阅）。
`;

const DEFAULT_USER_PROFILE = `# User Profile & Collaboration Notes

（暂无已归并的固定个人画像条目；实时对话产生的新线索先经 \`memory.note\` 记入 \`inbox/\`，由手动 \`Dream\` 审阅归并。）
`;

const SAFE_MD_STEM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const DEFAULT_MAX_READ_LINES = 200;

interface ScannedMemoryDiskFile {
  readonly absolutePath: string;
  readonly layer: "index" | "user" | "topic" | "inbox";
  readonly mtimeMs: number;
  readonly relPath: string;
  readonly size: number;
}

function buildIndexedTopicRecord(
  relPath: string,
  raw: string,
  parsed: ParsedTopicMetadata,
  mtimeMs: number,
  size: number,
): IndexedMemoryDocument {
  return {
    relPath,
    entityRef: `mem:${relPath}`,
    kind: parsed.kind,
    summary: parsed.summary,
    headings: parsed.headings,
    relatedRefs: parsed.relatedRefs,
    lineCount: parsed.lineCount,
    updatedAt: parsed.updatedAt,
    mtimeMs,
    size,
    bodyText: parsed.body,
    rawContent: raw,
  };
}

function buildIndexedInboxRecord(
  relPath: string,
  raw: string,
  parsed: ParsedInboxNoteMetadata,
  mtimeMs: number,
  size: number,
): IndexedMemoryDocument {
  const isoMtime = new Date(mtimeMs).toISOString().slice(0, 10);
  return {
    relPath,
    entityRef: `mem:${relPath}`,
    kind: "inbox",
    summary: parsed.summary,
    headings: extractMarkdownHeadings(parsed.body),
    relatedRefs: parsed.relatedRefs,
    lineCount: parsed.lineCount,
    updatedAt: parsed.createdAt || isoMtime,
    mtimeMs,
    size,
    bodyText: parsed.body,
    rawContent: raw,
  };
}

function buildIndexedTopRecord(
  relPath: "MEMORY.md" | "user.md",
  layer: "index" | "user",
  raw: string,
  mtimeMs: number,
  size: number,
): IndexedMemoryDocument {
  const isoMtime = new Date(mtimeMs).toISOString().slice(0, 10);
  return {
    relPath,
    entityRef: `mem:${relPath}`,
    kind: layer,
    summary:
      layer === "user"
        ? "Personal profile, durable preferences, and collaboration boundaries."
        : "Top-level neutral memory routing directory.",
    headings: extractMarkdownHeadings(raw),
    relatedRefs: extractRelatedEntityRefs(raw, `mem:${relPath}`),
    lineCount: countLines(raw),
    updatedAt: isoMtime,
    mtimeMs,
    size,
    bodyText: raw,
    rawContent: raw,
  };
}

export class MemoryStore {
  static closeAll(): void {
    MemoryIndexDb.closeAll();
  }

  readonly memoryRoot: string;
  readonly #seedReadingCraftPath: string | undefined;
  readonly #transcriptSearch: TranscriptSearchPort | undefined;
  readonly #onRecallHit:
    | ((event: MemoryRecallTelemetryEvent) => void)
    | undefined;
  #indexDb: MemoryIndexDb | undefined;
  #initialized = false;
  #initPromise: Promise<void> | undefined;
  #opQueue: Promise<unknown> = Promise.resolve();
  #forceFullResync = false;

  constructor(options: MemoryStoreOptions) {
    this.memoryRoot = path.resolve(options.dataDirectory, "memory");
    this.#seedReadingCraftPath = options.seedReadingCraftPath;
    this.#transcriptSearch = options.transcriptSearch;
    this.#onRecallHit = options.onRecallHit;
  }

  #serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#opQueue.then(fn, fn);
    this.#opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  close(): void {
    this.#indexDb?.close();
    this.#indexDb = undefined;
  }

  /**
   * Explicit write-side initializer: creates `memory/{topics,inbox,.dream}` and seeds
   * `MEMORY.md`, `user.md`, and `topics/reading-craft.md` without overwriting user files.
   */
  async initialize(): Promise<void> {
    if (this.#initialized) return;
    this.#initPromise ??= this.#doInitialize().finally(() => {
      this.#initPromise = undefined;
    });
    await this.#initPromise;
  }

  async #doInitialize(): Promise<void> {
    if (this.#initialized) return;

    for (const sub of ["topics", "inbox", ".dream"] as const) {
      const dirPath = await resolveContainedSandboxPath(this.memoryRoot, [sub]);
      await mkdir(dirPath, { recursive: true });
    }

    if (this.#seedReadingCraftPath) {
      const targetCraft = await resolveMemoryFileTarget(
        this.memoryRoot,
        "topics/reading-craft.md",
      );
      try {
        await stat(targetCraft.absolutePath);
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
        const seedRaw = await readFile(this.#seedReadingCraftPath, "utf8");
        parseTopicDocument(seedRaw, "topics/reading-craft.md");
        await writeTextAtomically(targetCraft.absolutePath, seedRaw);
      }
    }

    const memoryMd = await resolveMemoryFileTarget(
      this.memoryRoot,
      "MEMORY.md",
    );
    try {
      await stat(memoryMd.absolutePath);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      await writeTextAtomically(
        memoryMd.absolutePath,
        DEFAULT_NEUTRAL_MEMORY_INDEX,
      );
    }

    const userMd = await resolveMemoryFileTarget(this.memoryRoot, "user.md");
    try {
      await stat(userMd.absolutePath);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      await writeTextAtomically(userMd.absolutePath, DEFAULT_USER_PROFILE);
    }

    this.#initialized = true;
  }

  async #memoryRootExists(): Promise<boolean> {
    try {
      const rootStat = await lstat(this.memoryRoot);
      if (rootStat.isSymbolicLink()) {
        throw new MemorySandboxError(
          "path_escape",
          "Symbolic links are forbidden for managed sandbox roots",
        );
      }
      return rootStat.isDirectory();
    } catch (error) {
      if (error instanceof MemorySandboxError) throw error;
      if (isErrnoCode(error, "ENOENT")) return false;
      throw error;
    }
  }

  /**
   * Reads the built-in `reading-craft.md` seed purely in memory when `memory/` has not been
   * materialized on disk yet, preserving read-only CQS (`zero mkdir / zero file writes`).
   */
  async #readVirtualSeedCraftIfUninitialized(): Promise<string | undefined> {
    if (!this.#seedReadingCraftPath) return undefined;
    if (await this.#memoryRootExists()) return undefined;
    try {
      return normalizeNewlines(
        await readFile(this.#seedReadingCraftPath, "utf8"),
      );
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  /**
   * Pure CQS disk scanner: never calls `initialize()` or `mkdir`, and performs at most
   * one `stat` per verified regular `.md` file inside `topics/` and `inbox/`.
   */
  async #scanDiskFiles(options?: {
    onlyLayers?: ReadonlySet<"index" | "user" | "topic" | "inbox">;
  }): Promise<ScannedMemoryDiskFile[]> {
    if (!(await this.#memoryRootExists())) {
      return [];
    }

    const filter = options?.onlyLayers;
    const found: ScannedMemoryDiskFile[] = [];

    for (const top of [
      { relPath: "MEMORY.md" as const, layer: "index" as const },
      { relPath: "user.md" as const, layer: "user" as const },
    ]) {
      if (filter && !filter.has(top.layer)) continue;
      const filePath = await resolveContainedSandboxPath(this.memoryRoot, [
        top.relPath,
      ]);
      try {
        const info = await stat(filePath);
        if (info.isFile()) {
          found.push({
            relPath: top.relPath,
            absolutePath: filePath,
            layer: top.layer,
            mtimeMs: Math.trunc(info.mtimeMs),
            size: info.size,
          });
        }
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }
    }

    for (const sub of [
      { dir: "topics" as const, layer: "topic" as const },
      { dir: "inbox" as const, layer: "inbox" as const },
    ]) {
      if (filter && !filter.has(sub.layer)) continue;
      const dirPath = await resolveContainedSandboxPath(this.memoryRoot, [
        sub.dir,
      ]);
      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) continue;
        throw error;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        // `Dirent.isFile()` uses lstat semantics, rejecting symlinks without extra syscalls.
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const stem = entry.name.slice(0, -3);
        if (!SAFE_MD_STEM_RE.test(stem)) continue;
        const absolutePath = path.join(dirPath, entry.name);
        const info = await stat(absolutePath);
        found.push({
          relPath: `${sub.dir}/${entry.name}`,
          absolutePath,
          layer: sub.layer,
          mtimeMs: Math.trunc(info.mtimeMs),
          size: info.size,
        });
      }
    }

    return found;
  }

  async #openOrCreateIndexDb(): Promise<MemoryIndexDb> {
    if (!this.#indexDb) {
      const dreamDir = await resolveContainedSandboxPath(this.memoryRoot, [
        ".dream",
      ]);
      await mkdir(dreamDir, { recursive: true });
      const dbPath = await resolveContainedSandboxPath(this.memoryRoot, [
        ".dream",
        "memory-index.sqlite",
      ]);
      this.#indexDb = new MemoryIndexDb(dbPath);
    }
    return this.#indexDb;
  }

  async syncIndex(): Promise<MemoryIndexDb> {
    return this.#serialized(async () => {
      await this.initialize();
      return this.#syncIndexUnlocked();
    });
  }

  async #syncIndexUnlocked(): Promise<MemoryIndexDb> {
    const db = await this.#openOrCreateIndexDb();
    const diskFiles = await this.#scanDiskFiles();
    const watermarks = db.inspectWatermarks();
    const diskSet = new Set(diskFiles.map((f) => f.relPath));

    const removedPaths: string[] = [];
    for (const existingPath of watermarks.keys()) {
      if (!diskSet.has(existingPath)) {
        removedPaths.push(existingPath);
      }
    }

    const upserts: IndexedMemoryDocument[] = [];
    const forceAll = this.#forceFullResync;
    this.#forceFullResync = false;

    for (const file of diskFiles) {
      const prev = watermarks.get(file.relPath);
      if (
        !forceAll &&
        prev &&
        prev.mtimeMs === file.mtimeMs &&
        prev.size === file.size
      ) {
        continue;
      }
      const raw = normalizeNewlines(await readFile(file.absolutePath, "utf8"));
      const isoMtime = new Date(file.mtimeMs).toISOString().slice(0, 10);

      if (file.layer === "topic") {
        const parsed = parseTopicDocumentLenient(raw, file.relPath, isoMtime);
        upserts.push(
          buildIndexedTopicRecord(
            file.relPath,
            raw,
            parsed,
            file.mtimeMs,
            file.size,
          ),
        );
      } else if (file.layer === "inbox") {
        const parsed = parseInboxNoteDocument(raw, file.relPath);
        upserts.push(
          buildIndexedInboxRecord(
            file.relPath,
            raw,
            parsed,
            file.mtimeMs,
            file.size,
          ),
        );
      } else {
        upserts.push(
          buildIndexedTopRecord(
            file.relPath as "MEMORY.md" | "user.md",
            file.layer,
            raw,
            file.mtimeMs,
            file.size,
          ),
        );
      }
    }

    db.applyDiff({ removedPaths, upserts });
    return db;
  }

  /**
   * Pure CQS `memory.index`: never mutates disk or creates directories.
   */
  async inspectIndex(): Promise<MemoryIndexOverview> {
    await this.#opQueue;
    const diskFiles = await this.#scanDiskFiles();
    let memoryIndex = {
      path: "MEMORY.md" as const,
      exists: false,
      lineCount: 0,
      byteLength: 0,
    };
    let userProfile = {
      path: "user.md" as const,
      ref: "mem:user.md" as const,
      exists: false,
      lineCount: 0,
      headings: [] as readonly string[],
    };
    const topics: TopicIndexEntry[] = [];
    const inbox: InboxIndexEntry[] = [];

    for (const file of diskFiles) {
      const raw = normalizeNewlines(await readFile(file.absolutePath, "utf8"));
      if (file.layer === "index") {
        memoryIndex = {
          path: "MEMORY.md",
          exists: true,
          lineCount: countLines(raw),
          byteLength: Buffer.byteLength(raw, "utf8"),
        };
      } else if (file.layer === "user") {
        userProfile = {
          path: "user.md",
          ref: "mem:user.md",
          exists: true,
          lineCount: countLines(raw),
          headings: extractMarkdownHeadings(raw),
        };
      } else if (file.layer === "topic") {
        const isoMtime = new Date(file.mtimeMs).toISOString().slice(0, 10);
        const parsed = parseTopicDocumentLenient(raw, file.relPath, isoMtime);
        topics.push({
          path: file.relPath,
          ref: `mem:${file.relPath}`,
          kind: parsed.kind,
          frontmatterValid: parsed.frontmatterValid,
          summary: parsed.summary,
          headings: parsed.headings,
          lineCount: parsed.lineCount,
          updatedAt: parsed.updatedAt,
          relatedRefs: parsed.relatedRefs,
        });
      } else if (file.layer === "inbox") {
        const parsed = parseInboxNoteDocument(raw, file.relPath);
        inbox.push({
          path: file.relPath,
          ref: `mem:${file.relPath}`,
          category: parsed.category,
          createdAt:
            parsed.createdAt || new Date(file.mtimeMs).toISOString(),
          summary: parsed.summary,
          lineCount: parsed.lineCount,
          ...(parsed.sourceTurnRef
            ? { sourceTurnRef: parsed.sourceTurnRef }
            : {}),
        });
      }
    }

    if (topics.length === 0) {
      const virtualSeed = await this.#readVirtualSeedCraftIfUninitialized();
      if (virtualSeed !== undefined) {
        const parsed = parseTopicDocumentLenient(
          virtualSeed,
          "topics/reading-craft.md",
          "2026-11-27",
        );
        topics.push({
          path: "topics/reading-craft.md",
          ref: "mem:topics/reading-craft.md",
          kind: parsed.kind,
          frontmatterValid: parsed.frontmatterValid,
          summary: parsed.summary,
          headings: parsed.headings,
          lineCount: parsed.lineCount,
          updatedAt: parsed.updatedAt,
          relatedRefs: parsed.relatedRefs,
        });
      }
    }

    return { memoryIndex, userProfile, topics, inbox };
  }

  /**
   * Pure CQS `memory.read`: never mutates disk or creates directories.
   */
  async readSpan(
    rawPath: string,
    options: {
      actor?: ToolActorKind;
      allowedRefs?: ReadonlySet<string>;
      endLine?: number;
      startLine?: number;
    } = {},
  ): Promise<JsonObject> {
    await this.#opQueue;
    const cleanedPath = rawPath.startsWith("mem:")
      ? rawPath.slice(4)
      : rawPath;
    const target = await resolveMemoryFileTarget(this.memoryRoot, cleanedPath);
    const actor = options.actor ?? "bot";

    let raw: string | undefined;
    try {
      raw = normalizeNewlines(await readFile(target.absolutePath, "utf8"));
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      if (target.relPath === "topics/reading-craft.md") {
        raw = await this.#readVirtualSeedCraftIfUninitialized();
      }
    }

    if (raw === undefined) {
      throw new MemorySandboxError(
        "not_found",
        `Memory file '${target.relPath}' does not exist`,
      );
    }

    let docKind: string = target.layer;
    let summary = "";
    let relatedRefs: readonly string[] = [];

    if (target.layer === "topic") {
      const parsed = parseTopicDocumentLenient(
        raw,
        target.relPath,
        new Date().toISOString().slice(0, 10),
      );
      docKind = parsed.kind;
      summary = parsed.summary;
      relatedRefs = parsed.relatedRefs;
    } else {
      relatedRefs = extractRelatedEntityRefs(raw, target.entityRef);
    }

    if (actor === "worker") {
      if (
        docKind !== "rubric" ||
        !options.allowedRefs ||
        !options.allowedRefs.has(target.entityRef)
      ) {
        throw new MemorySandboxError(
          "capability_denied",
          `Worker cannot read '${target.relPath}': workers are restricted to authorized kind="rubric" files in rubricRefs`,
        );
      }
    }

    const allLines = raw.endsWith("\n")
      ? raw.slice(0, -1).split("\n")
      : raw.split("\n");
    const totalLines = raw.length === 0 ? 0 : allLines.length;
    const startLine = Math.max(1, Math.trunc(options.startLine ?? 1));
    const requestedEnd =
      options.endLine === undefined
        ? startLine + DEFAULT_MAX_READ_LINES - 1
        : Math.max(startLine, Math.trunc(options.endLine));
    const endLine = totalLines === 0 ? 0 : Math.min(totalLines, requestedEnd);

    const selected =
      totalLines === 0 ? [] : allLines.slice(startLine - 1, endLine);
    const numberedContent = selected
      .map((line, idx) => `${startLine + idx}: ${line}`)
      .join("\n");
    const hasMore = endLine < totalLines;

    this.#onRecallHit?.({
      path: target.relPath,
      ref: target.entityRef,
      kind: docKind,
      actor,
    });

    return {
      ok: true,
      path: target.relPath,
      ref: target.entityRef,
      document: {
        title: target.relPath,
        path: target.relPath,
        ref: target.entityRef,
        kind: docKind,
        ...(summary ? { summary } : {}),
        line_count: totalLines,
        related_refs: [...relatedRefs],
      },
      start_line: totalLines === 0 ? 0 : startLine,
      end_line: endLine,
      line_count: totalLines,
      has_more: hasMore,
      ...(hasMore ? { next_line: endLine + 1 } : {}),
      content: numberedContent,
    };
  }

  /**
   * `memory.search`: broad panorama search across `memory-index.sqlite` and optional `turns_fts`.
   * On an untouched uninitialized directory (`memory/` absent), performs zero `mkdir` / SQLite creation.
   */
  async search(
    queries: readonly string[],
    options: {
      limit?: number;
      scope?: "memory" | "transcripts" | "all";
    } = {},
  ): Promise<{
    hits: Array<MemorySearchPanoramaCard | TranscriptSearchCard>;
    memoryHits: MemorySearchPanoramaCard[];
    transcriptHits: readonly TranscriptSearchCard[];
  }> {
    const cleanQueries = queries
      .map((q) => q.trim())
      .filter((q) => q.length > 0)
      .slice(0, 8);
    if (cleanQueries.length === 0) {
      throw new MemorySandboxError(
        "invalid_arguments",
        "memory.search requires 1 to 8 non-empty query strings",
      );
    }

    const scope = options.scope ?? "all";
    const limit = Math.max(1, Math.min(options.limit ?? 12, 50));

    let memoryHits: MemorySearchPanoramaCard[] = [];
    if (scope === "memory" || scope === "all") {
      await this.#opQueue;
      if (await this.#memoryRootExists()) {
        const db = await this.#serialized(() => this.#syncIndexUnlocked());
        memoryHits = db.searchPanorama(cleanQueries, limit);
      }
    }

    let transcriptHits: readonly TranscriptSearchCard[] = [];
    if (
      (scope === "transcripts" || scope === "all") &&
      this.#transcriptSearch
    ) {
      transcriptHits = await this.#transcriptSearch(cleanQueries, limit);
    }

    return {
      hits: [...memoryHits, ...transcriptHits].slice(0, limit * 2),
      memoryHits,
      transcriptHits,
    };
  }

  /**
   * `memory.note`: live append-only inbox note writer (`memory/inbox/YYYY-MM-DD-<slug>.md`).
   * Trusts the validated note payload directly when updating open `memory-index.sqlite`
   * without re-scanning directories or re-reading the file from disk.
   */
  async appendInboxNote(options: {
    category: InboxCategory;
    content: string;
    now?: Date;
    slug: string;
    sourceSessionId?: string;
    sourceTurnId?: string;
  }): Promise<{
    category: InboxCategory;
    createdAt: string;
    path: string;
    ref: string;
  }> {
    return this.#serialized(async () => {
      await this.initialize();
      const safeSlug = sanitizeNoteSlug(options.slug);
      const now = options.now ?? new Date();
      const createdAt = now.toISOString();
      const datePrefix = createdAt.slice(0, 10);
      const markdown = formatInboxNoteMarkdown({
        category: options.category,
        content: options.content,
        createdAt,
        ...(options.sourceSessionId
          ? { sourceSessionId: options.sourceSessionId }
          : {}),
        ...(options.sourceTurnId ? { sourceTurnId: options.sourceTurnId } : {}),
      });

      for (let suffix = 1; suffix <= 99; suffix += 1) {
        const fileStem =
          suffix === 1
            ? `${datePrefix}-${safeSlug}`
            : `${datePrefix}-${safeSlug}-${suffix}`;
        const relPath = `inbox/${fileStem}.md`;
        const target = await resolveMemoryFileTarget(this.memoryRoot, relPath);
        try {
          const { byteLength, mtimeMs } = await writeTextExclusiveNew(
            target.absolutePath,
            markdown,
          );
          if (this.#indexDb?.isOpen) {
            const parsed = parseInboxNoteDocument(markdown, relPath);
            this.#indexDb.applyDiff({
              removedPaths: [],
              upserts: [
                buildIndexedInboxRecord(
                  relPath,
                  markdown,
                  parsed,
                  mtimeMs,
                  byteLength,
                ),
              ],
            });
          }
          return {
            path: relPath,
            ref: target.entityRef,
            category: options.category,
            createdAt,
          };
        } catch (error) {
          if (isErrnoCode(error, "EEXIST")) continue;
          throw error;
        }
      }

      throw new MemorySandboxError(
        "already_exists",
        `Too many inbox notes with slug '${safeSlug}' on ${datePrefix}`,
      );
    });
  }

  /**
   * Controlled consolidation API (for manual User edits & Slice 3 `DreamRunner` ONLY):
   * validates once, writes atomically, and updates open `memory-index.sqlite` directly
   * from the validated in-memory parse result without re-scanning or re-parsing disk.
   */
  async writeManagedFile(
    relPath: string,
    rawContent: string,
  ): Promise<{
    byteLength: number;
    lineCount: number;
    path: string;
    ref: string;
  }> {
    return this.#serialized(async () => {
      await this.initialize();
      const target = await resolveMemoryFileTarget(this.memoryRoot, relPath);
      const normalized = normalizeNewlines(rawContent);
      const finalRaw = normalized.endsWith("\n") ? normalized : `${normalized}\n`;

      let parsedTopic: ParsedTopicMetadata | undefined;
      if (target.layer === "index") {
        validateNeutralMemoryIndex(finalRaw);
      } else if (target.layer === "topic") {
        parsedTopic = parseTopicDocument(finalRaw, target.relPath);
      }

      const { byteLength, mtimeMs } = await writeTextAtomically(
        target.absolutePath,
        finalRaw,
      );

      if (this.#indexDb?.isOpen) {
        const doc =
          target.layer === "topic"
            ? buildIndexedTopicRecord(
                target.relPath,
                finalRaw,
                parsedTopic!,
                mtimeMs,
                byteLength,
              )
            : target.layer === "inbox"
              ? buildIndexedInboxRecord(
                  target.relPath,
                  finalRaw,
                  parseInboxNoteDocument(finalRaw, target.relPath),
                  mtimeMs,
                  byteLength,
                )
              : buildIndexedTopRecord(
                  target.relPath as "MEMORY.md" | "user.md",
                  target.layer,
                  finalRaw,
                  mtimeMs,
                  byteLength,
                );
        this.#indexDb.applyDiff({ removedPaths: [], upserts: [doc] });
      }

      return {
        path: target.relPath,
        ref: target.entityRef,
        lineCount: parsedTopic ? parsedTopic.lineCount : countLines(finalRaw),
        byteLength,
      };
    });
  }

  async removeInboxNote(relPath: string): Promise<void> {
    return this.#serialized(async () => {
      await this.initialize();
      const target = await resolveMemoryFileTarget(this.memoryRoot, relPath);
      if (target.layer !== "inbox") {
        throw new MemorySandboxError(
          "forbidden_target",
          `removeInboxNote only operates on 'inbox/*.md' (got '${relPath}')`,
        );
      }
      await rm(target.absolutePath, { force: true });
      if (this.#indexDb?.isOpen) {
        this.#indexDb.applyDiff({
          removedPaths: [target.relPath],
          upserts: [],
        });
      }
    });
  }

  createSnapshot(snapshotId?: string) {
    return this.#serialized(async () => {
      await this.initialize();
      return createMemorySnapshotBackup(this.memoryRoot, snapshotId);
    });
  }

  async restoreSnapshot(snapshotId: string): Promise<void> {
    return this.#serialized(async () => {
      await restoreMemorySnapshotBackup(this.memoryRoot, snapshotId);
      this.#forceFullResync = true;
      if (this.#indexDb?.isOpen) {
        await this.#syncIndexUnlocked();
      }
    });
  }

  /**
   * Pure CQS epoch memory instruction snapshot (`agent-memory-design.md` §3.1):
   * reads `MEMORY.md` once and scans only `inbox/*.md` without touching `user.md` or `topics/*.md`.
   */
  async buildEpochMemorySnapshot(maxInboxLines = 15): Promise<string> {
    await this.#opQueue;
    let memoryText = DEFAULT_NEUTRAL_MEMORY_INDEX.trim();
    if (await this.#memoryRootExists()) {
      const memoryTarget = await resolveContainedSandboxPath(this.memoryRoot, [
        "MEMORY.md",
      ]);
      try {
        memoryText = normalizeNewlines(
          await readFile(memoryTarget, "utf8"),
        ).trim();
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }
    }

    if (maxInboxLines <= 0) {
      return `<memory_index>\n${memoryText}\n</memory_index>`;
    }

    const inboxFiles = await this.#scanDiskFiles({
      onlyLayers: new Set(["inbox"]),
    });
    if (inboxFiles.length === 0) {
      return `<memory_index>\n${memoryText}\n</memory_index>`;
    }

    const recentFiles = inboxFiles.slice(-maxInboxLines);
    const inboxLines: string[] = [];
    for (const file of recentFiles) {
      const raw = normalizeNewlines(await readFile(file.absolutePath, "utf8"));
      const parsed = parseInboxNoteDocument(raw, file.relPath);
      inboxLines.push(`- [${parsed.category}] \`${file.relPath}\`: ${parsed.summary}`);
    }
    const omitted = inboxFiles.length - recentFiles.length;
    if (omitted > 0) {
      inboxLines.push(`- (... +${omitted} earlier inbox notes via memory.index)`);
    }

    return [
      "<memory_index>",
      memoryText,
      "",
      "## Unconsolidated Inbox Notes",
      ...inboxLines,
      "</memory_index>",
    ].join("\n");
  }
}
