import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  isErrnoCode,
  RECALL_ACTOR_KINDS,
  shouldRecordRecallHit,
  type JsonObject,
  type RecallActorKind,
} from "@mas-chat/protocol";
import {
  extractRelatedEntityRefs,
  formatInboxNoteMarkdown,
  INBOX_CATEGORIES,
  parseInboxNoteDocument,
  parseTopicDocument,
  parseTopicDocumentLenient,
  sanitizeNoteSlug,
  validateNeutralMemoryIndex,
  type InboxCategory,
  type ParsedTopicMetadata,
} from "./frontmatter.js";
import {
  MemoryIndexDb,
  type MemorySearchPanoramaCard,
} from "./memory-index-db.js";
import {
  buildIndexedInboxRecord,
  buildIndexedTopicRecord,
  buildIndexedTopRecord,
  DEFAULT_NEUTRAL_MEMORY_INDEX,
  DEFAULT_USER_PROFILE,
  inspectMemoryOverviewFromDisk,
  memoryRootExists,
  readVirtualSeedCraftIfUninitialized,
  syncMemoryIndexFromDisk,
  type MemoryIndexOverview,
} from "./memory-scanner.js";
import {
  createMemorySnapshotBackup,
  restoreMemorySnapshotBackup,
  type MemorySnapshotMetadata,
} from "./memory-snapshot.js";
import {
  countLines,
  MEMORY_SEARCH_SCOPES,
  memoryBoundary,
  MemorySandboxError,
  normalizeNewlines,
  resolveContainedSandboxPath,
  resolveMemoryFileTarget,
  writeTextAtomically,
  writeTextExclusiveNew,
  type MemorySearchScope,
} from "./sandbox-fs.js";
import {
  buildEpochMemorySnapshotFromDisk,
  type TranscriptSearchCard,
  type TranscriptSearchPort,
} from "./transcript-search.js";

export type {
  InboxIndexEntry,
  MemoryIndexOverview,
  TopicIndexEntry,
} from "./memory-scanner.js";
export {
  createTranscriptSearchPort,
  type TranscriptSearchCard,
  type TranscriptSearchPort,
} from "./transcript-search.js";

const DEFAULT_MAX_READ_LINES = 200;

export interface MemoryRecallTelemetryEvent {
  readonly actor: "bot" | "worker";
  readonly kind: string;
  readonly path: string;
  readonly ref: string;
}

export interface RawMemoryDocument {
  readonly content: string;
  readonly kind: string;
  readonly lineCount: number;
  readonly path: string;
  readonly ref: string;
  readonly relatedRefs: readonly string[];
  readonly summary?: string;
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

    for (const [rel, seed] of [
      ["MEMORY.md", DEFAULT_NEUTRAL_MEMORY_INDEX],
      ["user.md", DEFAULT_USER_PROFILE],
    ] as const) {
      const target = await resolveMemoryFileTarget(this.memoryRoot, rel);
      try {
        await stat(target.absolutePath);
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
        await writeTextAtomically(target.absolutePath, seed);
      }
    }

    this.#initialized = true;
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

  async #syncIndexUnlocked(): Promise<MemoryIndexDb> {
    const db = await this.#openOrCreateIndexDb();
    const forceAll = this.#forceFullResync;
    this.#forceFullResync = false;
    return syncMemoryIndexFromDisk(this.memoryRoot, db, forceAll);
  }

  async syncIndex(): Promise<MemoryIndexDb> {
    return this.#serialized(async () => {
      await this.initialize();
      return this.#syncIndexUnlocked();
    });
  }

  async inspectIndex(): Promise<MemoryIndexOverview> {
    await this.#opQueue;
    return inspectMemoryOverviewFromDisk(
      this.memoryRoot,
      this.#seedReadingCraftPath,
    );
  }

  async readRawDocument(rawPath: string): Promise<RawMemoryDocument> {
    const trimmedPath = memoryBoundary.reqNonEmptyString(rawPath, "path");
    await this.#opQueue;
    const cleanedPath = trimmedPath.startsWith("mem:")
      ? trimmedPath.slice(4)
      : trimmedPath;
    const target = await resolveMemoryFileTarget(this.memoryRoot, cleanedPath);

    let raw: string | undefined;
    try {
      raw = normalizeNewlines(await readFile(target.absolutePath, "utf8"));
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      if (target.relPath === "topics/reading-craft.md") {
        raw = await readVirtualSeedCraftIfUninitialized(
          this.memoryRoot,
          this.#seedReadingCraftPath,
        );
      } else if (!(await memoryRootExists(this.memoryRoot))) {
        if (target.relPath === "MEMORY.md") {
          raw = DEFAULT_NEUTRAL_MEMORY_INDEX;
        } else if (target.relPath === "user.md") {
          raw = DEFAULT_USER_PROFILE;
        }
      }
    }

    if (raw === undefined) {
      throw new MemorySandboxError(
        "not_found",
        `Memory file '${target.relPath}' does not exist`,
      );
    }

    let docKind: string = target.layer;
    let summary: string | undefined;
    let relatedRefs: readonly string[] = [];
    if (target.layer === "topic") {
      const parsed = parseTopicDocumentLenient(
        raw,
        target.relPath,
        new Date().toISOString().slice(0, 10),
      );
      docKind = parsed.kind;
      summary = parsed.summary || undefined;
      relatedRefs = parsed.relatedRefs;
    } else {
      relatedRefs = extractRelatedEntityRefs(raw, target.entityRef);
    }

    return {
      path: target.relPath,
      ref: target.entityRef,
      kind: docKind,
      ...(summary ? { summary } : {}),
      lineCount: countLines(raw),
      relatedRefs: [...relatedRefs],
      content: raw,
    };
  }

  async readSpan(
    rawPath: string,
    options: {
      actor?: RecallActorKind;
      allowedRefs?: ReadonlySet<string>;
      endLine?: number;
      startLine?: number;
    } = {},
  ): Promise<JsonObject> {
    const trimmedPath = memoryBoundary.reqNonEmptyString(rawPath, "path");
    const actor =
      memoryBoundary.optEnum(options.actor, "actor", RECALL_ACTOR_KINDS) ??
      "bot";
    const startLine =
      memoryBoundary.optSafeInt(options.startLine, "startLine", { min: 1 }) ??
      1;
    const endLineArg = memoryBoundary.optSafeInt(options.endLine, "endLine", {
      min: 1,
    });
    if (endLineArg !== undefined && endLineArg < startLine) {
      throw new MemorySandboxError(
        "invalid_arguments",
        `endLine (${endLineArg}) must be >= startLine (${startLine})`,
      );
    }

    await this.#opQueue;
    const cleanedPath = trimmedPath.startsWith("mem:")
      ? trimmedPath.slice(4)
      : trimmedPath;

    return this.#readSpanFromDisk(
      cleanedPath,
      actor,
      options.allowedRefs,
      startLine,
      endLineArg,
    );
  }

  /**
   * Pure CQS `memory.read` span reader enforcing Worker `rubric`-only isolation and
   * strict 1-based line range bounds (`1 <= startLine <= endLine`, `startLine <= totalLines`).
   */
  async #readSpanFromDisk(
    cleanedPath: string,
    actor: RecallActorKind,
    allowedRefs: ReadonlySet<string> | undefined,
    startLine: number,
    endLineArg: number | undefined,
  ): Promise<JsonObject> {
    const target = await resolveMemoryFileTarget(this.memoryRoot, cleanedPath);

    let raw: string | undefined;
    try {
      raw = normalizeNewlines(await readFile(target.absolutePath, "utf8"));
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      if (target.relPath === "topics/reading-craft.md") {
        raw = await readVirtualSeedCraftIfUninitialized(
          this.memoryRoot,
          this.#seedReadingCraftPath,
        );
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
        !allowedRefs ||
        !allowedRefs.has(target.entityRef)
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
    if (
      (totalLines === 0 && startLine > 1) ||
      (totalLines > 0 && startLine > totalLines)
    ) {
      throw new MemorySandboxError(
        "invalid_arguments",
        `startLine (${startLine}) exceeds file line count (${totalLines})`,
      );
    }

    const requestedEnd =
      endLineArg === undefined
        ? startLine + DEFAULT_MAX_READ_LINES - 1
        : endLineArg;
    const endLine = totalLines === 0 ? 0 : Math.min(totalLines, requestedEnd);

    const selected =
      totalLines === 0 ? [] : allLines.slice(startLine - 1, endLine);
    const numberedContent = selected
      .map((line, idx) => `${startLine + idx}: ${line}`)
      .join("\n");
    const hasMore = endLine < totalLines;

    if (shouldRecordRecallHit(actor)) {
      this.#onRecallHit?.({
        path: target.relPath,
        ref: target.entityRef,
        kind: docKind,
        actor,
      });
    }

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

  async search(
    queries: readonly string[],
    options: {
      limit?: number;
      scope?: MemorySearchScope;
    } = {},
  ): Promise<{
    hits: Array<MemorySearchPanoramaCard | TranscriptSearchCard>;
    memoryHits: MemorySearchPanoramaCard[];
    transcriptHits: readonly TranscriptSearchCard[];
  }> {
    const rawQueries = memoryBoundary.reqStringArray(queries, "queries", {
      minItems: 1,
      maxItems: 8,
    });
    const cleanQueries = rawQueries
      .map((q) => q.trim())
      .filter((q) => q.length > 0);
    if (cleanQueries.length === 0) {
      throw new MemorySandboxError(
        "invalid_arguments",
        "memory.search requires 1 to 8 non-empty query strings",
      );
    }

    const scope =
      memoryBoundary.optEnum(options.scope, "scope", MEMORY_SEARCH_SCOPES) ??
      "all";
    const limit =
      memoryBoundary.optSafeInt(options.limit, "limit", { min: 1, max: 50 }) ??
      12;

    let memoryHits: MemorySearchPanoramaCard[] = [];
    if (scope === "memory" || scope === "all") {
      await this.#opQueue;
      if (await memoryRootExists(this.memoryRoot)) {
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
    const category = memoryBoundary.reqEnum(
      options.category,
      "category",
      INBOX_CATEGORIES,
    );
    const rawSlug = memoryBoundary.reqNonEmptyString(options.slug, "slug");
    const safeSlug = sanitizeNoteSlug(rawSlug);
    const content = memoryBoundary.reqNonEmptyString(
      options.content,
      "content",
      { trim: false },
    );
    const sourceSessionId = memoryBoundary.optNonEmptyString(
      options.sourceSessionId,
      "sourceSessionId",
    );
    const sourceTurnId = memoryBoundary.optNonEmptyString(
      options.sourceTurnId,
      "sourceTurnId",
    );
    const createdAt = (options.now ?? new Date()).toISOString();

    return this.#serialized(() =>
      this.#appendInboxNoteUnlocked({
        category,
        safeSlug,
        content,
        createdAt,
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(sourceTurnId ? { sourceTurnId } : {}),
      }),
    );
  }

  async #appendInboxNoteUnlocked(options: {
    category: InboxCategory;
    content: string;
    createdAt: string;
    safeSlug: string;
    sourceSessionId?: string;
    sourceTurnId?: string;
  }): Promise<{
    category: InboxCategory;
    createdAt: string;
    path: string;
    ref: string;
  }> {
    const {
      category,
      content,
      createdAt,
      safeSlug,
      sourceSessionId,
      sourceTurnId,
    } = options;
    const datePrefix = createdAt.slice(0, 10);
    const markdown = formatInboxNoteMarkdown({
      category,
      content,
      createdAt,
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(sourceTurnId ? { sourceTurnId } : {}),
    });

    await this.initialize();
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
        return { path: relPath, ref: target.entityRef, category, createdAt };
      } catch (error) {
        if (isErrnoCode(error, "EEXIST")) continue;
        throw error;
      }
    }

    throw new MemorySandboxError(
      "already_exists",
      `Too many inbox notes with slug '${safeSlug}' on ${datePrefix}`,
    );
  }

  async writeManagedFile(
    relPath: string,
    rawContent: string,
  ): Promise<{
    byteLength: number;
    lineCount: number;
    path: string;
    ref: string;
  }> {
    const cleanPath = memoryBoundary.reqNonEmptyString(relPath, "path");
    const cleanContent = memoryBoundary.reqNonEmptyString(
      rawContent,
      "content",
      { trim: false },
    );

    return this.#serialized(() =>
      this.#writeManagedFileUnlocked(cleanPath, cleanContent),
    );
  }

  async #writeManagedFileUnlocked(
    cleanPath: string,
    cleanContent: string,
  ): Promise<{
    byteLength: number;
    lineCount: number;
    path: string;
    ref: string;
  }> {
    const normalized = normalizeNewlines(cleanContent);
    const finalRaw = normalized.endsWith("\n") ? normalized : `${normalized}\n`;

    const target = await resolveMemoryFileTarget(this.memoryRoot, cleanPath);
    let parsedTopic: ParsedTopicMetadata | undefined;
    if (target.layer === "index") {
      validateNeutralMemoryIndex(finalRaw);
    } else if (target.layer === "topic") {
      parsedTopic = parseTopicDocument(finalRaw, target.relPath);
    }

    await this.initialize();
    const verifiedTarget = await resolveMemoryFileTarget(
      this.memoryRoot,
      cleanPath,
    );
    const { byteLength, mtimeMs } = await writeTextAtomically(
      verifiedTarget.absolutePath,
      finalRaw,
    );

    if (this.#indexDb?.isOpen) {
      const doc =
        verifiedTarget.layer === "topic"
          ? buildIndexedTopicRecord(
              verifiedTarget.relPath,
              finalRaw,
              parsedTopic!,
              mtimeMs,
              byteLength,
            )
          : verifiedTarget.layer === "inbox"
            ? buildIndexedInboxRecord(
                verifiedTarget.relPath,
                finalRaw,
                parseInboxNoteDocument(finalRaw, verifiedTarget.relPath),
                mtimeMs,
                byteLength,
              )
            : buildIndexedTopRecord(
                verifiedTarget.relPath as "MEMORY.md" | "user.md",
                verifiedTarget.layer,
                finalRaw,
                mtimeMs,
                byteLength,
              );
      this.#indexDb.applyDiff({ removedPaths: [], upserts: [doc] });
    }

    return {
      path: verifiedTarget.relPath,
      ref: verifiedTarget.entityRef,
      lineCount: parsedTopic ? parsedTopic.lineCount : countLines(finalRaw),
      byteLength,
    };
  }

  async removeInboxNote(relPath: string): Promise<void> {
    const cleanPath = memoryBoundary.reqNonEmptyString(relPath, "path");
    return this.#serialized(() =>
      this.#removeInboxNoteUnlocked(cleanPath, relPath),
    );
  }

  async #removeInboxNoteUnlocked(
    cleanPath: string,
    rawPath: string,
  ): Promise<void> {
    const target = await resolveMemoryFileTarget(this.memoryRoot, cleanPath);
    if (target.layer !== "inbox") {
      throw new MemorySandboxError(
        "forbidden_target",
        `removeInboxNote only operates on 'inbox/*.md' (got '${rawPath}')`,
      );
    }
    await this.initialize();
    const verifiedTarget = await resolveMemoryFileTarget(
      this.memoryRoot,
      cleanPath,
    );
    await rm(verifiedTarget.absolutePath, { force: true });
    if (this.#indexDb?.isOpen) {
      this.#indexDb.applyDiff({
        removedPaths: [verifiedTarget.relPath],
        upserts: [],
      });
    }
  }

  createSnapshot(snapshotId?: string): Promise<MemorySnapshotMetadata> {
    const explicitId = memoryBoundary.optNonEmptyString(
      snapshotId,
      "snapshotId",
    );
    return this.#serialized(async () => {
      await this.initialize();
      return createMemorySnapshotBackup(this.memoryRoot, explicitId);
    });
  }

  async restoreSnapshot(snapshotId: string): Promise<void> {
    const cleanId = memoryBoundary.reqNonEmptyString(snapshotId, "snapshotId");
    return this.#serialized(async () => {
      await restoreMemorySnapshotBackup(this.memoryRoot, cleanId);
      this.#forceFullResync = true;
      if (this.#indexDb?.isOpen) {
        await this.#syncIndexUnlocked();
      }
    });
  }

  async buildEpochMemorySnapshot(maxInboxLines = 15): Promise<string> {
    const limit =
      memoryBoundary.optSafeInt(maxInboxLines, "maxInboxLines", { min: 0 }) ??
      15;
    await this.#opQueue;
    return buildEpochMemorySnapshotFromDisk(this.memoryRoot, limit);
  }
}
