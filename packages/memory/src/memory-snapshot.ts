import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { isErrnoCode } from "@mas-chat/protocol";
import { memoryBoundary, MemorySandboxError } from "./sandbox-fs.js";
import { resolveContainedSandboxPath, SAFE_SEGMENT_RE } from "./sandbox-fs.js";

export interface MemorySnapshotMetadata {
  /** Exact pre-existing `inbox/*.md` relative paths captured when the snapshot was created. */
  readonly inboxFiles: readonly `inbox/${string}.md`[];
  readonly snapshotDir: string;
  readonly snapshotId: string;
}

async function listSubdirMarkdownNames(dirPath: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

async function copySubdirMarkdownFiles(
  srcDir: string,
  destDir: string,
): Promise<string[]> {
  const fileNames = await listSubdirMarkdownNames(srcDir);
  if (fileNames.length === 0) return [];
  await mkdir(destDir, { recursive: true });
  for (const name of fileNames) {
    await copyFile(path.join(srcDir, name), path.join(destDir, name));
  }
  return fileNames;
}

async function restoreFileAtomically(
  srcPath: string,
  destPath: string,
): Promise<void> {
  const bytes = await readFile(srcPath);
  await mkdir(path.dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, destPath);
}

/**
 * Creates a full pre-consolidation backup under `memory/.dream/snapshots/<snapshotId>/`,
 * returning the exact captured `inbox/*.md` relative paths so `DreamRunner` only deletes
 * pre-existing inbox notes.
 */
export async function createMemorySnapshotBackup(
  memoryRoot: string,
  snapshotId?: string,
): Promise<MemorySnapshotMetadata> {
  const explicitId = memoryBoundary.optNonEmptyString(snapshotId, "snapshotId");
  const cleanId = (
    explicitId ?? new Date().toISOString().replace(/[:.]/g, "-")
  ).replace(/[^A-Za-z0-9_-]/g, "-");
  if (!SAFE_SEGMENT_RE.test(cleanId)) {
    throw new MemorySandboxError(
      "invalid_arguments",
      `Invalid snapshot identifier '${cleanId}'`,
    );
  }
  const snapshotDir = await resolveContainedSandboxPath(memoryRoot, [
    ".dream",
    "snapshots",
    cleanId,
  ]);
  await mkdir(snapshotDir, { recursive: true });

  for (const topFile of ["MEMORY.md", "user.md"] as const) {
    const src = await resolveContainedSandboxPath(memoryRoot, [topFile]);
    try {
      const info = await lstat(src);
      if (info.isFile()) {
        await copyFile(src, path.join(snapshotDir, topFile));
      }
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  }

  await copySubdirMarkdownFiles(
    await resolveContainedSandboxPath(memoryRoot, ["topics"]),
    path.join(snapshotDir, "topics"),
  );
  const inboxNames = await copySubdirMarkdownFiles(
    await resolveContainedSandboxPath(memoryRoot, ["inbox"]),
    path.join(snapshotDir, "inbox"),
  );

  return {
    snapshotId: cleanId,
    snapshotDir,
    inboxFiles: inboxNames.map((name): `inbox/${string}.md` => `inbox/${name}` as `inbox/${string}.md`),
  };
}

/**
 * Diff-aware non-destructive snapshot rollback (`P0-3d`):
 * - Restores `MEMORY.md` and `user.md` (removing if created post-snapshot);
 * - Restores pre-existing `topics/*.md` and removes `topics/*.md` created post-snapshot;
 * - Restores pre-existing `inbox/*.md` (including notes deleted during an aborted Dream run)
 *   while NEVER wiping concurrent new `inbox/*.md` notes appended after snapshot creation.
 */
export async function restoreMemorySnapshotBackup(
  memoryRoot: string,
  snapshotId: string,
): Promise<void> {
  const cleanId = memoryBoundary.reqNonEmptyString(snapshotId, "snapshotId");
  if (!SAFE_SEGMENT_RE.test(cleanId)) {
    throw new MemorySandboxError(
      "invalid_arguments",
      `Invalid snapshot identifier '${snapshotId}'`,
    );
  }
  const snapshotDir = await resolveContainedSandboxPath(memoryRoot, [
    ".dream",
    "snapshots",
    cleanId,
  ]);
  try {
    const stat = await lstat(snapshotDir);
    if (!stat.isDirectory()) {
      throw new MemorySandboxError(
        "not_found",
        `Snapshot '${cleanId}' does not exist`,
      );
    }
  } catch (error) {
    if (error instanceof MemorySandboxError) throw error;
    if (isErrnoCode(error, "ENOENT")) {
      throw new MemorySandboxError(
        "not_found",
        `Snapshot '${cleanId}' does not exist`,
      );
    }
    throw error;
  }

  for (const topFile of ["MEMORY.md", "user.md"] as const) {
    const dest = await resolveContainedSandboxPath(memoryRoot, [topFile]);
    const src = path.join(snapshotDir, topFile);
    try {
      await restoreFileAtomically(src, dest);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        await rm(dest, { force: true });
      } else {
        throw error;
      }
    }
  }

  // `topics/`: restore pre-snapshot topics and remove topics created after the snapshot
  const targetTopics = await resolveContainedSandboxPath(memoryRoot, ["topics"]);
  const snapTopicsDir = path.join(snapshotDir, "topics");
  const snapTopicNames = await listSubdirMarkdownNames(snapTopicsDir);
  const snapTopicSet = new Set(snapTopicNames);
  const currentTopicNames = await listSubdirMarkdownNames(targetTopics);
  for (const currentName of currentTopicNames) {
    if (!snapTopicSet.has(currentName)) {
      const staleTopic = await resolveContainedSandboxPath(memoryRoot, [
        "topics",
        currentName,
      ]);
      await rm(staleTopic, { force: true });
    }
  }
  for (const snapName of snapTopicNames) {
    const destTopic = await resolveContainedSandboxPath(memoryRoot, [
      "topics",
      snapName,
    ]);
    await restoreFileAtomically(path.join(snapTopicsDir, snapName), destTopic);
  }

  // `inbox/`: restore pre-snapshot notes WITHOUT deleting concurrent post-snapshot notes
  const snapInboxDir = path.join(snapshotDir, "inbox");
  const snapInboxNames = await listSubdirMarkdownNames(snapInboxDir);
  for (const snapName of snapInboxNames) {
    const destInbox = await resolveContainedSandboxPath(memoryRoot, [
      "inbox",
      snapName,
    ]);
    await restoreFileAtomically(path.join(snapInboxDir, snapName), destInbox);
  }
}
