import { mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  encodeBoardDeltaXml,
  isErrnoCode,
  type JsonObject,
} from "@mas-chat/protocol";
import {
  buildBoardDeltaFromDocs,
  buildBoardPatchCandidateDoc,
  mergeParsedBoardThreeWay,
  parseBoardMarkdown,
  slugifyBoardHeading,
  validateBoardCapacity,
  type BoardSection,
  type BoardSectionConflict,
  type ParsedBoardDocument,
} from "./board-merge.js";
import { memoryBoundary, MemorySandboxError } from "./sandbox-fs.js";
import {
  countLines,
  normalizeNewlines,
  resolveContainedSandboxPath,
  writeTextAtomically,
} from "./sandbox-fs.js";

const DEFAULT_BOARD_CONTENT = `# Working Board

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

export interface BoardExternalSyncOutcome {
  readonly changedSections: readonly string[];
  readonly delta: string | null;
  readonly fromRevision: number;
  readonly synced: boolean;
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
      readonly byteLength?: number;
      readonly changedSections: readonly string[];
      readonly content: string;
      readonly delta: string | null;
      readonly merged: boolean;
      readonly mtimeMs?: number;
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
  readonly byteLength: number;
  readonly content: string;
  readonly mtimeMs: number;
  readonly ok: true;
  readonly removedSectionSlug: string;
  readonly revision: number;
}

export interface BoardStoreOptions {
  /** Root `<MAS_CHAT_DATA_DIR>` (working board lives at `<dataDirectory>/board/`). */
  readonly dataDirectory: string;
  /** Optional SQLite-backed revision ring (defaults to `<boardRoot>/.revisions.json`). */
  readonly revisionBackend?: BoardRevisionBackend;
}

function resolveBaseRevisionEntry(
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

export class BoardStore {
  readonly boardRoot: string;
  readonly #revisionBackend: BoardRevisionBackend | undefined;
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: BoardStoreOptions) {
    this.boardRoot = path.resolve(options.dataDirectory, "board");
    this.#revisionBackend = options.revisionBackend;
  }

  #serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(fn, fn);
    this.#writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #readPersistedRevisions(): Promise<BoardRevisionState | undefined> {
    if (this.#revisionBackend) {
      const fromBackend = await this.#revisionBackend.readState();
      if (fromBackend) return fromBackend;
    }
    const revPath = await resolveContainedSandboxPath(this.boardRoot, [
      ".revisions.json",
    ]);
    try {
      return JSON.parse(await readFile(revPath, "utf8")) as BoardRevisionState;
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  async #writePersistedRevisions(
    state: BoardRevisionState,
    expectedRevision?: number,
  ): Promise<void> {
    if (this.#revisionBackend) {
      await this.#revisionBackend.writeState(state, expectedRevision);
      return;
    }
    const revPath = await resolveContainedSandboxPath(this.boardRoot, [
      ".revisions.json",
    ]);
    await writeTextAtomically(revPath, JSON.stringify(state, null, 2));
  }

  async #ensureInitializedUnlocked(): Promise<void> {
    const archiveDir = await resolveContainedSandboxPath(this.boardRoot, [
      "archive",
    ]);
    await mkdir(archiveDir, { recursive: true });
    const boardPath = await resolveContainedSandboxPath(this.boardRoot, [
      "BOARD.md",
    ]);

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

    const existingState = await this.#readPersistedRevisions();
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
      await this.#writePersistedRevisions(initialState);
    } else if (this.#revisionBackend) {
      const backendDirect = await this.#revisionBackend.readState();
      if (!backendDirect) {
        await this.#revisionBackend.writeState(existingState);
      }
    }
  }

  /**
   * Pure CQS read-only state inspector:
   * - Never calls `mkdir`, never creates `BOARD.md` or `.revisions.json`, and never mutates disk;
   * - Never throws `capacity_exceeded` so oversized hand-edited files remain readable for repair;
   * - Detects external manual edits on disk and projects `effectiveRevision = currentRevision + 1` in memory.
   */
  async #inspectBoardState(): Promise<{
    content: string;
    effectiveRevision: number;
    history: readonly BoardRevisionEntry[];
    updatedAt: string;
  }> {
    const boardPath = await resolveContainedSandboxPath(this.boardRoot, [
      "BOARD.md",
    ]);
    let diskContent: string;
    let boardMtimeIso: string;
    try {
      const info = await stat(boardPath);
      boardMtimeIso = new Date(info.mtimeMs).toISOString();
      diskContent = normalizeNewlines(await readFile(boardPath, "utf8"));
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      const backendOnly = this.#revisionBackend
        ? await this.#revisionBackend.readState()
        : undefined;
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

    const state = await this.#readPersistedRevisions();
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
  async #loadWritableBoardState(): Promise<{
    boardPath: string;
    diskContent: string;
    externalSync: BoardExternalSyncOutcome;
    state: BoardRevisionState;
  }> {
    await this.#ensureInitializedUnlocked();
    const boardPath = await resolveContainedSandboxPath(this.boardRoot, [
      "BOARD.md",
    ]);
    const diskContent = normalizeNewlines(await readFile(boardPath, "utf8"));
    let state = (await this.#readPersistedRevisions()) ?? {
      currentRevision: 0,
      history: [
        {
          revision: 0,
          content: diskContent,
          updatedAt: new Date().toISOString(),
        },
      ],
    };

    let externalSync: BoardExternalSyncOutcome = {
      synced: false,
      fromRevision: state.currentRevision,
      toRevision: state.currentRevision,
      changedSections: [],
      delta: null,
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
      await this.#writePersistedRevisions(state, prevRev);
      const delta = buildBoardDeltaFromDocs(prevDoc, curDoc, prevRev, nextRev);
      const prevMap = new Map(prevDoc.sections.map((s) => [s.slug, s.body]));
      const changedSections = curDoc.sections
        .filter((s) => prevMap.get(s.slug) !== s.body)
        .map((s) => s.slug);
      externalSync = {
        synced: true,
        fromRevision: prevRev,
        toRevision: nextRev,
        changedSections,
        delta,
      };
    }

    return { boardPath, diskContent, state, externalSync };
  }

  /** Synchronizes an external editor save on `BOARD.md` into the revision ring without observer callbacks. */
  async syncExternalDiskEdit(): Promise<BoardExternalSyncOutcome> {
    return this.#serialized(async () => {
      const { externalSync } = await this.#loadWritableBoardState();
      return externalSync;
    });
  }

  async #appendArchiveEntry(
    targetSec: BoardSection,
    iso: string,
    summaryNote: string | undefined,
  ): Promise<{ archivePath: string; archiveRef: string }> {
    const yearMonth = iso.slice(0, 7);
    const archiveFilePath = await resolveContainedSandboxPath(this.boardRoot, [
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

  async #commitBoardWriteUnlocked(
    boardPath: string,
    previousDiskContent: string,
    nextContent: string,
    nextState: BoardRevisionState,
    expectedRevision: number,
  ): Promise<{ byteLength: number; mtimeMs: number }> {
    const written = await writeTextAtomically(boardPath, nextContent);
    try {
      await this.#writePersistedRevisions(nextState, expectedRevision);
    } catch (error) {
      await writeTextAtomically(boardPath, previousDiskContent).catch(
        () => undefined,
      );
      throw error;
    }
    return written;
  }

  async initialize(): Promise<void> {
    return this.#serialized(() => this.#ensureInitializedUnlocked());
  }

  async read(): Promise<BoardSnapshot> {
    await this.#writeQueue;
    const inspected = await this.#inspectBoardState();
    const parsed = parseBoardMarkdown(inspected.content, { lenient: true });
    return {
      content: inspected.content,
      revision: inspected.effectiveRevision,
      updatedAt: inspected.updatedAt,
      lineCount: countLines(inspected.content),
      byteLength: Buffer.byteLength(inspected.content, "utf8"),
      sections: parsed.sections,
    };
  }

  async patch(options: {
    author?: string;
    baseRevision?: number;
    content?: string;
    deleteSection?: string;
    section?: string;
    sectionContent?: string;
  }): Promise<BoardPatchOutcome> {
    const baseRevision = memoryBoundary.optSafeInt(
      options.baseRevision,
      "baseRevision",
      { min: 0 },
    );
    const author = memoryBoundary.optNonEmptyString(options.author, "author");
    const content = memoryBoundary.optNonEmptyString(
      options.content,
      "content",
      { trim: false },
    );
    const section = memoryBoundary.optNonEmptyString(
      options.section,
      "section",
    );
    const sectionContent = memoryBoundary.optString(
      options.sectionContent,
      "sectionContent",
    );
    const deleteSection = memoryBoundary.optNonEmptyString(
      options.deleteSection,
      "deleteSection",
    );

    const mode = memoryBoundary.exclusiveMode(
      {
        content: content !== undefined,
        section: section !== undefined,
        deleteSection: deleteSection !== undefined,
      },
      { label: "board.patch" },
    );
    if (mode !== "section" && sectionContent !== undefined) {
      throw new MemorySandboxError(
        "invalid_arguments",
        "board.patch: 'sectionContent' is only valid when 'section' is specified",
      );
    }

    return this.#serialized(async () => {
      const { boardPath, diskContent, state } =
        await this.#loadWritableBoardState();
      const headRev = state.currentRevision;

      const baseEntry = resolveBaseRevisionEntry(state, baseRevision);
      if (!baseEntry) {
        return {
          ok: false,
          headRevision: headRev,
          headContent: diskContent,
          conflicts: [
            {
              slug: "_evicted_base",
              heading: "(Base Revision Evicted)",
              ref: "board#_evicted_base",
              baseContent: null,
              headContent: diskContent,
              candidateContent: null,
            },
          ],
        };
      }

      const headDoc = parseBoardMarkdown(diskContent, { lenient: true });
      const baseDoc =
        baseEntry.content === diskContent
          ? headDoc
          : parseBoardMarkdown(baseEntry.content, { lenient: true });

      const candDoc = buildBoardPatchCandidateDoc(mode, baseDoc, {
        ...(content === undefined ? {} : { content }),
        ...(section === undefined ? {} : { section }),
        ...(sectionContent === undefined ? {} : { sectionContent }),
        ...(deleteSection === undefined ? {} : { deleteSection }),
      });

      const merged = mergeParsedBoardThreeWay(baseDoc, headDoc, candDoc);
      if (!merged.ok) {
        return {
          ok: false,
          headRevision: headRev,
          headContent: diskContent,
          conflicts: merged.conflicts,
        };
      }

      // Enforce 120-line / 8 KB capacity strictly on the post-merge candidate BEFORE persistence
      validateBoardCapacity(merged.content);

      if (
        merged.changedSections.length === 0 &&
        merged.doc.preamble === headDoc.preamble
      ) {
        return {
          ok: true,
          revision: headRev,
          merged: false,
          changedSections: [],
          content: diskContent,
          delta: null,
        };
      }

      const nextRev = headRev + 1;
      const nowIso = new Date().toISOString();
      const nextState: BoardRevisionState = {
        currentRevision: nextRev,
        history: [
          ...state.history,
          {
            revision: nextRev,
            content: merged.content,
            updatedAt: nowIso,
            ...(author ? { author } : {}),
          },
        ].slice(-MAX_RETAINED_BOARD_REVISIONS),
      };

      const written = await this.#commitBoardWriteUnlocked(
        boardPath,
        diskContent,
        merged.content,
        nextState,
        headRev,
      );

      const delta = buildBoardDeltaFromDocs(headDoc, merged.doc, headRev, nextRev);

      return {
        ok: true,
        revision: nextRev,
        merged: merged.merged,
        changedSections: merged.changedSections,
        content: merged.content,
        delta,
        byteLength: written.byteLength,
        mtimeMs: written.mtimeMs,
      };
    });
  }

  async archiveSection(options: {
    author?: string;
    baseRevision?: number;
    now?: Date;
    section: string;
    summaryNote?: string;
  }): Promise<BoardArchiveOutcome> {
    const section = memoryBoundary.reqNonEmptyString(
      options.section,
      "section",
    );
    const baseRevision = memoryBoundary.optSafeInt(
      options.baseRevision,
      "baseRevision",
      { min: 0 },
    );
    const summaryNote = memoryBoundary.optString(
      options.summaryNote,
      "summaryNote",
    );
    const author = memoryBoundary.optNonEmptyString(options.author, "author");

    return this.#serialized(async () => {
      const { boardPath, diskContent, state } =
        await this.#loadWritableBoardState();
      const headDoc = parseBoardMarkdown(diskContent, { lenient: true });
      const targetSlug = slugifyBoardHeading(section);
      const targetSec = headDoc.sections.find((s) => s.slug === targetSlug);
      if (!targetSec) {
        throw new MemorySandboxError(
          "not_found",
          `Section '${section}' (slug '${targetSlug}') not found on BOARD.md`,
        );
      }

      const baseEntry = resolveBaseRevisionEntry(state, baseRevision);
      if (!baseEntry) {
        throw new MemorySandboxError(
          "board_conflict",
          `Base revision ${baseRevision} has rolled out of the retention ring (current head revision is ${state.currentRevision}); re-read BOARD.md first`,
          {
            headRevision: state.currentRevision,
            headContent: diskContent,
            conflicts: [
              {
                slug: targetSlug,
                heading: targetSec.heading,
                ref: targetSec.ref,
                baseContent: null,
                headContent: targetSec.body,
                candidateContent: null,
              },
            ],
          },
        );
      }

      const baseDoc =
        baseEntry.content === diskContent
          ? headDoc
          : parseBoardMarkdown(baseEntry.content, { lenient: true });
      const candDoc: ParsedBoardDocument = {
        preamble: baseDoc.preamble,
        sections: baseDoc.sections.filter((s) => s.slug !== targetSlug),
      };

      const merged = mergeParsedBoardThreeWay(baseDoc, headDoc, candDoc);
      if (!merged.ok) {
        throw new MemorySandboxError(
          "board_conflict",
          `Cannot archive section '${targetSec.heading}': section was concurrently modified at revision ${state.currentRevision}`,
          {
            headRevision: state.currentRevision,
            headContent: diskContent,
            conflicts: merged.conflicts as unknown as JsonObject[],
          },
        );
      }

      const iso = (options.now ?? new Date()).toISOString();
      const { archivePath, archiveRef } = await this.#appendArchiveEntry(
        targetSec,
        iso,
        summaryNote,
      );

      const headRev = state.currentRevision;
      const nextRev = headRev + 1;
      const nextState: BoardRevisionState = {
        currentRevision: nextRev,
        history: [
          ...state.history,
          {
            revision: nextRev,
            content: merged.content,
            updatedAt: iso,
            ...(author ? { author } : {}),
          },
        ].slice(-MAX_RETAINED_BOARD_REVISIONS),
      };

      const written = await this.#commitBoardWriteUnlocked(
        boardPath,
        diskContent,
        merged.content,
        nextState,
        headRev,
      );

      return {
        ok: true,
        revision: nextRev,
        removedSectionSlug: targetSlug,
        archivePath,
        archiveRef,
        content: merged.content,
        byteLength: written.byteLength,
        mtimeMs: written.mtimeMs,
      };
    });
  }

  async computeDeltaSince(seenRevision: number): Promise<string | null> {
    const rev = memoryBoundary.reqSafeInt(seenRevision, "seenRevision", {
      min: 0,
    });
    await this.#writeQueue;
    const inspected = await this.#inspectBoardState();
    if (rev >= inspected.effectiveRevision) return null;

    const seenEntry = inspected.history.find((h) => h.revision === rev);
    if (seenEntry) {
      return buildBoardDeltaFromDocs(
        parseBoardMarkdown(seenEntry.content, { lenient: true }),
        parseBoardMarkdown(inspected.content, { lenient: true }),
        rev,
        inspected.effectiveRevision,
      );
    }
    return encodeBoardDeltaXml(
      rev,
      inspected.effectiveRevision,
      inspected.content.trim(),
    );
  }

  async buildEpochBoardSnapshot(): Promise<{
    promptBlock: string;
    revision: number;
  }> {
    const snap = await this.read();
    return {
      revision: snap.revision,
      promptBlock: `<working_board rev="${snap.revision}">\n${snap.content.trim()}\n</working_board>`,
    };
  }
}
