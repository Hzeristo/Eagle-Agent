import * as Schema from "effect/Schema";
import {
  defineTool,
  defineToolOperation,
  type JsonObject,
  type LocalToolDefinition,
  type ToolOperationSpec,
  type ToolPack,
} from "@mas-chat/protocol";
import { INBOX_CATEGORIES, TOPIC_KINDS } from "./frontmatter.js";
import type { MemoryStore } from "./memory-store.js";
import { MEMORY_TOOL_SPECS } from "./memory-tool-specs.js";
import {
  MEMORY_SEARCH_SCOPES,
  memoryBoundary,
  MemorySandboxError,
} from "./sandbox-fs.js";

const MEMORY_ACTIONS = ["index", "read", "search", "note"] as const;
const INDEXED_KINDS = ["index", "user", "topic", "rubric", "inbox"] as const;
const PosInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const LineMatchSchema = Schema.Struct({
  line: Schema.Int,
  excerpt: Schema.String,
});

const MemorySearchCardSchema = Schema.Struct({
  source: Schema.Literal("memory"),
  path: Schema.String,
  ref: Schema.String,
  kind: Schema.Literals(INDEXED_KINDS),
  summary: Schema.String,
  headings: Schema.Array(Schema.String),
  matchedQueries: Schema.Array(Schema.String),
  matchLines: Schema.Array(LineMatchSchema),
  lineCount: Schema.Int,
  updatedAt: Schema.String,
  relatedRefs: Schema.Array(Schema.String),
});

const TranscriptSearchCardSchema = Schema.Struct({
  source: Schema.Literal("transcript"),
  ref: Schema.String,
  sessionId: Schema.String,
  turnId: Schema.String,
  title: Schema.optionalKey(Schema.String),
  excerpt: Schema.String,
  matchedQueries: Schema.Array(Schema.String),
  updatedAt: Schema.String,
});

const CombinedHitSchema = Schema.Struct({
  source: Schema.Literals(["memory", "transcript"]),
  path: Schema.optionalKey(Schema.String),
  ref: Schema.String,
  kind: Schema.optionalKey(Schema.Literals(INDEXED_KINDS)),
  summary: Schema.optionalKey(Schema.String),
  headings: Schema.optionalKey(Schema.Array(Schema.String)),
  matchedQueries: Schema.Array(Schema.String),
  matchLines: Schema.optionalKey(Schema.Array(LineMatchSchema)),
  lineCount: Schema.optionalKey(Schema.Int),
  sessionId: Schema.optionalKey(Schema.String),
  turnId: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  excerpt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
  relatedRefs: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const memoryToolDefinition: LocalToolDefinition = defineTool({
  name: "memory",
  capability: "personal_memory",
  mutability: "append_only",
  description:
    "Inspect, search, or read personal 4-layer Markdown memory (`MEMORY.md`, `user.md`, `topics/*.md` including `rubric` pages), or append an atomic note into `memory/inbox/`. Live runs never overwrite `MEMORY.md`, `user.md`, or `topics/*.md` directly.",
  parameters: Schema.Struct({
    action: Schema.Literals(MEMORY_ACTIONS).annotate({
      description:
        "`index`: list directory/topics/inbox metadata; `read`: read numbered lines of a memory file; `search`: broad panorama search across memory and transcripts; `note`: append an atomic note to `inbox/`.",
    }),
    path: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Relative memory file path for `action=\"read\"`, e.g. `\"user.md\"` or `\"topics/reading-craft.md\"`.",
      }),
    ),
    start_line: Schema.optionalKey(
      PosInt.annotate({
        description: "Optional 1-based start line for `action=\"read\"`.",
      }),
    ),
    end_line: Schema.optionalKey(
      PosInt.annotate({
        description:
          "Optional 1-based inclusive end line for `action=\"read\"`.",
      }),
    ),
    queries: Schema.optionalKey(
      Schema.Array(Schema.NonEmptyString)
        .check(Schema.isMinLength(1), Schema.isMaxLength(8))
        .annotate({
          description: "1 to 8 search keywords/phrases for `action=\"search\"`.",
        }),
    ),
    scope: Schema.optionalKey(
      Schema.Literals(MEMORY_SEARCH_SCOPES).annotate({
        description:
          "Search scope for `action=\"search\"` (defaults to `\"all\"`).",
      }),
    ),
    category: Schema.optionalKey(
      Schema.Literals(INBOX_CATEGORIES).annotate({
        description:
          "Note category for `action=\"note\"` (`user | feedback | project | reference`).",
      }),
    ),
    slug: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Short ASCII kebab-case slug for `action=\"note\"` (stored as `inbox/YYYY-MM-DD-<slug>.md`).",
      }),
    ),
    content: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "Concise atomic note content (<= 2,000 chars) for `action=\"note\"`.",
      }),
    ),
  }),
  returns: Schema.Struct({ ok: Schema.Boolean }),
  strictReturns: false,
});

export const memoryToolOperations: readonly ToolOperationSpec[] = [
  defineToolOperation({
    id: "memory_index",
    toolName: "memory",
    action: "index",
    capability: "personal_memory",
    mutability: "read_only",
    summary:
      "List personal memory index, topic pages (including rubrics), and recent inbox metadata.",
    parameters: Schema.Struct({}),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      memoryIndex: Schema.Struct({
        path: Schema.Literal("MEMORY.md"),
        exists: Schema.Boolean,
        lineCount: Schema.Int,
        byteLength: Schema.Int,
      }),
      userProfile: Schema.Struct({
        path: Schema.Literal("user.md"),
        ref: Schema.Literal("mem:user.md"),
        exists: Schema.Boolean,
        lineCount: Schema.Int,
        headings: Schema.Array(Schema.String),
      }),
      topics: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          ref: Schema.String,
          kind: Schema.Literals(TOPIC_KINDS),
          frontmatterValid: Schema.Boolean,
          summary: Schema.String,
          headings: Schema.Array(Schema.String),
          lineCount: Schema.Int,
          updatedAt: Schema.String,
          relatedRefs: Schema.Array(Schema.String),
        }),
      ),
      inbox: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          ref: Schema.String,
          category: Schema.Literals(INBOX_CATEGORIES),
          createdAt: Schema.String,
          summary: Schema.String,
          lineCount: Schema.Int,
          sourceTurnRef: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  }),
  defineToolOperation({
    id: "memory_read",
    toolName: "memory",
    action: "read",
    capability: "personal_memory",
    mutability: "read_only",
    summary:
      "Read numbered lines from MEMORY.md, user.md, topics/*.md, or inbox/*.md.",
    parameters: Schema.Struct({
      path: Schema.NonEmptyString.annotate({
        description:
          "Relative memory file path, e.g. 'user.md' or 'topics/reading-craft.md'.",
      }),
      start_line: Schema.optionalKey(PosInt),
      end_line: Schema.optionalKey(PosInt),
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      path: Schema.String,
      ref: Schema.String,
      document: Schema.Struct({
        title: Schema.String,
        path: Schema.String,
        ref: Schema.String,
        kind: Schema.Literals(INDEXED_KINDS),
        summary: Schema.optionalKey(Schema.String),
        line_count: Schema.Int,
        related_refs: Schema.Array(Schema.String),
      }),
      start_line: Schema.Int,
      end_line: Schema.Int,
      line_count: Schema.Int,
      has_more: Schema.Boolean,
      next_line: Schema.optionalKey(Schema.Int),
      content: Schema.String,
    }),
  }),
  defineToolOperation({
    id: "memory_search",
    toolName: "memory",
    action: "search",
    capability: "personal_memory",
    mutability: "read_only",
    summary:
      "Search personal memory topics and committed conversation transcripts with 1-hop relatedRefs.",
    parameters: Schema.Struct({
      queries: Schema.Array(Schema.NonEmptyString)
        .check(Schema.isMinLength(1), Schema.isMaxLength(8))
        .annotate({ description: "1 to 8 search keywords or phrases." }),
      scope: Schema.optionalKey(Schema.Literals(MEMORY_SEARCH_SCOPES)),
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      scope: Schema.Literals(MEMORY_SEARCH_SCOPES),
      hits: Schema.Array(CombinedHitSchema),
      memory_hits: Schema.Array(MemorySearchCardSchema),
      transcript_hits: Schema.Array(TranscriptSearchCardSchema),
    }),
  }),
  defineToolOperation({
    id: "memory_note",
    toolName: "memory",
    action: "note",
    capability: "personal_memory",
    mutability: "append_only",
    exposure: "top_level",
    summary:
      "Append an atomic durable note into memory/inbox/ (top-level declarative only).",
    parameters: Schema.Struct({
      category: Schema.Literals(INBOX_CATEGORIES),
      slug: Schema.NonEmptyString,
      content: Schema.NonEmptyString,
    }),
    returns: Schema.Struct({
      ok: Schema.Boolean,
      path: Schema.String,
      ref: Schema.String,
      category: Schema.Literals(INBOX_CATEGORIES),
      createdAt: Schema.String,
    }),
  }),
];

export function createMemoryToolPack(store: MemoryStore): ToolPack {
  return {
    name: "memory",
    definitions: [memoryToolDefinition],
    operations: memoryToolOperations,
    specs: { memory: MEMORY_TOOL_SPECS.memory },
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
          return { ok: true, ...(overview as unknown as JsonObject) };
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
        return { ok: true, ...written };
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
