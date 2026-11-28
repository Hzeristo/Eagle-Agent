import {
  parseBoardMarkdown,
  slugifyBoardHeading,
  type BoardSection,
  type ParsedBoardDocument,
} from "./board-merge.js";
import { MemorySandboxError } from "./errors.js";
import { normalizeNewlines } from "./sandbox-fs.js";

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

  return `<board_delta rev="${fromRev}->${toRev}">\n${deltaBlocks.join("\n\n")}\n</board_delta>`;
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
