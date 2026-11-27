#!/usr/bin/env node

import { createBackendRegistry } from "@mas-chat/backends";
import {
  acquireDataDirectoryLease,
  SessionService,
} from "@mas-chat/application";
import {
  conversationPolicy,
  loadConfig,
  parseBackend,
  publicConfig,
  sessionBinding,
  type AppConfig,
} from "@mas-chat/config";
import type { SessionContextInspection, TokenUsage } from "@mas-chat/protocol";
import { SessionStore } from "@mas-chat/storage";
import { consoleWriter, renderEvent } from "./render.js";

const USAGE = `MAS Chat

Usage:
  mas-chat new [--backend openai|gemini] <prompt>
  mas-chat continue <session-id> <prompt>
  mas-chat retry <session-id> <turn-id>
  mas-chat edit <session-id> <turn-id> <prompt>
  mas-chat fork <session-id> <turn-id> <prompt>
  mas-chat attach <session-id>
  mas-chat cancel <session-id>
  mas-chat sessions [--provider openai|gemini] [--archived] [--json]
  mas-chat search <query> [--session <session-id>] [--archived] [--json]
  mas-chat inspect <session-id> [--head <turn-id>] [--fold-trigger <chars|off>] [--json]
  mas-chat config

Configuration:
  Loads .env from the current directory.
  Precedence: .env > process/system environment > defaults.
  See .env.example for every supported setting.
`;

const READ_ONLY_COMMANDS = new Set(["sessions", "search", "inspect"]);

function requireText(parts: string[], label: string): string {
  const text = parts.join(" ").trim();
  if (text === "") {
    throw new Error(`${label} is required`);
  }
  return text;
}

function sessionService(store: SessionStore, config: AppConfig) {
  const backends = createBackendRegistry(store, config);
  const service = new SessionService(
    store,
    (binding) => backends.get(binding),
    () => conversationPolicy(config),
  );
  return { backends, service };
}

function printableConfig(config: AppConfig) {
  const prompt = config.readPrompt();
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
    locked: {
      stream: true,
      openai: { store: false },
      gemini: { store: true, background: true },
    },
  };
}

function formatTokenUsageInline(usage: TokenUsage): string {
  const uncached = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const hitPct =
    usage.inputTokens > 0
      ? `${((usage.cachedInputTokens / usage.inputTokens) * 100).toFixed(1)}%`
      : "0.0%";
  const toolPart =
    usage.toolUseTokens > 0 ? `, tool=${usage.toolUseTokens.toLocaleString()}` : "";
  return `in=${usage.inputTokens.toLocaleString()} (cached=${usage.cachedInputTokens.toLocaleString()} [${hitPct}], uncached=${uncached.toLocaleString()}), reason=${usage.reasoningTokens.toLocaleString()}, out=${usage.visibleOutputTokens.toLocaleString()}${toolPart}, total=${usage.totalTokens.toLocaleString()}`;
}

function formatContextInspectionReport(report: SessionContextInspection): string {
  const { billing } = report;
  const lines: string[] = [
    `Session:      ${report.sessionId} (${report.binding.provider}/${report.binding.api} · ${report.binding.model})`,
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

function takeFlag(argv: string[], flag: string): boolean {
  const idx = argv.indexOf(flag);
  if (idx === -1) return false;
  argv.splice(idx, 1);
  return true;
}

function takeOption(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1) return undefined;
  const value = argv[idx + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  argv.splice(idx, 2);
  return value;
}

async function render(
  stream: AsyncIterable<Parameters<typeof renderEvent>[0]>,
) {
  for await (const event of stream) {
    renderEvent(event, consoleWriter);
  }
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help") {
    process.stdout.write(USAGE);
    return;
  }

  const args = [...rest];
  const config = loadConfig();
  if (command === "config") {
    process.stdout.write(
      `${JSON.stringify(printableConfig(config), null, 2)}\n`,
    );
    return;
  }

  const store = new SessionStore(config.dataDirectory);
  const { backends, service } = sessionService(store, config);

  // Read-only diagnostic/query commands run concurrently via SQLite WAL without stealing the write lease.
  if (READ_ONLY_COMMANDS.has(command)) {
    try {
      const asJson = takeFlag(args, "--json");
      if (command === "sessions") {
        const includeArchived = takeFlag(args, "--archived");
        const rawProvider = takeOption(args, "--provider");
        const items = await service.querySessions({
          includeArchived,
          ...(rawProvider === undefined
            ? {}
            : { provider: parseBackend(rawProvider) }),
        });
        if (asJson) {
          process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
        } else {
          for (const item of items) {
            const tag = item.archived ? "[archived] " : "";
            const label = item.title ?? item.preview ?? "(untitled)";
            process.stdout.write(
              `${item.sessionId}  ${item.binding.provider}/${item.binding.model}  ${item.status}  ${item.updatedAt}  ${tag}${label}\n`,
            );
          }
        }
        return;
      }

      if (command === "search") {
        const includeArchived = takeFlag(args, "--archived");
        const sessionId = takeOption(args, "--session");
        const query = requireText(args, "query");
        const hits = await service.searchTurns(query, {
          includeArchived,
          ...(sessionId === undefined ? {} : { sessionId }),
        });
        if (asJson) {
          process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
        } else {
          for (const hit of hits) {
            const snippet = (hit.userText || hit.assistantText)
              .replace(/\s+/g, " ")
              .slice(0, 96);
            process.stdout.write(
              `${hit.sessionId}  turn=${hit.turnId}  [${hit.binding.provider}]  ${hit.title ?? ""}\n  ${snippet}\n`,
            );
          }
        }
        return;
      }

      if (command === "inspect") {
        const headTurnId = takeOption(args, "--head");
        const rawTrigger = takeOption(args, "--fold-trigger");
        let foldOverride: { foldTriggerChars: number | null } | undefined;
        if (rawTrigger !== undefined) {
          if (["off", "none", "0", "false"].includes(rawTrigger.toLowerCase())) {
            foldOverride = { foldTriggerChars: null };
          } else {
            const parsed = Number(rawTrigger);
            if (!Number.isSafeInteger(parsed) || parsed < 1) {
              throw new Error("--fold-trigger must be a positive integer or 'off'");
            }
            foldOverride = { foldTriggerChars: parsed };
          }
        }
        const sessionId = requireText(args.slice(0, 1), "session-id");
        const report = await service.inspectContext(sessionId, {
          ...(headTurnId === undefined ? {} : { headTurnId }),
          ...foldOverride,
        });
        process.stdout.write(
          asJson
            ? `${JSON.stringify(report, null, 2)}\n`
            : formatContextInspectionReport(report),
        );
        return;
      }
    } finally {
      backends.close();
      store.close();
    }
  }

  const releaseLease = await acquireDataDirectoryLease(
    config.dataDirectory,
    () => store.ensureFormat(),
  );
  let activeSessionId: string | undefined;
  const stop = () => {
    if (activeSessionId)
      void service.cancel(activeSessionId).catch(() => {
        process.stderr.write("Could not stop the current turn cleanly.\n");
      });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    await service.reconcileInterruptedSessions();
    if (command === "new") {
      let provider;
      if (args[0] === "--backend") {
        if (!args[1]) throw new Error("--backend requires openai or gemini");
        provider = parseBackend(args.splice(0, 2)[1]!);
      }
      const prompt = requireText(args, "prompt");
      const sessionId = await service.createSession(
        sessionBinding(config, provider),
      );
      activeSessionId = sessionId;
      process.stderr.write(`[session ${sessionId}]\n`);
      await render(await service.continueSession(sessionId, prompt));
      return;
    }

    if (command === "continue") {
      const [sessionId, ...promptParts] = args;
      if (sessionId === undefined) {
        throw new Error("session-id is required");
      }
      const prompt = requireText(promptParts, "prompt");
      activeSessionId = sessionId;
      await render(await service.continueSession(sessionId, prompt));
      return;
    }

    if (["retry", "edit", "fork"].includes(command)) {
      const [sessionId, turnId, ...parts] = args;
      if (!sessionId || !turnId)
        throw new Error("session-id and turn-id are required");
      activeSessionId = sessionId;
      if (command === "retry")
        await render(await service.retryTurn(sessionId, turnId));
      else if (command === "edit")
        await render(
          await service.editTurn(
            sessionId,
            turnId,
            requireText(parts, "prompt"),
          ),
        );
      else {
        const fork = await service.forkTurn(
          sessionId,
          turnId,
          requireText(parts, "prompt"),
        );
        activeSessionId = fork.sessionId;
        process.stderr.write(`[session ${fork.sessionId}]\n`);
        await render(fork.events);
      }
      return;
    }

    if (command === "attach") {
      const sessionId = requireText(args.slice(0, 1), "session-id");
      activeSessionId = sessionId;
      await render(await service.attach(sessionId));
      return;
    }

    if (command === "cancel") {
      const sessionId = requireText(args.slice(0, 1), "session-id");
      renderEvent(await service.cancel(sessionId), consoleWriter);
      return;
    }

    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    backends.close();
    store.close();
    await releaseLease();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `Error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
