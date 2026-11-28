import { isValidEntityRef, type EntityRef } from "@mas-chat/protocol";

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

const PRIOR_CUSHION_RE =
  /^<prior_epoch_cushion(?:\s+ref="([^"]+)")?\s*>[\s\S]*?<\/prior_epoch_cushion>\s*/;
const LIVE_STATE_TAIL_RE =
  /\s*(?:<live_state(?:\s+[^>]*?)\/>|<live_state(?:\s+[^>]*)?>[\s\S]*?<\/live_state>)\s*$/;
const TRIGGER_BATCH_TAIL_RE =
  /\s*<trigger_batch(?:\s+[^>]*)?>([\s\S]*?)<\/trigger_batch>\s*$/;
const BOARD_DELTA_TAIL_RE =
  /\s*(<board_delta(?:\s+[^>]*)?>[\s\S]*?<\/board_delta>)\s*$/;
const SINGLE_TRIGGER_RE =
  /<trigger\s+([^>]*?)>([\s\S]*?)<\/trigger>/g;
const ATTR_PAIR_RE = /(\w+)=(?:"([^"]*)"|'([^']*)')/g;
const NEUTRAL_REVIEW_RE =
  /^<neutral_review_packet(?:\s+group="([^"]+)")?\s*>\s*([\s\S]*?)\s*<\/neutral_review_packet>$/;

const INLINE_REF_CANDIDATE_RE =
  /(?:mem:[A-Za-z0-9._/-]+(?:#L\d+(?:-L?\d+)?)?|board#[^\s<>`"'()[\]{}，。；：！？、]+|archive:\d{4}-\d{2}#[^\s<>`"'()[\]{}，。；：！？、]+|turn:[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+|(?:epoch|job|group|doc):[A-Za-z0-9_-]+(?:#L\d+(?:-L?\d+)?)?|artifact:[A-Za-z0-9_-]+\/[A-Za-z0-9._/-]+(?:#L\d+(?:-L?\d+)?)?)/gu;

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of rawAttrs.matchAll(ATTR_PAIR_RE)) {
    const key = match[1];
    const val = match[2] ?? match[3] ?? "";
    if (key) {
      try {
        out[key] = JSON.parse(`"${val}"`) as string;
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function parseTriggerItems(innerXml: string): ParsedTriggerItem[] {
  const items: ParsedTriggerItem[] = [];
  for (const match of innerXml.matchAll(SINGLE_TRIGGER_RE)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const body = (match[2] ?? "").trim();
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
  const match = NEUTRAL_REVIEW_RE.exec(text.trim());
  if (!match) return undefined;
  const groupId = match[1]?.trim() || undefined;
  const body = match[2] ?? "";
  let question = body;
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
    if (trimmed.startsWith("Question:")) {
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
    questionLines.push(line);
  }

  const assembled = questionLines.join("\n").trim();
  if (assembled) question = assembled;

  return {
    question,
    refs,
    ...(groupId ? { groupId } : {}),
  };
}

/**
 * Strips kernel-injected XML envelopes (`<prior_epoch_cushion>`, `<board_delta>`,
 * `<trigger_batch>`, `<live_state>`) from persisted user prompts while surfacing
 * structured `Inline & Spill` trigger cards and neutral review metadata for the Web UI.
 */
export function parseComposedUserEnvelope(rawText: string): ParsedUserEnvelope {
  let working = rawText.trim();
  let priorEpochRef: EntityRef | undefined;
  let hasLiveState = false;
  let boardDeltaXml: string | undefined;
  let triggers: ParsedTriggerItem[] = [];

  const priorMatch = PRIOR_CUSHION_RE.exec(working);
  if (priorMatch) {
    const candidateRef = priorMatch[1]?.trim();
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
    boardDeltaXml = boardMatch[1]?.trim();
    working = working.slice(0, boardMatch.index).trim();
  }

  const neutralReview = parseNeutralReviewBlock(working);
  const cleanUserText = neutralReview ? neutralReview.question : working;

  return {
    cleanUserText,
    hasLiveState,
    triggers,
    ...(priorEpochRef ? { priorEpochRef } : {}),
    ...(boardDeltaXml ? { boardDeltaXml } : {}),
    ...(neutralReview ? { neutralReview } : {}),
  };
}

/**
 * Extracts deduplicated valid `EntityRef` tokens appearing in prose or deliverable blocks
 * so the conversation view can render one-click `Recall` chips below messages/cards.
 */
export function extractInlineEntityRefs(text: string): EntityRef[] {
  if (!text) return [];
  const seen = new Set<EntityRef>();
  for (const match of text.matchAll(INLINE_REF_CANDIDATE_RE)) {
    const cleaned = match[0].replace(/[.,;:!?)'"\]]+$/u, "");
    if (isValidEntityRef(cleaned)) {
      seen.add(cleaned);
    }
  }
  return [...seen];
}
