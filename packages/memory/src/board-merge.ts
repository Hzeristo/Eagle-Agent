import { MemorySandboxError } from "./errors.js";
import { countLines, normalizeNewlines } from "./sandbox-fs.js";

export const MAX_BOARD_LINES = 120;
export const MAX_BOARD_BYTES = 8 * 1024;

export interface BoardSection {
  readonly body: string;
  readonly heading: string;
  readonly ref: `board#${string}`;
  readonly slug: string;
}

export interface ParsedBoardDocument {
  readonly preamble: string;
  readonly sections: readonly BoardSection[];
}

export interface BoardSectionConflict {
  readonly baseContent: string | null;
  readonly candidateContent: string | null;
  readonly headContent: string | null;
  readonly heading: string;
  readonly ref: string;
  readonly slug: string;
}

export type BoardThreeWayMergeResult =
  | {
      readonly changedSections: readonly string[];
      readonly content: string;
      readonly merged: boolean;
      readonly ok: true;
    }
  | {
      readonly conflicts: readonly BoardSectionConflict[];
      readonly ok: false;
    };

export function slugifyBoardHeading(heading: string): string {
  const cleaned = heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "section";
}

export function validateBoardCapacity(raw: string): {
  byteLength: number;
  lineCount: number;
} {
  const normalized = normalizeNewlines(raw);
  const lineCount = countLines(normalized);
  const byteLength = Buffer.byteLength(normalized, "utf8");

  if (lineCount > MAX_BOARD_LINES) {
    throw new MemorySandboxError(
      "capacity_exceeded",
      `BOARD.md exceeds ${MAX_BOARD_LINES} lines (${lineCount} lines); archive completed sections via board.archive first`,
      { lineCount, maxLines: MAX_BOARD_LINES },
    );
  }
  if (byteLength > MAX_BOARD_BYTES) {
    throw new MemorySandboxError(
      "capacity_exceeded",
      `BOARD.md exceeds ${MAX_BOARD_BYTES} bytes (${byteLength} bytes); archive completed sections via board.archive first`,
      { byteLength, maxBytes: MAX_BOARD_BYTES },
    );
  }

  return { lineCount, byteLength };
}

/**
 * Parses `BOARD.md` into a top-level preamble (before first `## `) and ordered `## <Heading>` sections.
 */
export function parseBoardMarkdown(raw: string): ParsedBoardDocument {
  const normalized = normalizeNewlines(raw);
  const lines = normalized.split("\n");
  const preambleLines: string[] = [];
  const sections: BoardSection[] = [];
  const seenSlugs = new Set<string>();

  let currentHeading: string | undefined;
  let currentBodyLines: string[] = [];
  let inCodeFence = false;

  const flushSection = () => {
    if (currentHeading === undefined) return;
    const slug = slugifyBoardHeading(currentHeading);
    if (seenSlugs.has(slug)) {
      throw new MemorySandboxError(
        "invalid_arguments",
        `Duplicate '##' section heading slug '${slug}' in BOARD.md`,
      );
    }
    seenSlugs.add(slug);
    sections.push({
      slug,
      heading: currentHeading,
      body: currentBodyLines.join("\n").trim(),
      ref: `board#${slug}`,
    });
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inCodeFence = !inCodeFence;
    }
    if (!inCodeFence) {
      const h2Match = /^##\s+(.+?)\s*$/.exec(line);
      if (h2Match?.[1]) {
        flushSection();
        currentHeading = h2Match[1];
        currentBodyLines = [];
        continue;
      }
    }
    if (currentHeading === undefined) {
      preambleLines.push(line);
    } else {
      currentBodyLines.push(line);
    }
  }

  flushSection();

  return {
    preamble: preambleLines.join("\n").trim(),
    sections,
  };
}

export function serializeBoardDocument(doc: ParsedBoardDocument): string {
  const blocks: string[] = [];
  if (doc.preamble.trim()) {
    blocks.push(doc.preamble.trim());
  }
  for (const sec of doc.sections) {
    const body = sec.body.trim();
    blocks.push(body ? `## ${sec.heading}\n\n${body}` : `## ${sec.heading}`);
  }
  return blocks.length === 0 ? "# Working Board\n" : `${blocks.join("\n\n")}\n`;
}

/**
 * Attempts a deterministic line-level 3-way merge inside a single `##` section body
 * when both `head` and `candidate` modified that section concurrently:
 * - Pure additive bullet/line appends (`headRemoved === 0 && candRemoved === 0` with preserved
 *   relative order of `base` lines) merge cleanly;
 * - Any concurrent line deletion, rewrite, or base-line reordering inside the same section returns `null`
 *   so the caller surfaces an explicit `BoardSectionConflict` (preventing orphaned premises when
 *   one side deletes a hypothesis while the other appends a dependent conclusion).
 */
function tryMergeSectionBodyLines(
  baseBody: string,
  headBody: string,
  candBody: string,
): string | null {
  const splitNonEmpty = (text: string) =>
    text
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);

  const baseLines = splitNonEmpty(baseBody);
  const headLines = splitNonEmpty(headBody);
  const candLines = splitNonEmpty(candBody);

  // Reject silent merge if any side contains duplicate identical lines (ambiguous anchors).
  if (
    new Set(baseLines).size !== baseLines.length ||
    new Set(headLines).size !== headLines.length ||
    new Set(candLines).size !== candLines.length
  ) {
    return null;
  }

  const baseSet = new Set(baseLines);
  const headSet = new Set(headLines);
  const candSet = new Set(candLines);

  const headRemoved = baseLines.filter((l) => !headSet.has(l));
  const candRemoved = baseLines.filter((l) => !candSet.has(l));

  // Soundness rule: if EITHER side deleted or modified an existing base line in this section
  // while the other side also touched this section, surface an explicit conflict!
  if (headRemoved.length > 0 || candRemoved.length > 0) {
    return null;
  }

  // Verify both sides preserved the relative order of baseLines
  const headBaseOrder = headLines.filter((l) => baseSet.has(l));
  const candBaseOrder = candLines.filter((l) => baseSet.has(l));
  if (
    headBaseOrder.some((l, i) => l !== baseLines[i]) ||
    candBaseOrder.some((l, i) => l !== baseLines[i])
  ) {
    return null;
  }

  const mergedLines: string[] = [];
  const seen = new Set<string>();
  for (const line of headLines) {
    if (!seen.has(line)) {
      seen.add(line);
      mergedLines.push(line);
    }
  }
  for (const line of candLines) {
    if (!seen.has(line)) {
      seen.add(line);
      mergedLines.push(line);
    }
  }

  return mergedLines.join("\n");
}

function formatSectionSnapshot(sec: BoardSection | undefined): string | null {
  if (!sec) return null;
  return sec.body ? `## ${sec.heading}\n\n${sec.body}` : `## ${sec.heading}`;
}

/**
 * Sub-millisecond deterministic 3-way Markdown merger (`daemon-architecture-design.md` §2.4):
 * - Orthogonal `##` section updates, additions, and deletions merge automatically;
 * - Orthogonal bullet additions inside the same `##` section merge automatically;
 * - Overlapping semantic overwrites return structured `conflicts` without clobbering `head`.
 */
export function mergeBoardThreeWay(
  baseRaw: string,
  headRaw: string,
  candidateRaw: string,
): BoardThreeWayMergeResult {
  const normBase = normalizeNewlines(baseRaw);
  const normHead = normalizeNewlines(headRaw);
  const normCand = normalizeNewlines(candidateRaw);

  const candDoc = parseBoardMarkdown(normCand);

  if (normCand.trim() === normHead.trim()) {
    validateBoardCapacity(normHead);
    return {
      ok: true,
      merged: false,
      content: serializeBoardDocument(parseBoardMarkdown(normHead)),
      changedSections: [],
    };
  }

  if (normBase.trim() === normHead.trim()) {
    const serialized = serializeBoardDocument(candDoc);
    validateBoardCapacity(serialized);
    const headBySlug = new Map(
      parseBoardMarkdown(normHead).sections.map((s) => [s.slug, s]),
    );
    const changed: string[] = [];
    for (const sec of candDoc.sections) {
      const prev = headBySlug.get(sec.slug);
      if (!prev || prev.body !== sec.body || prev.heading !== sec.heading) {
        changed.push(sec.slug);
      }
    }
    for (const slug of headBySlug.keys()) {
      if (!candDoc.sections.some((s) => s.slug === slug)) {
        changed.push(slug);
      }
    }
    return {
      ok: true,
      merged: false,
      content: serialized,
      changedSections: changed,
    };
  }

  const baseDoc = parseBoardMarkdown(normBase);
  const headDoc = parseBoardMarkdown(normHead);

  const conflicts: BoardSectionConflict[] = [];

  // 1. Merge Preamble
  let mergedPreamble = headDoc.preamble;
  if (candDoc.preamble !== baseDoc.preamble) {
    if (
      headDoc.preamble === baseDoc.preamble ||
      headDoc.preamble === candDoc.preamble
    ) {
      mergedPreamble = candDoc.preamble;
    } else {
      conflicts.push({
        slug: "_preamble",
        heading: "(Preamble)",
        ref: "board#_preamble",
        baseContent: baseDoc.preamble || null,
        headContent: headDoc.preamble || null,
        candidateContent: candDoc.preamble || null,
      });
    }
  }

  // 2. Build ordered section slug sequence preserving `head` order + new `candidate` sections
  const baseMap = new Map(baseDoc.sections.map((s) => [s.slug, s]));
  const headMap = new Map(headDoc.sections.map((s) => [s.slug, s]));
  const candMap = new Map(candDoc.sections.map((s) => [s.slug, s]));

  const orderedSlugs: string[] = [];
  const seenSlugs = new Set<string>();
  for (const s of headDoc.sections) {
    seenSlugs.add(s.slug);
    orderedSlugs.push(s.slug);
  }
  for (const s of candDoc.sections) {
    if (!seenSlugs.has(s.slug)) {
      seenSlugs.add(s.slug);
      orderedSlugs.push(s.slug);
    }
  }
  for (const s of baseDoc.sections) {
    if (!seenSlugs.has(s.slug)) {
      seenSlugs.add(s.slug);
      orderedSlugs.push(s.slug);
    }
  }

  const mergedSections: BoardSection[] = [];
  for (const slug of orderedSlugs) {
    const baseSec = baseMap.get(slug);
    const headSec = headMap.get(slug);
    const candSec = candMap.get(slug);

    const sameSec = (
      a: BoardSection | undefined,
      b: BoardSection | undefined,
    ) => {
      if (!a && !b) return true;
      if (!a || !b) return false;
      return a.heading === b.heading && a.body === b.body;
    };

    if (sameSec(candSec, baseSec)) {
      if (headSec) mergedSections.push(headSec);
      continue;
    }
    if (sameSec(headSec, baseSec)) {
      if (candSec) mergedSections.push(candSec);
      continue;
    }
    if (sameSec(candSec, headSec)) {
      if (headSec) mergedSections.push(headSec);
      continue;
    }

    // Both head and candidate diverged from base on the same section!
    if (headSec && candSec) {
      const mergedBody = tryMergeSectionBodyLines(
        baseSec?.body ?? "",
        headSec.body,
        candSec.body,
      );
      if (mergedBody !== null) {
        mergedSections.push({
          slug,
          heading: candSec.heading || headSec.heading,
          body: mergedBody,
          ref: `board#${slug}`,
        });
        continue;
      }
    }

    const heading =
      candSec?.heading ?? headSec?.heading ?? baseSec?.heading ?? slug;
    conflicts.push({
      slug,
      heading,
      ref: `board#${slug}`,
      baseContent: formatSectionSnapshot(baseSec),
      headContent: formatSectionSnapshot(headSec),
      candidateContent: formatSectionSnapshot(candSec),
    });
  }

  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }

  const serialized = serializeBoardDocument({
    preamble: mergedPreamble,
    sections: mergedSections,
  });
  validateBoardCapacity(serialized);

  const changedSections: string[] = [];
  const finalMap = new Map(mergedSections.map((s) => [s.slug, s]));
  for (const [slug, sec] of finalMap) {
    const prev = headMap.get(slug);
    if (!prev || prev.body !== sec.body || prev.heading !== sec.heading) {
      changedSections.push(slug);
    }
  }
  for (const slug of headMap.keys()) {
    if (!finalMap.has(slug)) {
      changedSections.push(slug);
    }
  }

  return {
    ok: true,
    merged: true,
    content: serialized,
    changedSections,
  };
}

/**
 * Generates a compact `<board_delta rev="from->to">` envelope containing only changed/removed
 * sections so mid-epoch turns receive state updates on the input tail without invalidating
 * byte-frozen top-level `instructions` (`daemon-architecture-design.md` §2.3).
 */
export function buildBoardDelta(
  fromRaw: string,
  toRaw: string,
  fromRev: number,
  toRev: number,
): string | null {
  if (fromRev >= toRev) return null;
  const fromDoc = parseBoardMarkdown(fromRaw);
  const toDoc = parseBoardMarkdown(toRaw);

  const fromMap = new Map(fromDoc.sections.map((s) => [s.slug, s]));
  const toMap = new Map(toDoc.sections.map((s) => [s.slug, s]));

  const deltaBlocks: string[] = [];
  if (fromDoc.preamble !== toDoc.preamble && toDoc.preamble) {
    deltaBlocks.push(toDoc.preamble);
  }

  for (const sec of toDoc.sections) {
    const prev = fromMap.get(sec.slug);
    if (!prev || prev.body !== sec.body || prev.heading !== sec.heading) {
      deltaBlocks.push(
        sec.body
          ? `## ${sec.heading} [${sec.ref}]\n${sec.body}`
          : `## ${sec.heading} [${sec.ref}]`,
      );
    }
  }

  for (const prev of fromDoc.sections) {
    if (!toMap.has(prev.slug)) {
      deltaBlocks.push(`[archived/removed section: ## ${prev.heading} (${prev.ref})]`);
    }
  }

  if (deltaBlocks.length === 0) return null;

  return `<board_delta rev="${fromRev}->${toRev}">\n${deltaBlocks.join("\n\n")}\n</board_delta>`;
}
