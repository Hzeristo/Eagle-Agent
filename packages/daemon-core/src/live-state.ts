import {
  normalizeSteerNativeItems,
  type BackendProvider,
  type NativeItem,
} from "@mas-chat/protocol";
import type {
  EpochCarryoverTurn,
  StateStore,
  WorkerJobRecord,
  WorkerVisibility,
} from "@mas-chat/storage";

export function steerTextItems(
  text: string,
  provider: BackendProvider,
): NativeItem[] {
  return normalizeSteerNativeItems([{ role: "user", content: text }], provider);
}

export function assembleFrozenEpochInstructions(input: {
  readonly boardPromptBlock: string;
  readonly developerPrompt: string;
  readonly memoryPromptBlock: string;
}): string {
  return [
    input.developerPrompt.trim(),
    input.memoryPromptBlock.trim(),
    input.boardPromptBlock.trim(),
  ]
    .filter((block) => block.length > 0)
    .join("\n\n");
}

export interface LiveStateViewerContext {
  readonly viewerId: string;
  readonly viewerKind: "bot" | "worker";
  readonly viewerVisibility?: WorkerVisibility;
}

function queryVisibleJobsForViewer(
  stateStore: StateStore,
  viewer?: LiveStateViewerContext,
): WorkerJobRecord[] {
  if (viewer?.viewerKind === "worker") {
    const selfJob = stateStore.getJob(viewer.viewerId);
    return selfJob ? [selfJob] : [];
  }

  const activeJobs = stateStore.listJobs({
    statuses: ["queued", "running"],
    limit: 24,
  });
  const recentTerminal = stateStore
    .listJobs({
      statuses: ["blocked", "completed", "incomplete"],
      limit: 24,
    })
    .filter((job) => job.disposition === "pending");

  const byId = new Map<string, WorkerJobRecord>();
  for (const job of activeJobs) byId.set(job.jobId, job);
  for (const job of recentTerminal) byId.set(job.jobId, job);

  return [...byId.values()]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(-12);
}

/**
 * Pure CQS `<live_state>` snapshot builder (`10 µs` bounded SQLite reads, zero disk writes).
 * Enforces double-blind `visibility === "isolated"` rules so blind verification Workers
 * never observe sibling jobs or unrelated state.
 */
export function buildLiveStateXml(
  stateStore: StateStore,
  viewer?: LiveStateViewerContext,
): string {
  if (viewer?.viewerKind === "worker" && viewer.viewerVisibility === "isolated") {
    return `<live_state mode="isolated" job="${viewer.viewerId}" />`;
  }

  const bots = stateStore.listBots();
  const visibleJobs = queryVisibleJobsForViewer(stateStore, viewer);
  const lines: string[] = ["<live_state>"];

  if (bots.length > 0) {
    lines.push("  <bots>");
    for (const bot of bots) {
      lines.push(
        `    <bot id="${bot.botId}" model="${bot.binding.model}" status="${bot.status}"${bot.activeEpochId ? ` epoch="${bot.activeEpochId}"` : ""} />`,
      );
    }
    lines.push("  </bots>");
  }

  if (visibleJobs.length > 0) {
    lines.push("  <jobs>");
    for (const job of visibleJobs) {
      const groupAttr = job.groupId ? ` group="${job.groupId}"` : "";
      const ownerAttr = job.ownerBotId ? ` owner="${job.ownerBotId}"` : "";
      const summaryAttr =
        job.visibility === "isolated" && job.status === "running"
          ? ""
          : job.deliverableSummary
            ? ` summary=${JSON.stringify(job.deliverableSummary.slice(0, 96))}`
            : job.blockedReason
              ? ` blocked=${JSON.stringify(job.blockedReason.slice(0, 96))}`
              : "";
      lines.push(
        `    <job id="${job.jobId}" model="${job.binding.model}" status="${job.status}"${ownerAttr}${groupAttr}${summaryAttr} />`,
      );
    }
    lines.push("  </jobs>");
  }

  lines.push("</live_state>");
  return lines.join("\n");
}

export function composeTurnInputWithTail(input: {
  readonly boardDelta?: string | null;
  readonly carryover?: readonly EpochCarryoverTurn[];
  readonly liveState?: string;
  readonly previousEpochId?: string;
  readonly triggerBatch?: string | null;
  readonly userPrompt: string;
}): string {
  const blocks: string[] = [];

  if (input.carryover && input.carryover.length > 0) {
    const carryLines = input.carryover.map(
      (turn) =>
        `<turn id="${turn.turnId}">\nUser: ${turn.userText}\nAssistant: ${turn.assistantText}\n</turn>`,
    );
    blocks.push(
      `<prior_epoch_cushion${input.previousEpochId ? ` ref="epoch:${input.previousEpochId}"` : ""}>\n${carryLines.join("\n")}\n</prior_epoch_cushion>`,
    );
  }

  blocks.push(input.userPrompt.trim());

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
