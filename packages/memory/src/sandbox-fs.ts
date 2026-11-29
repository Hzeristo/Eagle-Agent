import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename } from "node:fs/promises";
import path from "node:path";
import * as Data from "effect/Data";
import {
  assertNever,
  createSchemaDecoders,
  exhaustiveTuple,
  isErrnoCode,
  type CodedDomainError,
  type DomainErrorCategory,
  type JsonObject,
  type SchemaBoundaryDecoders,
} from "@mas-chat/protocol";

export type MemoryErrorCode =
  | "already_exists"
  | "board_conflict"
  | "capability_denied"
  | "capacity_exceeded"
  | "forbidden_target"
  | "invalid_arguments"
  | "invalid_extension"
  | "invalid_frontmatter"
  | "neutral_index_violation"
  | "not_found"
  | "path_escape";

export const MEMORY_ERROR_CODES = exhaustiveTuple<MemoryErrorCode>()([
  "already_exists",
  "board_conflict",
  "capability_denied",
  "capacity_exceeded",
  "forbidden_target",
  "invalid_arguments",
  "invalid_extension",
  "invalid_frontmatter",
  "neutral_index_violation",
  "not_found",
  "path_escape",
]);

export const MEMORY_SEARCH_SCOPES = ["memory", "transcripts", "all"] as const;
export type MemorySearchScope = (typeof MEMORY_SEARCH_SCOPES)[number];

function classifyMemoryErrorCode(code: MemoryErrorCode): DomainErrorCategory {
  switch (code) {
    case "board_conflict":
    case "already_exists":
      return "conflict";
    case "not_found":
      return "not_found";
    case "capability_denied":
    case "forbidden_target":
    case "path_escape":
      return "forbidden";
    case "capacity_exceeded":
    case "invalid_arguments":
    case "invalid_extension":
    case "invalid_frontmatter":
    case "neutral_index_violation":
      return "bad_request";
    default:
      return assertNever(code);
  }
}

export class MemorySandboxError
  extends Data.TaggedError("MemorySandboxError")<{
    readonly code: MemoryErrorCode;
    readonly details: JsonObject | undefined;
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(code: MemoryErrorCode, message: string, details?: JsonObject) {
    super({
      code,
      domainCategory: classifyMemoryErrorCode(code),
      message,
      details,
    });
  }

  toToolResult(): JsonObject {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

export const memoryBoundary: SchemaBoundaryDecoders = createSchemaDecoders(
  (message) => {
    throw new MemorySandboxError("invalid_arguments", message);
  },
);

export type ManagedMemoryLayer = "index" | "user" | "topic" | "inbox";

export interface ResolvedMemoryTarget {
  readonly absolutePath: string;
  readonly entityRef: string;
  readonly layer: ManagedMemoryLayer;
  readonly relPath: string;
}

export const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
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
  const trimmed = memoryBoundary.reqNonEmptyString(rawRelPath, "path");
  if (trimmed.includes("\0")) {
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
