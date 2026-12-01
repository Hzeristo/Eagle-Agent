import { spawn } from "node:child_process";
import { Effect } from "effect";
import type { AppConfig } from "@mas-chat/config";
import { migrateV3ToV4 } from "@mas-chat/storage";
import { runWithCliArgs, splitCliSubcommand } from "../args.js";
import {
  connectDaemonClient,
  DAEMON_ENTRY_PATH,
  readDiscoveredDaemon,
  startDetachedDaemon,
} from "../daemon-client.js";
import { printableConfig } from "../format.js";

const RECONCILE_STRATEGIES = ["attach_or_cancel", "cancel_all"] as const;

export function runConfigCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): void {
  runWithCliArgs(rawArgs, (cli) => {
    cli.noPositionals();
  });
  process.stdout.write(`${JSON.stringify(printableConfig(config), null, 2)}\n`);
}

export async function runMigrateCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { asJson } = runWithCliArgs(rawArgs, (cli) => {
    const json = cli.flag("--json");
    cli.noPositionals();
    return { asJson: json };
  });

  const live = await readDiscoveredDaemon(config);
  if (live) {
    throw new Error(
      `Stop the running daemon (${live.baseUrl}) with 'mas-chat daemon stop' before migrating.`,
    );
  }
  const result = await migrateV3ToV4(config.dataDirectory, {
    defaultBotMaxToolRounds: config.daemon.botMaxToolRounds,
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Migration (${result.alreadyV4 ? "already-v4" : "applied"}): bots=${result.createdBotIds.join(",") || "none"}, epochs=${result.migratedEpochs}, turns=${result.migratedTurns}\n`,
    );
  }
}

export async function runDaemonCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { sub, rest } = splitCliSubcommand(rawArgs, {
    defaultSubcommand: "status",
    groupName: "daemon",
  });

  if (sub === "start") {
    const { asJson, foreground } = runWithCliArgs(rest, (cli) => {
      const json = cli.flag("--json");
      const fg = cli.flag("--foreground");
      cli.noPositionals();
      return { asJson: json, foreground: fg };
    });

    if (foreground) {
      const fg = spawn(
        process.execPath,
        ["--use-env-proxy", DAEMON_ENTRY_PATH],
        { stdio: "inherit", env: process.env },
      );
      await new Promise<void>((resolve, reject) => {
        fg.once("error", reject);
        fg.once("exit", (code) => {
          process.exitCode = code ?? 0;
          resolve();
        });
      });
      return;
    }

    const endpoint = await startDetachedDaemon(config);
    if (asJson) {
      process.stdout.write(`${JSON.stringify(endpoint, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Daemon running at ${endpoint.baseUrl} (pid=${String(endpoint.pid ?? "unknown")})\n`,
      );
    }
    return;
  }

  if (sub === "stop") {
    runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      cli.noPositionals();
    });

    const discovered = await readDiscoveredDaemon(config);
    if (!discovered) {
      process.stdout.write("Daemon is not running.\n");
      return;
    }
    const client = await connectDaemonClient(config, { autoStart: false });
    await client.requestJson("POST", "/api/shutdown", {});
    for (let i = 0; i < 40; i += 1) {
      if (!(await readDiscoveredDaemon(config))) break;
      await Effect.runPromise(Effect.sleep("50 millis"));
    }
    process.stdout.write("Daemon stopped.\n");
    return;
  }

  if (sub === "status") {
    const { asJson } = runWithCliArgs(rest, (cli) => {
      const json = cli.flag("--json");
      cli.noPositionals();
      return { asJson: json };
    });

    const discovered = await readDiscoveredDaemon(config);
    if (!discovered) {
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ running: false }, null, 2)}\n`);
      } else {
        process.stdout.write("Daemon is not running.\n");
      }
      return;
    }
    const client = await connectDaemonClient(config, { autoStart: false });
    const status = await client.requestJson("GET", "/api/status");
    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ running: true, baseUrl: discovered.baseUrl, ...status }, null, 2)}\n`,
      );
    } else {
      const bots = (status.bots as unknown[]) ?? [];
      const jobs = (status.jobs as unknown[]) ?? [];
      process.stdout.write(
        `Daemon: ${discovered.baseUrl} (pid=${String(status.pid)}, boardRev=${String(status.boardRevision)}, bots=${bots.length}, jobs=${jobs.length}, dailyWorkerUsd=$${Number(status.dailyBackgroundCostUsd ?? 0).toFixed(4)})\n`,
      );
    }
    return;
  }

  if (sub === "reconcile") {
    const { noAutoStart, strategy } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      const strat =
        cli.optEnum("--strategy", RECONCILE_STRATEGIES) ?? "attach_or_cancel";
      cli.noPositionals();
      return { noAutoStart: noAuto, strategy: strat };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !noAutoStart,
    });
    const res = await client.requestJson("POST", "/api/reconcile", {
      strategy,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown daemon subcommand '${sub}'`);
}
