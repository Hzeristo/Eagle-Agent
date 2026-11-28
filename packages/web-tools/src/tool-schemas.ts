import type {
  JsonObject,
  LocalToolDefinition,
  ToolOperationSpec,
} from "@mas-chat/protocol";

export const MAX_WEB_URLS = 16;
export const MAX_BAKA_TSUKI_PAGES = 24;
export const MAX_SEARCH_QUERIES = 10;
export const MAX_CONTEXT_LINES = 20;
export const DEFAULT_CONTEXT_LINES = 2;
export const WEB_TOOL_TIMEOUT_MS = 30_000;

export interface WebToolDefinition extends LocalToolDefinition {
  readonly capability: "public_web";
  readonly mutability: "read_only";
}

export interface WebToolSelection {
  readonly bakaTsuki?: boolean;
  readonly generalWeb?: boolean;
}

const schema = (properties: JsonObject, required: string[]): JsonObject => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const sharedReadProperties: JsonObject = {
  view: {
    type: "string",
    enum: ["content", "links", "headings"],
    description:
      "What to inspect: 'content' (default body/script lines), 'links' (single page, or filtered across pages with queries), or 'headings' (single page without queries).",
  },
  queries: {
    type: "array",
    items: { type: "string" },
    description:
      "1 to 10 case-insensitive literal strings to search across targets and locate matching line numbers. Omit to read 1 target sequentially in full context.",
  },
  start_line: {
    type: "integer",
    description:
      "1-based start line (or link/heading index) for a single target (default 1; starting at 1 also returns any heading outline or translation notes). Omit when searching multiple targets.",
  },
  end_line: {
    type: "integer",
    description:
      "1-based inclusive end line (or link/heading index) for a single target. Omit to read up to the single-call readout limit, or when searching multiple targets.",
  },
  context_lines: {
    type: "integer",
    description:
      "Surrounding lines before and after each content match (0-20, default 2; only used with queries on view='content').",
  },
  refresh: {
    type: "boolean",
    description:
      "Re-download from the origin server instead of reusing the local cache (default false).",
  },
};

const linkEntrySchema: JsonObject = schema(
  {
    index: { type: "integer" },
    text: { type: "string" },
    url: { type: "string" },
    page: { type: "string" },
    line: { type: "integer" },
  },
  ["index", "text", "url"],
);

const outlineHeadingSchema: JsonObject = schema(
  {
    level: { type: "integer" },
    line: { type: "integer" },
    text: { type: "string" },
  },
  ["level", "line", "text"],
);

const indexedHeadingSchema: JsonObject = schema(
  {
    index: { type: "integer" },
    level: { type: "integer" },
    line: { type: "integer" },
    text: { type: "string" },
  },
  ["index", "level", "line", "text"],
);

export const webReadResultSchema: JsonObject = schema(
  {
    ok: { type: "boolean" },
    document: schema(
      {
        ref: { type: "string" },
        url: { type: "string" },
        title: { type: "string" },
        page: { type: "string" },
        line_count: { type: "integer" },
        link_count: { type: "integer" },
        heading_count: { type: "integer" },
        notes: { type: "array", items: { type: "string" } },
        headings: { type: "array", items: outlineHeadingSchema },
        headings_truncated: { type: "boolean" },
      },
      ["ref", "url", "line_count"],
    ),
    start_line: { type: "integer" },
    end_line: { type: "integer" },
    has_more: { type: "boolean" },
    next_line: { type: "integer" },
    next_target: { type: "string" },
    continuation: { type: "string" },
    content: { type: "string" },
    links: { type: "array", items: linkEntrySchema },
    headings: { type: "array", items: indexedHeadingSchema },
    scanned_count: { type: "integer" },
    results: {
      type: "array",
      items: schema(
        {
          target: { type: "string" },
          ref: { type: "string" },
          line_count: { type: "integer" },
          matches: {
            type: "array",
            items: schema(
              {
                match_lines: { type: "array", items: { type: "integer" } },
                content: { type: "string" },
              },
              ["match_lines", "content"],
            ),
          },
          links: { type: "array", items: linkEntrySchema },
          more_in_document: { type: "boolean" },
          next_line_in_document: { type: "integer" },
        },
        ["target", "ref"],
      ),
    },
    errors: {
      type: "array",
      items: schema(
        {
          target: { type: "string" },
          error: schema(
            {
              code: { type: "string" },
              message: { type: "string" },
            },
            ["code", "message"],
          ),
        },
        ["target", "error"],
      ),
    },
  },
  ["ok", "has_more"],
);

export const bakaTsukiSearchResultSchema: JsonObject = schema(
  {
    ok: { type: "boolean" },
    results: {
      type: "array",
      items: schema(
        {
          page: { type: "string" },
          url: { type: "string" },
          snippet: { type: "string" },
        },
        ["page", "url"],
      ),
    },
  },
  ["ok", "results"],
);

export const bakaTsukiIndexResultSchema: JsonObject = schema(
  {
    ok: { type: "boolean" },
    page: { type: "string" },
    url: { type: "string" },
    sections: {
      type: "array",
      items: schema(
        {
          level: { type: "integer" },
          number: { type: "string" },
          title: { type: "string" },
          anchor: { type: "string" },
        },
        ["level", "number", "title"],
      ),
    },
    linked_pages: { type: "array", items: { type: "string" } },
    subpages: { type: "array", items: { type: "string" } },
    has_more: { type: "boolean" },
    continuation: { type: "string" },
  },
  ["ok", "page", "url", "sections", "linked_pages", "subpages", "has_more"],
);

export const readWebToolDefinition: WebToolDefinition = {
  name: "read_web",
  capability: "public_web",
  mutability: "read_only",
  description:
    "Read or search public static HTML and plain-text webpages (for www.baka-tsuki.org pages, use baka_tsuki instead). Pass 1 URL in 'urls' without 'queries' to read continuous numbered lines ('1: ...\\n2: ...' in content; starting at line 1 includes the page's heading outline and portable document.ref 'doc:<id>'), or set view='links'/'headings' to inspect page structure. Pass 1 to 16 URLs with 'queries' to search literal phrases across pages and locate line numbers before reading a section sequentially. Pages are cached locally; when has_more is true, follow 'continuation'.",
  parameters: schema(
    {
      urls: {
        type: "array",
        items: { type: "string" },
        description:
          "1 public HTTP(S) URL for sequential reading, or 1 to 16 URLs when searching with queries.",
      },
      ...sharedReadProperties,
    },
    ["urls"],
  ),
  returns: webReadResultSchema,
};

export const bakaTsukiToolDefinition: WebToolDefinition = {
  name: "baka_tsuki",
  capability: "public_web",
  mutability: "read_only",
  description:
    "Read and search light novels and visual-novel scripts on Baka-Tsuki (www.baka-tsuki.org), such as Hyouka or White Album 2 (where route scripts live at subpages like 'White Album 2/Script/3907', full scene charts at 'White Album 2/ScriptChart', and side novels like 'White Album 2:雪が解け、そして雪が降るまで'). How to use: (1) Call action='index' on a work's main page or chart page to list its sections, linked pages, and subpage titles instead of guessing page names; use action='search' only to find work or page TITLES (it never searches dialogue or body text). (2) Call action='read' with 1 to 24 pages in 'pages' plus 'queries' to scan chapters/scripts and locate line numbers (note: bilingual JP/EN script tables keep only the original Japanese columns, so query scripts in Japanese). (3) For close reading, call action='read' on 1 page WITHOUT 'queries' (with optional start_line/end_line) to read continuous numbered lines ('1: ...\\n2: ...' in content; document.ref provides the portable 'doc:<id>' EntityRef)—on script pages, line numbers (1..line_count) match the script's own line numbers directly, and any pre-script translation notes appear in document.notes on line 1. Pages are cached locally; when has_more is true, follow 'continuation'.",
  parameters: schema(
    {
      action: {
        type: "string",
        enum: ["search", "index", "read"],
        description:
          "'search' (title lookup only) requires query; 'index' (TOC & subpage list) requires page; 'read' (sequential reading or text search) requires pages.",
      },
      query: {
        type: "string",
        description:
          "Work or page title to look up for action='search' (e.g. 'White Album 2' or 'Hyouka'). Never pass dialogue lines here.",
      },
      page: {
        type: "string",
        description:
          "Baka-Tsuki page title or URL for action='index' (e.g. 'White Album 2' or 'White Album 2/ScriptChart').",
      },
      pages: {
        type: "array",
        items: { type: "string" },
        description:
          "1 Baka-Tsuki page title/URL for sequential reading (e.g. ['White Album 2/Script/3907']), or 1 to 24 pages when searching with queries.",
      },
      ...sharedReadProperties,
    },
    ["action"],
  ),
  returns: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
  },
};

export function resolveWebToolDefinitions(
  selection: WebToolSelection = {},
): readonly WebToolDefinition[] {
  const general = selection.generalWeb ?? true;
  const bakaTsuki = selection.bakaTsuki ?? true;
  return [
    ...(general ? [readWebToolDefinition] : []),
    ...(bakaTsuki ? [bakaTsukiToolDefinition] : []),
  ];
}

export function resolveWebToolOperations(
  selection: WebToolSelection = {},
): readonly ToolOperationSpec[] {
  const general = selection.generalWeb ?? true;
  const bakaTsuki = selection.bakaTsuki ?? true;
  const ops: ToolOperationSpec[] = [];

  if (general) {
    ops.push({
      id: "read_web",
      toolName: "read_web",
      capability: "public_web",
      mutability: "read_only",
      summary:
        "Read or search 1-16 public HTTP(S) webpages as numbered lines and return portable doc:<id> refs.",
      parameters: readWebToolDefinition.parameters,
      returns: webReadResultSchema,
    });
  }

  if (bakaTsuki) {
    ops.push(
      {
        id: "baka_tsuki_search",
        toolName: "baka_tsuki",
        action: "search",
        capability: "public_web",
        mutability: "read_only",
        summary:
          "Search Baka-Tsuki work or page titles (title lookup only, never dialogue text).",
        parameters: schema(
          {
            query: {
              type: "string",
              description: "Work or page title to look up.",
            },
          },
          ["query"],
        ),
        returns: bakaTsukiSearchResultSchema,
      },
      {
        id: "baka_tsuki_index",
        toolName: "baka_tsuki",
        action: "index",
        capability: "public_web",
        mutability: "read_only",
        summary:
          "List sections, linked pages, and subpages of a Baka-Tsuki work or chart page.",
        parameters: schema(
          {
            page: {
              type: "string",
              description: "Baka-Tsuki page title or URL.",
            },
          },
          ["page"],
        ),
        returns: bakaTsukiIndexResultSchema,
      },
      {
        id: "baka_tsuki_read",
        toolName: "baka_tsuki",
        action: "read",
        capability: "public_web",
        mutability: "read_only",
        summary:
          "Read or search 1-24 Baka-Tsuki novel/script pages as numbered lines and return portable doc:<id> refs.",
        parameters: schema(
          {
            pages: {
              type: "array",
              items: { type: "string" },
              description:
                "1 Baka-Tsuki page title/URL for sequential reading, or 1-24 pages with queries.",
            },
            ...sharedReadProperties,
          },
          ["pages"],
        ),
        returns: webReadResultSchema,
      },
    );
  }

  return ops;
}
