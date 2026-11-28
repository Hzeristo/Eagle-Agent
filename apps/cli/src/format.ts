import { publicConfig, type AppConfig } from "@mas-chat/config";
import type { SessionContextInspection, TokenUsage } from "@mas-chat/protocol";

export const USAGE = `MAS Chat — Lock-Free Thin Client (Schema v4 Daemon Architecture)

Usage:
  mas-chat daemon <start|stop|status|reconcile> [--foreground] [--strategy attach_or_cancel|cancel_all] [--json]
  mas-chat bot list [--json]
  mas-chat bot ensure <bot-id> [--backend openai|gemini] [--model <model>] [--worker-backend openai|gemini] [--worker-model <model>] [--name <title>] [--json]
  mas-chat bot show <bot-id> [--json]
  mas-chat bot rollover <bot-id> [--json]
  mas-chat bot signals <bot-id> [--status pending|staged|consumed] [--json]
  mas-chat bot promote <signal-id> [--json]
  mas-chat say <bot-id> [--backend openai|gemini] [--model <model>] <prompt>
  mas-chat steer <bot-id> [--mode steer|preempt|coalesce|abort] [text...]
  mas-chat review <reviewer-bot-id> --question <text> [--ref <entity-ref>...] [--group <group-id>]
  mas-chat job spawn <objective> [--bot <owner-bot-id>] [--backend openai|gemini] [--ref <ref>...] [--rubric <rubric-ref>...] [--policy notify|stage_silent] [--visibility standard|isolated] [--group <id>] [--wait] [--json]
  mas-chat job list [--status queued|running|blocked|completed|failed|cancelled] [--bot <owner-bot-id>] [--json]
  mas-chat job show <job-id> [--wait] [--json]
  mas-chat job steer <job-id> [--mode steer|preempt_step] <message>
  mas-chat job cancel <job-id> [--json]
  mas-chat job disposition <job-id> <adopted|dismissed|archived> [--json]
  mas-chat board show [--json]
  mas-chat board patch [--section <heading>] [--content <markdown>] [--delete <heading>] [--full <markdown>] [--base-rev <n>] [--json]
  mas-chat board archive --section <heading> [--summary <note>] [--base-rev <n>] [--json]
  mas-chat memory index [--json]
  mas-chat memory read <path> [--start <line>] [--end <line>] [--json]
  mas-chat memory search <query...> [--scope all|memory|transcripts] [--json]
  mas-chat memory note --category <user|feedback|project|reference> --slug <slug> <content...> [--json]
  mas-chat memory write <path> <content...> [--json]
  mas-chat dream [--backend openai|gemini] [--model <model>] [--force] [--json]
  mas-chat recall <entity-ref> [--offset <chars>] [--limit <chars>] [--json]
  mas-chat inspect <bot-or-epoch-or-job-id> [--head <turn-id>] [--fold-trigger <chars|off>] [--json]
  mas-chat search <query...> [--session <run-id>] [--json]
  mas-chat events [--after <seq>] [--bot <bot-id>] [--job <job-id>] [--limit <count>]
  mas-chat migrate [--json]
  mas-chat config
`;

export function printableConfig(config: AppConfig) {
  const prompt = config.readPrompt();
  const workerPrompt = config.readWorkerPrompt();
  return {
    ...publicConfig(config),
    envFile: config.envFilePath,
    envFileLoaded: config.envFileLoaded,
    precedence: [".env", "process/system environment", "defaults"],
    dataDirectory: config.dataDirectory,
    promptFile: config.promptFilePath,
    promptVersion: prompt.version,
    developerPrompt: prompt.developerPrompt,
    sessionFollowingInstruction: prompt.sessionFollowingInstruction,
    workerPromptFile: config.workerPromptFilePath,
    workerPromptVersion: workerPrompt.version,
    locked: {
      stream: true,
      openai: { store: false },
      gemini: { store: true, background: true },
    },
  };
}

export function formatTokenUsageInline(usage: TokenUsage): string {
  const uncached = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const hitPct =
    usage.inputTokens > 0
      ? `${((usage.cachedInputTokens / usage.inputTokens) * 100).toFixed(1)}%`
      : "0.0%";
  const toolPart =
    usage.toolUseTokens > 0
      ? `, tool=${usage.toolUseTokens.toLocaleString()}`
      : "";
  return `in=${usage.inputTokens.toLocaleString()} (cached=${usage.cachedInputTokens.toLocaleString()} [${hitPct}], uncached=${uncached.toLocaleString()}), reason=${usage.reasoningTokens.toLocaleString()}, out=${usage.visibleOutputTokens.toLocaleString()}${toolPart}, total=${usage.totalTokens.toLocaleString()}`;
}

export function formatContextInspectionReport(
  report: SessionContextInspection,
): string {
  const { billing } = report;
  const lines: string[] = [
    `Run:          ${report.sessionId} (${report.binding.provider}/${report.binding.api} · ${report.binding.model})`,
    `Head Turn:    ${report.headTurnId ?? "(empty)"}`,
    `Instructions: ${report.systemInstructionChars.toLocaleString()} chars`,
    `Watermark:    persisted=${report.watermark.persistedFoldedThroughTurnId ?? "none"} -> next=${report.watermark.nextFoldedThroughTurnId ?? "none"} (candidateCold=${report.watermark.candidateColdScaffoldingChars.toLocaleString()} / trigger=${report.watermark.foldTriggerChars === null ? "off" : report.watermark.foldTriggerChars.toLocaleString()})`,
    `Totals:       turns=${report.totals.turnCount} (cold=${report.totals.coldTurnCount}, hot=${report.totals.hotTurnCount}) | rawPlain=${report.totals.rawPlainChars.toLocaleString()} -> outbound=${report.totals.outboundChars.toLocaleString()} (saved=${report.totals.savedChars.toLocaleString()}) | opaqueSignatures=${report.totals.opaqueSignatureChars.toLocaleString()} chars`,
    `Billing:      branch(${billing.branch.callCount} calls): ${formatTokenUsageInline(billing.branch)}`,
    ...(billing.abandoned.callCount > 0
      ? [
          `              abandoned(${billing.abandoned.callCount} calls): ${formatTokenUsageInline(billing.abandoned)}`,
        ]
      : []),
    ...(billing.sidecars.callCount > 0
      ? [
          `              sidecars(${billing.sidecars.callCount} calls): ${formatTokenUsageInline(billing.sidecars)}`,
        ]
      : []),
    `              sessionTotal: ${formatTokenUsageInline(billing.sessionTotal)}`,
    "",
  ];

  for (const turn of report.turns) {
    const m = turn.metrics;
    const steerClause =
      m.steerCount > 0
        ? `, steer=${m.steerChars.toLocaleString()} (${m.steerCount})`
        : "";
    lines.push(
      `#${turn.index + 1} ${turn.turnId} [${turn.status}] zone=${turn.zone} (${turn.retentionReason})`,
      `   chars: user=${m.userChars.toLocaleString()}${steerClause}, reasoning=${m.reasoningSummaryChars.toLocaleString()}, commentary=${m.commentaryChars.toLocaleString()}, tools=${m.toolPayloadChars.toLocaleString()} (${m.toolCallCount} calls), final=${m.finalAnswerChars.toLocaleString()} -> outbound=${turn.outboundChars.toLocaleString()} | opaqueSig=${m.opaqueSignatureChars.toLocaleString()}`,
    );
    if (turn.usage) {
      const calls = turn.usage.interactions.length;
      const windowIn = turn.usage.interactions.at(-1)?.inputTokens ?? 0;
      lines.push(
        `   usage: calls=${calls}, peakWindowIn=${windowIn.toLocaleString()} | ${formatTokenUsageInline(turn.usage.totals)}`,
      );
    }
    if (turn.mechanicalToolStubs.length > 0) {
      for (const stub of turn.mechanicalToolStubs) {
        lines.push(`   tool:  ${stub}`);
      }
    }
    if (turn.digest) {
      const digUsage = turn.digestUsage
        ? ` [sidecar: ${turn.digestUsage.totalTokens.toLocaleString()} tok]`
        : "";
      lines.push(`   digest${digUsage}: ${turn.digest.replace(/\s+/g, " ")}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
