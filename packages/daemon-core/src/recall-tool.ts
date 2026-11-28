import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  formatInlineAndSpill,
  isErrnoCode,
  parseEntityRef,
  resolveTurns,
  type BackendProvider,
  type EntityRef,
  type LocalToolDefinition,
  type ParsedEntityRef,
  type ResolvedTurn,
  type TokenUsage,
  type ToolInvocationContext,
  type ToolPack,
} from "@mas-chat/protocol";
import { DAEMON_TOOL_SPECS } from "./daemon-tool-specs.js";
import {
  resolveContainedSandboxPath,
  type BoardStore,
  type MemoryStore,
} from "@mas-chat/memory";
import type { RunJournalStore, StateStore, WorkerJobStatus } from "@mas-chat/storage";
import type { SnapshotStore } from "@mas-chat/web-tools";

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
  readonly snapshotStore: SnapshotStore;
  readonly stateStore: StateStore;
}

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
        description:
          "Portable EntityRef to recall (e.g. 'job:job-1', 'doc:abc123#L10-L90', 'artifact:job-1/table.csv#L1-L40', 'mem:topics/reading-craft.md', 'turn:astra/turn-1', 'board#focus').",
      },
      offset: {
        type: "integer",
        description:
          "Optional character offset from a prior spilled recall cursor (default 0).",
      },
      limit: {
        type: "integer",
        description:
          "Optional character budget for this slice (default 2400, max 12000).",
      },
    },
    required: ["ref"],
  },
  returns: {
    type: "object",
    properties: {
      ok: { type: "boolean" },
      ref: { type: "string" },
      summary: { type: "string" },
      content: { type: "string" },
      inline_text: { type: "string" },
      offset: { type: "integer" },
      total_chars: { type: "integer" },
      spilled_chars: { type: "integer" },
      has_more: { type: "boolean" },
      next_offset: { type: "integer" },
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

function parseLineAnchor(
  anchor: string | undefined,
): { endLine?: number; startLine?: number } | undefined {
  if (!anchor) return undefined;
  const match = /^L(\d+)(?:-L?(\d+))?$/i.exec(anchor.trim());
  if (!match) return undefined;
  const startLine = Number(match[1]);
  const endLine = match[2] ? Number(match[2]) : startLine;
  if (!Number.isSafeInteger(startLine) || startLine < 1) return undefined;
  return {
    startLine,
    endLine: Math.max(startLine, endLine),
  };
}

function isWorkerRefAuthorized(
  parsed: ParsedEntityRef,
  allowedRefs: ReadonlySet<string> | undefined,
): boolean {
  if (!allowedRefs || allowedRefs.size === 0) return false;
  if (allowedRefs.has(parsed.raw)) return true;

  // Line-span sub-anchors (`doc:xyz#L10-L50`, `mem:topics/foo.md#L1-L40`, `artifact:job-1/out.csv#L1-L20`)
  // are authorized when their base EntityRef is in `JobBrief.refs ∪ rubricRefs ∪ runMintedRefs`.
  if (
    parsed.anchor &&
    (parsed.namespace === "doc" ||
      parsed.namespace === "mem" ||
      parsed.namespace === "artifact") &&
    parseLineAnchor(parsed.anchor) !== undefined
  ) {
    const baseRef = `${parsed.namespace}:${parsed.target}`;
    return allowedRefs.has(baseRef);
  }
  return false;
}

function formatDehydratedTurnForRecall(
  turn: ResolvedTurn,
  provider: BackendProvider,
): { content: string; summary: string } {
  const anatomy = analyzeTurn(turn, provider);
  const stubs = buildMechanicalToolStubsFromParts(anatomy.parts);
  const steers = anatomy.parts
    .filter((p) => p.kind === "steer")
    .map((p) => `[Steer]: ${p.text}`);
  const finalText = anatomy.finalAnswers.map((a) => a.text).join("\n\n");

  const sections: string[] = [
    `Turn ${turn.turnId} [${turn.status}] (${turn.at})`,
    `User:\n${anatomy.userInput.text}`,
  ];
  if (steers.length > 0) {
    sections.push(steers.join("\n"));
  }
  if (stubs.length > 0) {
    sections.push(`Tool Trace:\n${stubs.map((s) => `- ${s}`).join("\n")}`);
  }
  if (turn.digest) {
    sections.push(`Digest:\n${turn.digest}`);
  }
  if (finalText) {
    sections.push(`Assistant:\n${finalText}`);
  }
  return {
    summary: `Turn ${turn.turnId} (${turn.status})`,
    content: sections.join("\n\n"),
  };
}

export function createRecallToolPack(
  deps: RecallToolPackDependencies,
): ToolPack {
  const archiveRoot = path.resolve(deps.dataDirectory, "board", "archive");
  const artifactsRoot = path.resolve(deps.dataDirectory, "artifacts");
  const jobsRoot = path.resolve(deps.dataDirectory, "jobs");

  return {
    name: "recall",
    definitions: [recallToolDefinition],
    specs: { recall: DAEMON_TOOL_SPECS.recall },
    async execute(_name, args, context: ToolInvocationContext) {
      const rawRef = typeof args.ref === "string" ? args.ref : "";
      let parsed: ParsedEntityRef;
      try {
        parsed = parseEntityRef(rawRef);
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "invalid_ref",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }

      if (
        context.actor === "worker" &&
        !isWorkerRefAuthorized(parsed, context.allowedRefs)
      ) {
        return {
          ok: false,
          error: {
            code: "ref_not_authorized",
            message: `Worker '${context.actorId ?? "worker"}' is not authorized to recall '${parsed.raw}'; allowed closure is restricted to JobBrief.refs ∪ rubricRefs`,
          },
        };
      }

      const offset =
        typeof args.offset === "number" && Number.isFinite(args.offset)
          ? Math.max(0, Math.trunc(args.offset))
          : 0;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.min(12_000, Math.max(128, Math.trunc(args.limit)))
          : DEFAULT_RECALL_INLINE_BUDGET_CHARS;

      try {
        let resolvedContent = "";
        let resolvedSummary: string | undefined;
        let canonicalGraphRef: EntityRef = parsed.raw;

        switch (parsed.namespace) {
          case "mem": {
            const lineSpan = parseLineAnchor(parsed.anchor);
            const allowedRefSet = context.allowedRefs
              ? new Set(
                  [...context.allowedRefs].map((r) => r as EntityRef),
                )
              : undefined;
            const span = await deps.memoryStore.readSpan(parsed.target, {
              ...(lineSpan?.startLine !== undefined
                ? { startLine: lineSpan.startLine }
                : {}),
              ...(lineSpan?.endLine !== undefined
                ? { endLine: lineSpan.endLine }
                : {}),
              ...(context.actor === "worker"
                ? {
                    actor: "worker" as const,
                    ...(allowedRefSet ? { allowedRefs: allowedRefSet } : {}),
                  }
                : {}),
            });
            canonicalGraphRef = `mem:${parsed.target}`;
            resolvedSummary = `Memory ${String(span.path ?? parsed.target)} (lines ${String(span.start_line ?? 1)}-${String(span.end_line ?? 1)} of ${String(span.line_count ?? 1)})`;
            resolvedContent = typeof span.content === "string" ? span.content : "";
            break;
          }

          case "board": {
            const board = await deps.boardStore.read();
            const sec = board.sections.find((s) => s.slug === parsed.anchor);
            if (!sec) {
              return {
                ok: false,
                error: {
                  code: "not_found",
                  message: `Section '${parsed.anchor}' not found on BOARD.md`,
                },
              };
            }
            resolvedSummary = `BOARD.md ## ${sec.heading} (rev ${board.revision})`;
            resolvedContent = `## ${sec.heading}\n${sec.body}`.trim();
            break;
          }

          case "archive": {
            const archiveFile = await resolveContainedSandboxPath(archiveRoot, [
              `${parsed.target}.md`,
            ]);
            const rawArchive = await readFile(archiveFile, "utf8");
            if (parsed.anchor) {
              const marker = `{#${parsed.anchor}}`;
              const blocks = rawArchive.split(/\n---\n/);
              const matched = blocks.find((b) => b.includes(marker));
              if (!matched) {
                return {
                  ok: false,
                  error: {
                    code: "not_found",
                    message: `Archived section '${parsed.anchor}' not found in archive:${parsed.target}`,
                  },
                };
              }
              resolvedContent = matched.trim();
              resolvedSummary = `Archived board section ${parsed.raw}`;
            } else {
              resolvedContent = rawArchive.trim();
              resolvedSummary = `Archived board log ${parsed.target}`;
            }
            break;
          }

          case "job": {
            const jobRow = deps.stateStore.getJob(parsed.target);
            if (
              context.actor === "worker" &&
              jobRow?.visibility === "isolated" &&
              context.actorId !== parsed.target
            ) {
              return {
                ok: false,
                error: {
                  code: "ref_not_authorized",
                  message: `Isolated double-blind job '${parsed.target}' cannot be inspected by peer worker '${context.actorId ?? ""}'`,
                },
              };
            }
            const delivPath = await resolveContainedSandboxPath(jobsRoot, [
              parsed.target,
              "deliverable.json",
            ]);
            const deliv = JSON.parse(
              await readFile(delivPath, "utf8"),
            ) as DeliverableArtifact;
            resolvedSummary = deliv.summary;
            resolvedContent = deliv.content;
            break;
          }

          case "doc": {
            const cached = await deps.snapshotStore.tryLoad(parsed.target);
            if (!cached) {
              return {
                ok: false,
                error: {
                  code: "not_found",
                  message: `Cached document snapshot '${parsed.target}' not found in web-documents`,
                },
              };
            }
            canonicalGraphRef = `doc:${parsed.target}`;
            const span = parseLineAnchor(parsed.anchor);
            const startIdx = span?.startLine ? Math.max(0, span.startLine - 1) : 0;
            const endIdx = span?.endLine
              ? Math.min(cached.lines.length, span.endLine)
              : cached.lines.length;
            const sliceLines = cached.lines
              .slice(startIdx, endIdx)
              .map((line, idx) => `${startIdx + idx + 1}: ${line.text}`);
            resolvedSummary = `${cached.title} (${cached.source_url}, lines ${startIdx + 1}-${endIdx} of ${cached.lines.length})`;
            resolvedContent = sliceLines.join("\n");
            break;
          }

          case "artifact": {
            const segments = parsed.target
              .split("/")
              .filter((s) => s.length > 0);
            const artifactPath = await resolveContainedSandboxPath(
              artifactsRoot,
              segments,
            );
            const rawArtifact = await readFile(artifactPath, "utf8");
            canonicalGraphRef = `artifact:${parsed.target}`;
            const allLines = rawArtifact.split(/\r?\n/);
            const span = parseLineAnchor(parsed.anchor);
            if (span) {
              const startIdx = span.startLine
                ? Math.max(0, span.startLine - 1)
                : 0;
              const endIdx = span.endLine
                ? Math.min(allLines.length, span.endLine)
                : allLines.length;
              resolvedContent = allLines
                .slice(startIdx, endIdx)
                .map((line, idx) => `${startIdx + idx + 1}: ${line}`)
                .join("\n");
              resolvedSummary = `Artifact ${parsed.target} (lines ${startIdx + 1}-${endIdx} of ${allLines.length})`;
            } else {
              resolvedContent = rawArtifact;
              resolvedSummary = `Artifact ${parsed.target} (${allLines.length} lines)`;
            }
            break;
          }

          case "turn": {
            const slash = parsed.target.indexOf("/");
            const botId = parsed.target.slice(0, slash);
            const turnId = parsed.target.slice(slash + 1);
            const epochs = deps.stateStore.listEpochs(botId);
            let foundTurn: ResolvedTurn | undefined;
            let foundProvider: BackendProvider = "openai";
            for (const ep of [...epochs].reverse()) {
              try {
                const records = await deps.journalStore.readJournal(ep.epochId);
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
              return {
                ok: false,
                error: {
                  code: "not_found",
                  message: `Turn '${turnId}' not found across epochs of bot '${botId}'`,
                },
              };
            }
            const formatted = formatDehydratedTurnForRecall(
              foundTurn,
              foundProvider,
            );
            resolvedSummary = formatted.summary;
            resolvedContent = formatted.content;
            break;
          }

          case "epoch": {
            const epoch = deps.stateStore.getEpoch(parsed.target);
            if (!epoch) {
              return {
                ok: false,
                error: {
                  code: "not_found",
                  message: `Epoch '${parsed.target}' not found`,
                },
              };
            }
            const records = await deps.journalStore.readJournal(epoch.epochId);
            const turns = resolveTurns(records);
            resolvedSummary = `Epoch ${epoch.epochId} (bot=${epoch.botId}, seq=${epoch.seq}, ${turns.length} turns)`;
            resolvedContent = turns
              .map(
                (t) =>
                  formatDehydratedTurnForRecall(t, epoch.binding.provider)
                    .content,
              )
              .join("\n\n---\n\n");
            break;
          }

          default: {
            return {
              ok: false,
              error: {
                code: "unsupported_namespace",
                message: `EntityRef namespace '${parsed.namespace}' is a reserved extension slot without a mounted connector`,
              },
            };
          }
        }

        if (parsed.namespace !== "mem" && deps.stateStore.isOpen) {
          deps.stateStore.recordFrictionEvent({
            kind: "recall_hit",
            ...(context.actorId ? { actorId: context.actorId } : {}),
            targetRef: canonicalGraphRef,
            detail: {
              actor: context.actor,
              namespace: parsed.namespace,
              offset,
              limit,
            },
          });
        }

        const rawNeighbors = deps.stateStore.getOneHopRelatedRefs(
          canonicalGraphRef,
        );
        const visibleNeighbors =
          context.actor === "worker"
            ? rawNeighbors.filter((ref) => context.allowedRefs?.has(ref))
            : rawNeighbors;

        const envelope = formatInlineAndSpill({
          ref: parsed.raw,
          content: resolvedContent,
          ...(resolvedSummary ? { summary: resolvedSummary } : {}),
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
          return {
            ok: false,
            error: {
              code: "not_found",
              message: `Referenced entity '${parsed.raw}' does not exist on disk`,
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "recall_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
}
