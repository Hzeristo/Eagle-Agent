import {
  formatInlineAndSpill,
  isErrnoCode,
  parseEntityRef,
  type LocalToolDefinition,
  type ParsedEntityRef,
  type ToolInvocationContext,
  type ToolPack,
} from "@mas-chat/protocol";
import type { BoardStore, MemoryStore } from "@mas-chat/memory";
import type { RunJournalStore, StateStore } from "@mas-chat/storage";
import type { SnapshotStore } from "@mas-chat/web-tools";
import { DAEMON_TOOL_SPECS } from "./daemon-tool-specs.js";
import {
  isWorkerRefAuthorized,
  resolveRecallEntity,
  resolveRecallRoots,
  type DeliverableArtifact,
} from "./recall-resolvers.js";

export type { DeliverableArtifact };

export const DEFAULT_RECALL_INLINE_BUDGET_CHARS = 2_400;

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

export function createRecallToolPack(
  deps: RecallToolPackDependencies,
): ToolPack {
  const roots = resolveRecallRoots(deps);

  return {
    name: "recall",
    definitions: [recallToolDefinition],
    specs: { recall: DAEMON_TOOL_SPECS.recall },
    async execute(_name, args, context: ToolInvocationContext) {
      if (typeof args.ref !== "string" || args.ref.trim().length === 0) {
        return {
          ok: false,
          error: {
            code: "invalid_ref",
            message: "ref must be a non-empty string",
          },
        };
      }
      if (
        args.offset !== undefined &&
        (typeof args.offset !== "number" ||
          !Number.isSafeInteger(args.offset) ||
          args.offset < 0)
      ) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: "offset must be a non-negative integer",
          },
        };
      }
      if (
        args.limit !== undefined &&
        (typeof args.limit !== "number" ||
          !Number.isSafeInteger(args.limit) ||
          args.limit < 1 ||
          args.limit > 12_000)
      ) {
        return {
          ok: false,
          error: {
            code: "invalid_arguments",
            message: "limit must be an integer between 1 and 12000",
          },
        };
      }

      let parsed: ParsedEntityRef;
      try {
        parsed = parseEntityRef(args.ref);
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

        if (parsed.namespace !== "mem" && deps.stateStore.isOpen) {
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
