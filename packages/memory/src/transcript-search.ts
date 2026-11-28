import { readFile } from "node:fs/promises";
import {
  isErrnoCode,
  type SessionSearchHit,
  type TurnSearchFilter,
} from "@mas-chat/protocol";
import { parseInboxNoteDocument } from "./frontmatter.js";
import {
  DEFAULT_NEUTRAL_MEMORY_INDEX,
  memoryRootExists,
  scanMemoryDiskFiles,
} from "./memory-scanner.js";
import { normalizeNewlines, resolveContainedSandboxPath } from "./sandbox-fs.js";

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

/**
 * Pure adapter converting a `TurnRunStore` / `RunJournalStore` FTS turn-search function
 * into a deduplicated `TranscriptSearchPort` for `MemoryStore`.
 */
export function createTranscriptSearchPort(
  searchTurns:
    | ((
        query: string,
        filter?: TurnSearchFilter,
      ) => Promise<SessionSearchHit[]>)
    | undefined,
): TranscriptSearchPort | undefined {
  if (!searchTurns) return undefined;

  return async (
    queries: readonly string[],
    limit: number,
  ): Promise<readonly TranscriptSearchCard[]> => {
    const byTurnKey = new Map<
      string,
      { hit: SessionSearchHit; matchedQueries: Set<string> }
    >();

    for (const query of queries) {
      const hits = await searchTurns(query, { includeArchived: true, limit });
      for (const hit of hits) {
        const key = `${hit.sessionId}/${hit.turnId}`;
        let entry = byTurnKey.get(key);
        if (!entry) {
          entry = { hit, matchedQueries: new Set() };
          byTurnKey.set(key, entry);
        }
        entry.matchedQueries.add(query);
      }
    }

    return [...byTurnKey.values()]
      .slice(0, limit)
      .map(({ hit, matchedQueries }) => {
        const combined = `${hit.userText} — ${hit.assistantText}`
          .replace(/\s+/g, " ")
          .trim();
        const chars = [...combined];
        const excerpt =
          chars.length <= 160
            ? combined
            : `${chars.slice(0, 159).join("")}…`;
        return {
          source: "transcript" as const,
          ref: `turn:${hit.sessionId}/${hit.turnId}`,
          sessionId: hit.sessionId,
          turnId: hit.turnId,
          ...(hit.title ? { title: hit.title } : {}),
          excerpt,
          matchedQueries: [...matchedQueries],
          updatedAt: hit.updatedAt,
        };
      });
  };
}

export async function buildEpochMemorySnapshotFromDisk(
  memoryRoot: string,
  limit: number,
): Promise<string> {
  let memoryText = DEFAULT_NEUTRAL_MEMORY_INDEX.trim();
  if (await memoryRootExists(memoryRoot)) {
    const memoryTarget = await resolveContainedSandboxPath(memoryRoot, [
      "MEMORY.md",
    ]);
    try {
      memoryText = normalizeNewlines(
        await readFile(memoryTarget, "utf8"),
      ).trim();
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  }

  if (limit <= 0) {
    return `<memory_index>\n${memoryText}\n</memory_index>`;
  }

  const inboxFiles = await scanMemoryDiskFiles(memoryRoot, {
    onlyLayers: new Set(["inbox"]),
  });
  if (inboxFiles.length === 0) {
    return `<memory_index>\n${memoryText}\n</memory_index>`;
  }

  const recentFiles = inboxFiles.slice(-limit);
  const inboxLines: string[] = [];
  for (const file of recentFiles) {
    const raw = normalizeNewlines(await readFile(file.absolutePath, "utf8"));
    const parsed = parseInboxNoteDocument(raw, file.relPath);
    inboxLines.push(
      `- [${parsed.category}] \`${file.relPath}\`: ${parsed.summary}`,
    );
  }
  const omitted = inboxFiles.length - recentFiles.length;
  if (omitted > 0) {
    inboxLines.push(
      `- (... +${omitted} earlier inbox notes via memory.index)`,
    );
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
