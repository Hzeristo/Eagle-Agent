import { mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isErrnoCode } from "@mas-chat/protocol";
import { buildBoardDeltaFromDocs } from "./board-delta.js";
import {
  parseBoardMarkdown,
  type BoardSection,
  type BoardSectionConflict,
} from "./board-merge.js";
import { MemorySandboxError } from "./errors.js";
import {
  normalizeNewlines,
  resolveContainedSandboxPath,
  writeTextAtomically,
} from "./sandbox-fs.js";

export const DEFAULT_BOARD_CONTENT = `# Working Board

（记录当前桌面正在推进的活跃议题、核实结论 \`[verified: <ref>]\` 与阶段性假说 \`[hypothesis: @bot]\`；完结议题请调用 \`board.archive\` 移入归档。）
`;

const DEFAULT_EPOCH_TIMESTAMP = "1970-01-01T00:00:00.000Z";
export const MAX_RETAINED_BOARD_REVISIONS = 32;

export interface BoardRevisionEntry {
  readonly author?: string;
  readonly content: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface BoardRevisionState {
  readonly currentRevision: number;
  readonly history: readonly BoardRevisionEntry[];
}

export interface BoardRevisionBackend {
  /** Pure CQS read: returns persisted state or undefined when uninitialized. */
  readState():
    | BoardRevisionState
    | undefined
    | Promise<BoardRevisionState | undefined>;
  /** Command: atomically persists head state and bounded revision history (with optional CAS expectedRevision). */
  writeState(
    state: BoardRevisionState,
    expectedRevision?: number,
  ): void | Promise<void>;
}

export interface BoardMutationEvent {
  readonly author?: string;
  readonly changedSections: readonly string[];
  readonly delta: string | null;
  readonly fromRevision: number;
  readonly kind: "patch" | "archive" | "external_sync";
  readonly toRevision: number;
}

export interface BoardSnapshot {
  readonly byteLength: number;
  readonly content: string;
  readonly lineCount: number;
  readonly revision: number;
  readonly sections: readonly BoardSection[];
  readonly updatedAt: string;
}

export type BoardPatchOutcome =
  | {
      readonly changedSections: readonly string[];
      readonly content: string;
      readonly delta: string | null;
      readonly merged: boolean;
      readonly ok: true;
      readonly revision: number;
    }
  | {
      readonly conflicts: readonly BoardSectionConflict[];
      readonly headContent: string;
      readonly headRevision: number;
      readonly ok: false;
    };

export interface BoardArchiveOutcome {
  readonly archivePath: string;
  readonly archiveRef: string;
  readonly content: string;
  readonly ok: true;
  readonly removedSectionSlug: string;
  readonly revision: number;
}

export interface BoardStoreOptions {
  /** Root `<MAS_CHAT_DATA_DIR>` (working board lives at `<dataDirectory>/board/`). */
  readonly dataDirectory: string;
  /** Optional mutation observer for fast-path kernel subscription routing & friction telemetry. */
  readonly onMutation?: (event: BoardMutationEvent) => void;
  /** Optional SQLite-backed revision ring (defaults to `<boardRoot>/.revisions.json`). */
  readonly revisionBackend?: BoardRevisionBackend;
}

export async function readPersistedBoardRevisions(
  boardRoot: string,
  backend: BoardRevisionBackend | undefined,
): Promise<BoardRevisionState | undefined> {
  if (backend) {
    const fromBackend = await backend.readState();
    if (fromBackend) return fromBackend;
  }
  const revPath = await resolveContainedSandboxPath(boardRoot, [
    ".revisions.json",
  ]);
  try {
    return JSON.parse(await readFile(revPath, "utf8")) as BoardRevisionState;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export async function writePersistedBoardRevisions(
  boardRoot: string,
  backend: BoardRevisionBackend | undefined,
  state: BoardRevisionState,
  expectedRevision?: number,
): Promise<void> {
  if (backend) {
    await backend.writeState(state, expectedRevision);
    return;
  }
  const revPath = await resolveContainedSandboxPath(boardRoot, [
    ".revisions.json",
  ]);
  await writeTextAtomically(revPath, JSON.stringify(state, null, 2));
}

export async function ensureBoardInitialized(
  boardRoot: string,
  backend: BoardRevisionBackend | undefined,
): Promise<void> {
  const archiveDir = await resolveContainedSandboxPath(boardRoot, ["archive"]);
  await mkdir(archiveDir, { recursive: true });
  const boardPath = await resolveContainedSandboxPath(boardRoot, ["BOARD.md"]);

  let boardExists = true;
  try {
    await stat(boardPath);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    boardExists = false;
  }

  if (!boardExists) {
    await writeTextAtomically(boardPath, DEFAULT_BOARD_CONTENT);
  }

  const existingState = await readPersistedBoardRevisions(boardRoot, backend);
  if (!existingState) {
    const diskContent = normalizeNewlines(await readFile(boardPath, "utf8"));
    const nowIso = new Date().toISOString();
    const initialState: BoardRevisionState = {
      currentRevision: 0,
      history: [
        {
          revision: 0,
          content: diskContent,
          updatedAt: nowIso,
        },
      ],
    };
    await writePersistedBoardRevisions(boardRoot, backend, initialState);
  } else if (backend) {
    const backendDirect = await backend.readState();
    if (!backendDirect) {
      await backend.writeState(existingState);
    }
  }
}

/**
 * Pure CQS read-only state inspector:
 * - Never calls `mkdir`, never creates `BOARD.md` or `.revisions.json`, and never mutates disk;
 * - Never throws `capacity_exceeded` so oversized hand-edited files remain readable for repair;
 * - Detects external manual edits on disk and projects `effectiveRevision = currentRevision + 1` in memory.
 */
export async function inspectBoardState(
  boardRoot: string,
  backend: BoardRevisionBackend | undefined,
): Promise<{
  content: string;
  effectiveRevision: number;
  history: readonly BoardRevisionEntry[];
  updatedAt: string;
}> {
  const boardPath = await resolveContainedSandboxPath(boardRoot, ["BOARD.md"]);
  let diskContent: string;
  let boardMtimeIso: string;
  try {
    const info = await stat(boardPath);
    boardMtimeIso = new Date(info.mtimeMs).toISOString();
    diskContent = normalizeNewlines(await readFile(boardPath, "utf8"));
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    const backendOnly = backend ? await backend.readState() : undefined;
    const latestBackend = backendOnly?.history.at(-1);
    if (backendOnly && latestBackend) {
      return {
        content: latestBackend.content,
        effectiveRevision: backendOnly.currentRevision,
        updatedAt: latestBackend.updatedAt,
        history: backendOnly.history,
      };
    }
    return {
      content: DEFAULT_BOARD_CONTENT,
      effectiveRevision: 0,
      updatedAt: DEFAULT_EPOCH_TIMESTAMP,
      history: [],
    };
  }

  const state = await readPersistedBoardRevisions(boardRoot, backend);
  if (!state) {
    return {
      content: diskContent,
      effectiveRevision: 0,
      updatedAt: boardMtimeIso,
      history: [
        {
          revision: 0,
          content: diskContent,
          updatedAt: boardMtimeIso,
        },
      ],
    };
  }
  const latestEntry = state.history.at(-1);
  if (!latestEntry || latestEntry.content.trim() !== diskContent.trim()) {
    const nextRev = state.currentRevision + 1;
    return {
      content: diskContent,
      effectiveRevision: nextRev,
      updatedAt: boardMtimeIso,
      history: [
        ...state.history,
        {
          revision: nextRev,
          content: diskContent,
          updatedAt: boardMtimeIso,
          author: "external",
        },
      ].slice(-MAX_RETAINED_BOARD_REVISIONS),
    };
  }
  return {
    content: diskContent,
    effectiveRevision: state.currentRevision,
    updatedAt: latestEntry.updatedAt,
    history: state.history,
  };
}

/**
 * Loads current writable board state WITHOUT enforcing the 120-line / 8 KB capacity check (`P1-8`)
 * so externally edited oversized `BOARD.md` files can always be archived or shrunk cleanly.
 */
export async function loadWritableBoardState(
  boardRoot: string,
  backend: BoardRevisionBackend | undefined,
  onMutation: ((event: BoardMutationEvent) => void) | undefined,
): Promise<{
  boardPath: string;
  diskContent: string;
  state: BoardRevisionState;
}> {
  await ensureBoardInitialized(boardRoot, backend);
  const boardPath = await resolveContainedSandboxPath(boardRoot, ["BOARD.md"]);
  const diskContent = normalizeNewlines(await readFile(boardPath, "utf8"));
  let state = (await readPersistedBoardRevisions(boardRoot, backend)) ?? {
    currentRevision: 0,
    history: [
      { revision: 0, content: diskContent, updatedAt: new Date().toISOString() },
    ],
  };

  const latestEntry = state.history.at(-1);
  if (!latestEntry || latestEntry.content.trim() !== diskContent.trim()) {
    const prevRev = state.currentRevision;
    const nextRev = prevRev + 1;
    const nowIso = new Date().toISOString();
    const prevDoc = latestEntry
      ? parseBoardMarkdown(latestEntry.content, { lenient: true })
      : { preamble: "", sections: [] };
    const curDoc = parseBoardMarkdown(diskContent, { lenient: true });
    state = {
      currentRevision: nextRev,
      history: [
        ...state.history,
        {
          revision: nextRev,
          content: diskContent,
          updatedAt: nowIso,
          author: "external",
        },
      ].slice(-MAX_RETAINED_BOARD_REVISIONS),
    };
    await writePersistedBoardRevisions(boardRoot, backend, state, prevRev);
    const delta = buildBoardDeltaFromDocs(prevDoc, curDoc, prevRev, nextRev);
    const prevMap = new Map(prevDoc.sections.map((s) => [s.slug, s.body]));
    const changedSections = curDoc.sections
      .filter((s) => prevMap.get(s.slug) !== s.body)
      .map((s) => s.slug);
    onMutation?.({
      kind: "external_sync",
      author: "external",
      fromRevision: prevRev,
      toRevision: nextRev,
      changedSections,
      delta,
    });
  }

  return { boardPath, diskContent, state };
}

export function resolveBaseRevisionEntry(
  state: BoardRevisionState,
  baseRevision: number | undefined,
): BoardRevisionEntry | undefined {
  if (baseRevision === undefined) {
    return state.history.at(-1)!;
  }
  if (
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 0 ||
    baseRevision > state.currentRevision
  ) {
    throw new MemorySandboxError(
      "invalid_arguments",
      `Invalid baseRevision ${baseRevision} (current head revision is ${state.currentRevision})`,
    );
  }
  return state.history.find((h) => h.revision === baseRevision);
}

export async function appendBoardArchiveEntry(
  boardRoot: string,
  targetSec: BoardSection,
  iso: string,
  summaryNote: string | undefined,
): Promise<{ archivePath: string; archiveRef: string }> {
  const yearMonth = iso.slice(0, 7);
  const archiveFilePath = await resolveContainedSandboxPath(boardRoot, [
    "archive",
    `${yearMonth}.md`,
  ]);

  const archiveEntryLines = [
    `## ${targetSec.heading} {#${targetSec.slug}}`,
    `- archivedAt: ${iso}`,
    ...(summaryNote?.trim() ? [`- resolution: ${summaryNote.trim()}`] : []),
    "",
    ...(targetSec.body ? [targetSec.body, ""] : []),
    "---",
    "",
  ];
  await mkdir(path.dirname(archiveFilePath), { recursive: true });
  const handle = await open(archiveFilePath, "a", 0o600);
  try {
    await handle.writeFile(`${archiveEntryLines.join("\n")}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  return {
    archivePath: `board/archive/${yearMonth}.md`,
    archiveRef: `archive:${yearMonth}#${targetSec.slug}`,
  };
}
