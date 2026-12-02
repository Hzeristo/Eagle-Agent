import { publicConfig, type AppConfig } from "@mas-chat/config";
import type { SessionContextInspection, TokenUsage } from "@mas-chat/protocol";

export const USAGE = `MAS Chat — Lock-Free Thin Client (Schema v5 Pure CQRS Daemon)

Usage:
  mas-chat daemon <start|stop|status> [--foreground] [--json]
  mas-chat thread list [--all] [--roots] [--parent <thread-id>] [--json]
  mas-chat thread create [--title <title>] [--objective <text>] [--backend openai|gemini] [--model <model>] [--json]
  mas-chat thread rename <thread-id> [--json] <title...>
  mas-chat thread show <thread-id> [--json]
  mas-chat thread submit <thread-id> [--rollover] [--busy queue|steer|preempt|coalesce_or_steer] [--ref <entity-ref>...] [--wait] [--json] <prompt...>
  mas-chat say <thread-id> [--rollover] [--busy queue|steer|preempt|coalesce_or_steer] [--ref <entity-ref>...] [--no-wait] [--json] <prompt...>
  mas-chat thread interrupt <thread-id> [--mode coalesce|preempt_step|abort_turn] [text...]
  mas-chat thread resolve <thread-id> --call <call-id> <answer...>
  mas-chat thread rewind <thread-id> <turn-id> [--reset-frame] [--json]
  mas-chat thread archive <thread-id> [--exit completed|cancelled|failed] [--json]
  mas-chat board show [--json]
  mas-chat board patch [--section <heading>] [--content <markdown>] [--delete <heading>] [--full <markdown>] [--base-rev <n>] [--json]
  mas-chat board archive --section <heading> [--summary <note>] [--base-rev <n>] [--json]
  mas-chat memory index [--json]
  mas-chat memory read <path> [--start <line>] [--end <line>] [--json]
  mas-chat memory search <query...> [--scope all|memory|transcripts] [--json]
  mas-chat memory note --category <user|feedback|project|reference> --slug <slug> <content...> [--json]
  mas-chat memory write <path> <content...> [--json]
  mas-chat recall <entity-ref> [--offset <chars>] [--limit <chars>] [--json]
  mas-chat inspect <thread-id> [--head <turn-id>] [--fold-trigger <chars|off>] [--json]
  mas-chat search <query...> [--thread <thread-id>] [--all] [--limit <n>] [--json]
  mas-chat usage [--day YYYY-MM-DD] [--json]
  mas-chat events [--after <seq>] [--thread <thread-id>] [--limit <count>]
  mas-chat config
`;

export function printableConfig(config: AppConfig) {
  const prompt = config.readPrompt();
  const subagentPrompt = config.readSubagentPrompt();
  return {
    ...publicConfig(config),
    envFile: config.envFilePath,
    envFileLoaded: config.envFileLoaded,
    precedence: [".env", "process/system environment", "defaults"],
    dataDirectory: config.dataDirectory,
    promptFile: config.promptFilePath,
    promptVersion: prompt.version,
    developerPrompt: prompt.developerPrompt,
    subagentPromptFile: config.subagentPromptFilePath,
    subagentPromptVersion: subagentPrompt.version,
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
    `Thread:       ${report.sessionId} (${report.binding.provider}/${report.binding.api} · ${report.binding.model})`,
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
    for (const stub of turn.mechanicalToolStubs) {
      lines.push(`   tool:  ${stub}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
