import * as Schema from "effect/Schema";
import {
  defineTool,
  defineToolOperation,
  type JsonObject,
  type LocalToolDefinition,
  type ToolOperationSpec,
  type ToolPack,
} from "@mas-chat/protocol";
import type { BoardStore } from "./board-store.js";
import { MEMORY_TOOL_SPECS } from "./memory-tool-specs.js";
import { memoryBoundary, MemorySandboxError } from "./sandbox-fs.js";

const BOARD_ACTIONS = ["read", "patch", "archive"] as const;
const NonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const boardToolDefinition: LocalToolDefinition = defineTool({
  name: "board",
  capability: "working_board",
  mutability: "state_mutating",
  description:
    "Read, patch (with deterministic `##` section-level 3-way merge), or archive completed sections on the shared global working board `board/BOARD.md` (<= 120 lines / <= 8 KB).",
  parameters: Schema.Struct({
    action: Schema.Literals(BOARD_ACTIONS).annotate({
      description:
        "`read`: inspect current BOARD.md & revision; `patch`: upsert/delete a `##` section or submit updated Markdown against `base_revision`; `archive`: move a finished `##` section into `board/archive/YYYY-MM.md`.",
    }),
    base_revision: Schema.optionalKey(
      NonNegInt.annotate({
        description:
          "Known board revision for optimistic 3-way section merge on `patch` or `archive`.",
      }),
    ),
    section: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Target `##` section heading for section-scoped `patch` or `archive`.",
      }),
    ),
    section_content: Schema.optionalKey(
      Schema.String.annotate({
        description: "Markdown body for `section` when `action=\"patch\"`.",
      }),
    ),
    delete_section: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Optional `##` section heading to remove when `action=\"patch\"`.",
      }),
    ),
    content: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Full updated `BOARD.md` Markdown (<= 120 lines) when patching the whole board.",
      }),
    ),
    summary_note: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Optional resolution note recorded in `board/archive/YYYY-MM.md` when `action=\"archive\"`.",
      }),
    ),
  }),
  returns: Schema.Struct({ ok: Schema.Boolean }),
  strictReturns: false,
});

export const boardToolOperations: readonly ToolOperationSpec[] = [
  defineToolOperation({
    id: "board_read",
    toolName: "board",
    action: "read",
    capability: "working_board",
    mutability: "read_only",
    summary:
      "Read current BOARD.md content, revision number, and section headings.",
    parameters: Schema.Struct({}),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      revision: Schema.Int,
      updatedAt: Schema.String,
      line_count: Schema.Int,
      byte_length: Schema.Int,
      sections: Schema.Array(
        Schema.Struct({
          slug: Schema.String,
          heading: Schema.String,
          ref: Schema.String,
        }),
      ),
      content: Schema.String,
    }),
  }),
  defineToolOperation({
    id: "board_patch",
    toolName: "board",
    action: "patch",
    capability: "working_board",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Patch or delete a ## section on BOARD.md with 3-way section merge (top-level declarative only).",
    parameters: Schema.Struct({
      base_revision: Schema.optionalKey(NonNegInt),
      section: Schema.optionalKey(Schema.NonEmptyString),
      section_content: Schema.optionalKey(Schema.String),
      delete_section: Schema.optionalKey(Schema.NonEmptyString),
      content: Schema.optionalKey(Schema.NonEmptyString),
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      revision: Schema.Int,
      merged: Schema.Boolean,
      changed_sections: Schema.Array(Schema.String),
      delta: Schema.optionalKey(Schema.String),
    }),
  }),
  defineToolOperation({
    id: "board_archive",
    toolName: "board",
    action: "archive",
    capability: "working_board",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Archive a completed ## section from BOARD.md to board/archive/YYYY-MM.md (top-level declarative only).",
    parameters: Schema.Struct({
      base_revision: Schema.optionalKey(NonNegInt),
      section: Schema.NonEmptyString,
      summary_note: Schema.optionalKey(Schema.String),
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      revision: Schema.Int,
      removed_section_slug: Schema.String,
      archive_path: Schema.String,
      ref: Schema.String,
    }),
  }),
];

export function createBoardToolPack(board: BoardStore): ToolPack {
  return {
    name: "board",
    definitions: [boardToolDefinition],
    operations: boardToolOperations,
    specs: { board: MEMORY_TOOL_SPECS.board },
    async execute(name, args, context) {
      if (name !== "board") {
        return {
          ok: false,
          error: { code: "unknown_tool", message: `Unknown tool '${name}'` },
        };
      }
      if (context.actor === "worker") {
        return {
          ok: false,
          error: {
            code: "capability_denied",
            message:
              "Background workers cannot mutate BOARD.md directly; return structured Deliverables to the supervisor.",
          },
        };
      }

      try {
        const action = memoryBoundary.reqEnum(
          args.action,
          "action",
          BOARD_ACTIONS,
        );

        if (action === "read") {
          const snap = await board.read();
          return {
            ok: true,
            revision: snap.revision,
            updatedAt: snap.updatedAt,
            line_count: snap.lineCount,
            byte_length: snap.byteLength,
            sections: snap.sections.map((s) => ({
              slug: s.slug,
              heading: s.heading,
              ref: s.ref,
            })),
            content: snap.content,
          };
        }

        const baseRevision = memoryBoundary.optSafeInt(
          args.base_revision,
          "base_revision",
          { min: 0 },
        );

        if (action === "patch") {
          const content = memoryBoundary.optNonEmptyString(
            args.content,
            "content",
            { trim: false },
          );
          const section = memoryBoundary.optNonEmptyString(
            args.section,
            "section",
          );
          const sectionContent = memoryBoundary.optString(
            args.section_content,
            "section_content",
          );
          const deleteSection = memoryBoundary.optNonEmptyString(
            args.delete_section,
            "delete_section",
          );
          const mode = memoryBoundary.exclusiveMode(
            {
              content: content !== undefined,
              section: section !== undefined,
              deleteSection: deleteSection !== undefined,
            },
            { label: "board.patch" },
          );
          if (mode !== "section" && sectionContent !== undefined) {
            throw new MemorySandboxError(
              "invalid_arguments",
              "board.patch: 'section_content' is only valid when 'section' is specified",
            );
          }

          const outcome = await board.patch({
            ...(baseRevision === undefined ? {} : { baseRevision }),
            ...(content === undefined ? {} : { content }),
            ...(section === undefined ? {} : { section }),
            ...(sectionContent === undefined ? {} : { sectionContent }),
            ...(deleteSection === undefined ? {} : { deleteSection }),
            author: context.actorId ? context.actorId : context.actor,
          });

          if (!outcome.ok) {
            return {
              ok: false,
              error: {
                code: "board_conflict",
                message: `Conflicting concurrent update on BOARD.md at revision ${outcome.headRevision}; reconcile against head_content and retry`,
              },
              head_revision: outcome.headRevision,
              head_content: outcome.headContent,
              conflicts: outcome.conflicts as unknown as JsonObject[],
            };
          }

          return {
            ok: true,
            revision: outcome.revision,
            merged: outcome.merged,
            changed_sections: [...outcome.changedSections],
            ...(outcome.delta ? { delta: outcome.delta } : {}),
          };
        }

        const section = memoryBoundary.reqNonEmptyString(
          args.section,
          "section",
        );
        const summaryNote = memoryBoundary.optString(
          args.summary_note,
          "summary_note",
        );

        const archived = await board.archiveSection({
          section,
          ...(baseRevision === undefined ? {} : { baseRevision }),
          ...(summaryNote === undefined ? {} : { summaryNote }),
          author: context.actorId ? context.actorId : context.actor,
        });
        return {
          ok: true,
          revision: archived.revision,
          removed_section_slug: archived.removedSectionSlug,
          archive_path: archived.archivePath,
          ref: archived.archiveRef,
        };
      } catch (error) {
        if (error instanceof MemorySandboxError) return error.toToolResult();
        return {
          ok: false,
          error: {
            code: "internal_error",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
}
