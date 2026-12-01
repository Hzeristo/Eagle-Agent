export interface ParsedUserEnvelope {
  readonly boardDeltaXml?: string;
  readonly cleanUserText: string;
  readonly hasLiveState: boolean;
}

const LIVE_STATE_TAIL_RE =
  /\s*(?:<live_state(?:\s+[^>]*?)\/>|<live_state(?:\s+[^>]*)?>[\s\S]*?<\/live_state>)\s*$/;
const BOARD_DELTA_TAIL_RE =
  /\s*(<board_delta(?:\s+[^>]*)?>([\s\S]*?)<\/board_delta>)\s*$/;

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
 * matching reserved Schema v5 kernel XML envelopes (`<board_delta>`, `<live_state>`,
 * `<steer_update>`) while leaving ordinary prose, arrows (`->`), Markdown blockquotes (`>`),
 * and ampersands byte-identical.
 */
export function escapeEnvelopeBody(text: string): string {
  const existingEscapedRe =
    /&(?:amp;)*lt;(?=\/?(?:board_delta|live_state|steer_update)\b)/g;
  const rawEnvelopeTagRe =
    /<(?=\/?(?:board_delta|live_state|steer_update)\b)/g;
  return text
    .replace(existingEscapedRe, "&amp;$&")
    .replace(rawEnvelopeTagRe, "&lt;");
}

export function unescapeEnvelopeBody(text: string): string {
  const unescapeFirstLayerRe =
    /&lt;(?=\/?(?:board_delta|live_state|steer_update)\b)/g;
  const unescapeStackedAmpRe =
    /&amp;((?:amp;)*lt;\/?(?:board_delta|live_state|steer_update)\b)/g;
  return text
    .replace(unescapeFirstLayerRe, "<")
    .replace(unescapeStackedAmpRe, "&$1");
}

export function encodeBoardDeltaXml(
  fromRev: number,
  toRev: number,
  body: string,
): string {
  return `<board_delta rev="${escapeXmlAttr(`${fromRev}->${toRev}`)}">\n${escapeEnvelopeBody(body)}\n</board_delta>`;
}

export function composeTurnInputEnvelope(input: {
  readonly boardDelta?: string | null;
  readonly liveState?: string | null;
  readonly preEncodedPrompt?: boolean;
  readonly userPrompt: string;
}): string {
  const blocks: string[] = [];

  const trimmedPrompt = input.userPrompt.trim();
  blocks.push(
    input.preEncodedPrompt ? trimmedPrompt : escapeEnvelopeBody(trimmedPrompt),
  );

  if (input.boardDelta && input.boardDelta.trim()) {
    blocks.push(input.boardDelta.trim());
  }
  if (input.liveState && input.liveState.trim()) {
    blocks.push(input.liveState.trim());
  }

  return blocks.filter((b) => b.length > 0).join("\n\n");
}

/**
 * Strips kernel-injected tail XML envelopes (`<board_delta>` and `<live_state>`)
 * from persisted user prompts while restoring escaped user prose cleanly.
 */
export function parseComposedUserEnvelope(rawText: string): ParsedUserEnvelope {
  let working = rawText.trim();
  let hasLiveState = false;
  let boardDeltaXml: string | undefined;

  if (LIVE_STATE_TAIL_RE.test(working)) {
    hasLiveState = true;
    working = working.replace(LIVE_STATE_TAIL_RE, "").trim();
  }

  const boardMatch = BOARD_DELTA_TAIL_RE.exec(working);
  if (boardMatch) {
    const outerXml = boardMatch[1] ?? "";
    boardDeltaXml = unescapeEnvelopeBody(outerXml.trim());
    working = working.slice(0, boardMatch.index).trim();
  }

  return {
    cleanUserText: unescapeEnvelopeBody(working),
    hasLiveState,
    ...(boardDeltaXml ? { boardDeltaXml } : {}),
  };
}
