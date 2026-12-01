#!/usr/bin/env node

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "@mas-chat/config";
import {
  runBoardCommand,
  runMemoryCommand,
} from "./commands/board-memory-cmd.js";
import {
  runConfigCommand,
  runDaemonCommand,
} from "./commands/daemon-cmd.js";
import {
  runEventsCommand,
  runInspectCommand,
  runRecallCommand,
  runSearchCommand,
  runUsageCommand,
} from "./commands/query-cmd.js";
import { runSayCommand, runThreadCommand } from "./commands/thread-cmd.js";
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
    case "daemon":
      await runDaemonCommand(config, rest);
      return;
    case "thread":
      await runThreadCommand(config, rest);
      return;
    case "say":
      await runSayCommand(config, rest);
      return;
    case "board":
      await runBoardCommand(config, rest);
      return;
    case "memory":
      await runMemoryCommand(config, rest);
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
    case "usage":
      await runUsageCommand(config, rest);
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
