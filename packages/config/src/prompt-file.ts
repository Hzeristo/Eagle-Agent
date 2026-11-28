import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPT_FILE_PATH = fileURLToPath(
  new URL("../../../prompts/personal-agent.md", import.meta.url),
);

export const DEFAULT_WORKER_PROMPT_FILE_PATH = fileURLToPath(
  new URL("../../../prompts/worker-executor.md", import.meta.url),
);

export const SEED_READING_CRAFT_TOPIC_PATH = fileURLToPath(
  new URL("../../../prompts/topics/reading-craft.md", import.meta.url),
);

export interface PromptProfile {
  readonly developerPrompt: string;
  readonly filePath: string;
  readonly sessionFollowingInstruction: string | null;
  readonly version: string;
}

interface CachedPrompt {
  ctimeMs: number;
  ino: number;
  mtimeMs: number;
  profile: PromptProfile;
  size: number;
}

function stripFrontmatter(
  source: string,
  filePath: string,
  createError: (message: string) => Error,
): { body: string; version: string } {
  const normalized = source.replace(/\r\n/g, "\n");
  if (normalized === "---") {
    throw createError(
      `Prompt file ${filePath} has unclosed YAML frontmatter header`,
    );
  }
  if (!normalized.startsWith("---\n")) {
    return { body: normalized, version: "unversioned" };
  }
  const closingIndex = normalized.indexOf("\n---\n", 4);
  const eofClosing = normalized.endsWith("\n---")
    ? normalized.length - 4
    : -1;
  const endHeader = closingIndex >= 0 ? closingIndex : eofClosing;
  if (endHeader < 0) {
    throw createError(
      `Prompt file ${filePath} has unclosed YAML frontmatter header`,
    );
  }
  const header = normalized.slice(4, endHeader);
  const body =
    closingIndex >= 0 ? normalized.slice(closingIndex + 5) : "";
  let version = "unversioned";
  for (const rawLine of header.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const kvMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*?)\s*$/.exec(trimmed);
    if (!kvMatch) {
      throw createError(
        `Prompt file ${filePath} has malformed frontmatter line: ${trimmed}`,
      );
    }
    if (kvMatch[1]!.toLowerCase() === "version" && kvMatch[2]) {
      version =
        kvMatch[2].replace(/^["']|["']$/g, "").trim() || "unversioned";
    }
  }
  return { body, version };
}

export function parsePromptMarkdown(
  raw: string,
  filePath: string,
  createError: (message: string) => Error,
): PromptProfile {
  const { body, version } = stripFrontmatter(raw, filePath, createError);
  const lines = body.split("\n");

  let activeSection: "preamble" | "system" | "following" = "preamble";
  let sawHeading = false;
  const buckets: Record<"preamble" | "system" | "following", string[]> = {
    preamble: [],
    system: [],
    following: [],
  };

  for (const line of lines) {
    if (/^#\s+system\s*$/i.test(line)) {
      activeSection = "system";
      sawHeading = true;
      continue;
    }
    if (/^#\s+following\s*$/i.test(line)) {
      activeSection = "following";
      sawHeading = true;
      continue;
    }
    if (/^#(?!#)\s*\S/.test(line)) {
      throw createError(
        `Prompt file ${filePath} contains unsupported top-level heading '${line.trim()}'; expected '# System' or '# Following'`,
      );
    }
    buckets[activeSection].push(line);
  }

  const developerPrompt = (
    sawHeading ? buckets.system.join("\n") : buckets.preamble.join("\n")
  ).trim();
  if (!developerPrompt) {
    throw createError(
      `Prompt file ${filePath} must contain non-empty # System instructions`,
    );
  }

  const rawFollowing = buckets.following.join("\n").trim();
  const sessionFollowingInstruction = sawHeading ? rawFollowing || null : null;

  return {
    developerPrompt,
    filePath,
    sessionFollowingInstruction,
    version,
  };
}

export const parsePromptFile = parsePromptMarkdown;

export function createPromptSource(
  filePath: string = DEFAULT_PROMPT_FILE_PATH,
  createError: (message: string) => Error,
): () => PromptProfile {
  let stat: ReturnType<typeof statSync>;
  let raw: string;
  try {
    stat = statSync(filePath);
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw createError(`Cannot read prompt file ${filePath}: ${detail}`);
  }

  let cached: CachedPrompt = {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    profile: parsePromptMarkdown(raw, filePath, createError),
  };

  return () => {
    let nextStat: ReturnType<typeof statSync>;
    let nextRaw: string;
    try {
      nextStat = statSync(filePath);
      if (
        nextStat.ino === cached.ino &&
        nextStat.mtimeMs === cached.mtimeMs &&
        nextStat.ctimeMs === cached.ctimeMs &&
        nextStat.size === cached.size
      ) {
        return cached.profile;
      }
      if (nextStat.size === 0) {
        return cached.profile;
      }
      nextRaw = readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        // Retain the last verified prompt across transient atomic-save unlink/rename states.
        return cached.profile;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw createError(`Cannot read prompt file ${filePath}: ${detail}`);
    }

    if (nextRaw.length === 0) {
      // Retain the last verified prompt across 0-byte O_TRUNC mid-write states.
      return cached.profile;
    }

    const nextProfile = parsePromptMarkdown(nextRaw, filePath, createError);
    cached = {
      ino: nextStat.ino,
      mtimeMs: nextStat.mtimeMs,
      ctimeMs: nextStat.ctimeMs,
      size: nextStat.size,
      profile: nextProfile,
    };
    return cached.profile;
  };
}
