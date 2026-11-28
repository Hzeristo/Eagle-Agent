import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  analyzeTurn,
  buildMechanicalToolStubsFromParts,
  EntityRefError,
  isErrnoCode,
  parseStrictLineAnchor,
  resolveTurns,
  type BackendProvider,
  type EntityRef,
  type JsonObject,
  type ParsedEntityRef,
  type ParsedLineAnchor,
  type ResolvedTurn,
  type TokenUsage,
  type ToolInvocationContext,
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

export interface RecallResolverRoots {
  readonly archiveRoot: string;
  readonly artifactsRoot: string;
  readonly boardStore: BoardStore;
  readonly jobsRoot: string;
  readonly journalStore: RunJournalStore;
  readonly memoryStore: MemoryStore;
  readonly snapshotStore: SnapshotStore;
  readonly stateStore: StateStore;
}

export type ResolvedRecallTarget =
  | {
      readonly canonicalGraphRef: EntityRef;
      readonly content: string;
      readonly ok: true;
      readonly summary?: string;
    }
  | { readonly error: JsonObject; readonly ok: false };

function tryParseStrictAnchor(anchor: string): ParsedLineAnchor | undefined {
  try {
    return parseStrictLineAnchor(anchor);
  } catch {
    return undefined;
  }
}

export function isWorkerRefAuthorized(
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

export function formatDehydratedTurnForRecall(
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
  return {
    ok: false,
    error: {
      code: "invalid_ref",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export async function resolveRecallEntity(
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
        ...(lineSpan !== undefined
          ? {
              startLine: lineSpan.startLine,
              endLine: lineSpan.endLine ?? lineSpan.startLine,
            }
          : {}),
        ...(context.actor === "worker"
          ? {
              actor: "worker" as const,
              ...(allowedRefSet ? { allowedRefs: allowedRefSet } : {}),
            }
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
        return {
          ok: false,
          error: {
            code: "not_found",
            message: `Section '${parsed.anchor}' not found on BOARD.md`,
          },
        };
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
          return {
            ok: false,
            error: {
              code: "not_found",
              message: `Archived section '${parsed.anchor}' not found in archive:${parsed.target}`,
            },
          };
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
        return {
          ok: false,
          error: {
            code: "ref_not_authorized",
            message: `Isolated double-blind job '${parsed.target}' cannot be inspected by peer worker '${context.actorId ?? ""}'`,
          },
        };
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
        return {
          ok: false,
          error: {
            code: "not_found",
            message: `Cached document snapshot '${parsed.target}' not found in web-documents`,
          },
        };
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
      const segments = parsed.target
        .split("/")
        .filter((s) => s.length > 0);
      const artifactPath = await resolveContainedSandboxPath(
        roots.artifactsRoot,
        segments,
      );
      const rawArtifact = await readFile(artifactPath, "utf8");
      const allLines = rawArtifact.split(/\r?\n/);
      if (span) {
        const startIdx = Math.max(0, span.startLine - 1);
        const endIdx = Math.min(allLines.length, span.endLine ?? span.startLine);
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
          new EntityRefError(`turn EntityRef does not accept anchor '#${parsed.anchor}'`),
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
        return {
          ok: false,
          error: {
            code: "not_found",
            message: `Turn '${turnId}' not found across epochs of bot '${botId}'`,
          },
        };
      }
      const formatted = formatDehydratedTurnForRecall(foundTurn, foundProvider);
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
        return {
          ok: false,
          error: {
            code: "not_found",
            message: `Epoch '${parsed.target}' not found`,
          },
        };
      }
      const records = await roots.journalStore.readJournal(epoch.epochId);
      const turns = resolveTurns(records);
      return {
        ok: true,
        canonicalGraphRef: parsed.raw,
        summary: `Epoch ${epoch.epochId} (bot=${epoch.botId}, seq=${epoch.seq}, ${turns.length} turns)`,
        content: turns
          .map(
            (t) =>
              formatDehydratedTurnForRecall(t, epoch.binding.provider).content,
          )
          .join("\n\n---\n\n"),
      };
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
}

export function resolveRecallRoots(
  deps: Omit<RecallResolverRoots, "archiveRoot" | "artifactsRoot" | "jobsRoot"> & {
    readonly dataDirectory: string;
  },
): RecallResolverRoots {
  return {
    ...deps,
    archiveRoot: path.resolve(deps.dataDirectory, "board", "archive"),
    artifactsRoot: path.resolve(deps.dataDirectory, "artifacts"),
    jobsRoot: path.resolve(deps.dataDirectory, "jobs"),
  };
}
