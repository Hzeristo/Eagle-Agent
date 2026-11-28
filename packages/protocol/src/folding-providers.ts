import { analyzeTurn, type ToolExchangeTurnPart, type TurnPart } from "./anatomy.js";
import {
  formatToolMechanicalStub,
  PROTOCOL_TOOL_SPECS,
  type ProtocolToolSpec,
} from "./tool-specs.js";
import type { BackendProvider, NativeItem, ResolvedTurn } from "./types.js";

const MAX_STUB_CALL_LINES = 24;

const GEMINI_TOOL_CALL_TYPES = new Set([
  "function_call",
  "google_search_call",
  "url_context_call",
  "code_execution_call",
]);

const GEMINI_TOOL_RESULT_TYPES = new Set([
  "function_result",
  "google_search_result",
  "url_context_result",
  "code_execution_result",
]);

function isGeminiToolStep(step: NativeItem): boolean {
  return (
    typeof step.type === "string" &&
    (GEMINI_TOOL_CALL_TYPES.has(step.type) ||
      GEMINI_TOOL_RESULT_TYPES.has(step.type))
  );
}

export function buildMechanicalToolStubsFromParts(
  parts: readonly TurnPart[],
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): string[] {
  return parts
    .filter(
      (part): part is ToolExchangeTurnPart => part.kind === "tool_exchange",
    )
    .map((part) => formatToolMechanicalStub(part, customSpecs));
}

export function collectFoldHintsFromParts(
  parts: readonly TurnPart[],
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): string[] {
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const part of parts) {
    if (part.kind !== "tool_exchange") continue;
    const spec =
      customSpecs?.[part.toolName] ?? PROTOCOL_TOOL_SPECS[part.toolName];
    const hint = spec?.foldHint?.trim();
    if (hint && !seen.has(hint)) {
      seen.add(hint);
      hints.push(hint);
    }
  }
  return hints;
}

/**
 * Layer 1 deterministic mechanical provenance extractor backed by canonical `analyzeTurn`.
 */
export function buildMechanicalToolStubs(
  turn: Pick<ResolvedTurn, "outputItems">,
  provider: BackendProvider,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): string[] {
  return buildMechanicalToolStubsFromParts(
    analyzeTurn({ inputItems: [], outputItems: turn.outputItems }, provider)
      .parts,
    customSpecs,
  );
}

export function formatFoldedToolTrace(
  stubs: readonly string[],
  digest?: string,
  options: {
    readonly foldHints?: readonly string[];
    readonly geminiUserArchival?: boolean;
  } = {},
): string | undefined {
  if (stubs.length === 0 && !digest?.trim()) {
    return undefined;
  }

  const lines: string[] = ["<folded_tool_trace>"];
  if (options.geminiUserArchival) {
    lines.push("[Archived tool trace from this historical turn]");
  }
  if (stubs.length > 0) {
    lines.push("Calls:");
    const shown = stubs.slice(0, MAX_STUB_CALL_LINES);
    for (let index = 0; index < shown.length; index += 1) {
      lines.push(`- [${index + 1}] ${shown[index]}`);
    }
    if (stubs.length > MAX_STUB_CALL_LINES) {
      lines.push(
        `- ... (+${stubs.length - MAX_STUB_CALL_LINES} additional calls omitted)`,
      );
    }
  }
  if (digest?.trim()) {
    lines.push(`Notes:\n${digest.trim()}`);
  }
  const hints = (options.foldHints ?? [])
    .map((hint) => hint.trim())
    .filter((hint) => hint.length > 0);
  if (hints.length > 0) {
    lines.push(`(Raw tool payloads folded; ${hints.join("; ")}.)`);
  } else {
    lines.push(
      "(Raw tool payloads folded; re-read the referenced source range if exact unquoted lines are needed.)",
    );
  }
  lines.push("</folded_tool_trace>");
  return lines.join("\n");
}

/**
 * Projects a single completed turn into its cold, protocol-valid, voice-safe representation.
 * Never mutates the input `ResolvedTurn`.
 */
export function foldColdTurn(
  turn: ResolvedTurn,
  provider: BackendProvider,
  customSpecs?: Readonly<Record<string, ProtocolToolSpec>>,
): NativeItem[] {
  if (turn.status !== "completed") {
    return [...turn.inputItems];
  }

  const parts = analyzeTurn(
    { inputItems: [], outputItems: turn.outputItems },
    provider,
  ).parts;
  const stubs = buildMechanicalToolStubsFromParts(parts, customSpecs);
  const foldHints = collectFoldHintsFromParts(parts, customSpecs);

  if (provider === "openai") {
    const trace = formatFoldedToolTrace(stubs, turn.digest, { foldHints });
    const lastSteerIdx = turn.outputItems.findLastIndex(
      (item) => item.role === "user",
    );
    const steerItems = turn.outputItems.filter((item) => item.role === "user");
    const postSteerMessages = turn.outputItems.filter(
      (item, index) => item.type === "message" && index > lastSteerIdx,
    );
    const messages =
      postSteerMessages.length > 0
        ? postSteerMessages
        : turn.outputItems.filter((item) => item.type === "message");
    const explicitFinals = messages.filter(
      (item) => item.phase === "final_answer",
    );
    const nonCommentary = messages.filter(
      (item) => item.phase !== "commentary",
    );
    const finalMessages =
      explicitFinals.length > 0
        ? explicitFinals
        : nonCommentary.length > 0
          ? nonCommentary
          : messages.slice(-1);

    const commentaryItems: NativeItem[] = trace
      ? [
          {
            type: "message",
            role: "assistant",
            phase: "commentary",
            content: trace,
          },
        ]
      : [];

    return [
      ...turn.inputItems,
      ...steerItems,
      ...commentaryItems,
      ...finalMessages,
    ];
  }

  const trace = formatFoldedToolTrace(stubs, turn.digest, {
    geminiUserArchival: true,
    foldHints,
  });

  const steerSteps = turn.outputItems.filter(
    (step) => step.type === "user_input",
  );
  let coldInputs = [...turn.inputItems, ...steerSteps];
  if (trace !== undefined && coldInputs.length > 0) {
    const lastUserIdx = coldInputs.findLastIndex(
      (step) => step.type === "user_input",
    );
    if (lastUserIdx >= 0) {
      const target = coldInputs[lastUserIdx]!;
      const updatedUserStep: NativeItem = Array.isArray(target.content)
        ? {
            ...target,
            content: [
              ...target.content,
              { type: "text", text: `\n\n${trace}` },
            ],
          }
        : typeof target.content === "string"
          ? { ...target, content: `${target.content}\n\n${trace}` }
          : {
              ...target,
              content: [{ type: "text", text: trace }],
            };
      coldInputs = coldInputs.map((step, index) =>
        index === lastUserIdx ? updatedUserStep : step,
      );
    }
  }

  const lastBoundaryIdx = turn.outputItems.findLastIndex(
    (step) => step.type === "user_input" || isGeminiToolStep(step),
  );
  const afterBoundary = turn.outputItems
    .slice(lastBoundaryIdx + 1)
    .filter((step) => step.type === "model_output");
  const allModelOutputs = turn.outputItems.filter(
    (step) => step.type === "model_output",
  );
  const finalModelOutputs =
    afterBoundary.length > 0 ? afterBoundary : allModelOutputs.slice(-1);

  return [...coldInputs, ...finalModelOutputs];
}
