import { rm } from "node:fs/promises";
import { isErrnoCode } from "@mas-chat/protocol";
import { MemorySandboxError } from "./errors.js";
import {
  formatInboxNoteMarkdown,
  parseInboxNoteDocument,
  parseTopicDocument,
  sanitizeNoteSlug,
  validateNeutralMemoryIndex,
  type InboxCategory,
  type ParsedTopicMetadata,
} from "./frontmatter.js";
import type { MemoryIndexDb } from "./memory-index-db.js";
import {
  buildIndexedInboxRecord,
  buildIndexedTopicRecord,
  buildIndexedTopRecord,
} from "./memory-scanner.js";
import {
  countLines,
  normalizeNewlines,
  resolveMemoryFileTarget,
  writeTextAtomically,
  writeTextExclusiveNew,
} from "./sandbox-fs.js";

export async function appendInboxNoteToDisk(options: {
  category: InboxCategory;
  content: string;
  createdAt: string;
  ensureInitialized: () => Promise<void>;
  indexDb: MemoryIndexDb | undefined;
  memoryRoot: string;
  rawSlug: string;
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
    ensureInitialized,
    indexDb,
    memoryRoot,
    rawSlug,
    sourceSessionId,
    sourceTurnId,
  } = options;
  const safeSlug = sanitizeNoteSlug(rawSlug);
  const datePrefix = createdAt.slice(0, 10);
  const markdown = formatInboxNoteMarkdown({
    category,
    content,
    createdAt,
    ...(sourceSessionId ? { sourceSessionId } : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
  });

  await ensureInitialized();
  for (let suffix = 1; suffix <= 99; suffix += 1) {
    const fileStem =
      suffix === 1
        ? `${datePrefix}-${safeSlug}`
        : `${datePrefix}-${safeSlug}-${suffix}`;
    const relPath = `inbox/${fileStem}.md`;
    const target = await resolveMemoryFileTarget(memoryRoot, relPath);
    try {
      const { byteLength, mtimeMs } = await writeTextExclusiveNew(
        target.absolutePath,
        markdown,
      );
      if (indexDb?.isOpen) {
        const parsed = parseInboxNoteDocument(markdown, relPath);
        indexDb.applyDiff({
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

export async function writeManagedFileToDisk(options: {
  cleanContent: string;
  cleanPath: string;
  ensureInitialized: () => Promise<void>;
  indexDb: MemoryIndexDb | undefined;
  memoryRoot: string;
}): Promise<{
  byteLength: number;
  lineCount: number;
  path: string;
  ref: string;
}> {
  const { cleanContent, cleanPath, ensureInitialized, indexDb, memoryRoot } =
    options;
  const normalized = normalizeNewlines(cleanContent);
  const finalRaw = normalized.endsWith("\n") ? normalized : `${normalized}\n`;

  const target = await resolveMemoryFileTarget(memoryRoot, cleanPath);
  let parsedTopic: ParsedTopicMetadata | undefined;
  if (target.layer === "index") {
    validateNeutralMemoryIndex(finalRaw);
  } else if (target.layer === "topic") {
    parsedTopic = parseTopicDocument(finalRaw, target.relPath);
  }

  await ensureInitialized();
  const verifiedTarget = await resolveMemoryFileTarget(memoryRoot, cleanPath);
  const { byteLength, mtimeMs } = await writeTextAtomically(
    verifiedTarget.absolutePath,
    finalRaw,
  );

  if (indexDb?.isOpen) {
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
    indexDb.applyDiff({ removedPaths: [], upserts: [doc] });
  }

  return {
    path: verifiedTarget.relPath,
    ref: verifiedTarget.entityRef,
    lineCount: parsedTopic ? parsedTopic.lineCount : countLines(finalRaw),
    byteLength,
  };
}

export async function removeInboxNoteFromDisk(options: {
  cleanPath: string;
  ensureInitialized: () => Promise<void>;
  indexDb: MemoryIndexDb | undefined;
  memoryRoot: string;
  rawPath: string;
}): Promise<void> {
  const { cleanPath, ensureInitialized, indexDb, memoryRoot, rawPath } = options;
  const target = await resolveMemoryFileTarget(memoryRoot, cleanPath);
  if (target.layer !== "inbox") {
    throw new MemorySandboxError(
      "forbidden_target",
      `removeInboxNote only operates on 'inbox/*.md' (got '${rawPath}')`,
    );
  }
  await ensureInitialized();
  const verifiedTarget = await resolveMemoryFileTarget(memoryRoot, cleanPath);
  await rm(verifiedTarget.absolutePath, { force: true });
  if (indexDb?.isOpen) {
    indexDb.applyDiff({
      removedPaths: [verifiedTarget.relPath],
      upserts: [],
    });
  }
}
