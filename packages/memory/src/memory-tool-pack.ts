import type { JsonObject, ToolPack } from "@mas-chat/protocol";
import {
  MEMORY_SEARCH_SCOPES,
  memoryBoundary,
  MemorySandboxError,
} from "./errors.js";
import { INBOX_CATEGORIES } from "./frontmatter.js";
import type { MemoryStore } from "./memory-store.js";
import {
  MEMORY_ACTIONS,
  memoryToolDefinition,
  memoryToolOperations,
} from "./memory-tool-schemas.js";
import { MEMORY_TOOL_SPECS } from "./memory-tool-specs.js";

export { memoryToolDefinition, memoryToolOperations } from "./memory-tool-schemas.js";

export function createMemoryToolPack(store: MemoryStore): ToolPack {
  return {
    name: "memory",
    definitions: [memoryToolDefinition],
    operations: memoryToolOperations,
    specs: {
      memory: MEMORY_TOOL_SPECS.memory,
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
        const action = memoryBoundary.reqEnum(
          args.action,
          "action",
          MEMORY_ACTIONS,
        );

        if (action === "index") {
          const overview = await store.inspectIndex();
          return {
            ok: true,
            ...(overview as unknown as JsonObject),
          };
        }

        if (action === "read") {
          const pathArg = memoryBoundary.reqNonEmptyString(args.path, "path");
          const startLine = memoryBoundary.optSafeInt(
            args.start_line,
            "start_line",
            { min: 1 },
          );
          const endLine = memoryBoundary.optSafeInt(args.end_line, "end_line", {
            min: 1,
          });
          return await store.readSpan(pathArg, {
            ...(startLine === undefined ? {} : { startLine }),
            ...(endLine === undefined ? {} : { endLine }),
          });
        }

        if (action === "search") {
          const queries = memoryBoundary.reqStringArray(
            args.queries,
            "queries",
            { minItems: 1, maxItems: 8, nonEmptyItems: true },
          );
          const scope =
            memoryBoundary.optEnum(args.scope, "scope", MEMORY_SEARCH_SCOPES) ??
            "all";
          const result = await store.search(queries, { scope });
          return {
            ok: true,
            scope,
            hits: result.hits as unknown as JsonObject[],
            memory_hits: result.memoryHits as unknown as JsonObject[],
            transcript_hits: result.transcriptHits as unknown as JsonObject[],
          };
        }

        const category = memoryBoundary.reqEnum(
          args.category,
          "category",
          INBOX_CATEGORIES,
        );
        const slug = memoryBoundary.reqNonEmptyString(args.slug, "slug");
        const content = memoryBoundary.reqNonEmptyString(
          args.content,
          "content",
          { trim: false },
        );
        const written = await store.appendInboxNote({
          category,
          slug,
          content,
          ...(context.sessionId ? { sourceSessionId: context.sessionId } : {}),
          ...(context.turnId ? { sourceTurnId: context.turnId } : {}),
        });
        return {
          ok: true,
          ...written,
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
