import { mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  buildBoardDeltaFromDocs,
  mergeParsedBoardThreeWay,
  parseBoardMarkdown,
  slugifyBoardHeading,
  validateBoardCapacity,
  type BoardSection,
  type BoardSectionConflict,
  type ParsedBoardDocument,
} from "./board-merge.js";
import { MemorySandboxError } from "./errors.js";
import {
  countLines,
  isErrnoCode,
  normalizeNewlines,
  resolveContainedSandboxPath,
  writeTextAtomically,
} from "./sandbox-fs.js";

const DEFAULT_BOARD_CONTENT = `# Working Board

（记录当前桌面正在推进的活跃议题、核实结论 \`[verified: <ref>]\` 与阶段性假说 \`[hypothesis: @bot]\`；完结议题请调用 \`board.archive\` 移入归档。）
`;

const DEFAULT_EPOCH_TIMESTAMP = "1970-01-01T00:00:00.000Z";
const MAX_RETAINED_BOARD_REVISIONS = 32;

interface BoardRevisionEntry {
  readonly author?: string;
  readonly content: string;
  readonly revision: number;
  readonly updatedAt: string;
}

interface BoardRevisionStateFile {
  readonly currentRevision: number;
  readonly history: readonly BoardRevisionEntry[];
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
}

export class BoardStore {
  readonly boardRoot: string;
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: BoardStoreOptions) {
    this.boardRoot = path.resolve(options.dataDirectory, "board");
  }

  #serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(fn, fn);
    this.#writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async initialize(): Promise<void> {
    const archiveDir = await resolveContainedSandboxPath(this.boardRoot, [
      "archive",
    ]);
    await mkdir(archiveDir, { recursive: true });
    const boardPath = await resolveContainedSandboxPath(this.boardRoot, [
      "BOARD.md",
    ]);
    const revPath = await resolveContainedSandboxPath(this.boardRoot, [
      ".revisions.json",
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

    try {
      await stat(revPath);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      const diskContent = normalizeNewlines(await readFile(boardPath, "utf8"));
      const nowIso = new Date().toISOString();
      const initialState: BoardRevisionStateFile = {
        currentRevision: 0,
        history: [
          {
            revision: 0,
            content: diskContent,
            updatedAt: nowIso,
          },
        ],
      };
      await writeTextAtomically(revPath, JSON.stringify(initialState, null, 2));
    }
  }

  /**
   * Pure CQS read-only state inspector:
   * - Never calls `mkdir`, never creates `BOARD.md` or `.revisions.json`, and never mutates disk;
   * - Never throws `capacity_exceeded` so oversized hand-edited files remain readable for repair;
   * - Detects external manual edits on disk and projects `effectiveRevision = currentRevision + 1` in memory.
   */
  async #inspectStateUnlocked(): Promise<{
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
      return {
        content: DEFAULT_BOARD_CONTENT,
        effectiveRevision: 0,
        updatedAt: DEFAULT_EPOCH_TIMESTAMP,
        history: [],
      };
    }

    const revPath = await resolveContainedSandboxPath(this.boardRoot, [
      ".revisions.json",
    ]);
    try {
      const state = JSON.parse(
        await readFile(revPath, "utf8"),
      ) as BoardRevisionStateFile;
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
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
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
  }

  async #loadWritableStateUnlocked(): Promise<{
    boardPath: string;
    diskContent: string;
    revPath: string;
    state: BoardRevisionStateFile;
  }> {
    await this.initialize();
    const boardPath = await resolveContainedSandboxPath(this.boardRoot, [
      "BOARD.md",
    ]);
    const revPath = await resolveContainedSandboxPath(this.boardRoot, [
      ".revisions.json",
    ]);

    const diskContent = normalizeNewlines(await readFile(boardPath, "utf8"));
    let state = JSON.parse(
      await readFile(revPath, "utf8"),
    ) as BoardRevisionStateFile;

    const latestEntry = state.history.at(-1);
    if (!latestEntry || latestEntry.content.trim() !== diskContent.trim()) {
      validateBoardCapacity(diskContent);
      const nextRev = state.currentRevision + 1;
      const nowIso = new Date().toISOString();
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
      await writeTextAtomically(revPath, JSON.stringify(state, null, 2));
    }

    return { boardPath, revPath, diskContent, state };
  }

  #resolveBaseRevisionEntry(
    state: BoardRevisionStateFile,
    baseRevision: number | undefined,
  ): BoardRevisionEntry | undefined {
    if (baseRevision === undefined) {
      return state.history.at(-1)!;
    }
    if (
      !Number.isInteger(baseRevision) ||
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

  async read(): Promise<BoardSnapshot> {
    await this.#writeQueue;
    const inspected = await this.#inspectStateUnlocked();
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
    return this.#serialized(async () => {
      const { boardPath, revPath, diskContent, state } =
        await this.#loadWritableStateUnlocked();
      const headRev = state.currentRevision;

      const baseEntry = this.#resolveBaseRevisionEntry(
        state,
        options.baseRevision,
      );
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

      const headDoc = parseBoardMarkdown(diskContent);
      const baseDoc =
        baseEntry.content === diskContent
          ? headDoc
          : parseBoardMarkdown(baseEntry.content);

      let candDoc: ParsedBoardDocument;
      if (typeof options.content === "string") {
        candDoc = parseBoardMarkdown(options.content);
      } else if (
        typeof options.deleteSection === "string" &&
        options.deleteSection.trim()
      ) {
        const targetSlug = slugifyBoardHeading(options.deleteSection);
        const filtered = baseDoc.sections.filter((s) => s.slug !== targetSlug);
        if (filtered.length === baseDoc.sections.length) {
          throw new MemorySandboxError(
            "not_found",
            `Section '${options.deleteSection}' (slug '${targetSlug}') not found on BOARD.md`,
          );
        }
        candDoc = { preamble: baseDoc.preamble, sections: filtered };
      } else if (
        typeof options.section === "string" &&
        options.section.trim()
      ) {
        const cleanHeading = options.section.replace(/^#+\s*/, "").trim();
        const targetSlug = slugifyBoardHeading(cleanHeading);
        const rawSecBody = normalizeNewlines(options.sectionContent ?? "")
          .replace(/^##\s+.+?\n+/, "")
          .trim();
        const idx = baseDoc.sections.findIndex((s) => s.slug === targetSlug);
        const nextSection: BoardSection = {
          slug: targetSlug,
          heading: cleanHeading,
          body: rawSecBody,
          ref: `board#${targetSlug}`,
        };
        const nextSections =
          idx >= 0
            ? baseDoc.sections.map((s, i) => (i === idx ? nextSection : s))
            : [...baseDoc.sections, nextSection];
        candDoc = { preamble: baseDoc.preamble, sections: nextSections };
      } else {
        throw new MemorySandboxError(
          "invalid_arguments",
          "board.patch requires either 'content', 'section' + 'sectionContent', or 'deleteSection'",
        );
      }

      const merged = mergeParsedBoardThreeWay(baseDoc, headDoc, candDoc);
      if (!merged.ok) {
        return {
          ok: false,
          headRevision: headRev,
          headContent: diskContent,
          conflicts: merged.conflicts,
        };
      }

      if (merged.changedSections.length === 0 && merged.doc.preamble === headDoc.preamble) {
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
      await writeTextAtomically(boardPath, merged.content);

      const nextState: BoardRevisionStateFile = {
        currentRevision: nextRev,
        history: [
          ...state.history,
          {
            revision: nextRev,
            content: merged.content,
            updatedAt: nowIso,
            ...(options.author ? { author: options.author } : {}),
          },
        ].slice(-MAX_RETAINED_BOARD_REVISIONS),
      };
      await writeTextAtomically(revPath, JSON.stringify(nextState, null, 2));

      return {
        ok: true,
        revision: nextRev,
        merged: merged.merged,
        changedSections: merged.changedSections,
        content: merged.content,
        delta: buildBoardDeltaFromDocs(headDoc, merged.doc, headRev, nextRev),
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
    return this.#serialized(async () => {
      const { boardPath, revPath, diskContent, state } =
        await this.#loadWritableStateUnlocked();
      const headDoc = parseBoardMarkdown(diskContent);
      const targetSlug = slugifyBoardHeading(options.section);
      const targetSec = headDoc.sections.find((s) => s.slug === targetSlug);
      if (!targetSec) {
        throw new MemorySandboxError(
          "not_found",
          `Section '${options.section}' (slug '${targetSlug}') not found on BOARD.md`,
        );
      }

      const baseEntry = this.#resolveBaseRevisionEntry(
        state,
        options.baseRevision,
      );
      if (!baseEntry) {
        throw new MemorySandboxError(
          "board_conflict",
          `Base revision ${options.baseRevision} has rolled out of the retention ring (current head revision is ${state.currentRevision}); re-read BOARD.md first`,
          { headRevision: state.currentRevision },
        );
      }

      const baseDoc =
        baseEntry.content === diskContent
          ? headDoc
          : parseBoardMarkdown(baseEntry.content);
      const candDoc: ParsedBoardDocument = {
        preamble: baseDoc.preamble,
        sections: baseDoc.sections.filter((s) => s.slug !== targetSlug),
      };

      const merged = mergeParsedBoardThreeWay(baseDoc, headDoc, candDoc);
      if (!merged.ok) {
        throw new MemorySandboxError(
          "board_conflict",
          `Cannot archive section '${targetSec.heading}': section was concurrently modified at revision ${state.currentRevision}`,
          { headRevision: state.currentRevision },
        );
      }

      const now = options.now ?? new Date();
      const iso = now.toISOString();
      const yearMonth = iso.slice(0, 7);
      const archiveFilePath = await resolveContainedSandboxPath(this.boardRoot, [
        "archive",
        `${yearMonth}.md`,
      ]);

      const archiveEntryLines = [
        `## ${targetSec.heading} {#${targetSlug}}`,
        `- archivedAt: ${iso}`,
        ...(options.summaryNote?.trim()
          ? [`- resolution: ${options.summaryNote.trim()}`]
          : []),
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

      const nextRev = state.currentRevision + 1;
      await writeTextAtomically(boardPath, merged.content);
      const nextState: BoardRevisionStateFile = {
        currentRevision: nextRev,
        history: [
          ...state.history,
          {
            revision: nextRev,
            content: merged.content,
            updatedAt: iso,
            ...(options.author ? { author: options.author } : {}),
          },
        ].slice(-MAX_RETAINED_BOARD_REVISIONS),
      };
      await writeTextAtomically(revPath, JSON.stringify(nextState, null, 2));

      return {
        ok: true,
        revision: nextRev,
        removedSectionSlug: targetSlug,
        archivePath: `board/archive/${yearMonth}.md`,
        archiveRef: `archive:${yearMonth}#${targetSlug}`,
        content: merged.content,
      };
    });
  }

  /**
   * Pure CQS `<board_delta rev="seen->head">` computation (zero disk writes).
   */
  async computeDeltaSince(seenRevision: number): Promise<string | null> {
    await this.#writeQueue;
    const inspected = await this.#inspectStateUnlocked();
    if (seenRevision >= inspected.effectiveRevision) return null;

    const seenEntry = inspected.history.find((h) => h.revision === seenRevision);
    if (seenEntry) {
      return buildBoardDeltaFromDocs(
        parseBoardMarkdown(seenEntry.content, { lenient: true }),
        parseBoardMarkdown(inspected.content, { lenient: true }),
        seenRevision,
        inspected.effectiveRevision,
      );
    }
    return `<board_delta rev="${seenRevision}->${inspected.effectiveRevision}">\n${inspected.content.trim()}\n</board_delta>`;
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
