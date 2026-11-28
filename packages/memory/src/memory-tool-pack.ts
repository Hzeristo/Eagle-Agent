import type {
  JsonObject,
  LocalToolDefinition,
  ToolOperationSpec,
  ToolPack,
} from "@mas-chat/protocol";
import {
  MEMORY_SEARCH_SCOPES,
  memoryBoundary,
  MemorySandboxError,
} from "./errors.js";
import { INBOX_CATEGORIES, TOPIC_KINDS } from "./frontmatter.js";
import type { MemoryStore } from "./memory-store.js";
import { MEMORY_TOOL_SPECS } from "./memory-tool-specs.js";

const MEMORY_ACTIONS = ["index", "read", "search", "note"] as const;
const INDEXED_KINDS = ["index", "user", "topic", "rubric", "inbox"] as const;

const strictObject = (
  properties: JsonObject,
  required: readonly string[],
): JsonObject => ({
  type: "object",
  additionalProperties: false,
  properties,
  required: [...required],
});

const memorySearchCardSchema: JsonObject = strictObject(
  {
    source: { type: "string", enum: ["memory"] },
    path: { type: "string" },
    ref: { type: "string" },
    kind: { type: "string", enum: [...INDEXED_KINDS] },
    summary: { type: "string" },
    headings: { type: "array", items: { type: "string" } },
    matchedQueries: { type: "array", items: { type: "string" } },
    matchLines: {
      type: "array",
      items: strictObject(
        { line: { type: "integer" }, excerpt: { type: "string" } },
        ["line", "excerpt"],
      ),
    },
    lineCount: { type: "integer" },
    updatedAt: { type: "string" },
    relatedRefs: { type: "array", items: { type: "string" } },
  },
  [
    "source",
    "path",
    "ref",
    "kind",
    "summary",
    "headings",
    "matchedQueries",
    "matchLines",
    "lineCount",
    "updatedAt",
    "relatedRefs",
  ],
);

const transcriptSearchCardSchema: JsonObject = strictObject(
  {
    source: { type: "string", enum: ["transcript"] },
    ref: { type: "string" },
    sessionId: { type: "string" },
    turnId: { type: "string" },
    title: { type: "string" },
    excerpt: { type: "string" },
    matchedQueries: { type: "array", items: { type: "string" } },
    updatedAt: { type: "string" },
  },
  [
    "source",
    "ref",
    "sessionId",
    "turnId",
    "excerpt",
    "matchedQueries",
    "updatedAt",
  ],
);

const combinedHitSchema: JsonObject = strictObject(
  {
    source: { type: "string", enum: ["memory", "transcript"] },
    path: { type: "string" },
    ref: { type: "string" },
    kind: { type: "string", enum: [...INDEXED_KINDS] },
    summary: { type: "string" },
    headings: { type: "array", items: { type: "string" } },
    matchedQueries: { type: "array", items: { type: "string" } },
    matchLines: {
      type: "array",
      items: strictObject(
        { line: { type: "integer" }, excerpt: { type: "string" } },
        ["line", "excerpt"],
      ),
    },
    lineCount: { type: "integer" },
    sessionId: { type: "string" },
    turnId: { type: "string" },
    title: { type: "string" },
    excerpt: { type: "string" },
    updatedAt: { type: "string" },
    relatedRefs: { type: "array", items: { type: "string" } },
  },
  ["source", "ref", "matchedQueries", "updatedAt"],
);

export const memoryToolDefinition: LocalToolDefinition = {
  name: "memory",
  capability: "personal_memory",
  mutability: "append_only",
  description:
    "Inspect, search, or read personal 4-layer Markdown memory (`MEMORY.md`, `user.md`, `topics/*.md` including `rubric` pages), or append an atomic note into `memory/inbox/`. Live runs never overwrite `MEMORY.md`, `user.md`, or `topics/*.md` directly.",
  parameters: strictObject(
    {
      action: {
        type: "string",
        enum: [...MEMORY_ACTIONS],
        description:
          "`index`: list directory/topics/inbox metadata; `read`: read numbered lines of a memory file; `search`: broad panorama search across memory and transcripts; `note`: append an atomic note to `inbox/`.",
      },
      path: {
        type: "string",
        minLength: 1,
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
        items: { type: "string", minLength: 1 },
        minItems: 1,
        maxItems: 8,
        description: "1 to 8 search keywords/phrases for `action=\"search\"`.",
      },
      scope: {
        type: "string",
        enum: [...MEMORY_SEARCH_SCOPES],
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
        minLength: 1,
        description:
          "Short ASCII kebab-case slug for `action=\"note\"` (stored as `inbox/YYYY-MM-DD-<slug>.md`).",
      },
      content: {
        type: "string",
        minLength: 1,
        description:
          "Concise atomic note content (<= 2,000 chars) for `action=\"note\"`.",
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

export const memoryToolOperations: readonly ToolOperationSpec[] = [
  {
    id: "memory_index",
    toolName: "memory",
    action: "index",
    capability: "personal_memory",
    mutability: "read_only",
    summary:
      "List personal memory index, topic pages (including rubrics), and recent inbox metadata.",
    parameters: strictObject({}, []),
    returns: strictObject(
      {
        ok: { type: "boolean" },
        memoryIndex: strictObject(
          {
            path: { type: "string", enum: ["MEMORY.md"] },
            exists: { type: "boolean" },
            lineCount: { type: "integer" },
            byteLength: { type: "integer" },
          },
          ["path", "exists", "lineCount", "byteLength"],
        ),
        userProfile: strictObject(
          {
            path: { type: "string", enum: ["user.md"] },
            ref: { type: "string", enum: ["mem:user.md"] },
            exists: { type: "boolean" },
            lineCount: { type: "integer" },
            headings: { type: "array", items: { type: "string" } },
          },
          ["path", "ref", "exists", "lineCount", "headings"],
        ),
        topics: {
          type: "array",
          items: strictObject(
            {
              path: { type: "string" },
              ref: { type: "string" },
              kind: { type: "string", enum: [...TOPIC_KINDS] },
              frontmatterValid: { type: "boolean" },
              summary: { type: "string" },
              headings: { type: "array", items: { type: "string" } },
              lineCount: { type: "integer" },
              updatedAt: { type: "string" },
              relatedRefs: { type: "array", items: { type: "string" } },
            },
            [
              "path",
              "ref",
              "kind",
              "frontmatterValid",
              "summary",
              "headings",
              "lineCount",
              "updatedAt",
              "relatedRefs",
            ],
          ),
        },
        inbox: {
          type: "array",
          items: strictObject(
            {
              path: { type: "string" },
              ref: { type: "string" },
              category: { type: "string", enum: [...INBOX_CATEGORIES] },
              createdAt: { type: "string" },
              summary: { type: "string" },
              lineCount: { type: "integer" },
              sourceTurnRef: { type: "string" },
            },
            ["path", "ref", "category", "createdAt", "summary", "lineCount"],
          ),
        },
      },
      ["ok", "memoryIndex", "userProfile", "topics", "inbox"],
    ),
  },
  {
    id: "memory_read",
    toolName: "memory",
    action: "read",
    capability: "personal_memory",
    mutability: "read_only",
    summary:
      "Read numbered lines from MEMORY.md, user.md, topics/*.md, or inbox/*.md.",
    parameters: strictObject(
      {
        path: {
          type: "string",
          minLength: 1,
          description:
            "Relative memory file path, e.g. 'user.md' or 'topics/reading-craft.md'.",
        },
        start_line: { type: "integer", minimum: 1 },
        end_line: { type: "integer", minimum: 1 },
      },
      ["path"],
    ),
    returns: strictObject(
      {
        ok: { type: "boolean" },
        path: { type: "string" },
        ref: { type: "string" },
        document: strictObject(
          {
            title: { type: "string" },
            path: { type: "string" },
            ref: { type: "string" },
            kind: { type: "string", enum: [...INDEXED_KINDS] },
            summary: { type: "string" },
            line_count: { type: "integer" },
            related_refs: { type: "array", items: { type: "string" } },
          },
          ["title", "path", "ref", "kind", "line_count", "related_refs"],
        ),
        start_line: { type: "integer" },
        end_line: { type: "integer" },
        line_count: { type: "integer" },
        has_more: { type: "boolean" },
        next_line: { type: "integer" },
        content: { type: "string" },
      },
      [
        "ok",
        "path",
        "ref",
        "document",
        "start_line",
        "end_line",
        "line_count",
        "has_more",
        "content",
      ],
    ),
  },
  {
    id: "memory_search",
    toolName: "memory",
    action: "search",
    capability: "personal_memory",
    mutability: "read_only",
    summary:
      "Search personal memory topics and committed conversation transcripts with 1-hop relatedRefs.",
    parameters: strictObject(
      {
        queries: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: 8,
          description: "1 to 8 search keywords or phrases.",
        },
        scope: {
          type: "string",
          enum: [...MEMORY_SEARCH_SCOPES],
        },
      },
      ["queries"],
    ),
    returns: strictObject(
      {
        ok: { type: "boolean" },
        scope: { type: "string", enum: [...MEMORY_SEARCH_SCOPES] },
        hits: { type: "array", items: combinedHitSchema },
        memory_hits: { type: "array", items: memorySearchCardSchema },
        transcript_hits: { type: "array", items: transcriptSearchCardSchema },
      },
      ["ok", "scope", "hits", "memory_hits", "transcript_hits"],
    ),
  },
  {
    id: "memory_note",
    toolName: "memory",
    action: "note",
    capability: "personal_memory",
    mutability: "append_only",
    exposure: "top_level",
    summary:
      "Append an atomic durable note into memory/inbox/ (top-level declarative only).",
    parameters: strictObject(
      {
        category: {
          type: "string",
          enum: [...INBOX_CATEGORIES],
        },
        slug: { type: "string", minLength: 1 },
        content: { type: "string", minLength: 1 },
      },
      ["category", "slug", "content"],
    ),
    returns: strictObject(
      {
        ok: { type: "boolean" },
        path: { type: "string" },
        ref: { type: "string" },
        category: { type: "string", enum: [...INBOX_CATEGORIES] },
        createdAt: { type: "string" },
      },
      ["ok", "path", "ref", "category", "createdAt"],
    ),
  },
];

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
