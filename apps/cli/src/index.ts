#!/usr/bin/env node

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "@mas-chat/config";
import {
  runBoardCommand,
  runDreamCommand,
  runMemoryCommand,
} from "./commands/board-memory-cmd.js";
import {
  runBotCommand,
  runReviewCommand,
  runSayCommand,
  runSteerCommand,
} from "./commands/bot-cmd.js";
import {
  runConfigCommand,
  runDaemonCommand,
  runMigrateCommand,
} from "./commands/daemon-cmd.js";
import { runJobCommand } from "./commands/job-cmd.js";
import {
  runEventsCommand,
  runInspectCommand,
  runRecallCommand,
  runSearchCommand,
} from "./commands/query-cmd.js";
import { USAGE } from "./format.js";

export async function runCliMain(
  argv: readonly string[],
  configOverride?: AppConfig,
): Promise<void> {
  const [command, ...rest] = argv;
  if (
    !command ||
    command === "help" ||
    command === "--help" ||
    command === "-h"
  ) {
    process.stdout.write(USAGE);
    return;
  }

  const config = configOverride ?? loadConfig();

  switch (command) {
    case "config":
      runConfigCommand(config, rest);
      return;
    case "migrate":
      await runMigrateCommand(config, rest);
      return;
    case "daemon":
      await runDaemonCommand(config, rest);
      return;
    case "bot":
      await runBotCommand(config, rest);
      return;
    case "say":
      await runSayCommand(config, rest);
      return;
    case "steer":
      await runSteerCommand(config, rest);
      return;
    case "review":
      await runReviewCommand(config, rest);
      return;
    case "job":
      await runJobCommand(config, rest);
      return;
    case "board":
      await runBoardCommand(config, rest);
      return;
    case "memory":
      await runMemoryCommand(config, rest);
      return;
    case "dream":
      await runDreamCommand(config, rest);
      return;
    case "recall":
      await runRecallCommand(config, rest);
      return;
    case "inspect":
      await runInspectCommand(config, rest);
      return;
    case "search":
      await runSearchCommand(config, rest);
      return;
    case "events":
      await runEventsCommand(config, rest);
      return;
    default:
      throw new Error(`Unknown command '${command}'\n\n${USAGE}`);
  }
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  safeRealpath(invokedPath) === safeRealpath(fileURLToPath(import.meta.url))
) {
  runCliMain(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
