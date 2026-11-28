import { readFile } from "node:fs/promises";
import {
  isErrnoCode,
  type JsonObject,
  type ToolActorKind,
} from "@mas-chat/protocol";
import { MemorySandboxError } from "./errors.js";
import {
  extractRelatedEntityRefs,
  parseTopicDocumentLenient,
} from "./frontmatter.js";
import { readVirtualSeedCraftIfUninitialized } from "./memory-scanner.js";
import { normalizeNewlines, resolveMemoryFileTarget } from "./sandbox-fs.js";

const DEFAULT_MAX_READ_LINES = 200;

export interface MemoryRecallTelemetryEvent {
  readonly actor: ToolActorKind;
  readonly kind: string;
  readonly path: string;
  readonly ref: string;
}

/**
 * Pure CQS `memory.read` span reader enforcing Worker `rubric`-only isolation and
 * strict 1-based line range bounds (`1 <= startLine <= endLine`, `startLine <= totalLines`).
 */
export async function readMemorySpanFromDisk(options: {
  actor: ToolActorKind;
  allowedRefs: ReadonlySet<string> | undefined;
  cleanedPath: string;
  endLineArg: number | undefined;
  memoryRoot: string;
  onRecallHit: ((event: MemoryRecallTelemetryEvent) => void) | undefined;
  seedReadingCraftPath: string | undefined;
  startLine: number;
}): Promise<JsonObject> {
  const {
    actor,
    allowedRefs,
    cleanedPath,
    endLineArg,
    memoryRoot,
    onRecallHit,
    seedReadingCraftPath,
    startLine,
  } = options;

  const target = await resolveMemoryFileTarget(memoryRoot, cleanedPath);

  let raw: string | undefined;
  try {
    raw = normalizeNewlines(await readFile(target.absolutePath, "utf8"));
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    if (target.relPath === "topics/reading-craft.md") {
      raw = await readVirtualSeedCraftIfUninitialized(
        memoryRoot,
        seedReadingCraftPath,
      );
    }
  }

  if (raw === undefined) {
    throw new MemorySandboxError(
      "not_found",
      `Memory file '${target.relPath}' does not exist`,
    );
  }

  let docKind: string = target.layer;
  let summary = "";
  let relatedRefs: readonly string[] = [];

  if (target.layer === "topic") {
    const parsed = parseTopicDocumentLenient(
      raw,
      target.relPath,
      new Date().toISOString().slice(0, 10),
    );
    docKind = parsed.kind;
    summary = parsed.summary;
    relatedRefs = parsed.relatedRefs;
  } else {
    relatedRefs = extractRelatedEntityRefs(raw, target.entityRef);
  }

  if (actor === "worker") {
    if (
      docKind !== "rubric" ||
      !allowedRefs ||
      !allowedRefs.has(target.entityRef)
    ) {
      throw new MemorySandboxError(
        "capability_denied",
        `Worker cannot read '${target.relPath}': workers are restricted to authorized kind="rubric" files in rubricRefs`,
      );
    }
  }

  const allLines = raw.endsWith("\n")
    ? raw.slice(0, -1).split("\n")
    : raw.split("\n");
  const totalLines = raw.length === 0 ? 0 : allLines.length;
  if (
    (totalLines === 0 && startLine > 1) ||
    (totalLines > 0 && startLine > totalLines)
  ) {
    throw new MemorySandboxError(
      "invalid_arguments",
      `startLine (${startLine}) exceeds file line count (${totalLines})`,
    );
  }

  const requestedEnd =
    endLineArg === undefined
      ? startLine + DEFAULT_MAX_READ_LINES - 1
      : endLineArg;
  const endLine = totalLines === 0 ? 0 : Math.min(totalLines, requestedEnd);

  const selected =
    totalLines === 0 ? [] : allLines.slice(startLine - 1, endLine);
  const numberedContent = selected
    .map((line, idx) => `${startLine + idx}: ${line}`)
    .join("\n");
  const hasMore = endLine < totalLines;

  onRecallHit?.({
    path: target.relPath,
    ref: target.entityRef,
    kind: docKind,
    actor,
  });

  return {
    ok: true,
    path: target.relPath,
    ref: target.entityRef,
    document: {
      title: target.relPath,
      path: target.relPath,
      ref: target.entityRef,
      kind: docKind,
      ...(summary ? { summary } : {}),
      line_count: totalLines,
      related_refs: [...relatedRefs],
    },
    start_line: totalLines === 0 ? 0 : startLine,
    end_line: endLine,
    line_count: totalLines,
    has_more: hasMore,
    ...(hasMore ? { next_line: endLine + 1 } : {}),
    content: numberedContent,
  };
}
