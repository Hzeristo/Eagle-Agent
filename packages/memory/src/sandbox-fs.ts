import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { isErrnoCode } from "@mas-chat/protocol";
import { MemorySandboxError } from "./errors.js";

export { isErrnoCode } from "@mas-chat/protocol";

export type ManagedMemoryLayer = "index" | "user" | "topic" | "inbox";

export interface ResolvedMemoryTarget {
  readonly absolutePath: string;
  readonly entityRef: string;
  readonly layer: ManagedMemoryLayer;
  readonly relPath: string;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function countLines(text: string): number {
  const normalized = normalizeNewlines(text);
  if (normalized.length === 0) return 0;
  const trimmedTrailing = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  if (trimmedTrailing.length === 0) return 1;
  return trimmedTrailing.split("\n").length;
}

function isInsideRoot(canonicalRoot: string, candidatePath: string): boolean {
  const rel = path.relative(canonicalRoot, candidatePath);
  return (
    rel === "" ||
    (!rel.startsWith("..") && !path.isAbsolute(rel) && !WINDOWS_DRIVE_RE.test(rel))
  );
}

async function resolveCanonicalRootWithoutCreate(
  rootDir: string,
): Promise<string> {
  const absRoot = path.resolve(rootDir);
  try {
    const rootStat = await lstat(absRoot);
    if (rootStat.isSymbolicLink()) {
      throw new MemorySandboxError(
        "path_escape",
        "Symbolic links are forbidden for managed sandbox roots",
      );
    }
    return await realpath(absRoot);
  } catch (error) {
    if (error instanceof MemorySandboxError) throw error;
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }

  const trailing: string[] = [];
  let probe = absRoot;
  while (true) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      return absRoot;
    }
    trailing.push(path.basename(probe));
    probe = parent;
    try {
      const realAncestor = await realpath(probe);
      return path.join(realAncestor, ...trailing.reverse());
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  }
}

/**
 * Pure side-effect-free path resolver (never calls `mkdir`):
 * verifies that `rootDir` and every existing segment under `segments`
 * contains zero symbolic links and resolves strictly inside `canonicalRoot`.
 */
export async function resolveContainedSandboxPath(
  rootDir: string,
  segments: readonly string[],
): Promise<string> {
  const canonicalRoot = await resolveCanonicalRootWithoutCreate(rootDir);

  let current = canonicalRoot;
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      throw new MemorySandboxError(
        "path_escape",
        `Invalid sandbox path segment '${segment}'`,
      );
    }
    current = path.join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new MemorySandboxError(
          "path_escape",
          "Symbolic links are forbidden inside managed sandbox directories",
        );
      }
      const resolvedCurrent = await realpath(current);
      if (!isInsideRoot(canonicalRoot, resolvedCurrent)) {
        throw new MemorySandboxError(
          "path_escape",
          "Resolved path escapes managed sandbox directory",
        );
      }
    } catch (error) {
      if (error instanceof MemorySandboxError) throw error;
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  }

  if (!isInsideRoot(canonicalRoot, current)) {
    throw new MemorySandboxError(
      "path_escape",
      "Target path escapes managed sandbox directory",
    );
  }
  return current;
}

/**
 * Resolves a logical relative memory path under `<MAS_CHAT_DATA_DIR>/memory/` while enforcing:
 * 1. Cross-platform path traversal & symlink containment (`path.resolve` + `lstat` + `realpath`);
 * 2. `.md`-only suffix and complete isolation of `.dream/` internal metadata;
 * 3. Strict 1-level flat hierarchy (`MEMORY.md`, `user.md`, `topics/<slug>.md`, `inbox/<file>.md`),
 *    blocking multi-level intermediate summary directories (`topics/sub/nested.md`, `L1/...`).
 */
export async function resolveMemoryFileTarget(
  memoryRoot: string,
  rawRelPath: string,
): Promise<ResolvedMemoryTarget> {
  const trimmed = rawRelPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new MemorySandboxError(
      "invalid_arguments",
      "Memory file path must be a non-empty relative path",
    );
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.includes("\\") ||
    WINDOWS_DRIVE_RE.test(trimmed) ||
    trimmed.startsWith("file:")
  ) {
    throw new MemorySandboxError(
      "path_escape",
      `Absolute, URI, or backslash paths are forbidden: '${rawRelPath}'`,
    );
  }

  const parts = trimmed.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new MemorySandboxError(
      "path_escape",
      `Relative traversal segments are forbidden: '${rawRelPath}'`,
    );
  }
  if (parts[0] === ".dream" || parts.some((p) => p.startsWith("."))) {
    throw new MemorySandboxError(
      "forbidden_target",
      `Internal or hidden paths are forbidden: '${rawRelPath}'`,
    );
  }
  if (!trimmed.endsWith(".md")) {
    throw new MemorySandboxError(
      "invalid_extension",
      `Managed memory files must end with .md: '${rawRelPath}'`,
    );
  }

  let layer: ManagedMemoryLayer;
  if (parts.length === 1) {
    if (parts[0] === "MEMORY.md") {
      layer = "index";
    } else if (parts[0] === "user.md") {
      layer = "user";
    } else {
      throw new MemorySandboxError(
        "forbidden_target",
        `Top-level memory root only allows 'MEMORY.md' and 'user.md' (got '${rawRelPath}')`,
      );
    }
  } else if (parts.length === 2 && parts[0] === "topics") {
    const fileName = parts[1]!;
    const stem = fileName.slice(0, -3);
    if (!SAFE_SEGMENT_RE.test(stem)) {
      throw new MemorySandboxError(
        "invalid_arguments",
        `Invalid topic filename '${fileName}'`,
      );
    }
    layer = "topic";
  } else if (parts.length === 2 && parts[0] === "inbox") {
    const fileName = parts[1]!;
    const stem = fileName.slice(0, -3);
    if (!SAFE_SEGMENT_RE.test(stem)) {
      throw new MemorySandboxError(
        "invalid_arguments",
        `Invalid inbox filename '${fileName}'`,
      );
    }
    layer = "inbox";
  } else {
    throw new MemorySandboxError(
      "forbidden_target",
      `Strict 1-level flat memory layout forbids nested path '${rawRelPath}'; use 'topics/<slug>.md' or 'inbox/<note>.md'`,
    );
  }

  const absolutePath = await resolveContainedSandboxPath(memoryRoot, parts);
  const relPath = parts.join("/");
  return {
    relPath,
    absolutePath,
    layer,
    entityRef: `mem:${relPath}`,
  };
}

export async function writeTextAtomically(
  filePath: string,
  rawContent: string,
): Promise<{ byteLength: number; mtimeMs: number }> {
  const normalized = normalizeNewlines(rawContent);
  const finalContent = normalized.endsWith("\n")
    ? normalized
    : `${normalized}\n`;
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", 0o600);
  let mtimeMs = 0;
  let byteLength = 0;
  try {
    await handle.writeFile(finalContent, "utf8");
    await handle.sync();
    const stat = await handle.stat();
    mtimeMs = Math.trunc(stat.mtimeMs);
    byteLength = stat.size;
  } finally {
    await handle.close();
  }
  await rename(tempPath, filePath);
  return { byteLength, mtimeMs };
}

export async function writeTextExclusiveNew(
  filePath: string,
  rawContent: string,
): Promise<{ byteLength: number; mtimeMs: number }> {
  const normalized = normalizeNewlines(rawContent);
  const finalContent = normalized.endsWith("\n")
    ? normalized
    : `${normalized}\n`;
  await mkdir(path.dirname(filePath), { recursive: true });
  const handle = await open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(finalContent, "utf8");
    await handle.sync();
    const stat = await handle.stat();
    return { mtimeMs: Math.trunc(stat.mtimeMs), byteLength: stat.size };
  } finally {
    await handle.close();
  }
}

async function copySubdirMarkdownFiles(
  srcDir: string,
  destDir: string,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(srcDir, { withFileTypes: true });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  await mkdir(destDir, { recursive: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    await copyFile(path.join(srcDir, entry.name), path.join(destDir, entry.name));
  }
}

/**
 * Creates a full pre-consolidation backup under `memory/.dream/snapshots/<snapshotId>/`.
 */
export async function createMemorySnapshotBackup(
  memoryRoot: string,
  snapshotId?: string,
): Promise<{ snapshotDir: string; snapshotId: string }> {
  const cleanId = (
    snapshotId ?? new Date().toISOString().replace(/[:.]/g, "-")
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

  for (const topFile of ["MEMORY.md", "user.md"]) {
    const src = await resolveContainedSandboxPath(memoryRoot, [topFile]);
    try {
      await copyFile(src, path.join(snapshotDir, topFile));
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  }
  await copySubdirMarkdownFiles(
    await resolveContainedSandboxPath(memoryRoot, ["topics"]),
    path.join(snapshotDir, "topics"),
  );
  await copySubdirMarkdownFiles(
    await resolveContainedSandboxPath(memoryRoot, ["inbox"]),
    path.join(snapshotDir, "inbox"),
  );

  return { snapshotId: cleanId, snapshotDir };
}

/**
 * Restores `MEMORY.md`, `user.md`, `topics/`, and `inbox/` from a prior `.dream/snapshots/<id>`.
 */
export async function restoreMemorySnapshotBackup(
  memoryRoot: string,
  snapshotId: string,
): Promise<void> {
  if (!SAFE_SEGMENT_RE.test(snapshotId)) {
    throw new MemorySandboxError(
      "invalid_arguments",
      `Invalid snapshot identifier '${snapshotId}'`,
    );
  }
  const snapshotDir = await resolveContainedSandboxPath(memoryRoot, [
    ".dream",
    "snapshots",
    snapshotId,
  ]);
  try {
    const stat = await lstat(snapshotDir);
    if (!stat.isDirectory()) {
      throw new MemorySandboxError(
        "not_found",
        `Snapshot '${snapshotId}' does not exist`,
      );
    }
  } catch (error) {
    if (error instanceof MemorySandboxError) throw error;
    if (isErrnoCode(error, "ENOENT")) {
      throw new MemorySandboxError(
        "not_found",
        `Snapshot '${snapshotId}' does not exist`,
      );
    }
    throw error;
  }

  for (const topFile of ["MEMORY.md", "user.md"]) {
    const dest = await resolveContainedSandboxPath(memoryRoot, [topFile]);
    const src = path.join(snapshotDir, topFile);
    try {
      await copyFile(src, dest);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        await rm(dest, { force: true });
      } else {
        throw error;
      }
    }
  }

  for (const subdir of ["topics", "inbox"] as const) {
    const targetSub = await resolveContainedSandboxPath(memoryRoot, [subdir]);
    await rm(targetSub, { recursive: true, force: true });
    await mkdir(targetSub, { recursive: true });
    await copySubdirMarkdownFiles(path.join(snapshotDir, subdir), targetSub);
  }
}
