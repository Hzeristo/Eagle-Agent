import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  EntityRefError,
  formatInlineAndSpill,
  isCodedDomainError,
  isErrnoCode,
  parseEntityRef,
  parseStrictLineAnchor,
  resolveTurns,
  shouldRecordRecallHit,
  type BackendProvider,
  type DomainErrorCategory,
  type EntityRef,
  type JsonObject,
  type LocalToolDefinition,
  type ParsedEntityRef,
  type ParsedLineAnchor,
  type ProtocolToolSpec,
  type ResolvedTurn,
  type TokenUsage,
  type ToolInvocationContext,
  type ToolPack,
} from "@mas-chat/protocol";
import {
  resolveContainedSandboxPath,
  type BoardStore,
  type MemoryStore,
} from "@mas-chat/memory";
import type {
  RunJournalStore,
  StateStore,
  WorkerJobStatus,
} from "@mas-chat/storage";
import type { SnapshotStore } from "@mas-chat/web-tools";
import { DAEMON_TOOL_SPECS } from "./daemon-tool-specs.js";

export const DEFAULT_RECALL_INLINE_BUDGET_CHARS = 2_400;

export interface DeliverableArtifact {
  readonly blockedReason?: string;
  readonly citedRefs: readonly EntityRef[];
  readonly completedAt: string;
  readonly content: string;
  readonly groupId?: string;
  readonly jobId: string;
  readonly model: string;
  readonly ownerBotId?: string;
  readonly provider: BackendProvider;
  readonly ref: EntityRef;
  readonly status: Extract<
    WorkerJobStatus,
    "completed" | "blocked" | "incomplete" | "cancelled" | "failed"
  >;
  readonly summary: string;
  readonly usage?: TokenUsage;
  readonly visibility: "standard" | "isolated";
}

export interface RecallToolPackDependencies {
  readonly boardStore: BoardStore;
  readonly dataDirectory: string;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly resolveCustomSpecs?: (
    provider: BackendProvider,
  ) => Readonly<Record<string, ProtocolToolSpec>> | undefined;
  readonly snapshotStore: SnapshotStore;
  readonly stateStore: StateStore;
}

interface RecallResolverRoots {
  readonly archiveRoot: string;
  readonly artifactsRoot: string;
  readonly boardStore: BoardStore;
  readonly jobsRoot: string;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly resolveCustomSpecs?: (
    provider: BackendProvider,
  ) => Readonly<Record<string, ProtocolToolSpec>> | undefined;
  readonly snapshotStore: SnapshotStore;
  readonly stateStore: StateStore;
}

function recallFailure(
  code: string,
  category: DomainErrorCategory,
  message: string,
): { readonly error: JsonObject; readonly ok: false } {
  return {
    ok: false,
    error: {
      code,
      category,
      message,
    },
  };
}

type ResolvedRecallTarget =
  | {
      readonly canonicalGraphRef: EntityRef;
      readonly content: string;
      readonly ok: true;
      readonly summary?: string;
    }
  | { readonly error: JsonObject; readonly ok: false };

export const recallToolDefinition: LocalToolDefinition = {
  name: "recall",
  capability: "graph_recall",
  mutability: "read_only",
  description:
    "Chain-of-recall reader for portable EntityRefs (`job:<id>`, `turn:<bot>/<turn>`, `epoch:<id>`, `doc:<snapshotId>[#L1-L80]`, `artifact:<owner>/<file>[#L1-L80]`, `mem:<path>[#L1-L80]`, `board#<slug>`, `archive:<YYYY-MM>[#<slug>]`). Returns an Inline & Spill slice with 1-hop related_refs.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      ref: {
        type: "string",
        minLength: 1,
        description:
          "Portable EntityRef to recall (e.g. 'job:job-1', 'doc:abc123#L10-L90', 'artifact:job-1/table.csv#L1-L40', 'mem:topics/reading-craft.md', 'turn:astra/turn-1', 'board#focus').",
      },
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "Optional character offset from a prior spilled recall cursor (default 0).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 12_000,
        description:
          "Optional character budget for this slice (default 2400, max 12000).",
      },
    },
    required: ["ref"],
  },
  returns: {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean" },
      ref: { type: "string" },
      summary: { type: "string" },
      content: { type: "string" },
      inline_text: { type: "string" },
      offset: { type: "integer", minimum: 0 },
      total_chars: { type: "integer", minimum: 0 },
      spilled_chars: { type: "integer", minimum: 0 },
      has_more: { type: "boolean" },
      next_offset: { type: "integer", minimum: 0 },
      related_refs: { type: "array", items: { type: "string" } },
    },
    required: [
      "ok",
      "ref",
      "content",
      "inline_text",
      "offset",
      "total_chars",
      "spilled_chars",
      "has_more",
      "related_refs",
    ],
  },
};

function tryParseStrictAnchor(anchor: string): ParsedLineAnchor | undefined {
  try {
    return parseStrictLineAnchor(anchor);
  } catch {
    return undefined;
  }
}

function isWorkerRefAuthorized(
  parsed: ParsedEntityRef,
  allowedRefs: ReadonlySet<string> | undefined,
): boolean {
  if (!allowedRefs || allowedRefs.size === 0) return false;
  if (allowedRefs.has(parsed.raw)) return true;

  if (
    parsed.anchor !== undefined &&
    (parsed.namespace === "doc" ||
      parsed.namespace === "mem" ||
      parsed.namespace === "artifact") &&
    tryParseStrictAnchor(parsed.anchor) !== undefined
  ) {
    const baseRef = `${parsed.namespace}:${parsed.target}`;
    return allowedRefs.has(baseRef);
  }
  return false;
}

function formatDehydratedTurnForRecall(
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
  if (turn.digest) sections.push(`Digest:\n${turn.digest}`);
  if (finalText) sections.push(`Assistant:\n${finalText}`);

  return {
    summary: `Turn ${turn.turnId} (${turn.status})`,
    content: sections.join("\n\n"),
  };
}

function invalidAnchorResult(error: unknown): ResolvedRecallTarget {
  return recallFailure(
    "invalid_ref",
    "bad_request",
    error instanceof Error ? error.message : String(error),
  );
}

async function resolveRecallEntity(
  roots: RecallResolverRoots,
  parsed: ParsedEntityRef,
  context: ToolInvocationContext,
): Promise<ResolvedRecallTarget> {
  switch (parsed.namespace) {
    case "mem": {
      let lineSpan: ParsedLineAnchor | undefined;
      if (parsed.anchor !== undefined) {
        try {
          lineSpan = parseStrictLineAnchor(parsed.anchor);
        } catch (error) {
          return invalidAnchorResult(error);
        }
      }
      const allowedRefSet = context.allowedRefs
        ? new Set([...context.allowedRefs].map((r) => r as EntityRef))
        : undefined;
      const span = await roots.memoryStore.readSpan(parsed.target, {
        actor: context.actor,
        ...(lineSpan !== undefined
          ? {
              startLine: lineSpan.startLine,
              endLine: lineSpan.endLine ?? lineSpan.startLine,
            }
          : {}),
        ...(context.actor === "worker" && allowedRefSet
          ? { allowedRefs: allowedRefSet }
          : {}),
      });
      return {
        ok: true,
        canonicalGraphRef: `mem:${parsed.target}`,
        summary: `Memory ${String(span.path ?? parsed.target)} (lines ${String(span.start_line ?? 1)}-${String(span.end_line ?? 1)} of ${String(span.line_count ?? 1)})`,
        content: typeof span.content === "string" ? span.content : "",
      };
    }

    case "board": {
      const board = await roots.boardStore.read();
      const sec = board.sections.find((s) => s.slug === parsed.anchor);
      if (!sec) {
        return recallFailure(
          "not_found",
          "not_found",
          `Section '${parsed.anchor}' not found on BOARD.md`,
        );
      }
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: `BOARD.md ## ${sec.heading} (rev ${board.revision})`,
        content: `## ${sec.heading}\n${sec.body}`.trim(),
      };
    }

    case "archive": {
      const archiveFile = await resolveContainedSandboxPath(roots.archiveRoot, [
        `${parsed.target}.md`,
      ]);
      const rawArchive = await readFile(archiveFile, "utf8");
      if (parsed.anchor) {
        const marker = `{#${parsed.anchor}}`;
        const blocks = rawArchive.split(/\n---\n/);
        const matched = blocks.find((b) => b.includes(marker));
        if (!matched) {
          return recallFailure(
            "not_found",
            "not_found",
            `Archived section '${parsed.anchor}' not found in archive:${parsed.target}`,
          );
        }
        return {
          ok: true,
          canonicalGraphRef: parsed.raw,
          summary: `Archived board section ${parsed.raw}`,
          content: matched.trim(),
        };
      }
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: `Archived board log ${parsed.target}`,
        content: rawArchive.trim(),
      };
    }

    case "job": {
      const jobRow = roots.stateStore.getJob(parsed.target);
      if (
        context.actor === "worker" &&
        jobRow?.visibility === "isolated" &&
        context.actorId !== parsed.target
      ) {
        return recallFailure(
          "ref_not_authorized",
          "forbidden",
          `Isolated double-blind job '${parsed.target}' cannot be inspected by peer worker '${context.actorId ?? ""}'`,
        );
      }
      const delivPath = await resolveContainedSandboxPath(roots.jobsRoot, [
        parsed.target,
        "deliverable.json",
      ]);
      const deliv = JSON.parse(
        await readFile(delivPath, "utf8"),
      ) as DeliverableArtifact;
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: deliv.summary,
        content: deliv.content,
      };
    }

    case "doc": {
      let span: ParsedLineAnchor | undefined;
      if (parsed.anchor !== undefined) {
        try {
          span = parseStrictLineAnchor(parsed.anchor);
        } catch (error) {
          return invalidAnchorResult(error);
        }
      }
      const cached = await roots.snapshotStore.tryLoad(parsed.target);
      if (!cached) {
        return recallFailure(
          "not_found",
          "not_found",
          `Cached document snapshot '${parsed.target}' not found in web-documents`,
        );
      }
      const startIdx = span ? Math.max(0, span.startLine - 1) : 0;
      const endIdx = span
        ? Math.min(cached.lines.length, span.endLine ?? span.startLine)
        : cached.lines.length;
      const sliceLines = cached.lines
        .slice(startIdx, endIdx)
        .map((line, idx) => `${startIdx + idx + 1}: ${line.text}`);
      return {
        ok: true,
        canonicalGraphRef: `doc:${parsed.target}`,
        summary: `${cached.title} (${cached.source_url}, lines ${startIdx + 1}-${endIdx} of ${cached.lines.length})`,
        content: sliceLines.join("\n"),
      };
    }

    case "artifact": {
      let span: ParsedLineAnchor | undefined;
      if (parsed.anchor !== undefined) {
        try {
          span = parseStrictLineAnchor(parsed.anchor);
        } catch (error) {
          return invalidAnchorResult(error);
        }
      }
      const segments = parsed.target.split("/").filter((s) => s.length > 0);
      const artifactPath = await resolveContainedSandboxPath(
        roots.artifactsRoot,
        segments,
      );
      const rawArtifact = await readFile(artifactPath, "utf8");
      const allLines = rawArtifact.split(/\r?\n/);
      if (span) {
        const startIdx = Math.max(0, span.startLine - 1);
        const endIdx = Math.min(
          allLines.length,
          span.endLine ?? span.startLine,
        );
        const content = allLines
          .slice(startIdx, endIdx)
          .map((line, idx) => `${startIdx + idx + 1}: ${line}`)
          .join("\n");
        return {
          ok: true,
          canonicalGraphRef: `artifact:${parsed.target}`,
          summary: `Artifact ${parsed.target} (lines ${startIdx + 1}-${endIdx} of ${allLines.length})`,
          content,
        };
      }
      return {
        ok: true,
        canonicalGraphRef: `artifact:${parsed.target}`,
        summary: `Artifact ${parsed.target} (${allLines.length} lines)`,
        content: rawArtifact,
      };
    }

    case "turn": {
      if (parsed.anchor !== undefined) {
        return invalidAnchorResult(
          new EntityRefError(
            `turn EntityRef does not accept anchor '#${parsed.anchor}'`,
          ),
        );
      }
      const slash = parsed.target.indexOf("/");
      const botId = parsed.target.slice(0, slash);
      const turnId = parsed.target.slice(slash + 1);

      // O(1) indexed lookup via epoch_turns table (`P1-10`)
      const indexedEpochId = roots.stateStore.findEpochIdForTurn(botId, turnId);
      const candidateEpochs = indexedEpochId
        ? [roots.stateStore.getEpoch(indexedEpochId)].filter(
            (e): e is NonNullable<typeof e> => e !== undefined,
          )
        : [];

      let foundTurn: ResolvedTurn | undefined;
      let foundProvider: BackendProvider = "openai";
      for (const ep of candidateEpochs) {
        try {
          const records = await roots.journalStore.readJournal(ep.epochId);
          const turns = resolveTurns(records);
          const hit = turns.find((t) => t.turnId === turnId);
          if (hit) {
            foundTurn = hit;
            foundProvider = ep.binding.provider;
            break;
          }
        } catch (error) {
          if (!isErrnoCode(error, "ENOENT")) throw error;
        }
      }

      if (!foundTurn) {
        return recallFailure(
          "not_found",
          "not_found",
          `Turn '${turnId}' not found across epochs of bot '${botId}'`,
        );
      }
      const formatted = formatDehydratedTurnForRecall(
        foundTurn,
        foundProvider,
        roots.resolveCustomSpecs?.(foundProvider),
      );
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: formatted.summary,
        content: formatted.content,
      };
    }

    case "epoch": {
      const epoch = roots.stateStore.getEpoch(parsed.target);
      if (!epoch) {
        return recallFailure(
          "not_found",
          "not_found",
          `Epoch '${parsed.target}' not found`,
        );
      }
      const records = await roots.journalStore.readJournal(epoch.epochId);
      const turns = resolveTurns(records);
      const epochSpecs = roots.resolveCustomSpecs?.(epoch.binding.provider);
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: `Epoch ${epoch.epochId} (bot=${epoch.botId}, seq=${epoch.seq}, ${turns.length} turns)`,
        content: turns
          .map(
            (t) =>
              formatDehydratedTurnForRecall(
                t,
                epoch.binding.provider,
                epochSpecs,
              ).content,
          )
          .join("\n\n---\n\n"),
      };
    }

    default: {
      return recallFailure(
        "unsupported_namespace",
        "bad_request",
        `EntityRef namespace '${parsed.namespace}' is a reserved extension slot without a mounted connector`,
      );
    }
  }
}

export function createRecallToolPack(
  deps: RecallToolPackDependencies,
): ToolPack {
  const roots: RecallResolverRoots = {
    ...deps,
    archiveRoot: path.resolve(deps.dataDirectory, "board", "archive"),
    artifactsRoot: path.resolve(deps.dataDirectory, "artifacts"),
    jobsRoot: path.resolve(deps.dataDirectory, "jobs"),
  };

  return {
    name: "recall",
    definitions: [recallToolDefinition],
    specs: { recall: DAEMON_TOOL_SPECS.recall },
    async execute(_name, args, context: ToolInvocationContext) {
      if (typeof args.ref !== "string" || args.ref.trim().length === 0) {
        return recallFailure(
          "invalid_ref",
          "bad_request",
          "ref must be a non-empty string",
        );
      }
      if (
        args.offset !== undefined &&
        (typeof args.offset !== "number" ||
          !Number.isSafeInteger(args.offset) ||
          args.offset < 0)
      ) {
        return recallFailure(
          "invalid_arguments",
          "bad_request",
          "offset must be a non-negative integer",
        );
      }
      if (
        args.limit !== undefined &&
        (typeof args.limit !== "number" ||
          !Number.isSafeInteger(args.limit) ||
          args.limit < 1 ||
          args.limit > 12_000)
      ) {
        return recallFailure(
          "invalid_arguments",
          "bad_request",
          "limit must be an integer between 1 and 12000",
        );
      }

      let parsed: ParsedEntityRef;
      try {
        parsed = parseEntityRef(args.ref);
      } catch (error) {
        return recallFailure(
          "invalid_ref",
          "bad_request",
          error instanceof Error ? error.message : String(error),
        );
      }

      if (
        context.actor === "worker" &&
        !isWorkerRefAuthorized(parsed, context.allowedRefs)
      ) {
        return recallFailure(
          "ref_not_authorized",
          "forbidden",
          `Worker '${context.actorId ?? "worker"}' is not authorized to recall '${parsed.raw}'; allowed closure is restricted to JobBrief.refs ∪ rubricRefs`,
        );
      }

      const offset = args.offset ?? 0;
      const limit =
        args.limit !== undefined
          ? Math.min(12_000, Math.max(128, args.limit))
          : DEFAULT_RECALL_INLINE_BUDGET_CHARS;

      try {
        const resolved = await resolveRecallEntity(roots, parsed, context);
        if (!resolved.ok) {
          return { ok: false, error: resolved.error };
        }

        if (
          parsed.namespace !== "mem" &&
          shouldRecordRecallHit(context.actor) &&
          deps.stateStore.isOpen
        ) {
          deps.stateStore.recordFrictionEvent({
            kind: "recall_hit",
            ...(context.actorId ? { actorId: context.actorId } : {}),
            targetRef: resolved.canonicalGraphRef,
            detail: {
              actor: context.actor,
              namespace: parsed.namespace,
              offset,
              limit,
            },
          });
        }

        const rawNeighbors = deps.stateStore.getOneHopRelatedRefs(
          resolved.canonicalGraphRef,
        );
        const visibleNeighbors =
          context.actor === "worker"
            ? rawNeighbors.filter((ref) => context.allowedRefs?.has(ref))
            : rawNeighbors;

        const envelope = formatInlineAndSpill({
          ref: parsed.raw,
          content: resolved.content,
          ...(resolved.summary ? { summary: resolved.summary } : {}),
          relatedRefs: visibleNeighbors,
          offset,
          inlineBudgetChars: limit,
        });

        return {
          ok: true,
          ref: envelope.ref,
          ...(envelope.summary ? { summary: envelope.summary } : {}),
          content: envelope.formattedBlock,
          inline_text: envelope.inlineText,
          offset: envelope.offset,
          total_chars: envelope.totalChars,
          spilled_chars: envelope.spilledChars,
          has_more: envelope.hasMore,
          ...(envelope.nextOffset !== undefined
            ? { next_offset: envelope.nextOffset }
            : {}),
          related_refs: [...envelope.relatedRefs],
        };
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
          return recallFailure(
            "not_found",
            "not_found",
            `Referenced entity '${parsed.raw}' does not exist on disk`,
          );
        }
        if (isCodedDomainError(error)) {
          return recallFailure(error.code, error.domainCategory, error.message);
        }
        return recallFailure(
          "recall_failed",
          "bad_request",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
}
