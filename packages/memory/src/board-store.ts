import path from "node:path";
import {
  buildBoardDeltaFromDocs,
  buildBoardPatchCandidateDoc,
} from "./board-delta.js";
import {
  mergeParsedBoardThreeWay,
  parseBoardMarkdown,
  slugifyBoardHeading,
  validateBoardCapacity,
  type ParsedBoardDocument,
} from "./board-merge.js";
import {
  appendBoardArchiveEntry,
  ensureBoardInitialized,
  inspectBoardState,
  loadWritableBoardState,
  MAX_RETAINED_BOARD_REVISIONS,
  resolveBaseRevisionEntry,
  writePersistedBoardRevisions,
  type BoardArchiveOutcome,
  type BoardMutationEvent,
  type BoardPatchOutcome,
  type BoardRevisionBackend,
  type BoardRevisionState,
  type BoardSnapshot,
  type BoardStoreOptions,
} from "./board-revisions.js";
import { memoryBoundary, MemorySandboxError } from "./errors.js";
import { countLines, writeTextAtomically } from "./sandbox-fs.js";

export {
  MAX_RETAINED_BOARD_REVISIONS,
  type BoardArchiveOutcome,
  type BoardMutationEvent,
  type BoardPatchOutcome,
  type BoardRevisionBackend,
  type BoardRevisionEntry,
  type BoardRevisionState,
  type BoardSnapshot,
  type BoardStoreOptions,
} from "./board-revisions.js";

export class BoardStore {
  readonly boardRoot: string;
  readonly #onMutation: ((event: BoardMutationEvent) => void) | undefined;
  readonly #revisionBackend: BoardRevisionBackend | undefined;
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: BoardStoreOptions) {
    this.boardRoot = path.resolve(options.dataDirectory, "board");
    this.#onMutation = options.onMutation;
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

  async #commitBoardWriteUnlocked(
    boardPath: string,
    previousDiskContent: string,
    nextContent: string,
    nextState: BoardRevisionState,
    expectedRevision: number,
  ): Promise<void> {
    await writeTextAtomically(boardPath, nextContent);
    try {
      await writePersistedBoardRevisions(
        this.boardRoot,
        this.#revisionBackend,
        nextState,
        expectedRevision,
      );
    } catch (error) {
      await writeTextAtomically(boardPath, previousDiskContent).catch(
        () => undefined,
      );
      throw error;
    }
  }

  async initialize(): Promise<void> {
    return this.#serialized(() =>
      ensureBoardInitialized(this.boardRoot, this.#revisionBackend),
    );
  }

  async read(): Promise<BoardSnapshot> {
    await this.#writeQueue;
    const inspected = await inspectBoardState(
      this.boardRoot,
      this.#revisionBackend,
    );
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
      const { boardPath, diskContent, state } = await loadWritableBoardState(
        this.boardRoot,
        this.#revisionBackend,
        this.#onMutation,
      );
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

      await this.#commitBoardWriteUnlocked(
        boardPath,
        diskContent,
        merged.content,
        nextState,
        headRev,
      );

      const delta = buildBoardDeltaFromDocs(headDoc, merged.doc, headRev, nextRev);
      this.#onMutation?.({
        kind: "patch",
        ...(author ? { author } : {}),
        fromRevision: headRev,
        toRevision: nextRev,
        changedSections: merged.changedSections,
        delta,
      });

      return {
        ok: true,
        revision: nextRev,
        merged: merged.merged,
        changedSections: merged.changedSections,
        content: merged.content,
        delta,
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
      const { boardPath, diskContent, state } = await loadWritableBoardState(
        this.boardRoot,
        this.#revisionBackend,
        this.#onMutation,
      );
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
          { headRevision: state.currentRevision },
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
          { headRevision: state.currentRevision },
        );
      }

      const iso = (options.now ?? new Date()).toISOString();
      const { archivePath, archiveRef } = await appendBoardArchiveEntry(
        this.boardRoot,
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

      await this.#commitBoardWriteUnlocked(
        boardPath,
        diskContent,
        merged.content,
        nextState,
        headRev,
      );

      const delta = buildBoardDeltaFromDocs(headDoc, merged.doc, headRev, nextRev);
      this.#onMutation?.({
        kind: "archive",
        ...(author ? { author } : {}),
        fromRevision: headRev,
        toRevision: nextRev,
        changedSections: [targetSlug],
        delta,
      });

      return {
        ok: true,
        revision: nextRev,
        removedSectionSlug: targetSlug,
        archivePath,
        archiveRef,
        content: merged.content,
      };
    });
  }

  async computeDeltaSince(seenRevision: number): Promise<string | null> {
    const rev = memoryBoundary.reqSafeInt(seenRevision, "seenRevision", {
      min: 0,
    });
    await this.#writeQueue;
    const inspected = await inspectBoardState(
      this.boardRoot,
      this.#revisionBackend,
    );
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
    return `<board_delta rev="${rev}->${inspected.effectiveRevision}">\n${inspected.content.trim()}\n</board_delta>`;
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
