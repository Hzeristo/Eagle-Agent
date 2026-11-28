import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  isErrnoCode,
  TOOL_ACTOR_KINDS,
  type JsonObject,
  type ToolActorKind,
} from "@mas-chat/protocol";
import {
  MEMORY_SEARCH_SCOPES,
  memoryBoundary,
  MemorySandboxError,
  type MemorySearchScope,
} from "./errors.js";
import {
  INBOX_CATEGORIES,
  parseTopicDocument,
  sanitizeNoteSlug,
  type InboxCategory,
} from "./frontmatter.js";
import {
  MemoryIndexDb,
  type MemorySearchPanoramaCard,
} from "./memory-index-db.js";
import {
  readMemorySpanFromDisk,
  type MemoryRecallTelemetryEvent,
} from "./memory-reader.js";
import {
  DEFAULT_NEUTRAL_MEMORY_INDEX,
  DEFAULT_USER_PROFILE,
  inspectMemoryOverviewFromDisk,
  memoryRootExists,
  syncMemoryIndexFromDisk,
  type MemoryIndexOverview,
} from "./memory-scanner.js";
import {
  appendInboxNoteToDisk,
  removeInboxNoteFromDisk,
  writeManagedFileToDisk,
} from "./memory-writer.js";
import {
  createMemorySnapshotBackup,
  resolveContainedSandboxPath,
  resolveMemoryFileTarget,
  restoreMemorySnapshotBackup,
  writeTextAtomically,
  type MemorySnapshotMetadata,
} from "./sandbox-fs.js";
import {
  buildEpochMemorySnapshotFromDisk,
  type TranscriptSearchCard,
  type TranscriptSearchPort,
} from "./transcript-search.js";

export type { MemoryRecallTelemetryEvent } from "./memory-reader.js";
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

  async readSpan(
    rawPath: string,
    options: {
      actor?: ToolActorKind;
      allowedRefs?: ReadonlySet<string>;
      endLine?: number;
      startLine?: number;
    } = {},
  ): Promise<JsonObject> {
    const trimmedPath = memoryBoundary.reqNonEmptyString(rawPath, "path");
    const actor =
      memoryBoundary.optEnum(options.actor, "actor", TOOL_ACTOR_KINDS) ?? "bot";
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

    return readMemorySpanFromDisk({
      memoryRoot: this.memoryRoot,
      cleanedPath,
      actor,
      allowedRefs: options.allowedRefs,
      startLine,
      endLineArg,
      seedReadingCraftPath: this.#seedReadingCraftPath,
      onRecallHit: this.#onRecallHit,
    });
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
    sanitizeNoteSlug(rawSlug);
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
      appendInboxNoteToDisk({
        memoryRoot: this.memoryRoot,
        ensureInitialized: () => this.initialize(),
        indexDb: this.#indexDb,
        category,
        rawSlug,
        content,
        createdAt,
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(sourceTurnId ? { sourceTurnId } : {}),
      }),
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
      writeManagedFileToDisk({
        memoryRoot: this.memoryRoot,
        ensureInitialized: () => this.initialize(),
        indexDb: this.#indexDb,
        cleanPath,
        cleanContent,
      }),
    );
  }

  async removeInboxNote(relPath: string): Promise<void> {
    const cleanPath = memoryBoundary.reqNonEmptyString(relPath, "path");
    return this.#serialized(() =>
      removeInboxNoteFromDisk({
        memoryRoot: this.memoryRoot,
        ensureInitialized: () => this.initialize(),
        indexDb: this.#indexDb,
        cleanPath,
        rawPath: relPath,
      }),
    );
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
