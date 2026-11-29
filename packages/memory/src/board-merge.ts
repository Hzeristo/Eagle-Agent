import { encodeBoardDeltaXml } from "@mas-chat/protocol";
import { MemorySandboxError } from "./sandbox-fs.js";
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
      readonly doc: ParsedBoardDocument;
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

/**
 * Write-side capacity gatekeeper enforced strictly on `BoardStore.patch()` candidates
 * (`<= 120` lines AND `<= 8 KB`), never on `read()` or `archiveSection()`.
 */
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
 * When `options.lenient` is true (inspection of hand-edited files), duplicate slugs are
 * disambiguated rather than throwing.
 */
export function parseBoardMarkdown(
  raw: string,
  options: { lenient?: boolean } = {},
): ParsedBoardDocument {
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
    const baseSlug = slugifyBoardHeading(currentHeading);
    let slug = baseSlug;
    if (seenSlugs.has(slug)) {
      if (!options.lenient) {
        throw new MemorySandboxError(
          "invalid_arguments",
          `Duplicate '##' section heading slug '${slug}' in BOARD.md`,
        );
      }
      let suffix = 2;
      while (seenSlugs.has(`${baseSlug}-${suffix}`)) {
        suffix += 1;
      }
      slug = `${baseSlug}-${suffix}`;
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

function sameParsedBoard(
  a: ParsedBoardDocument,
  b: ParsedBoardDocument,
): boolean {
  if (a.preamble !== b.preamble || a.sections.length !== b.sections.length) {
    return false;
  }
  return a.sections.every((sec, idx) => {
    const other = b.sections[idx]!;
    return (
      sec.slug === other.slug &&
      sec.heading === other.heading &&
      sec.body === other.body
    );
  });
}

function diffSectionSlugs(
  prevDoc: ParsedBoardDocument,
  nextDoc: ParsedBoardDocument,
): string[] {
  const prevMap = new Map(prevDoc.sections.map((s) => [s.slug, s]));
  const nextMap = new Map(nextDoc.sections.map((s) => [s.slug, s]));
  const changed: string[] = [];
  for (const [slug, sec] of nextMap) {
    const prev = prevMap.get(slug);
    if (!prev || prev.body !== sec.body || prev.heading !== sec.heading) {
      changed.push(slug);
    }
  }
  for (const slug of prevMap.keys()) {
    if (!nextMap.has(slug)) {
      changed.push(slug);
    }
  }
  return changed;
}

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
  if (headRemoved.length > 0 || candRemoved.length > 0) {
    return null;
  }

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
 * Pure AST-level deterministic 3-way merger accepting pre-parsed board documents directly.
 * Does NOT enforce capacity limits (capacity is checked strictly on `BoardStore.patch` candidates
 * so `archiveSection` can shrink oversized hand-edited boards without self-deadlock).
 */
export function mergeParsedBoardThreeWay(
  baseDoc: ParsedBoardDocument,
  headDoc: ParsedBoardDocument,
  candDoc: ParsedBoardDocument,
): BoardThreeWayMergeResult {
  if (sameParsedBoard(candDoc, headDoc)) {
    const content = serializeBoardDocument(headDoc);
    return {
      ok: true,
      merged: false,
      doc: headDoc,
      content,
      changedSections: [],
    };
  }

  if (sameParsedBoard(baseDoc, headDoc)) {
    const content = serializeBoardDocument(candDoc);
    return {
      ok: true,
      merged: false,
      doc: candDoc,
      content,
      changedSections: diffSectionSlugs(headDoc, candDoc),
    };
  }

  const conflicts: BoardSectionConflict[] = [];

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
  const sameSec = (
    a: BoardSection | undefined,
    b: BoardSection | undefined,
  ) => {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.heading === b.heading && a.body === b.body;
  };

  for (const slug of orderedSlugs) {
    const baseSec = baseMap.get(slug);
    const headSec = headMap.get(slug);
    const candSec = candMap.get(slug);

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

  const finalDoc: ParsedBoardDocument = {
    preamble: mergedPreamble,
    sections: mergedSections,
  };
  const serialized = serializeBoardDocument(finalDoc);

  return {
    ok: true,
    merged: true,
    doc: finalDoc,
    content: serialized,
    changedSections: diffSectionSlugs(headDoc, finalDoc),
  };
}

export function mergeBoardThreeWay(
  baseRaw: string,
  headRaw: string,
  candidateRaw: string,
): BoardThreeWayMergeResult {
  const headDoc = parseBoardMarkdown(headRaw);
  const baseDoc =
    normalizeNewlines(baseRaw).trim() === normalizeNewlines(headRaw).trim()
      ? headDoc
      : parseBoardMarkdown(baseRaw);
  const candDoc = parseBoardMarkdown(candidateRaw);
  return mergeParsedBoardThreeWay(baseDoc, headDoc, candDoc);
}

/**
 * Computes a compact `<board_delta rev="from->to">` block from pre-parsed board ASTs
 * so prefix caches stay pinned while mid-epoch turns observe net board changes on the input tail.
 */
export function buildBoardDeltaFromDocs(
  fromDoc: ParsedBoardDocument,
  toDoc: ParsedBoardDocument,
  fromRev: number,
  toRev: number,
): string | null {
  if (fromRev >= toRev) return null;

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
      deltaBlocks.push(
        `[archived/removed section: ## ${prev.heading} (${prev.ref})]`,
      );
    }
  }

  if (deltaBlocks.length === 0) return null;

  return encodeBoardDeltaXml(fromRev, toRev, deltaBlocks.join("\n\n"));
}

export function buildBoardPatchCandidateDoc(
  mode: "content" | "deleteSection" | "section",
  baseDoc: ParsedBoardDocument,
  input: {
    content?: string;
    deleteSection?: string;
    section?: string;
    sectionContent?: string;
  },
): ParsedBoardDocument {
  if (mode === "content") {
    return parseBoardMarkdown(input.content!);
  }
  if (mode === "deleteSection") {
    const targetSlug = slugifyBoardHeading(input.deleteSection!);
    const filtered = baseDoc.sections.filter((s) => s.slug !== targetSlug);
    if (filtered.length === baseDoc.sections.length) {
      throw new MemorySandboxError(
        "not_found",
        `Section '${input.deleteSection}' (slug '${targetSlug}') not found on BOARD.md`,
      );
    }
    return { preamble: baseDoc.preamble, sections: filtered };
  }

  const cleanHeading = input.section!.replace(/^#+\s*/, "").trim();
  if (!cleanHeading) {
    throw new MemorySandboxError(
      "invalid_arguments",
      "board.patch requires a non-empty section heading",
    );
  }
  const targetSlug = slugifyBoardHeading(cleanHeading);
  const rawSecBody = normalizeNewlines(input.sectionContent ?? "")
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
  return { preamble: baseDoc.preamble, sections: nextSections };
}
