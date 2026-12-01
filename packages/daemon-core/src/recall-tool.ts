import { readFile } from "node:fs/promises";
import path from "node:path";
import * as Schema from "effect/Schema";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  DEFAULT_INLINE_CHAR_BUDGET,
  defineTool,
  EntityRefError,
  formatInlineAndSpill,
  isCodedDomainError,
  isErrnoCode,
  omitUndefined,
  parseEntityRef,
  parseStrictLineAnchor,
  resolveTurns,
  type BackendProvider,
  type DomainErrorCategory,
  type EntityRef,
  type JsonObject,
  type LocalToolDefinition,
  type ParsedEntityRef,
  type ParsedLineAnchor,
  type ProtocolToolSpec,
  type ResolvedTurn,
  type ToolInvocationContext,
  type ToolPack,
} from "@mas-chat/protocol";
import {
  resolveContainedSandboxPath,
  type BoardStore,
  type MemoryStore,
} from "@mas-chat/memory";
import type { RunJournalStore, StateStore } from "@mas-chat/storage";
import type { SnapshotStore } from "@mas-chat/web-tools";
import { DAEMON_TOOL_SPECS } from "./daemon-tool-specs.js";

export const DEFAULT_RECALL_INLINE_BUDGET_CHARS = DEFAULT_INLINE_CHAR_BUDGET;

export interface RecallToolPackDependencies {
  readonly boardStore: BoardStore;
  readonly dataDirectory: string;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly resolveCustomSpecs?: () => Readonly<Record<string, ProtocolToolSpec>>;
  readonly snapshotStore: SnapshotStore;
  readonly stateStore: StateStore;
}

const RecallNonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const RecallArgsSchema = Schema.Struct({
  ref: Schema.NonEmptyString.annotate({
    description:
      "Portable EntityRef to recall (`thread:<id>`, `turn:<thread>/<turn>`, `doc:<snapshotId>[#L1-L80]`, `artifact:<thread>/<file>[#L1-L80]`, `mem:<path>[#L1-L80]`, `board#<slug>`, `archive:<YYYY-MM>[#<slug>]`).",
  }),
  offset: Schema.optionalKey(
    RecallNonNegInt.annotate({
      description: "Optional character offset from a prior spilled recall cursor (default 0).",
    }),
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(12_000),
    ).annotate({
      description: "Optional character budget for this slice (default 2400, max 12000).",
    }),
  ),
});
const decodeRecallArgsSync = Schema.decodeUnknownSync(RecallArgsSchema);

export const recallToolDefinition: LocalToolDefinition = defineTool({
  name: "recall",
  capability: "graph_recall",
  mutability: "read_only",
  description:
    "Chain-of-recall reader for portable EntityRefs (`thread:<id>`, `turn:<thread>/<turn>`, `doc:<snapshotId>[#L1-L80]`, `artifact:<thread>/<file>[#L1-L80]`, `mem:<path>[#L1-L80]`, `board#<slug>`, `archive:<YYYY-MM>[#<slug>]`). Returns an Inline & Spill slice with 1-hop related_refs.",
  parameters: RecallArgsSchema,
  returns: Schema.Struct({
    ok: Schema.Boolean,
    ref: Schema.String,
    summary: Schema.optionalKey(Schema.String),
    content: Schema.String,
    inline_text: Schema.String,
    offset: RecallNonNegInt,
    total_chars: RecallNonNegInt,
    spilled_chars: RecallNonNegInt,
    has_more: Schema.Boolean,
    next_offset: Schema.optionalKey(RecallNonNegInt),
    related_refs: Schema.Array(Schema.String),
  }),
});

type ResolvedRecallTarget =
  | { readonly canonicalGraphRef: EntityRef; readonly content: string; readonly ok: true; readonly summary?: string }
  | { readonly error: JsonObject; readonly ok: false };

function recallFailure(
  code: string,
  category: DomainErrorCategory,
  message: string,
): { readonly error: JsonObject; readonly ok: false } {
  return { ok: false, error: { code, category, message } };
}

function parseOptionalAnchor(
  anchor: string | undefined,
): { readonly ok: true; readonly span?: ParsedLineAnchor } | { readonly error: ResolvedRecallTarget; readonly ok: false } {
  if (anchor === undefined) return { ok: true };
  try {
    return { ok: true, span: parseStrictLineAnchor(anchor) };
  } catch (error) {
    return {
      ok: false,
      error: recallFailure(
        "invalid_ref",
        "bad_request",
        error instanceof Error ? error.message : String(error),
      ),
    };
  }
}

function sliceNumberedLines(
  lines: readonly string[],
  span: ParsedLineAnchor | undefined,
): string {
  const startIdx = span ? Math.max(0, span.startLine - 1) : 0;
  const endIdx = span ? Math.min(lines.length, span.endLine ?? span.startLine) : lines.length;
  return lines
    .slice(startIdx, endIdx)
    .map((line, idx) => `${startIdx + idx + 1}: ${line}`)
    .join("\n");
}

function isRestrictedRefAuthorized(
  parsed: ParsedEntityRef,
  allowedRefs: ReadonlySet<string>,
): boolean {
  if (allowedRefs.has(parsed.raw)) return true;
  if (
    parsed.anchor !== undefined &&
    (parsed.namespace === "doc" || parsed.namespace === "mem" || parsed.namespace === "artifact") &&
    parseOptionalAnchor(parsed.anchor).ok
  ) {
    return allowedRefs.has(`${parsed.namespace}:${parsed.target}`);
  }
  return false;
}

function formatDehydratedTurn(
  turn: ResolvedTurn,
  provider: BackendProvider,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): { content: string; summary: string } {
  const anatomy = analyzeTurn(turn, provider);
  const stubs = buildMechanicalToolStubsFromParts(anatomy.parts, customSpecs);
  const steers = anatomy.parts
    .filter((p) => p.kind === "steer")
    .map((p) => `[Steer]: ${p.text}`);
  const finalText = anatomy.finalAnswers.map((a) => a.text).join("\n\n");

  const sections: string[] = [
    `Turn ${turn.turnId} [${turn.status}] (${turn.at})`,
    `User:\n${anatomy.userInput.text}`,
  ];
  if (steers.length > 0) sections.push(steers.join("\n"));
  if (stubs.length > 0) {
    sections.push(`Tool Trace:\n${stubs.map((s) => `- ${s}`).join("\n")}`);
  }
  if (finalText) sections.push(`Assistant:\n${finalText}`);

  return {
    summary: `Turn ${turn.turnId} (${turn.status})`,
    content: sections.join("\n\n"),
  };
}

async function resolveRecallEntity(
  deps: RecallToolPackDependencies,
  parsed: ParsedEntityRef,
  context: ToolInvocationContext,
  isIsolated: boolean,
): Promise<ResolvedRecallTarget> {
  const archiveRoot = path.resolve(deps.dataDirectory, "board", "archive");
  const artifactsRoot = path.resolve(deps.dataDirectory, "artifacts");

  switch (parsed.namespace) {
    case "mem": {
      const anchorRes = parseOptionalAnchor(parsed.anchor);
      if (!anchorRes.ok) return anchorRes.error;
      const span = await deps.memoryStore.readSpan(
        parsed.target,
        omitUndefined({
          rubricOnly: isIsolated ? true : undefined,
          allowedRefs: isIsolated ? context.allowedRefs : undefined,
          startLine: anchorRes.span?.startLine,
          endLine: anchorRes.span
            ? (anchorRes.span.endLine ?? anchorRes.span.startLine)
            : undefined,
        }),
      );
      return omitUndefined({
        ok: true as const,
        canonicalGraphRef: `mem:${parsed.target}` as EntityRef,
        summary:
          typeof span.document === "object" &&
          span.document !== null &&
          typeof (span.document as JsonObject).summary === "string"
            ? ((span.document as JsonObject).summary as string)
            : undefined,
        content: String(span.content ?? ""),
      });
    }

    case "board": {
      const snap = await deps.boardStore.read();
      const targetSlug = parsed.anchor ?? parsed.target;
      const sec = snap.sections.find((s) => s.slug === targetSlug);
      if (!sec) {
        return recallFailure("not_found", "not_found", `Board section '${targetSlug}' not found`);
      }
      return {
        ok: true,
        canonicalGraphRef: `board#${sec.slug}` as EntityRef,
        summary: `BOARD.md rev ${snap.revision} — ## ${sec.heading}`,
        content: `## ${sec.heading}\n\n${sec.body}`,
      };
    }

    case "archive": {
      const filePath = await resolveContainedSandboxPath(archiveRoot, [`${parsed.target}.md`]);
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
          return recallFailure("not_found", "not_found", `Archive '${parsed.target}' not found`);
        }
        throw error;
      }
      if (parsed.anchor) {
        const marker = `{#${parsed.anchor}}`;
        const idx = raw.indexOf(marker);
        if (idx === -1) {
          return recallFailure("not_found", "not_found", `Archive section '#${parsed.anchor}' not found in ${parsed.target}`);
        }
        const headingStart = raw.lastIndexOf("\n## ", idx);
        const start = headingStart >= 0 ? headingStart + 1 : 0;
        const nextHeading = raw.indexOf("\n## ", idx + marker.length);
        raw = nextHeading >= 0 ? raw.slice(start, nextHeading).trim() : raw.slice(start).trim();
      }
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: `Board archive ${parsed.target}`,
        content: raw,
      };
    }

    case "doc": {
      const anchorRes = parseOptionalAnchor(parsed.anchor);
      if (!anchorRes.ok) return anchorRes.error;
      const doc = await deps.snapshotStore.tryLoad(parsed.target);
      if (!doc) {
        return recallFailure("not_found", "not_found", `Document snapshot '${parsed.target}' not found`);
      }
      const lines = doc.lines.map((line) => line.text);
      return {
        ok: true,
        canonicalGraphRef: `doc:${parsed.target}` as EntityRef,
        summary: `${doc.title} (${doc.final_url})`,
        content: sliceNumberedLines(lines, anchorRes.span),
      };
    }

    case "artifact": {
      const anchorRes = parseOptionalAnchor(parsed.anchor);
      if (!anchorRes.ok) return anchorRes.error;
      const segments = parsed.target.split("/");
      const absPath = await resolveContainedSandboxPath(artifactsRoot, segments);
      let raw: string;
      try {
        raw = await readFile(absPath, "utf8");
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
          return recallFailure("not_found", "not_found", `Artifact '${parsed.target}' not found`);
        }
        throw error;
      }
      return {
        ok: true,
        canonicalGraphRef: `artifact:${parsed.target}` as EntityRef,
        summary: `Artifact ${parsed.target}`,
        content: sliceNumberedLines(raw.split("\n"), anchorRes.span),
      };
    }

    case "thread": {
      const thread = deps.stateStore.getThread(parsed.target);
      if (!thread) {
        return recallFailure("not_found", "not_found", `Thread '${parsed.target}' not found`);
      }
      let turnsText = "(no committed turns yet)";
      try {
        const session = await deps.journalStore.getSession(thread.threadId);
        const turns = resolveTurns(session.records);
        if (turns.length > 0) {
          const customSpecs = deps.resolveCustomSpecs?.();
          turnsText = turns
            .slice(-6)
            .map((t) => formatDehydratedTurn(t, thread.binding.provider, customSpecs).content)
            .join("\n\n---\n\n");
        }
      } catch {
        // Thread created without turns.jsonl yet.
      }
      return {
        ok: true,
        canonicalGraphRef: `thread:${thread.threadId}` as EntityRef,
        summary: `Thread ${thread.threadId} [${thread.state._tag}] (${thread.binding.model})`,
        content: [
          `Thread: ${thread.threadId} (model: ${thread.binding.model}, state: ${thread.state._tag})`,
          ...(thread.objective ? [`Objective: ${thread.objective}`] : []),
          "",
          turnsText,
        ].join("\n"),
      };
    }

    case "turn": {
      const slash = parsed.target.indexOf("/");
      if (slash <= 0 || slash === parsed.target.length - 1) {
        return recallFailure("invalid_ref", "bad_request", `turn ref must be 'turn:<threadId>/<turnId>' (got ${parsed.raw})`);
      }
      const threadId = parsed.target.slice(0, slash);
      const turnId = parsed.target.slice(slash + 1);
      const thread = deps.stateStore.getThread(threadId);
      if (!thread) {
        return recallFailure("not_found", "not_found", `Thread '${threadId}' not found`);
      }
      const session = await deps.journalStore.getSession(threadId);
      const turn = resolveTurns(session.records).find((t) => t.turnId === turnId);
      if (!turn) {
        return recallFailure("not_found", "not_found", `Turn '${turnId}' not found in thread '${threadId}'`);
      }
      const formatted = formatDehydratedTurn(
        turn,
        thread.binding.provider,
        deps.resolveCustomSpecs?.(),
      );
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: formatted.summary,
        content: formatted.content,
      };
    }

    default:
      return recallFailure(
        "unsupported_namespace",
        "bad_request",
        `Recall namespace '${parsed.namespace}:' is not active in this slice`,
      );
  }
}

export function createRecallToolPack(deps: RecallToolPackDependencies): ToolPack {
  return {
    name: "recall",
    definitions: [recallToolDefinition],
    specs: { recall: DAEMON_TOOL_SPECS.recall },
    async execute(name, rawArgs, context) {
      if (name !== "recall") {
        return recallFailure("unknown_tool", "bad_request", `Unknown tool '${name}'`);
      }
      try {
        const args = decodeRecallArgsSync(rawArgs);
        const parsed = parseEntityRef(args.ref);
        const isIsolated =
          context.allowedCapabilities !== undefined &&
          !context.allowedCapabilities.has("personal_memory");
        if (isIsolated) {
          const allowed = context.allowedRefs;
          if (!allowed || !isRestrictedRefAuthorized(parsed, allowed)) {
            return recallFailure(
              "ref_not_authorized",
              "forbidden",
              `Subagent cannot recall '${parsed.raw}': not in allowedRefs / rubricRefs / runMintedRefs`,
            );
          }
        }

        const target = await resolveRecallEntity(deps, parsed, context, isIsolated);
        if (!target.ok) return target;

        const offset = args.offset ?? 0;
        const limit = args.limit ?? DEFAULT_RECALL_INLINE_BUDGET_CHARS;
        const sliced = formatInlineAndSpill({
          content: target.content,
          ref: parsed.raw,
          offset,
          inlineBudgetChars: limit,
        });
        const relatedRefs = isIsolated
          ? []
          : deps.stateStore.getOneHopRelatedRefs(target.canonicalGraphRef, 12);

        return omitUndefined({
          ok: true,
          ref: parsed.raw,
          summary: target.summary,
          content: sliced.inlineText,
          inline_text: sliced.inlineText,
          offset: sliced.offset,
          total_chars: sliced.totalChars,
          spilled_chars: sliced.spilledChars,
          has_more: sliced.hasMore,
          next_offset: sliced.nextOffset,
          related_refs: relatedRefs,
        });
      } catch (error) {
        if (error instanceof EntityRefError) {
          return recallFailure(error.code, error.domainCategory, error.message);
        }
        if (isCodedDomainError(error)) {
          return recallFailure(error.code, error.domainCategory, error.message);
        }
        return recallFailure(
          "invalid_arguments",
          "bad_request",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}
