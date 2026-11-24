import type { JsonObject } from "@mas-chat/protocol";
import type { RangeReadCommand, SearchReadCommand } from "./commands.js";
import type { CachedDocument, Line } from "./extract.js";
import { WebToolError } from "./network.js";
import type { SnapshotReader } from "./snapshot-store.js";

const READ_CHAR_BUDGET = 24000;
const MAX_SEARCH_MATCHES = 40;
const SEARCH_LINE_CLIP = 500;

interface FormattedLine {
  readonly entry: JsonObject;
  readonly chars: number;
}

function formatSearchLine(
  lineNumber: number,
  line: Line,
  matchOffset?: number,
  queryLength = 0,
): FormattedLine {
  if (line.text.length <= SEARCH_LINE_CLIP) {
    return {
      entry: {
        line: lineNumber,
        ...(line.row ? { row: line.row } : {}),
        text: line.text,
      },
      chars: line.text.length,
    };
  }
  const sliceStart =
    matchOffset !== undefined ? Math.max(0, matchOffset - 150) : 0;
  const sliceEnd =
    matchOffset !== undefined
      ? Math.min(
          line.text.length,
          Math.max(
            sliceStart + SEARCH_LINE_CLIP,
            matchOffset + queryLength + 150,
          ),
        )
      : SEARCH_LINE_CLIP;
  const text = line.text.slice(sliceStart, sliceEnd);
  return {
    entry: {
      line: lineNumber,
      ...(line.row ? { row: line.row } : {}),
      text,
      truncated: true,
    },
    chars: text.length,
  };
}

export function readRange(
  document: CachedDocument,
  command: RangeReadCommand,
): JsonObject {
  if (command.start > document.lines.length) {
    throw new WebToolError(
      "range",
      `Document has ${document.lines.length} lines`,
    );
  }
  const selected: JsonObject[] = [];
  const end = Math.min(
    command.end ?? document.lines.length,
    document.lines.length,
  );
  let remaining = READ_CHAR_BUDGET;
  let next = command.start;
  let character = command.character;
  for (; next <= end; next++) {
    const line = document.lines[next - 1]!;
    if (character > line.text.length) {
      throw new WebToolError(
        "range",
        "start_character exceeds this line's length",
      );
    }
    const text = line.text.slice(character, character + remaining);
    const complete = character + text.length === line.text.length;
    selected.push({
      line: next,
      ...(line.row ? { row: line.row } : {}),
      text,
      ...(complete ? {} : { truncated: true }),
    });
    remaining -= text.length;
    if (!complete) {
      character += text.length;
      break;
    }
    character = 0;
    if (remaining === 0) {
      next++;
      break;
    }
  }
  const hasMore = next <= end;
  return {
    ok: true,
    lines: selected,
    has_more: hasMore,
    ...(hasMore ? { next_line: next } : {}),
    ...(character > 0 ? { next_character: character } : {}),
  };
}

export async function readSearch(
  command: SearchReadCommand,
  load: SnapshotReader,
): Promise<JsonObject> {
  const query = command.query.toLocaleLowerCase();
  let remaining = READ_CHAR_BUDGET;
  let totalMatches = 0;
  let hasMore = false;
  let nextDocumentId: string | undefined;
  let nextLine: number | undefined;
  const results: JsonObject[] = [];

  for (let docIndex = 0; docIndex < command.ids.length; docIndex++) {
    const document = await load(command.ids[docIndex]!);
    const docStart = docIndex === 0 ? command.start : 1;
    if (command.ids.length === 1 && docStart > document.lines.length) {
      throw new WebToolError(
        "range",
        `Document has ${document.lines.length} lines`,
      );
    }
    if (docStart > document.lines.length) continue;

    const scanEnd = Math.min(
      command.end ?? document.lines.length,
      document.lines.length,
    );
    const blocks: Array<{
      end: number;
      matchLines: number[];
      lines: Map<number, FormattedLine>;
    }> = [];

    for (let lineNo = docStart; lineNo <= scanEnd; lineNo++) {
      const line = document.lines[lineNo - 1]!;
      const offset = line.text.toLocaleLowerCase().indexOf(query);
      if (offset < 0) continue;

      const winStart = Math.max(1, lineNo - command.contextLines);
      const winEnd = Math.min(document.lines.length, lineNo + command.contextLines);
      const prev = blocks.at(-1);
      const merges = prev !== undefined && winStart <= prev.end + 1;
      const from = merges ? prev.end + 1 : winStart;

      const additions: Array<[number, FormattedLine]> = [];
      let addedChars = 0;
      let replacement: FormattedLine | undefined;
      if (merges && prev.lines.has(lineNo)) {
        replacement = formatSearchLine(lineNo, line, offset, query.length);
        addedChars += replacement.chars - prev.lines.get(lineNo)!.chars;
      }
      for (let n = from; n <= winEnd; n++) {
        const formatted = formatSearchLine(
          n,
          document.lines[n - 1]!,
          n === lineNo ? offset : undefined,
          query.length,
        );
        additions.push([n, formatted]);
        addedChars += formatted.chars;
      }

      if (
        totalMatches > 0 &&
        (totalMatches >= MAX_SEARCH_MATCHES || remaining - addedChars < 0)
      ) {
        hasMore = true;
        nextDocumentId = document.document_id;
        nextLine = lineNo;
        break;
      }

      remaining -= addedChars;
      totalMatches += 1;
      if (merges) {
        prev.matchLines.push(lineNo);
        prev.end = Math.max(prev.end, winEnd);
        if (replacement) prev.lines.set(lineNo, replacement);
        for (const [n, formatted] of additions) prev.lines.set(n, formatted);
      } else {
        blocks.push({
          end: winEnd,
          matchLines: [lineNo],
          lines: new Map(additions),
        });
      }
    }

    if (blocks.length > 0) {
      results.push({
        document_id: document.document_id,
        matches: blocks.map((block) => ({
          match_lines: block.matchLines,
          lines: [...block.lines.values()].map((item) => item.entry),
        })),
      });
    }
    if (hasMore) break;
  }

  return {
    ok: true,
    results,
    has_more: hasMore,
    ...(hasMore
      ? { next_document_id: nextDocumentId!, next_line: nextLine! }
      : {}),
  };
}
