import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import type { CodedDomainError, DomainErrorCategory } from "./domain-errors.js";

export const DEFAULT_INLINE_CHAR_BUDGET = 2_400;

export type EntityNamespace =
  | "turn"
  | "thread"
  | "board"
  | "archive"
  | "mem"
  | "doc"
  | "vault"
  | "artifact"
  | "ext"
  | "kg"
  | "skill";

export type EntityRef =
  | `turn:${string}`
  | `thread:${string}`
  | `board#${string}`
  | `archive:${string}`
  | `mem:${string}`
  | `doc:${string}`
  | `vault:${string}`
  | `artifact:${string}`
  | `ext:${string}`
  | `kg:${string}`
  | `skill:${string}`;

export interface ParsedEntityRef {
  readonly anchor?: string;
  readonly namespace: EntityNamespace;
  readonly raw: EntityRef;
  readonly target: string;
}

export class EntityRefError
  extends Data.TaggedError("EntityRefError")<{
    readonly code: "invalid_entity_ref";
    readonly domainCategory: DomainErrorCategory;
    readonly message: string;
  }>
  implements CodedDomainError
{
  constructor(message: string) {
    super({
      code: "invalid_entity_ref",
      domainCategory: "bad_request",
      message,
    });
  }
}

const VALID_NAMESPACES = new Set<EntityNamespace>([
  "turn",
  "thread",
  "board",
  "archive",
  "mem",
  "doc",
  "vault",
  "artifact",
  "ext",
  "kg",
  "skill",
]);

const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:$|^[a-zA-Z]:[\\/]|[\\/][a-zA-Z]:/;
const HOST_HOME_PREFIX_RE = /^(?:users|home)(?:\/|$)|\/(?:users|home)(?:\/|$)/i;

function assertNoHostPathLeak(segment: string, raw: string): void {
  if (!segment || segment.includes("\0")) {
    throw new EntityRefError(`EntityRef segment must not be empty: ${raw}`);
  }
  if (
    segment.startsWith("/") ||
    segment.startsWith("\\") ||
    segment.includes("\\") ||
    WINDOWS_DRIVE_RE.test(segment) ||
    /^file:/i.test(segment) ||
    segment.toLowerCase().includes("file://") ||
    HOST_HOME_PREFIX_RE.test(segment)
  ) {
    throw new EntityRefError(
      `EntityRef must be portable and never persist absolute host paths: ${raw}`,
    );
  }
  if (segment.includes("..")) {
    throw new EntityRefError(
      `EntityRef must not contain traversal sequences: ${raw}`,
    );
  }
  const parts = segment.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new EntityRefError(
      `EntityRef must not contain empty or traversal path segments: ${raw}`,
    );
  }
}

/**
 * Validates and parses a portable Schema v5 `EntityRef` (`turn:`, `thread:`, `board#`,
 * `archive:`, `mem:`, `doc:`, `vault:`, `artifact:`, `ext:`, `kg:`, `skill:`),
 * rejecting machine-specific host paths across both `target` and `#anchor`.
 */
export function parseEntityRef(raw: string): ParsedEntityRef {
  if (typeof raw !== "string") {
    throw new EntityRefError(`Invalid EntityRef format: ${JSON.stringify(raw)}`);
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    raw.includes("\0") ||
    CONTROL_OR_WHITESPACE_RE.test(trimmed)
  ) {
    throw new EntityRefError(`Invalid EntityRef format: ${JSON.stringify(raw)}`);
  }

  if (trimmed.startsWith("board#")) {
    const slug = trimmed.slice("board#".length);
    if (!slug || slug.includes("#")) {
      throw new EntityRefError(
        `board# EntityRef requires a non-empty section slug: ${raw}`,
      );
    }
    assertNoHostPathLeak(slug, raw);
    return {
      raw: trimmed as EntityRef,
      namespace: "board",
      target: "BOARD.md",
      anchor: slug,
    };
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0) {
    throw new EntityRefError(
      `EntityRef must start with a recognized namespace: ${raw}`,
    );
  }
  const nsCandidate = trimmed.slice(0, colonIdx) as EntityNamespace;
  if (!VALID_NAMESPACES.has(nsCandidate) || nsCandidate === "board") {
    throw new EntityRefError(
      `Unsupported EntityRef namespace '${nsCandidate}': ${raw}`,
    );
  }

  const rest = trimmed.slice(colonIdx + 1);
  const hashIdx = rest.indexOf("#");
  const target = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const anchor = hashIdx >= 0 ? rest.slice(hashIdx + 1) : undefined;

  assertNoHostPathLeak(target, raw);

  if (anchor !== undefined) {
    if (!anchor || anchor.includes("#")) {
      throw new EntityRefError(`Invalid EntityRef anchor in: ${raw}`);
    }
    assertNoHostPathLeak(anchor, raw);
  }

  if (
    (nsCandidate === "turn" ||
      nsCandidate === "vault" ||
      nsCandidate === "artifact") &&
    !target.includes("/")
  ) {
    throw new EntityRefError(
      `${nsCandidate}: EntityRef requires '<scope>/<id>' relative addressing: ${raw}`,
    );
  }
  if (nsCandidate === "thread" && target.includes("/")) {
    throw new EntityRefError(
      `thread: EntityRef requires a flat '<threadId>' target without '/': ${raw}`,
    );
  }
  if (nsCandidate === "ext" && !target.includes(":")) {
    throw new EntityRefError(
      `ext: EntityRef requires 'ext:<provider>:<id>' addressing: ${raw}`,
    );
  }

  return {
    raw: trimmed as EntityRef,
    namespace: nsCandidate,
    target,
    ...(anchor === undefined ? {} : { anchor }),
  };
}

export function assertEntityRef(raw: string): EntityRef {
  return parseEntityRef(raw).raw;
}

export function isValidEntityRef(raw: unknown): raw is EntityRef {
  if (typeof raw !== "string") return false;
  try {
    parseEntityRef(raw);
    return true;
  } catch {
    return false;
  }
}

export const EntityRefSchema: Schema.Codec<EntityRef> = Schema.String.check(
  Schema.makeFilter((value) => isValidEntityRef(value), {
    message: "Expected valid portable Schema v5 EntityRef",
  }),
) as unknown as Schema.Codec<EntityRef>;

const TRAILING_INLINE_REF_PUNCTUATION_RE =
  /[.,;:!?)'"\]，。；：！？、）》」』】]+$/u;

/**
 * Extracts deduplicated valid `EntityRef` tokens appearing in prose, markdown, or
 * deliverable blocks (including Unicode/CJK `board#<slug>`, `archive:YYYY-MM#<slug>`,
 * and `#L<start>-L<end>` spans) using a per-call regex cursor (zero shared `/g` state).
 */
export function extractInlineEntityRefs(text: string): EntityRef[] {
  if (!text) return [];
  const candidateRe =
    /(?:^|[^\p{L}\p{N}_/\\])((?:mem|doc|turn|thread|board|archive|vault|artifact|ext|kg|skill)(?::[\p{L}\p{N}._:/#-]+|#[\p{L}\p{N}._-]+))/gu;
  const seen = new Set<EntityRef>();
  for (const match of text.matchAll(candidateRe)) {
    const cleaned = match[1]?.replace(TRAILING_INLINE_REF_PUNCTUATION_RE, "");
    if (cleaned && isValidEntityRef(cleaned)) {
      seen.add(cleaned);
    }
  }
  return [...seen];
}

export interface InlineAndSpillInput {
  readonly content: string;
  readonly inlineBudgetChars?: number;
  readonly offset?: number;
  readonly ref: EntityRef;
  readonly relatedRefs?: readonly EntityRef[];
  readonly summary?: string;
}

export interface InlineAndSpillEnvelope {
  readonly formattedBlock: string;
  readonly hasMore: boolean;
  readonly inlineText: string;
  readonly nextOffset?: number;
  readonly offset: number;
  readonly ref: EntityRef;
  readonly relatedRefs: readonly EntityRef[];
  readonly spilledChars: number;
  readonly summary?: string;
  readonly totalChars: number;
}

function cleanSliceBoundary(text: string, start: number, maxEnd: number): number {
  if (maxEnd >= text.length) return text.length;
  let end = maxEnd;
  const lead = text.charCodeAt(end - 1);
  if (lead >= 0xd800 && lead <= 0xdbff) {
    end -= 1;
  }
  const minLineBreak = start + Math.floor((end - start) * 0.65);
  const newlineIdx = text.lastIndexOf("\n", end);
  if (newlineIdx >= minLineBreak) {
    return newlineIdx + 1;
  }
  return Math.max(start + 1, end);
}

/**
 * Formats any cross-object deliverable, recall node, or event payload following
 * the `Inline & Spill` locality law: inline summary + bounded slice + 1-hop
 * `relatedRefs`, spilling excess content behind a deterministic `recall` cursor.
 */
export function formatInlineAndSpill(
  input: InlineAndSpillInput,
): InlineAndSpillEnvelope {
  const ref = input.ref;
  const relatedRefs = [...new Set(input.relatedRefs ?? [])];
  const budget = Math.max(
    64,
    Math.trunc(input.inlineBudgetChars ?? DEFAULT_INLINE_CHAR_BUDGET),
  );
  const totalChars = input.content.length;
  const offset = Math.min(totalChars, Math.max(0, Math.trunc(input.offset ?? 0)));

  const end =
    offset + budget >= totalChars
      ? totalChars
      : cleanSliceBoundary(input.content, offset, offset + budget);
  const inlineText = input.content.slice(offset, end);
  const spilledChars = Math.max(0, totalChars - end);
  const hasMore = spilledChars > 0;
  const summary = input.summary?.trim() || undefined;

  const lines: string[] = [`[ref: ${ref}]`];
  if (summary && offset === 0) {
    lines.push(`Summary: ${summary}`);
  }
  if (relatedRefs.length > 0) {
    lines.push(`Related: ${relatedRefs.join(", ")}`);
  }
  if (inlineText) {
    lines.push(inlineText.trimEnd());
  }
  if (hasMore) {
    lines.push(
      `[... +${spilledChars} chars spilled -> recall(${JSON.stringify(ref)}, offset=${end})]`,
    );
  }

  return {
    ref,
    relatedRefs,
    ...(summary === undefined ? {} : { summary }),
    offset,
    totalChars,
    inlineText,
    spilledChars,
    hasMore,
    ...(hasMore ? { nextOffset: end } : {}),
    formattedBlock: lines.join("\n"),
  };
}
