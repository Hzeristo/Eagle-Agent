import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, ToolActorKind } from "@mas-chat/protocol";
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

const DEFAULT_MAX_READ_LINES = 200;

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
  readonly #dirtyPaths = new Set<string>();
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
   * Idempotently initializes `memory/`, `topics/`, `inbox/`, `.dream/`,
   * neutral `MEMORY.md`, `user.md`, and seed `topics/reading-craft.md` (never overwriting user edits).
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
      validateNeutralMemoryIndex(DEFAULT_NEUTRAL_MEMORY_INDEX);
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

  async #ensureIndexDb(): Promise<MemoryIndexDb> {
    await this.initialize();
    if (!this.#indexDb) {
      const dbPath = await resolveContainedSandboxPath(this.memoryRoot, [
        ".dream",
        "memory-index.sqlite",
      ]);
      this.#indexDb = new MemoryIndexDb(dbPath);
    }
    return this.#indexDb;
  }

  async #scanDiskFiles(): Promise<
    Array<{
      absolutePath: string;
      layer: "index" | "user" | "topic" | "inbox";
      mtimeMs: number;
      relPath: string;
      size: number;
    }>
  > {
    await this.initialize();
    const found: Array<{
      absolutePath: string;
      layer: "index" | "user" | "topic" | "inbox";
      mtimeMs: number;
      relPath: string;
      size: number;
    }> = [];

    for (const top of [
      { relPath: "MEMORY.md", layer: "index" as const },
      { relPath: "user.md", layer: "user" as const },
    ]) {
      const target = await resolveMemoryFileTarget(this.memoryRoot, top.relPath);
      try {
        const info = await stat(target.absolutePath);
        if (info.isFile()) {
          found.push({
            relPath: top.relPath,
            absolutePath: target.absolutePath,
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
      { dir: "topics", layer: "topic" as const },
      { dir: "inbox", layer: "inbox" as const },
    ]) {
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
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const relPath = `${sub.dir}/${entry.name}`;
        const target = await resolveMemoryFileTarget(this.memoryRoot, relPath);
        const info = await stat(target.absolutePath);
        found.push({
          relPath,
          absolutePath: target.absolutePath,
          layer: sub.layer,
          mtimeMs: Math.trunc(info.mtimeMs),
          size: info.size,
        });
      }
    }

    return found;
  }

  async syncIndex(): Promise<MemoryIndexDb> {
    return this.#serialized(() => this.#syncIndexUnlocked());
  }

  async #syncIndexUnlocked(): Promise<MemoryIndexDb> {
    const db = await this.#ensureIndexDb();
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
      const isDirty = forceAll || this.#dirtyPaths.delete(file.relPath);
      if (
        !isDirty &&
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
        upserts.push({
          relPath: file.relPath,
          entityRef: `mem:${file.relPath}`,
          kind: parsed.kind,
          summary: parsed.summary,
          headings: parsed.headings,
          relatedRefs: parsed.relatedRefs,
          lineCount: parsed.lineCount,
          updatedAt: parsed.updatedAt,
          mtimeMs: file.mtimeMs,
          size: file.size,
          bodyText: parsed.body,
          rawContent: raw,
        });
      } else if (file.layer === "inbox") {
        const parsed = parseInboxNoteDocument(raw, file.relPath);
        upserts.push({
          relPath: file.relPath,
          entityRef: `mem:${file.relPath}`,
          kind: "inbox",
          summary: parsed.summary,
          headings: extractMarkdownHeadings(parsed.body),
          relatedRefs: parsed.relatedRefs,
          lineCount: parsed.lineCount,
          updatedAt: parsed.createdAt || isoMtime,
          mtimeMs: file.mtimeMs,
          size: file.size,
          bodyText: parsed.body,
          rawContent: raw,
        });
      } else {
        const headings = extractMarkdownHeadings(raw);
        upserts.push({
          relPath: file.relPath,
          entityRef: `mem:${file.relPath}`,
          kind: file.layer,
          summary:
            file.layer === "user"
              ? "Personal profile, durable preferences, and collaboration boundaries."
              : "Top-level neutral memory routing directory.",
          headings,
          relatedRefs: extractRelatedEntityRefs(raw, `mem:${file.relPath}`),
          lineCount: countLines(raw),
          updatedAt: isoMtime,
          mtimeMs: file.mtimeMs,
          size: file.size,
          bodyText: raw,
          rawContent: raw,
        });
      }
    }

    db.applyDiff({ removedPaths, upserts });
    return db;
  }

  /**
   * `memory.index`: returns structured overview of `MEMORY.md`, `user.md`, `topics/*.md`, and `inbox/*.md`.
   */
  async inspectIndex(): Promise<MemoryIndexOverview> {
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
        });
      }
    }

    return { memoryIndex, userProfile, topics, inbox };
  }

  /**
   * `memory.read`: reads numbered line ranges from a managed memory/rubric file.
   * Enforces strict Worker persona isolation (`actor === "worker"` can ONLY read `kind: "rubric"`
   * files explicitly listed in `allowedRefs`).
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
    await this.initialize();
    const cleanedPath = rawPath.startsWith("mem:")
      ? rawPath.slice(4)
      : rawPath;
    const target = await resolveMemoryFileTarget(this.memoryRoot, cleanedPath);
    const actor = options.actor ?? "bot";

    let raw: string;
    try {
      raw = normalizeNewlines(await readFile(target.absolutePath, "utf8"));
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        throw new MemorySandboxError(
          "not_found",
          `Memory file '${target.relPath}' does not exist`,
        );
      }
      throw error;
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

    const allLines =
      raw.endsWith("\n") ? raw.slice(0, -1).split("\n") : raw.split("\n");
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
      const db = await this.syncIndex();
      memoryHits = db.searchPanorama(cleanQueries, limit);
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
   * Never modifies or overwrites `MEMORY.md`, `user.md`, or `topics/*.md`.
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
          await writeTextExclusiveNew(target.absolutePath, markdown);
          this.#dirtyPaths.add(relPath);
          if (this.#indexDb?.isOpen) {
            await this.#syncIndexUnlocked();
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
   * Controlled consolidation API (for manual User edits & Slice 3 `DreamRunner` ONLY;
   * never exposed on the live Bot `memory` tool).
   */
  async writeManagedFile(relPath: string, rawContent: string): Promise<{
    byteLength: number;
    lineCount: number;
    path: string;
    ref: string;
  }> {
    return this.#serialized(async () => {
      await this.initialize();
      const target = await resolveMemoryFileTarget(this.memoryRoot, relPath);
      if (target.layer === "index") {
        validateNeutralMemoryIndex(rawContent);
      } else if (target.layer === "topic") {
        parseTopicDocument(rawContent, target.relPath);
      }

      const { byteLength } = await writeTextAtomically(
        target.absolutePath,
        rawContent,
      );
      this.#dirtyPaths.add(target.relPath);
      if (this.#indexDb?.isOpen) {
        await this.#syncIndexUnlocked();
      }
      return {
        path: target.relPath,
        ref: target.entityRef,
        lineCount: countLines(rawContent),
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
      this.#dirtyPaths.delete(target.relPath);
      if (this.#indexDb?.isOpen) {
        await this.#syncIndexUnlocked();
      }
    });
  }

  createSnapshot(snapshotId?: string) {
    return this.#serialized(() =>
      createMemorySnapshotBackup(this.memoryRoot, snapshotId),
    );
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
   * Builds the byte-frozen epoch memory instruction snapshot (`agent-memory-design.md` §3.1):
   * `MEMORY.md` + up to `maxInboxLines` (default 15) unmerged `inbox/` header bullets.
   */
  async buildEpochMemorySnapshot(maxInboxLines = 15): Promise<string> {
    const overview = await this.inspectIndex();
    const memoryTarget = await resolveMemoryFileTarget(
      this.memoryRoot,
      "MEMORY.md",
    );
    const memoryText = normalizeNewlines(
      await readFile(memoryTarget.absolutePath, "utf8"),
    ).trim();

    if (overview.inbox.length === 0 || maxInboxLines <= 0) {
      return `<memory_index>\n${memoryText}\n</memory_index>`;
    }

    const recentInbox = overview.inbox.slice(-maxInboxLines);
    const inboxLines = recentInbox.map(
      (item) => `- [${item.category}] \`${item.path}\`: ${item.summary}`,
    );
    const omitted = overview.inbox.length - recentInbox.length;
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
