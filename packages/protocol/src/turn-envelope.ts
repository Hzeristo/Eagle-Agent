import { isValidEntityRef, type EntityRef } from "./entities.js";

export interface CarryoverEnvelopeTurn {
  readonly assistantText: string;
  readonly turnId: string;
  readonly userText: string;
}

export interface TriggerEnvelopeItemInput {
  readonly body: string;
  readonly id: number | string;
  readonly kind: string;
  readonly ref?: EntityRef;
  readonly source: string;
}

export interface ParsedTriggerItem {
  readonly body: string;
  readonly id: string;
  readonly jobId?: string;
  readonly kind: string;
  readonly ref?: EntityRef;
  readonly source: string;
}

export interface ParsedNeutralReview {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly EntityRef[];
}

export interface ParsedUserEnvelope {
  readonly boardDeltaXml?: string;
  readonly cleanUserText: string;
  readonly hasLiveState: boolean;
  readonly neutralReview?: ParsedNeutralReview;
  readonly priorEpochRef?: EntityRef;
  readonly triggers: readonly ParsedTriggerItem[];
}

const PRIOR_CUSHION_HEAD_RE =
  /^<prior_epoch_cushion(?:\s+ref="([^"]*)")?\s*>([\s\S]*?)<\/prior_epoch_cushion>\s*/;
const LIVE_STATE_TAIL_RE =
  /\s*(?:<live_state(?:\s+[^>]*?)\/>|<live_state(?:\s+[^>]*)?>[\s\S]*?<\/live_state>)\s*$/;
const TRIGGER_BATCH_TAIL_RE =
  /\s*<trigger_batch(?:\s+[^>]*)?>([\s\S]*?)<\/trigger_batch>\s*$/;
const BOARD_DELTA_TAIL_RE =
  /\s*(<board_delta(?:\s+[^>]*)?>([\s\S]*?)<\/board_delta>)\s*$/;
const NEUTRAL_REVIEW_PACKET_RE =
  /^<neutral_review_packet(?:\s+group="([^"]*)")?\s*>\s*([\s\S]*?)\s*<\/neutral_review_packet>$/;

/**
 * Escapes double-quoted W3C XML attribute values (`[^<&"]` + newline normalization).
 * Preserves literal `>` so `rev="0->1"` remains directly readable.
 */
export function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;");
}

export function unescapeXmlAttr(raw: string): string {
  // Handle legacy JSON-escaped quotes if present alongside XML entities
  const normalized = raw.includes('\\"') ? raw.replaceAll('\\"', '"') : raw;
  return normalized
    .replaceAll("&#10;", "\n")
    .replaceAll("&#13;", "\r")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
}

/**
 * Bijective structural tag-collision escaper: neutralizes any literal `<tag` / `</tag`
 * matching reserved kernel XML envelopes while leaving ordinary prose, arrows (`->`),
 * Markdown blockquotes (`>`), and ampersands byte-identical.
 */
export function escapeEnvelopeBody(text: string): string {
  const existingEscapedRe =
    /&(?:amp;)*lt;(?=\/?(?:prior_epoch_cushion|turn|board_delta|trigger_batch|trigger|live_state|neutral_review_packet|steer_update|scope_event)\b)/g;
  const rawEnvelopeTagRe =
    /<(?=\/?(?:prior_epoch_cushion|turn|board_delta|trigger_batch|trigger|live_state|neutral_review_packet|steer_update|scope_event)\b)/g;
  return text
    .replace(existingEscapedRe, "&amp;$&")
    .replace(rawEnvelopeTagRe, "&lt;");
}

export function unescapeEnvelopeBody(text: string): string {
  const unescapeFirstLayerRe =
    /&lt;(?=\/?(?:prior_epoch_cushion|turn|board_delta|trigger_batch|trigger|live_state|neutral_review_packet|steer_update|scope_event)\b)/g;
  const unescapeStackedAmpRe =
    /&amp;((?:amp;)*lt;\/?(?:prior_epoch_cushion|turn|board_delta|trigger_batch|trigger|live_state|neutral_review_packet|steer_update|scope_event)\b)/g;
  return text
    .replace(unescapeFirstLayerRe, "<")
    .replace(unescapeStackedAmpRe, "&$1");
}

export function encodePriorEpochCushionXml(
  turns: readonly CarryoverEnvelopeTurn[],
  previousEpochId?: string,
): string {
  if (turns.length === 0) return "";
  const refAttr = previousEpochId
    ? ` ref="${escapeXmlAttr(`epoch:${previousEpochId}`)}"`
    : "";
  const carryLines = turns.map(
    (turn) =>
      `<turn id="${escapeXmlAttr(turn.turnId)}">\nUser: ${escapeEnvelopeBody(turn.userText)}\nAssistant: ${escapeEnvelopeBody(turn.assistantText)}\n</turn>`,
  );
  return `<prior_epoch_cushion${refAttr}>\n${carryLines.join("\n")}\n</prior_epoch_cushion>`;
}

export function encodeBoardDeltaXml(
  fromRev: number,
  toRev: number,
  body: string,
): string {
  return `<board_delta rev="${escapeXmlAttr(`${fromRev}->${toRev}`)}">\n${escapeEnvelopeBody(body)}\n</board_delta>`;
}

export function encodeTriggerBatchXml(
  items: readonly TriggerEnvelopeItemInput[],
): string {
  if (items.length === 0) return "";
  const encodedItems = items.map((item) => {
    const refAttr = item.ref ? ` ref="${escapeXmlAttr(item.ref)}"` : "";
    return `  <trigger id="${escapeXmlAttr(String(item.id))}" source="${escapeXmlAttr(item.source)}" kind="${escapeXmlAttr(item.kind)}"${refAttr}>\n${escapeEnvelopeBody(item.body)}\n  </trigger>`;
  });
  return `<trigger_batch count="${items.length}">\n${encodedItems.join("\n")}\n</trigger_batch>`;
}

export function encodeNeutralReviewPacket(input: {
  readonly groupId?: string;
  readonly question: string;
  readonly refs: readonly EntityRef[];
}): string {
  const groupAttr = input.groupId
    ? ` group="${escapeXmlAttr(input.groupId)}"`
    : "";
  const cleanQuestion = escapeEnvelopeBody(input.question.trim()).replace(
    /^Primary Evidence Refs\b/gm,
    "\\Primary Evidence Refs",
  );
  const lines = [
    `<neutral_review_packet${groupAttr}>`,
    "Evaluate the following question independently from primary evidence without assuming prior conclusions.",
    `Question: ${cleanQuestion}`,
  ];
  if (input.refs.length > 0) {
    lines.push(
      `Primary Evidence Refs (inspect via recall): ${input.refs.join(", ")}`,
    );
  }
  lines.push("</neutral_review_packet>");
  return lines.join("\n");
}

export function encodeScopeEventXml(input: {
  readonly message: string;
  readonly scopeKey: string;
  readonly source: string;
}): string {
  return `<scope_event scope="${escapeXmlAttr(input.scopeKey)}" source="${escapeXmlAttr(input.source)}">\n${escapeEnvelopeBody(input.message.trim())}\n</scope_event>`;
}

export function composeTurnInputEnvelope(input: {
  readonly boardDelta?: string | null;
  readonly carryover?: readonly CarryoverEnvelopeTurn[];
  readonly liveState?: string;
  readonly preEncodedPrompt?: boolean;
  readonly previousEpochId?: string;
  readonly triggerBatch?: string | null;
  readonly userPrompt: string;
}): string {
  const blocks: string[] = [];

  if (input.carryover && input.carryover.length > 0) {
    blocks.push(
      encodePriorEpochCushionXml(input.carryover, input.previousEpochId),
    );
  }

  const trimmedPrompt = input.userPrompt.trim();
  blocks.push(
    input.preEncodedPrompt ? trimmedPrompt : escapeEnvelopeBody(trimmedPrompt),
  );

  if (input.boardDelta && input.boardDelta.trim()) {
    blocks.push(input.boardDelta.trim());
  }
  if (input.triggerBatch && input.triggerBatch.trim()) {
    blocks.push(input.triggerBatch.trim());
  }
  if (input.liveState && input.liveState.trim()) {
    blocks.push(input.liveState.trim());
  }

  return blocks.filter((b) => b.length > 0).join("\n\n");
}

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrPairRe = /(\w+)=(?:"([^"]*)"|'([^']*)')/g;
  const out: Record<string, string> = {};
  for (const match of rawAttrs.matchAll(attrPairRe)) {
    const key = match[1];
    const val = match[2] ?? match[3] ?? "";
    if (key) {
      out[key] = unescapeXmlAttr(val);
    }
  }
  return out;
}

function parseTriggerItems(innerXml: string): ParsedTriggerItem[] {
  const singleTriggerRe = /<trigger\s+([^>]*?)>([\s\S]*?)<\/trigger>/g;
  const items: ParsedTriggerItem[] = [];
  for (const match of innerXml.matchAll(singleTriggerRe)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const body = unescapeEnvelopeBody((match[2] ?? "").trim());
    const rawRef = attrs.ref?.trim();
    const validRef =
      rawRef && isValidEntityRef(rawRef) ? (rawRef as EntityRef) : undefined;
    const jobId =
      validRef && validRef.startsWith("job:")
        ? validRef.slice(4).split("#")[0]
        : undefined;
    items.push({
      id: attrs.id ?? "",
      source: attrs.source ?? "system",
      kind: attrs.kind ?? "signal",
      body,
      ...(validRef ? { ref: validRef } : {}),
      ...(jobId ? { jobId } : {}),
    });
  }
  return items;
}

function parseNeutralReviewBlock(text: string): ParsedNeutralReview | undefined {
  const match = NEUTRAL_REVIEW_PACKET_RE.exec(text.trim());
  if (!match) return undefined;
  const rawGroup = match[1] ? unescapeXmlAttr(match[1]).trim() : "";
  const groupId = rawGroup || undefined;
  const body = match[2] ?? "";
  const refs: EntityRef[] = [];

  const lines = body.split("\n");
  const questionLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.startsWith("Evaluate the following question independently") &&
      questionLines.length === 0
    ) {
      continue;
    }
    if (trimmed.startsWith("Question:") && questionLines.length === 0) {
      questionLines.push(trimmed.slice("Question:".length).trim());
      continue;
    }
    if (trimmed.startsWith("Primary Evidence Refs")) {
      const colonIdx = trimmed.indexOf(":");
      const csv = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : "";
      for (const part of csv.split(",")) {
        const candidate = part.trim();
        if (candidate && isValidEntityRef(candidate)) {
          refs.push(candidate);
        }
      }
      continue;
    }
    questionLines.push(
      line.replace(/^\\Primary Evidence Refs\b/, "Primary Evidence Refs"),
    );
  }

  const assembled = unescapeEnvelopeBody(questionLines.join("\n").trim());
  const question = assembled || unescapeEnvelopeBody(body.trim());

  return {
    question,
    refs,
    ...(groupId ? { groupId } : {}),
  };
}

/**
 * Strips kernel-injected XML envelopes (`<prior_epoch_cushion>`, `<board_delta>`,
 * `<trigger_batch>`, `<live_state>`) from persisted user prompts while surfacing
 * structured `Inline & Spill` trigger cards and neutral review metadata.
 */
export function parseComposedUserEnvelope(rawText: string): ParsedUserEnvelope {
  let working = rawText.trim();
  let priorEpochRef: EntityRef | undefined;
  let hasLiveState = false;
  let boardDeltaXml: string | undefined;
  let triggers: ParsedTriggerItem[] = [];

  const priorMatch = PRIOR_CUSHION_HEAD_RE.exec(working);
  if (priorMatch) {
    const candidateRef = priorMatch[1]
      ? unescapeXmlAttr(priorMatch[1]).trim()
      : "";
    if (candidateRef && isValidEntityRef(candidateRef)) {
      priorEpochRef = candidateRef;
    }
    working = working.slice(priorMatch[0].length).trim();
  }

  if (LIVE_STATE_TAIL_RE.test(working)) {
    hasLiveState = true;
    working = working.replace(LIVE_STATE_TAIL_RE, "").trim();
  }

  const triggerMatch = TRIGGER_BATCH_TAIL_RE.exec(working);
  if (triggerMatch) {
    triggers = parseTriggerItems(triggerMatch[1] ?? "");
    working = working.slice(0, triggerMatch.index).trim();
  }

  const boardMatch = BOARD_DELTA_TAIL_RE.exec(working);
  if (boardMatch) {
    const outerXml = boardMatch[1] ?? "";
    boardDeltaXml = unescapeEnvelopeBody(outerXml.trim());
    working = working.slice(0, boardMatch.index).trim();
  }

  const neutralReview = parseNeutralReviewBlock(working);
  const cleanUserText = neutralReview
    ? neutralReview.question
    : unescapeEnvelopeBody(working);

  return {
    cleanUserText,
    hasLiveState,
    triggers,
    ...(priorEpochRef ? { priorEpochRef } : {}),
    ...(boardDeltaXml ? { boardDeltaXml } : {}),
    ...(neutralReview ? { neutralReview } : {}),
  };
}
