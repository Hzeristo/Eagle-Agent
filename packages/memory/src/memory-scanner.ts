import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isErrnoCode, type EntityRef } from "@mas-chat/protocol";
import { MemorySandboxError } from "./sandbox-fs.js";
import {
  extractMarkdownHeadings,
  extractRelatedEntityRefs,
  parseInboxNoteDocument,
  parseTopicDocumentLenient,
  type InboxCategory,
  type ParsedInboxNoteMetadata,
  type ParsedTopicMetadata,
  type TopicKind,
} from "./frontmatter.js";
import {
  countLines,
  normalizeNewlines,
  resolveContainedSandboxPath,
  SAFE_SEGMENT_RE,
  type ManagedMemoryLayer,
} from "./sandbox-fs.js";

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

function clampSingleLine(text: string, maxChars = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = [...clean];
  return chars.length <= maxChars
    ? clean
    : `${chars.slice(0, maxChars - 1).join("")}…`;
}

function extractMatchingLines(
  rawContent: string,
  queries: readonly string[],
  maxMatches = 4,
): MemoryLineMatch[] {
  const lowered = queries
    .map((q) => q.trim().toLowerCase())
    .filter((q) => q.length > 0);
  if (lowered.length === 0) return [];
  const lines = rawContent.split("\n");
  const matches: MemoryLineMatch[] = [];
  for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
    const lineText = lines[i]!;
    const lower = lineText.toLowerCase();
    if (lowered.some((q) => lower.includes(q))) {
      matches.push({ line: i + 1, excerpt: clampSingleLine(lineText, 140) });
    }
  }
  return matches;
}

/**
 * Pure zero-SQLite `(mtimeMs, size)` fingerprint parse cache for 4-layer Markdown memory.
 * Only re-reads files whose disk `(mtimeMs, size)` changed; zero binary DB files in `memory/`.
 */
export class MemoryParseCache {
  readonly #docs = new Map<string, IndexedMemoryDocument>();

  get size(): number {
    return this.#docs.size;
  }

  get(relPath: string): IndexedMemoryDocument | undefined {
    return this.#docs.get(relPath);
  }

  keys(): IterableIterator<string> {
    return this.#docs.keys();
  }

  clear(): void {
    this.#docs.clear();
  }

  applyDiff(options: {
    removedPaths: readonly string[];
    upserts: readonly IndexedMemoryDocument[];
  }): void {
    for (const relPath of options.removedPaths) {
      this.#docs.delete(relPath);
    }
    for (const doc of options.upserts) {
      this.#docs.set(doc.relPath, doc);
    }
  }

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

    const aggregated = new Map<
      string,
      { doc: IndexedMemoryDocument; matchedQueries: Set<string>; score: number }
    >();

    for (const doc of this.#docs.values()) {
      if (doc.kind === "index") continue;
      const lowerPath = doc.relPath.toLowerCase();
      const lowerSummary = doc.summary.toLowerCase();
      const lowerHeadings = doc.headings.join("\n").toLowerCase();
      const lowerBody = doc.bodyText.toLowerCase();

      for (const query of cleanQueries) {
        const q = query.toLowerCase();
        const inPath = lowerPath.includes(q);
        const inSummary = lowerSummary.includes(q);
        const inHeadings = lowerHeadings.includes(q);
        const inBody = lowerBody.includes(q);
        if (!inPath && !inSummary && !inHeadings && !inBody) continue;

        let entry = aggregated.get(doc.relPath);
        if (!entry) {
          entry = { doc, matchedQueries: new Set(), score: 0 };
          aggregated.set(doc.relPath, entry);
        }
        if (!entry.matchedQueries.has(query)) {
          entry.matchedQueries.add(query);
          entry.score += 10;
        }
        if (inPath) entry.score += 6;
        if (inSummary) entry.score += 4;
        if (inHeadings) entry.score += 2;
      }
    }

    return [...aggregated.values()]
      .sort((a, b) =>
        b.score !== a.score
          ? b.score - a.score
          : b.doc.updatedAt.localeCompare(a.doc.updatedAt),
      )
      .slice(0, Math.max(1, Math.min(limit, 50)))
      .map(({ doc, matchedQueries }) => {
        const matchedList = [...matchedQueries];
        return {
          source: "memory" as const,
          path: doc.relPath,
          ref: doc.entityRef,
          kind: doc.kind,
          summary: doc.summary,
          headings: [...doc.headings],
          matchedQueries: matchedList,
          matchLines: extractMatchingLines(doc.rawContent, matchedList, 4),
          lineCount: doc.lineCount,
          updatedAt: doc.updatedAt,
          relatedRefs: [...doc.relatedRefs],
        };
      });
  }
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

export const DEFAULT_NEUTRAL_MEMORY_INDEX = `# Memory Directory

本目录仅记录受管记忆页的议题范围与按需查阅条件，不在此直写具体个人偏好结论。

## 个人背景与协作约定
- \`user.md\` — 持续性的个人背景、工作环境与长期协作边界（涉及个人习惯或长期项目约定时查阅）。

## 领域方法论与专题页
- \`topics/reading-craft.md\` (\`rubric\`) — 文学、戏剧、诗歌与视觉小说台本的目录先行顺读核查闭环、人物当时认知边界分析法及去解释词平实白描标尺（讨论具体文学作品或台本时查阅）。
`;

export const DEFAULT_USER_PROFILE = `# User Profile & Collaboration Notes

（暂无已归并的固定个人画像条目；实时对话产生的新线索先经 \`memory.note\` 记入 \`inbox/\`，由手动 \`Dream\` 审阅归并。）
`;

export interface ScannedMemoryDiskFile {
  readonly absolutePath: string;
  readonly layer: ManagedMemoryLayer;
  readonly mtimeMs: number;
  readonly relPath: string;
  readonly size: number;
}

export function buildIndexedTopicRecord(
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

export function buildIndexedInboxRecord(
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

export function buildIndexedTopRecord(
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

export async function memoryRootExists(memoryRoot: string): Promise<boolean> {
  try {
    const rootStat = await lstat(memoryRoot);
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

export async function readVirtualSeedCraftIfUninitialized(
  memoryRoot: string,
  seedReadingCraftPath: string | undefined,
): Promise<string | undefined> {
  if (!seedReadingCraftPath) return undefined;
  if (await memoryRootExists(memoryRoot)) return undefined;
  try {
    return normalizeNewlines(await readFile(seedReadingCraftPath, "utf8"));
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export async function scanMemoryDiskFiles(
  memoryRoot: string,
  options?: { onlyLayers?: ReadonlySet<ManagedMemoryLayer> },
): Promise<ScannedMemoryDiskFile[]> {
  if (!(await memoryRootExists(memoryRoot))) {
    return [];
  }

  const filter = options?.onlyLayers;
  const found: ScannedMemoryDiskFile[] = [];

  for (const top of [
    { relPath: "MEMORY.md" as const, layer: "index" as const },
    { relPath: "user.md" as const, layer: "user" as const },
  ]) {
    if (filter && !filter.has(top.layer)) continue;
    const filePath = await resolveContainedSandboxPath(memoryRoot, [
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
    const dirPath = await resolveContainedSandboxPath(memoryRoot, [sub.dir]);
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) continue;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const stem = entry.name.slice(0, -3);
      if (!SAFE_SEGMENT_RE.test(stem)) continue;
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

export async function syncMemoryCacheFromDisk(
  memoryRoot: string,
  cache: MemoryParseCache,
  forceAll: boolean,
): Promise<MemoryParseCache> {
  const diskFiles = await scanMemoryDiskFiles(memoryRoot);
  const diskSet = new Set(diskFiles.map((f) => f.relPath));

  const removedPaths: string[] = [];
  for (const existingPath of cache.keys()) {
    if (!diskSet.has(existingPath)) removedPaths.push(existingPath);
  }

  const upserts: IndexedMemoryDocument[] = [];
  for (const file of diskFiles) {
    const prev = cache.get(file.relPath);
    if (!forceAll && prev && prev.mtimeMs === file.mtimeMs && prev.size === file.size) {
      continue;
    }
    const raw = normalizeNewlines(await readFile(file.absolutePath, "utf8"));
    const isoMtime = new Date(file.mtimeMs).toISOString().slice(0, 10);

    if (file.layer === "topic") {
      const parsed = parseTopicDocumentLenient(raw, file.relPath, isoMtime);
      upserts.push(buildIndexedTopicRecord(file.relPath, raw, parsed, file.mtimeMs, file.size));
    } else if (file.layer === "inbox") {
      const parsed = parseInboxNoteDocument(raw, file.relPath);
      upserts.push(buildIndexedInboxRecord(file.relPath, raw, parsed, file.mtimeMs, file.size));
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

  cache.applyDiff({ removedPaths, upserts });
  return cache;
}

export async function inspectMemoryOverviewFromDisk(
  memoryRoot: string,
  seedReadingCraftPath: string | undefined,
): Promise<MemoryIndexOverview> {
  const diskFiles = await scanMemoryDiskFiles(memoryRoot);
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
        createdAt: parsed.createdAt || new Date(file.mtimeMs).toISOString(),
        summary: parsed.summary,
        lineCount: parsed.lineCount,
        ...(parsed.sourceTurnRef ? { sourceTurnRef: parsed.sourceTurnRef } : {}),
      });
    }
  }

  if (topics.length === 0) {
    const virtualSeed = await readVirtualSeedCraftIfUninitialized(
      memoryRoot,
      seedReadingCraftPath,
    );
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
