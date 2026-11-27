import { mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  buildBoardDelta,
  mergeBoardThreeWay,
  parseBoardMarkdown,
  serializeBoardDocument,
  slugifyBoardHeading,
  validateBoardCapacity,
  type BoardSection,
  type BoardSectionConflict,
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
      validateBoardCapacity(DEFAULT_BOARD_CONTENT);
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

  async #loadStateUnlocked(): Promise<{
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

    // Detect external manual edits to BOARD.md (e.g. user saved in editor) and advance revision!
    const latestEntry = state.history.at(-1);
    if (!latestEntry || latestEntry.content.trim() !== diskContent.trim()) {
      validateBoardCapacity(diskContent);
      const nextRev = state.currentRevision + 1;
      const nowIso = new Date().toISOString();
      const updatedHistory = [
        ...state.history,
        {
          revision: nextRev,
          content: diskContent,
          updatedAt: nowIso,
          author: "external",
        },
      ].slice(-MAX_RETAINED_BOARD_REVISIONS);
      state = {
        currentRevision: nextRev,
        history: updatedHistory,
      };
      await writeTextAtomically(revPath, JSON.stringify(state, null, 2));
    }

    return { boardPath, revPath, diskContent, state };
  }

  async read(): Promise<BoardSnapshot> {
    return this.#serialized(async () => {
      const { diskContent, state } = await this.#loadStateUnlocked();
      const parsed = parseBoardMarkdown(diskContent);
      const latest = state.history.at(-1);
      return {
        content: diskContent,
        revision: state.currentRevision,
        updatedAt: latest?.updatedAt ?? new Date().toISOString(),
        lineCount: countLines(diskContent),
        byteLength: Buffer.byteLength(diskContent, "utf8"),
        sections: parsed.sections,
      };
    });
  }

  /**
   * Patches `BOARD.md` using either:
   * 1. Section-targeted upsert/delete (`section` + `sectionContent`, or `deleteSection`); or
   * 2. Full Markdown replacement (`content`),
   * automatically applying deterministic 3-way section merge when `baseRevision < headRevision`.
   */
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
        await this.#loadStateUnlocked();
      const headRev = state.currentRevision;

      let baseEntry: BoardRevisionEntry;
      if (options.baseRevision === undefined) {
        baseEntry = state.history.at(-1)!;
      } else {
        if (
          !Number.isInteger(options.baseRevision) ||
          options.baseRevision < 0 ||
          options.baseRevision > headRev
        ) {
          throw new MemorySandboxError(
            "invalid_arguments",
            `Invalid baseRevision ${options.baseRevision} (current head revision is ${headRev})`,
          );
        }
        const foundBase = state.history.find(
          (h) => h.revision === options.baseRevision,
        );
        if (!foundBase) {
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
        baseEntry = foundBase;
      }
      const baseContent = baseEntry.content;

      let candidateRaw: string;
      if (typeof options.content === "string") {
        candidateRaw = options.content;
      } else if (typeof options.deleteSection === "string" && options.deleteSection.trim()) {
        const targetSlug = slugifyBoardHeading(options.deleteSection);
        const baseDoc = parseBoardMarkdown(baseContent);
        const filtered = baseDoc.sections.filter((s) => s.slug !== targetSlug);
        if (filtered.length === baseDoc.sections.length) {
          throw new MemorySandboxError(
            "not_found",
            `Section '${options.deleteSection}' (slug '${targetSlug}') not found on BOARD.md`,
          );
        }
        candidateRaw = serializeBoardDocument({
          preamble: baseDoc.preamble,
          sections: filtered,
        });
      } else if (typeof options.section === "string" && options.section.trim()) {
        const cleanHeading = options.section.replace(/^#+\s*/, "").trim();
        const targetSlug = slugifyBoardHeading(cleanHeading);
        const rawSecBody = normalizeNewlines(options.sectionContent ?? "")
          .replace(/^##\s+.+?\n+/, "")
          .trim();
        const baseDoc = parseBoardMarkdown(baseContent);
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
        candidateRaw = serializeBoardDocument({
          preamble: baseDoc.preamble,
          sections: nextSections,
        });
      } else {
        throw new MemorySandboxError(
          "invalid_arguments",
          "board.patch requires either 'content', 'section' + 'sectionContent', or 'deleteSection'",
        );
      }

      const merged = mergeBoardThreeWay(baseContent, diskContent, candidateRaw);
      if (!merged.ok) {
        return {
          ok: false,
          headRevision: headRev,
          headContent: diskContent,
          conflicts: merged.conflicts,
        };
      }

      if (merged.content.trim() === diskContent.trim()) {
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
        delta: buildBoardDelta(diskContent, merged.content, headRev, nextRev),
      };
    });
  }

  /**
   * Moves a completed `## <section>` out of active `BOARD.md` into `board/archive/YYYY-MM.md`.
   */
  async archiveSection(options: {
    author?: string;
    baseRevision?: number;
    now?: Date;
    section: string;
    summaryNote?: string;
  }): Promise<BoardArchiveOutcome> {
    return this.#serialized(async () => {
      const { boardPath, revPath, diskContent, state } =
        await this.#loadStateUnlocked();
      const headDoc = parseBoardMarkdown(diskContent);
      const targetSlug = slugifyBoardHeading(options.section);
      const targetSec = headDoc.sections.find((s) => s.slug === targetSlug);
      if (!targetSec) {
        throw new MemorySandboxError(
          "not_found",
          `Section '${options.section}' (slug '${targetSlug}') not found on BOARD.md`,
        );
      }

      let baseEntry: BoardRevisionEntry;
      if (options.baseRevision === undefined) {
        baseEntry = state.history.at(-1)!;
      } else {
        if (
          !Number.isInteger(options.baseRevision) ||
          options.baseRevision < 0 ||
          options.baseRevision > state.currentRevision
        ) {
          throw new MemorySandboxError(
            "invalid_arguments",
            `Invalid baseRevision ${options.baseRevision} (current head revision is ${state.currentRevision})`,
          );
        }
        const foundBase = state.history.find(
          (h) => h.revision === options.baseRevision,
        );
        if (!foundBase) {
          throw new MemorySandboxError(
            "board_conflict",
            `Base revision ${options.baseRevision} has rolled out of the retention ring (current head revision is ${state.currentRevision}); re-read BOARD.md first`,
            { headRevision: state.currentRevision },
          );
        }
        baseEntry = foundBase;
      }
      const baseDoc = parseBoardMarkdown(baseEntry.content);
      const candidateWithoutSection = serializeBoardDocument({
        preamble: baseDoc.preamble,
        sections: baseDoc.sections.filter((s) => s.slug !== targetSlug),
      });

      const merged = mergeBoardThreeWay(
        baseEntry.content,
        diskContent,
        candidateWithoutSection,
      );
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
   * Computes `<board_delta rev="seen->head">` in sub-millisecond time when `seenRevision < currentRevision`.
   */
  async computeDeltaSince(seenRevision: number): Promise<string | null> {
    return this.#serialized(async () => {
      const { diskContent, state } = await this.#loadStateUnlocked();
      if (seenRevision >= state.currentRevision) return null;

      const seenEntry = state.history.find((h) => h.revision === seenRevision);
      if (seenEntry) {
        return buildBoardDelta(
          seenEntry.content,
          diskContent,
          seenRevision,
          state.currentRevision,
        );
      }
      return `<board_delta rev="${seenRevision}->${state.currentRevision}">\n${diskContent.trim()}\n</board_delta>`;
    });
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
