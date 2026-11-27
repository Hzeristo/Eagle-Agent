import {
  PROTOCOL_TOOL_SPECS,
  type JsonObject,
  type LocalToolDefinition,
  type ToolPack,
} from "@mas-chat/protocol";
import type { BoardStore } from "./board-store.js";
import { MemorySandboxError } from "./errors.js";
import { INBOX_CATEGORIES, type InboxCategory } from "./frontmatter.js";
import type { MemoryStore } from "./memory-store.js";

export const memoryToolDefinition: LocalToolDefinition = {
  name: "memory",
  capability: "personal_memory",
  mutability: "append_only",
  description:
    "Inspect, search, or read personal 4-layer Markdown memory (`MEMORY.md`, `user.md`, `topics/*.md` including `rubric` pages), or append an atomic note into `memory/inbox/`. Live runs never overwrite `MEMORY.md`, `user.md`, or `topics/*.md` directly.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["index", "read", "search", "note"],
        description:
          "`index`: list directory/topics/inbox metadata; `read`: read numbered lines of a memory file; `search`: broad panorama search across memory and transcripts; `note`: append an atomic note to `inbox/`.",
      },
      path: {
        type: "string",
        description:
          "Relative memory file path for `action=\"read\"`, e.g. `\"user.md\"` or `\"topics/reading-craft.md\"`.",
      },
      start_line: {
        type: "integer",
        minimum: 1,
        description: "Optional 1-based start line for `action=\"read\"`.",
      },
      end_line: {
        type: "integer",
        minimum: 1,
        description: "Optional 1-based inclusive end line for `action=\"read\"`.",
      },
      queries: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 8,
        description:
          "1 to 8 search keywords/phrases for `action=\"search\"`.",
      },
      scope: {
        type: "string",
        enum: ["memory", "transcripts", "all"],
        description:
          "Search scope for `action=\"search\"` (defaults to `\"all\"`).",
      },
      category: {
        type: "string",
        enum: [...INBOX_CATEGORIES],
        description:
          "Note category for `action=\"note\"` (`user | feedback | project | reference`).",
      },
      slug: {
        type: "string",
        description:
          "Short ASCII kebab-case slug for `action=\"note\"` (stored as `inbox/YYYY-MM-DD-<slug>.md`).",
      },
      content: {
        type: "string",
        description:
          "Concise atomic note content (<= 2,000 chars) for `action=\"note\"`.",
      },
    },
  },
};

export const boardToolDefinition: LocalToolDefinition = {
  name: "board",
  capability: "working_board",
  mutability: "state_mutating",
  description:
    "Read, patch (with deterministic `##` section-level 3-way merge), or archive completed sections on the shared global working board `board/BOARD.md` (<= 120 lines / <= 8 KB).",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["read", "patch", "archive"],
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
        description:
          "Optional `##` section heading to remove when `action=\"patch\"`.",
      },
      content: {
        type: "string",
        description:
          "Full updated `BOARD.md` Markdown (<= 120 lines) when patching the whole board.",
      },
      summary_note: {
        type: "string",
        description:
          "Optional resolution note recorded in `board/archive/YYYY-MM.md` when `action=\"archive\"`.",
      },
    },
  },
};

function stringArrayArg(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

export function createMemoryToolPack(store: MemoryStore): ToolPack {
  return {
    name: "memory",
    definitions: [memoryToolDefinition],
    specs: {
      memory: PROTOCOL_TOOL_SPECS.memory!,
    },
    async execute(name, args, context) {
      if (name !== "memory") {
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
              "Background workers cannot access personal memory; use recall on authorized rubricRefs.",
          },
        };
      }

      try {
        const action = typeof args.action === "string" ? args.action.trim() : "";
        if (action === "index") {
          const overview = await store.inspectIndex();
          return {
            ok: true,
            ...(overview as unknown as JsonObject),
          };
        }

        if (action === "read") {
          if (typeof args.path !== "string" || !args.path.trim()) {
            throw new MemorySandboxError(
              "invalid_arguments",
              "memory.read requires a non-empty 'path' parameter",
            );
          }
          return await store.readSpan(args.path, {
            actor: context.actor,
            ...(context.allowedRefs ? { allowedRefs: context.allowedRefs } : {}),
            ...(typeof args.start_line === "number"
              ? { startLine: args.start_line }
              : {}),
            ...(typeof args.end_line === "number"
              ? { endLine: args.end_line }
              : {}),
          });
        }

        if (action === "search") {
          const queries = stringArrayArg(args.queries);
          const scopeRaw = args.scope;
          const scope =
            scopeRaw === "memory" ||
            scopeRaw === "transcripts" ||
            scopeRaw === "all"
              ? scopeRaw
              : "all";
          const result = await store.search(queries, { scope });
          return {
            ok: true,
            scope,
            hits: result.hits as unknown as JsonObject[],
            memory_hits: result.memoryHits as unknown as JsonObject[],
            transcript_hits: result.transcriptHits as unknown as JsonObject[],
          };
        }

        if (action === "note") {
          const category = args.category as InboxCategory;
          const slug = typeof args.slug === "string" ? args.slug : "";
          const content = typeof args.content === "string" ? args.content : "";
          const written = await store.appendInboxNote({
            category,
            slug,
            content,
            ...(context.sessionId
              ? { sourceSessionId: context.sessionId }
              : {}),
            ...(context.turnId ? { sourceTurnId: context.turnId } : {}),
          });
          return {
            ok: true,
            ...written,
          };
        }

        throw new MemorySandboxError(
          "invalid_arguments",
          `Unsupported memory action ${JSON.stringify(args.action)} (expected index | read | search | note)`,
        );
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

export function createBoardToolPack(board: BoardStore): ToolPack {
  return {
    name: "board",
    definitions: [boardToolDefinition],
    specs: {
      board: PROTOCOL_TOOL_SPECS.board!,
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
        const action = typeof args.action === "string" ? args.action.trim() : "";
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

        const baseRevision =
          typeof args.base_revision === "number"
            ? args.base_revision
            : typeof args.baseRevision === "number"
              ? args.baseRevision
              : undefined;

        if (action === "patch") {
          const outcome = await board.patch({
            ...(baseRevision === undefined ? {} : { baseRevision }),
            ...(typeof args.content === "string"
              ? { content: args.content }
              : {}),
            ...(typeof args.section === "string"
              ? { section: args.section }
              : {}),
            ...(typeof args.section_content === "string"
              ? { sectionContent: args.section_content }
              : typeof args.sectionContent === "string"
                ? { sectionContent: args.sectionContent }
                : {}),
            ...(typeof args.delete_section === "string"
              ? { deleteSection: args.delete_section }
              : typeof args.deleteSection === "string"
                ? { deleteSection: args.deleteSection }
                : {}),
            ...(context.actorId
              ? { author: context.actorId }
              : { author: context.actor }),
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

        if (action === "archive") {
          const section = typeof args.section === "string" ? args.section : "";
          if (!section.trim()) {
            throw new MemorySandboxError(
              "invalid_arguments",
              "board.archive requires a non-empty 'section' heading",
            );
          }
          const summaryNote =
            typeof args.summary_note === "string"
              ? args.summary_note
              : typeof args.summaryNote === "string"
                ? args.summaryNote
                : undefined;

          const archived = await board.archiveSection({
            section,
            ...(baseRevision === undefined ? {} : { baseRevision }),
            ...(summaryNote === undefined ? {} : { summaryNote }),
            ...(context.actorId
              ? { author: context.actorId }
              : { author: context.actor }),
          });
          return {
            ok: true,
            revision: archived.revision,
            removed_section_slug: archived.removedSectionSlug,
            archive_path: archived.archivePath,
            ref: archived.archiveRef,
          };
        }

        throw new MemorySandboxError(
          "invalid_arguments",
          `Unsupported board action ${JSON.stringify(args.action)} (expected read | patch | archive)`,
        );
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
