import { isValidEntityRef, type EntityRef } from "@mas-chat/protocol";
import { MemorySandboxError } from "./errors.js";
import { countLines, normalizeNewlines } from "./sandbox-fs.js";

export const MAX_MEMORY_INDEX_LINES = 200;
export const MAX_MEMORY_INDEX_BYTES = 16 * 1024;
export const MAX_MEMORY_INDEX_LINE_CHARS = 200;
export const MAX_TOPIC_SUMMARY_CHARS = 120;
export const MAX_INBOX_NOTE_CHARS = 2_000;

export const TOPIC_KINDS = ["topic", "rubric"] as const;
export type TopicKind = (typeof TOPIC_KINDS)[number];

export const INBOX_CATEGORIES = [
  "user",
  "feedback",
  "project",
  "reference",
] as const;
export type InboxCategory = (typeof INBOX_CATEGORIES)[number];

export interface ParsedTopicMetadata {
  readonly body: string;
  readonly headings: readonly string[];
  readonly kind: TopicKind;
  readonly lineCount: number;
  readonly relatedRefs: readonly string[];
  readonly summary: string;
  readonly updatedAt: string;
}

export interface ParsedInboxNoteMetadata {
  readonly body: string;
  readonly category: InboxCategory;
  readonly createdAt: string;
  readonly lineCount: number;
  readonly relatedRefs: readonly string[];
  readonly sourceTurnRef?: EntityRef;
  readonly summary: string;
}

function parseSimpleYamlFrontmatter(
  raw: string,
): { body: string; fields: Record<string, string> } | undefined {
  const normalized = normalizeNewlines(raw);
  if (!normalized.startsWith("---\n")) return undefined;
  const endIdx = normalized.indexOf("\n---\n", 4);
  const altEnd =
    endIdx < 0 && normalized.endsWith("\n---")
      ? normalized.length - 4
      : endIdx;
  if (altEnd < 0) return undefined;

  const header = normalized.slice(4, altEnd);
  const body =
    endIdx >= 0 ? normalized.slice(endIdx + 5) : "";
  const fields: Record<string, string> = {};

  for (const rawLine of header.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) {
      throw new MemorySandboxError(
        "invalid_frontmatter",
        `Invalid frontmatter line '${trimmed}' (expected single-line key: value)`,
      );
    }
    const key = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    // Strip trailing inline YAML comment if outside quotes
    if (!value.startsWith('"') && !value.startsWith("'")) {
      const hashIdx = value.indexOf(" #");
      if (hashIdx >= 0) {
        value = value.slice(0, hashIdx).trim();
      }
    }
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).replace(/\\"/g, '"');
    }
    fields[key] = value.trim();
  }

  return { fields, body };
}

export function extractMarkdownHeadings(markdownBody: string): string[] {
  const headings: string[] = [];
  let inCodeFence = false;
  for (const line of normalizeNewlines(markdownBody).split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    const match = /^(#{1,3})\s+(.+?)\s*$/.exec(trimmed);
    if (match?.[2]) {
      headings.push(match[2]);
    }
  }
  return headings;
}

const WIKI_TOPIC_LINK_RE = /\[\[topics\/([A-Za-z0-9._-]+?)(?:\.md)?(?:[#|][^\]]*)?\]\]/g;
const INLINE_ENTITY_REF_RE =
  /(?:^|[^\p{L}\p{N}_])((?:mem|doc|turn|epoch|job|group|board|archive|snap|vault|artifact|ext|kg|skill)(?::[\p{L}\p{N}._:/#-]+|#[\p{L}\p{N}._-]+))/gu;
const TRAILING_PUNCTUATION_RE = /[.,;:!?)，。；：！？、）》」』】]+$/u;

/**
 * Extracts deduplicated 1-hop `EntityRef` cross-references (`[[topics/...]]` and inline `EntityRef`s,
 * including Unicode/CJK `board#<slug>` and `archive:YYYY-MM#<slug>` anchors), excluding self-references.
 */
export function extractRelatedEntityRefs(
  markdown: string,
  selfEntityRef?: string,
): string[] {
  const seen = new Set<string>();

  for (const match of markdown.matchAll(WIKI_TOPIC_LINK_RE)) {
    const slug = match[1];
    if (!slug) continue;
    const candidate = `mem:topics/${slug}.md`;
    if (candidate !== selfEntityRef && isValidEntityRef(candidate)) {
      seen.add(candidate);
    }
  }

  for (const match of markdown.matchAll(INLINE_ENTITY_REF_RE)) {
    const raw = match[1]?.replace(TRAILING_PUNCTUATION_RE, "");
    if (!raw) continue;
    if (raw !== selfEntityRef && isValidEntityRef(raw)) {
      seen.add(raw);
    }
  }

  return [...seen];
}

/**
 * Validates and parses a `topics/*.md` file:
 * - Enforces thin YAML frontmatter (`kind: "topic" | "rubric"`, single-line `summary <= 120` chars, `updatedAt`);
 * - Keeps body free-form epistemological Markdown (no rigid 4-slot templates).
 */
export function parseTopicDocument(
  raw: string,
  relPath: string,
): ParsedTopicMetadata {
  const parsed = parseSimpleYamlFrontmatter(raw);
  if (!parsed) {
    throw new MemorySandboxError(
      "invalid_frontmatter",
      `Topic file '${relPath}' must start with YAML frontmatter declaring kind, summary, and updatedAt`,
    );
  }
  const { fields, body } = parsed;
  const kind = fields.kind;
  if (kind !== "topic" && kind !== "rubric") {
    throw new MemorySandboxError(
      "invalid_frontmatter",
      `Topic '${relPath}' frontmatter 'kind' must be "topic" or "rubric" (got ${JSON.stringify(kind)})`,
    );
  }

  const summary = fields.summary ?? "";
  if (!summary || summary.includes("\n")) {
    throw new MemorySandboxError(
      "invalid_frontmatter",
      `Topic '${relPath}' frontmatter must include a non-empty single-line 'summary'`,
    );
  }
  const summaryChars = [...summary].length;
  if (summaryChars > MAX_TOPIC_SUMMARY_CHARS) {
    throw new MemorySandboxError(
      "invalid_frontmatter",
      `Topic '${relPath}' summary exceeds ${MAX_TOPIC_SUMMARY_CHARS} characters (${summaryChars})`,
    );
  }

  const updatedAt = fields.updatedAt ?? "";
  if (!/^\d{4}-\d{2}-\d{2}/.test(updatedAt)) {
    throw new MemorySandboxError(
      "invalid_frontmatter",
      `Topic '${relPath}' frontmatter 'updatedAt' must start with YYYY-MM-DD (got ${JSON.stringify(updatedAt)})`,
    );
  }

  return {
    kind,
    summary,
    updatedAt,
    body,
    headings: extractMarkdownHeadings(body),
    lineCount: countLines(raw),
    relatedRefs: extractRelatedEntityRefs(body, `mem:${relPath}`),
  };
}

/**
 * Resilient read-path parser for `topics/*.md` (`Postel's Law` for human-editable files):
 * - Uses strict `parseTopicDocument` when valid;
 * - If a user hand-saved a draft Markdown file in `topics/` without valid frontmatter,
 *   indexes it safely as `kind: "topic"` (`frontmatterValid: false`) without crashing `memory.index`
 *   or `memory.search`, and NEVER promotes an unvalidated file to `kind: "rubric"`.
 */
export function parseTopicDocumentLenient(
  raw: string,
  relPath: string,
  fallbackDateIso: string,
): ParsedTopicMetadata & { readonly frontmatterValid: boolean } {
  try {
    return {
      ...parseTopicDocument(raw, relPath),
      frontmatterValid: true,
    };
  } catch {
    const normalized = normalizeNewlines(raw);
    const headings = extractMarkdownHeadings(normalized);
    const firstNonEmpty =
      headings[0] ??
      normalized
        .split("\n")
        .map((l) => l.replace(/^[-*#>\s]+/, "").trim())
        .find((l) => l.length > 0) ??
      relPath;
    const summary =
      [...firstNonEmpty].length <= MAX_TOPIC_SUMMARY_CHARS
        ? firstNonEmpty
        : `${[...firstNonEmpty].slice(0, MAX_TOPIC_SUMMARY_CHARS - 1).join("")}…`;

    return {
      frontmatterValid: false,
      kind: "topic",
      summary,
      updatedAt: fallbackDateIso,
      body: normalized,
      headings,
      lineCount: countLines(normalized),
      relatedRefs: extractRelatedEntityRefs(normalized, `mem:${relPath}`),
    };
  }
}

const DIRECT_PERSONA_SPOILER_PATTERNS: readonly RegExp[] = [
  /^(?:[-*]\s*)?(?:用户(?:喜欢|讨厌|偏好|习惯|性格|总是|从不|禁止|要求)|我(?:喜欢|讨厌|习惯|偏好))/u,
  /^(?:[-*]\s*)?(?:你必须|严禁使用|禁止使用|切勿使用|回答时(?:必须|不要|禁止))/u,
  /^(?:[-*]\s*)?(?:(?:the\s+)?user\s+(?:prefers|likes|dislikes|hates|is\s+a|always|never)|always\s+(?:respond|use|write|avoid)|never\s+(?:use|mention|write))\b/iu,
];

/**
 * Gatekeeper for `memory/MEMORY.md` (`agent-memory-design.md` §2.1 & §2.2 Layer 4):
 * 1. Capacity ceiling: `<= 200` lines AND `<= 16 KB`;
 * 2. Neutral 1-hop router enforcement: rejects code fences, long narrative paragraphs (`> 200` chars/line),
 *    and direct persona/preference/behavioral injunctions written into `MEMORY.md` instead of `user.md` / `topics/*.md`.
 */
export function validateNeutralMemoryIndex(raw: string): {
  byteLength: number;
  lineCount: number;
} {
  const normalized = normalizeNewlines(raw);
  const lineCount = countLines(normalized);
  const byteLength = Buffer.byteLength(normalized, "utf8");

  if (lineCount > MAX_MEMORY_INDEX_LINES) {
    throw new MemorySandboxError(
      "capacity_exceeded",
      `MEMORY.md exceeds ${MAX_MEMORY_INDEX_LINES} lines (${lineCount} lines)`,
      { lineCount, maxLines: MAX_MEMORY_INDEX_LINES },
    );
  }
  if (byteLength > MAX_MEMORY_INDEX_BYTES) {
    throw new MemorySandboxError(
      "capacity_exceeded",
      `MEMORY.md exceeds ${MAX_MEMORY_INDEX_BYTES} bytes (${byteLength} bytes)`,
      { byteLength, maxBytes: MAX_MEMORY_INDEX_BYTES },
    );
  }

  const lines = normalized.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!.trim();
    if (!line) continue;
    if (line.startsWith("```")) {
      throw new MemorySandboxError(
        "neutral_index_violation",
        `MEMORY.md line ${idx + 1} contains a code fence; keep MEMORY.md strictly as a neutral routing directory`,
      );
    }
    const charLen = [...line].length;
    if (charLen > MAX_MEMORY_INDEX_LINE_CHARS) {
      throw new MemorySandboxError(
        "neutral_index_violation",
        `MEMORY.md line ${idx + 1} exceeds ${MAX_MEMORY_INDEX_LINE_CHARS} chars (${charLen}); move detailed prose into topics/*.md or user.md`,
      );
    }
    if (!line.startsWith("#")) {
      for (const pattern of DIRECT_PERSONA_SPOILER_PATTERNS) {
        if (pattern.test(line)) {
          throw new MemorySandboxError(
            "neutral_index_violation",
            `MEMORY.md line ${idx + 1} contains direct preference/persona assertions instead of a neutral routing pointer; move concrete preferences into user.md or topics/*.md`,
          );
        }
      }
    }
  }

  return { lineCount, byteLength };
}

export function sanitizeNoteSlug(rawSlug: string): string {
  const cleaned = rawSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 56);
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
    throw new MemorySandboxError(
      "invalid_arguments",
      `Note slug must contain ASCII letters or digits (got ${JSON.stringify(rawSlug)})`,
    );
  }
  return cleaned;
}

export function formatInboxNoteMarkdown(options: {
  category: InboxCategory;
  content: string;
  createdAt: string;
  sourceSessionId?: string;
  sourceTurnId?: string;
}): string {
  if (!INBOX_CATEGORIES.includes(options.category)) {
    throw new MemorySandboxError(
      "invalid_arguments",
      `Invalid inbox category ${JSON.stringify(options.category)} (expected user | feedback | project | reference)`,
    );
  }
  const cleanBody = normalizeNewlines(options.content).trim();
  if (!cleanBody) {
    throw new MemorySandboxError(
      "invalid_arguments",
      "Inbox note content must not be empty",
    );
  }
  const chars = [...cleanBody].length;
  if (chars > MAX_INBOX_NOTE_CHARS) {
    throw new MemorySandboxError(
      "capacity_exceeded",
      `Inbox note exceeds ${MAX_INBOX_NOTE_CHARS} characters (${chars})`,
    );
  }

  const headerLines = [
    "---",
    `createdAt: ${JSON.stringify(options.createdAt)}`,
    `category: ${JSON.stringify(options.category)}`,
    ...(options.sourceSessionId
      ? [`sourceSessionId: ${JSON.stringify(options.sourceSessionId)}`]
      : []),
    ...(options.sourceTurnId
      ? [`sourceTurnId: ${JSON.stringify(options.sourceTurnId)}`]
      : []),
    "---",
    "",
    cleanBody,
    "",
  ];
  return headerLines.join("\n");
}

export function parseInboxNoteDocument(
  raw: string,
  relPath: string,
): ParsedInboxNoteMetadata {
  const parsed = parseSimpleYamlFrontmatter(raw);
  const body = (parsed ? parsed.body : normalizeNewlines(raw)).trim();
  const rawCategory = parsed?.fields.category ?? "reference";
  const category: InboxCategory = INBOX_CATEGORIES.includes(
    rawCategory as InboxCategory,
  )
    ? (rawCategory as InboxCategory)
    : "reference";
  const createdAt = parsed?.fields.createdAt ?? "";
  const firstLine =
    body
      .split("\n")
      .map((l) => l.replace(/^[-*#>\s]+/, "").trim())
      .find((l) => l.length > 0) ?? relPath;
  const summary =
    [...firstLine].length <= MAX_TOPIC_SUMMARY_CHARS
      ? firstLine
      : `${[...firstLine].slice(0, MAX_TOPIC_SUMMARY_CHARS - 1).join("")}…`;

  const candidateTurnRef =
    parsed?.fields.sourceSessionId && parsed?.fields.sourceTurnId
      ? `turn:${parsed.fields.sourceSessionId}/${parsed.fields.sourceTurnId}`
      : undefined;
  const sourceTurnRef =
    candidateTurnRef && isValidEntityRef(candidateTurnRef)
      ? candidateTurnRef
      : undefined;
  const bodyRefs = extractRelatedEntityRefs(body, `mem:${relPath}`);
  const relatedRefs =
    sourceTurnRef && !bodyRefs.includes(sourceTurnRef)
      ? [sourceTurnRef, ...bodyRefs]
      : bodyRefs;

  return {
    category,
    createdAt,
    body,
    summary,
    lineCount: countLines(raw),
    relatedRefs,
    ...(sourceTurnRef ? { sourceTurnRef } : {}),
  };
}
