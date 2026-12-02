import { Match } from "effect";
import {
  composeTurnInputEnvelope,
  normalizeSteerNativeItems,
  type BackendProvider,
  type CellState,
  type NativeItem,
} from "@mas-chat/protocol";
import type { StateStore } from "@mas-chat/storage";

export function steerTextItems(
  text: string,
  provider: BackendProvider,
): NativeItem[] {
  return normalizeSteerNativeItems([{ role: "user", content: text }], provider);
}

export function assembleFrozenFrameInstructions(input: {
  readonly boardPromptBlock?: string;
  readonly developerPrompt: string;
  readonly memoryPromptBlock?: string;
}): string {
  return [
    input.developerPrompt.trim(),
    input.memoryPromptBlock?.trim() ?? "",
    input.boardPromptBlock?.trim() ?? "",
  ]
    .filter((block) => block.length > 0)
    .join("\n\n");
}

function summarizeActiveSubagentState(state: CellState): string | undefined {
  return Match.value(state).pipe(
    Match.tagsExhaustive({
      Idle: () => undefined,
      Archived: () => undefined,
      Queued: ({ pendingCount }) => `queued(pending=${pendingCount})`,
      Running: ({ stepIndex, wchan }) =>
        `running(step=${stepIndex}, wchan=${wchan._tag})`,
      Suspended: ({ reason }) =>
        Match.value(reason).pipe(
          Match.tagsExhaustive({
            AskingParent: ({ question }) =>
              `asking_parent(${JSON.stringify(question.slice(0, 96))})`,
            AskingUser: ({ question }) =>
              `asking_user(${JSON.stringify(question.slice(0, 96))})`,
            AwaitingThreads: () => "awaiting_threads",
            AwaitingApproval: ({ actionSummary }) =>
              `awaiting_approval(${JSON.stringify(actionSummary.slice(0, 80))})`,
          }),
        ),
    }),
  );
}

/**
 * Pure CQS `<live_state>` snapshot builder (`docs/daemon-architecture-design.md` §3.2 & `AGENTS.md`).
 * Strictly emits **0 bytes (`undefined`)** whenever the current `Thread` has no active
 * background child `Subagent`s — never injects unrelated sibling root threads.
 */
export function buildLiveStateXml(
  stateStore: StateStore,
  currentThreadId: string,
): string | undefined {
  const children = stateStore.listThreads({
    parentThreadId: currentThreadId,
    includeArchived: false,
    limit: 24,
  });

  const activeLines: string[] = [];
  for (const child of children) {
    const statusText = summarizeActiveSubagentState(child.state);
    if (!statusText) continue;
    const objAttr = child.objective
      ? ` objective=${JSON.stringify(child.objective.slice(0, 96))}`
      : "";
    activeLines.push(
      `  <subagent id="${child.threadId}" model="${child.binding.model}" state=${JSON.stringify(statusText)}${objAttr} />`,
    );
  }

  if (activeLines.length === 0) return undefined;
  return ["<live_state>", ...activeLines, "</live_state>"].join("\n");
}

export function composeTurnInputWithTail(input: {
  readonly boardDelta?: string | null;
  readonly liveState?: string;
  readonly userPrompt: string;
}): string {
  return composeTurnInputEnvelope(input);
}
