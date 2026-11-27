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

function stripFrontmatter(source: string): { body: string; version: string } {
  const normalized = source.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized, version: "unversioned" };
  }
  const closingIndex = normalized.indexOf("\n---\n", 4);
  if (closingIndex < 0) {
    return { body: normalized, version: "unversioned" };
  }
  const header = normalized.slice(4, closingIndex);
  const body = normalized.slice(closingIndex + 5);
  let version = "unversioned";
  for (const line of header.split("\n")) {
    const match = /^version\s*:\s*(.+?)\s*$/i.exec(line.trim());
    if (match?.[1]) {
      version = match[1].replace(/^["']|["']$/g, "").trim() || "unversioned";
    }
  }
  return { body, version };
}

export function parsePromptMarkdown(
  raw: string,
  filePath: string,
  createError: (message: string) => Error,
): PromptProfile {
  const { body, version } = stripFrontmatter(raw);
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
    try {
      const nextStat = statSync(filePath);
      if (
        nextStat.ino === cached.ino &&
        nextStat.mtimeMs === cached.mtimeMs &&
        nextStat.ctimeMs === cached.ctimeMs &&
        nextStat.size === cached.size
      ) {
        return cached.profile;
      }
      const nextRaw = readFileSync(filePath, "utf8");
      const nextProfile = parsePromptMarkdown(nextRaw, filePath, createError);
      cached = {
        ino: nextStat.ino,
        mtimeMs: nextStat.mtimeMs,
        ctimeMs: nextStat.ctimeMs,
        size: nextStat.size,
        profile: nextProfile,
      };
      return cached.profile;
    } catch {
      // Retain the last verified prompt across transient atomic-save states.
      return cached.profile;
    }
  };
}
