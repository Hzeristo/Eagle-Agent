import type {
  JsonObject,
  LocalToolDefinition,
  ToolOperationSpec,
  ToolPack,
} from "@mas-chat/protocol";
import type { BoardStore } from "./board-store.js";
import { memoryBoundary, MemorySandboxError } from "./errors.js";
import { MEMORY_TOOL_SPECS } from "./memory-tool-specs.js";

const BOARD_ACTIONS = ["read", "patch", "archive"] as const;

const strictObject = (
  properties: JsonObject,
  required: readonly string[],
): JsonObject => ({
  type: "object",
  additionalProperties: false,
  properties,
  required: [...required],
});

export const boardToolDefinition: LocalToolDefinition = {
  name: "board",
  capability: "working_board",
  mutability: "state_mutating",
  description:
    "Read, patch (with deterministic `##` section-level 3-way merge), or archive completed sections on the shared global working board `board/BOARD.md` (<= 120 lines / <= 8 KB).",
  parameters: strictObject(
    {
      action: {
        type: "string",
        enum: [...BOARD_ACTIONS],
        description:
          "`read`: inspect current BOARD.md & revision; `patch`: upsert/delete a `##` section or submit updated Markdown against `base_revision`; `archive`: move a finished `##` section into `board/archive/YYYY-MM.md`.",
      },
      base_revision: {
        type: "integer",
        minimum: 0,
        description:
          "Known board revision for optimistic 3-way section merge on `patch` or `archive`.",
      },
      section: {
        type: "string",
        minLength: 1,
        description:
          "Target `##` section heading for section-scoped `patch` or `archive`.",
      },
      section_content: {
        type: "string",
        description:
          "Markdown body for `section` when `action=\"patch\"`.",
      },
      delete_section: {
        type: "string",
        minLength: 1,
        description:
          "Optional `##` section heading to remove when `action=\"patch\"`.",
      },
      content: {
        type: "string",
        minLength: 1,
        description:
          "Full updated `BOARD.md` Markdown (<= 120 lines) when patching the whole board.",
      },
      summary_note: {
        type: "string",
        description:
          "Optional resolution note recorded in `board/archive/YYYY-MM.md` when `action=\"archive\"`.",
      },
    },
    ["action"],
  ),
  returns: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
  },
};

export const boardToolOperations: readonly ToolOperationSpec[] = [
  {
    id: "board_read",
    toolName: "board",
    action: "read",
    capability: "working_board",
    mutability: "read_only",
    summary:
      "Read current BOARD.md content, revision number, and section headings.",
    parameters: strictObject({}, []),
    returns: strictObject(
      {
        ok: { type: "boolean" },
        revision: { type: "integer" },
        updatedAt: { type: "string" },
        line_count: { type: "integer" },
        byte_length: { type: "integer" },
        sections: {
          type: "array",
          items: strictObject(
            {
              slug: { type: "string" },
              heading: { type: "string" },
              ref: { type: "string" },
            },
            ["slug", "heading", "ref"],
          ),
        },
        content: { type: "string" },
      },
      [
        "ok",
        "revision",
        "updatedAt",
        "line_count",
        "byte_length",
        "sections",
        "content",
      ],
    ),
  },
  {
    id: "board_patch",
    toolName: "board",
    action: "patch",
    capability: "working_board",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Patch or delete a ## section on BOARD.md with 3-way section merge (top-level declarative only).",
    parameters: strictObject(
      {
        base_revision: { type: "integer", minimum: 0 },
        section: { type: "string", minLength: 1 },
        section_content: { type: "string" },
        delete_section: { type: "string", minLength: 1 },
        content: { type: "string", minLength: 1 },
      },
      [],
    ),
    returns: strictObject(
      {
        ok: { type: "boolean" },
        revision: { type: "integer" },
        merged: { type: "boolean" },
        changed_sections: { type: "array", items: { type: "string" } },
        delta: { type: "string" },
      },
      ["ok", "revision", "merged", "changed_sections"],
    ),
  },
  {
    id: "board_archive",
    toolName: "board",
    action: "archive",
    capability: "working_board",
    mutability: "state_mutating",
    exposure: "top_level",
    summary:
      "Archive a completed ## section from BOARD.md to board/archive/YYYY-MM.md (top-level declarative only).",
    parameters: strictObject(
      {
        base_revision: { type: "integer", minimum: 0 },
        section: { type: "string", minLength: 1 },
        summary_note: { type: "string" },
      },
      ["section"],
    ),
    returns: strictObject(
      {
        ok: { type: "boolean" },
        revision: { type: "integer" },
        removed_section_slug: { type: "string" },
        archive_path: { type: "string" },
        ref: { type: "string" },
      },
      ["ok", "revision", "removed_section_slug", "archive_path", "ref"],
    ),
  },
];

export function createBoardToolPack(board: BoardStore): ToolPack {
  return {
    name: "board",
    definitions: [boardToolDefinition],
    operations: boardToolOperations,
    specs: {
      board: MEMORY_TOOL_SPECS.board,
    },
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
        if (error instanceof MemorySandboxError) {
          return error.toToolResult();
        }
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
