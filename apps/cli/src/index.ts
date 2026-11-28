#!/usr/bin/env node

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, parseBackend } from "@mas-chat/config";
import type {
  JsonObject,
  NormalizedEvent,
  SessionContextInspection,
} from "@mas-chat/protocol";
import { migrateV3ToV4 } from "@mas-chat/storage";
import {
  assertNoUnknownFlags,
  requireText,
  takeAllOptions,
  takeEnumOption,
  takeFlag,
  takeNonNegativeIntOption,
  takeOption,
  takePositiveIntOption,
} from "./args.js";
import {
  connectDaemonClient,
  readDiscoveredDaemon,
  startDetachedDaemon,
} from "./daemon-client.js";
import {
  formatContextInspectionReport,
  printableConfig,
  USAGE,
} from "./format.js";
import { consoleWriter, renderEvent } from "./render.js";

const DAEMON_ENTRY_PATH = fileURLToPath(
  new URL("../../daemon/dist/index.js", import.meta.url),
);

async function consumeBotTurnSse(
  client: Awaited<ReturnType<typeof connectDaemonClient>>,
  botId: string,
  route: string,
  body: JsonObject,
): Promise<void> {
  const streamAbort = new AbortController();
  let abortRequested = false;
  let abortPromise: Promise<unknown> | undefined;
  let forceAbortTimer: ReturnType<typeof setTimeout> | undefined;

  const abortOnSignal = () => {
    if (abortRequested) {
      streamAbort.abort();
      return;
    }
    abortRequested = true;
    abortPromise = client
      .requestJson("POST", `/api/bots/${encodeURIComponent(botId)}/interrupt`, {
        kind: "abort_turn",
        reason: "cli_sigint",
      })
      .catch(() => undefined);
    forceAbortTimer = setTimeout(() => {
      streamAbort.abort();
    }, 3_000);
    forceAbortTimer.unref();
  };

  process.on("SIGINT", abortOnSignal);
  process.on("SIGTERM", abortOnSignal);

  let terminalStatus: string | undefined;
  let sawStreamError = false;
  try {
    for await (const frame of client.streamSse("POST", route, {
      body,
      signal: streamAbort.signal,
    })) {
      if (frame.event === "turn_started") {
        const meta = JSON.parse(frame.data) as {
          botId: string;
          epochId: string;
          turnId: string;
        };
        process.stderr.write(
          `[bot ${meta.botId} epoch ${meta.epochId} turn ${meta.turnId}]\n`,
        );
        continue;
      }
      if (frame.event === "turn_event") {
        const event = JSON.parse(frame.data) as NormalizedEvent;
        renderEvent(event, consoleWriter);
        if (event.kind === "terminal") {
          terminalStatus = event.status;
        } else if (event.kind === "error") {
          sawStreamError = true;
        }
      }
    }
    if (abortPromise) {
      await abortPromise;
    }
  } catch (error) {
    if (!abortRequested) {
      throw error;
    }
  } finally {
    if (forceAbortTimer) {
      clearTimeout(forceAbortTimer);
    }
    process.removeListener("SIGINT", abortOnSignal);
    process.removeListener("SIGTERM", abortOnSignal);
  }

  if (sawStreamError || terminalStatus === "failed") {
    process.exitCode = 1;
  }
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return;
  }

  const args = [...rest];
  const config = loadConfig();

  if (command === "config") {
    assertNoUnknownFlags(args);
    process.stdout.write(`${JSON.stringify(printableConfig(config), null, 2)}\n`);
    return;
  }

  if (command === "migrate") {
    const asJson = takeFlag(args, "--json");
    assertNoUnknownFlags(args);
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
    return;
  }

  if (command === "daemon") {
    const sub = args.shift() ?? "status";
    const asJson = takeFlag(args, "--json");

    if (sub === "start") {
      const foreground = takeFlag(args, "--foreground");
      assertNoUnknownFlags(args);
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
      assertNoUnknownFlags(args);
      const discovered = await readDiscoveredDaemon(config);
      if (!discovered) {
        process.stdout.write("Daemon is not running.\n");
        return;
      }
      const client = await connectDaemonClient(config, { autoStart: false });
      await client.requestJson("POST", "/api/shutdown", {});
      for (let i = 0; i < 40; i++) {
        if (!(await readDiscoveredDaemon(config))) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      process.stdout.write("Daemon stopped.\n");
      return;
    }

    if (sub === "status") {
      assertNoUnknownFlags(args);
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
      const strategy =
        takeEnumOption(args, "--strategy", ["attach_or_cancel", "cancel_all"] as const) ??
        "attach_or_cancel";
      assertNoUnknownFlags(args);
      const client = await connectDaemonClient(config);
      const res = await client.requestJson("POST", "/api/reconcile", {
        strategy,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    throw new Error(`Unknown daemon subcommand '${sub}'`);
  }

  const noAutoStart = takeFlag(args, "--no-autostart");
  const client = await connectDaemonClient(config, {
    autoStart: !noAutoStart,
  });

  if (command === "bot") {
    const sub = args.shift();
    const asJson = takeFlag(args, "--json");

    if (sub === "list") {
      assertNoUnknownFlags(args);
      const res = await client.requestJson("GET", "/api/bots");
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res.bots, null, 2)}\n`);
      } else {
        for (const b of (res.bots as Array<Record<string, unknown>>) ?? []) {
          const binding = b.binding as { model: string; provider: string };
          process.stdout.write(
            `${String(b.botId)}  ${binding.provider}/${binding.model}  status=${String(b.status)}  epoch=${String(b.activeEpochId ?? "none")}\n`,
          );
        }
      }
      return;
    }

    if (sub === "ensure" || sub === "add") {
      const backend = takeOption(args, "--backend");
      const model = takeOption(args, "--model");
      const workerBackend = takeOption(args, "--worker-backend");
      const workerModel = takeOption(args, "--worker-model");
      const displayName = takeOption(args, "--name");
      assertNoUnknownFlags(args);
      const botId = requireText(args.slice(0, 1), "bot-id");
      const res = await client.requestJson("POST", "/api/bots", {
        botId,
        ...(backend ? { backend: parseBackend(backend) } : {}),
        ...(model ? { model } : {}),
        ...(workerBackend ? { workerBackend: parseBackend(workerBackend) } : {}),
        ...(workerModel ? { workerModel } : {}),
        ...(displayName ? { displayName } : {}),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res.bot, null, 2)}\n`);
      } else {
        const bot = res.bot as { activeEpochId?: string; botId: string };
        process.stdout.write(
          `Bot '${bot.botId}' ready (epoch=${bot.activeEpochId ?? "none"})\n`,
        );
      }
      return;
    }

    if (sub === "show") {
      assertNoUnknownFlags(args);
      const botId = requireText(args.slice(0, 1), "bot-id");
      const res = await client.requestJson(
        "GET",
        `/api/bots/${encodeURIComponent(botId)}`,
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (sub === "rollover") {
      assertNoUnknownFlags(args);
      const botId = requireText(args.slice(0, 1), "bot-id");
      const res = await client.requestJson(
        "POST",
        `/api/bots/${encodeURIComponent(botId)}/rollover`,
        {},
      );
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res.epoch, null, 2)}\n`);
      } else {
        const ep = res.epoch as { epochId: string; seq: number };
        process.stdout.write(
          `Rolled over '${botId}' to epoch ${ep.epochId} (seq=${ep.seq})\n`,
        );
      }
      return;
    }

    if (sub === "signals") {
      const status = takeEnumOption(
        args,
        "--status",
        ["pending", "staged", "consumed"] as const,
      );
      assertNoUnknownFlags(args);
      const botId = requireText(args.slice(0, 1), "bot-id");
      const query = status ? `?status=${encodeURIComponent(status)}` : "";
      const res = await client.requestJson(
        "GET",
        `/api/bots/${encodeURIComponent(botId)}/signals${query}`,
      );
      process.stdout.write(`${JSON.stringify(asJson ? res.signals : res, null, 2)}\n`);
      return;
    }

    if (sub === "promote") {
      assertNoUnknownFlags(args);
      const rawId = requireText(args.slice(0, 1), "signal-id");
      const signalId = Number(rawId);
      if (!Number.isSafeInteger(signalId) || signalId < 1) {
        throw new Error(`signal-id must be a positive integer, received '${rawId}'`);
      }
      const res = await client.requestJson(
        "POST",
        `/api/signals/${signalId}/promote`,
        {},
      );
      process.stdout.write(`${JSON.stringify(res.signal, null, 2)}\n`);
      return;
    }

    throw new Error(`Unknown bot subcommand '${String(sub)}'`);
  }

  if (command === "say") {
    const backend = takeOption(args, "--backend");
    const model = takeOption(args, "--model");
    const botId = args.shift();
    if (!botId) throw new Error("bot-id is required");
    const prompt = requireText(args, "prompt");
    await consumeBotTurnSse(
      client,
      botId,
      `/api/bots/${encodeURIComponent(botId)}/say`,
      {
        prompt,
        ...(backend ? { backend: parseBackend(backend) } : {}),
        ...(model ? { model } : {}),
      },
    );
    return;
  }

  if (command === "steer") {
    const mode =
      takeEnumOption(
        args,
        "--mode",
        ["steer", "preempt", "preempt_step", "coalesce", "abort"] as const,
      ) ?? "steer";
    const botId = args.shift();
    if (!botId) throw new Error("bot-id is required");

    if (mode === "abort") {
      const res = await client.requestJson(
        "POST",
        `/api/bots/${encodeURIComponent(botId)}/interrupt`,
        { kind: "abort_turn" },
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    const text = requireText(args, "steer text");
    if (mode === "steer") {
      const res = await client.requestJson(
        "POST",
        `/api/bots/${encodeURIComponent(botId)}/steer`,
        { text },
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    if (mode === "preempt" || mode === "preempt_step") {
      const res = await client.requestJson(
        "POST",
        `/api/bots/${encodeURIComponent(botId)}/interrupt`,
        { kind: "preempt_step", steerPrompt: text },
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    const res = await client.requestJson(
      "POST",
      `/api/bots/${encodeURIComponent(botId)}/interrupt`,
      { kind: "coalesce", mergedPrompt: text },
    );
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (command === "review") {
    const questionOpt = takeOption(args, "--question");
    const refs = takeAllOptions(args, "--ref");
    const groupId = takeOption(args, "--group");
    const reviewerBotId = args.shift();
    if (!reviewerBotId) throw new Error("reviewer-bot-id is required");
    const question = questionOpt ?? requireText(args, "question");
    await consumeBotTurnSse(
      client,
      reviewerBotId,
      `/api/bots/${encodeURIComponent(reviewerBotId)}/review`,
      {
        question,
        refs,
        ...(groupId ? { groupId } : {}),
      },
    );
    return;
  }

  if (command === "job") {
    const sub = args.shift();
    const asJson = takeFlag(args, "--json");

    if (sub === "spawn") {
      const ownerBotId = takeOption(args, "--bot");
      const backend = takeOption(args, "--backend");
      const model = takeOption(args, "--model");
      const refs = takeAllOptions(args, "--ref");
      const rubricRefs = takeAllOptions(args, "--rubric");
      const deliveryPolicy = takeEnumOption(
        args,
        "--policy",
        ["notify", "stage_silent"] as const,
      );
      const visibility = takeEnumOption(
        args,
        "--visibility",
        ["standard", "isolated"] as const,
      );
      const groupId = takeOption(args, "--group");
      const wait = takeFlag(args, "--wait");
      const objective = requireText(args, "objective");
      const res = await client.requestJson("POST", "/api/jobs", {
        objective,
        refs,
        rubricRefs,
        wait,
        ...(ownerBotId ? { ownerBotId } : {}),
        ...(backend ? { backend: parseBackend(backend) } : {}),
        ...(model ? { model } : {}),
        ...(deliveryPolicy ? { deliveryPolicy } : {}),
        ...(visibility ? { visibility } : {}),
        ...(groupId ? { groupId } : {}),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res.job, null, 2)}\n`);
      } else {
        const job = res.job as {
          deliverableSummary?: string;
          jobId: string;
          status: string;
        };
        process.stdout.write(
          `Job ${job.jobId} [${job.status}]${job.deliverableSummary ? ` — ${job.deliverableSummary}` : ""}\n`,
        );
      }
      return;
    }

    if (sub === "list") {
      const status = takeEnumOption(
        args,
        "--status",
        ["queued", "running", "blocked", "completed", "failed", "cancelled"] as const,
      );
      const ownerBotId = takeOption(args, "--bot");
      assertNoUnknownFlags(args);
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (ownerBotId) params.set("ownerBotId", ownerBotId);
      const qs = params.toString() ? `?${params.toString()}` : "";
      const res = await client.requestJson("GET", `/api/jobs${qs}`);
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res.jobs, null, 2)}\n`);
      } else {
        for (const j of (res.jobs as Array<Record<string, unknown>>) ?? []) {
          process.stdout.write(
            `${String(j.jobId)}  [${String(j.status)}]  owner=${String(j.ownerBotId ?? "-")}  ${String(j.deliverableSummary ?? "")}\n`,
          );
        }
      }
      return;
    }

    if (sub === "show") {
      const wait = takeFlag(args, "--wait");
      assertNoUnknownFlags(args);
      const jobId = requireText(args.slice(0, 1), "job-id");
      const res = await client.requestJson(
        "GET",
        `/api/jobs/${encodeURIComponent(jobId)}${wait ? "?wait=1" : ""}`,
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (sub === "steer") {
      const mode =
        takeEnumOption(args, "--mode", ["steer", "preempt_step"] as const) ??
        "steer";
      const jobId = args.shift();
      if (!jobId) throw new Error("job-id is required");
      const message = requireText(args, "message");
      const res = await client.requestJson(
        "POST",
        `/api/jobs/${encodeURIComponent(jobId)}/steer`,
        { message, mode },
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (sub === "cancel") {
      assertNoUnknownFlags(args);
      const jobId = requireText(args.slice(0, 1), "job-id");
      const res = await client.requestJson(
        "POST",
        `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
        {},
      );
      process.stdout.write(`${JSON.stringify(asJson ? res.job : res, null, 2)}\n`);
      return;
    }

    if (sub === "disposition") {
      assertNoUnknownFlags(args);
      const jobId = args.shift();
      const disposition = args.shift();
      if (
        !jobId ||
        (disposition !== "adopted" &&
          disposition !== "dismissed" &&
          disposition !== "archived")
      ) {
        throw new Error(
          "job-id and disposition (adopted|dismissed|archived) are required",
        );
      }
      const res = await client.requestJson(
        "POST",
        `/api/jobs/${encodeURIComponent(jobId)}/disposition`,
        { disposition },
      );
      process.stdout.write(`${JSON.stringify(asJson ? res.job : res, null, 2)}\n`);
      return;
    }

    throw new Error(`Unknown job subcommand '${String(sub)}'`);
  }

  if (command === "board") {
    const sub = args.shift() ?? "show";
    const asJson = takeFlag(args, "--json");

    if (sub === "show") {
      assertNoUnknownFlags(args);
      const res = await client.requestJson("GET", "/api/board");
      const board = res.board as { content: string; revision: number };
      if (asJson) {
        process.stdout.write(`${JSON.stringify(board, null, 2)}\n`);
      } else {
        process.stdout.write(`[BOARD.md rev=${board.revision}]\n${board.content}`);
        if (!board.content.endsWith("\n")) process.stdout.write("\n");
      }
      return;
    }

    if (sub === "patch") {
      const section = takeOption(args, "--section");
      const sectionContent = takeOption(args, "--content");
      const deleteSection = takeOption(args, "--delete");
      const fullContent = takeOption(args, "--full");
      const baseRevision = takeNonNegativeIntOption(args, "--base-rev");
      assertNoUnknownFlags(args);
      const res = await client.requestJson("POST", "/api/board/patch", {
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(section ? { section } : {}),
        ...(sectionContent !== undefined ? { sectionContent } : {}),
        ...(deleteSection ? { deleteSection } : {}),
        ...(fullContent !== undefined ? { content: fullContent } : {}),
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (sub === "archive") {
      const section = takeOption(args, "--section");
      if (!section) throw new Error("--section is required for board archive");
      const summaryNote = takeOption(args, "--summary");
      const baseRevision = takeNonNegativeIntOption(args, "--base-rev");
      assertNoUnknownFlags(args);
      const res = await client.requestJson("POST", "/api/board/archive", {
        section,
        ...(summaryNote ? { summaryNote } : {}),
        ...(baseRevision !== undefined ? { baseRevision } : {}),
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    throw new Error(`Unknown board subcommand '${sub}'`);
  }

  if (command === "memory") {
    const sub = args.shift() ?? "index";
    const asJson = takeFlag(args, "--json");

    if (sub === "index") {
      assertNoUnknownFlags(args);
      const res = await client.requestJson("GET", "/api/memory/index");
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (sub === "read") {
      const startLine = takePositiveIntOption(args, "--start");
      const endLine = takePositiveIntOption(args, "--end");
      assertNoUnknownFlags(args);
      const relPath = requireText(args.slice(0, 1), "path");
      const params = new URLSearchParams({ path: relPath });
      if (startLine !== undefined) params.set("startLine", String(startLine));
      if (endLine !== undefined) params.set("endLine", String(endLine));
      const res = await client.requestJson(
        "GET",
        `/api/memory/read?${params.toString()}`,
      );
      if (asJson) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`${String(res.content ?? "")}\n`);
      }
      return;
    }

    if (sub === "search") {
      const scope =
        takeEnumOption(args, "--scope", ["all", "memory", "transcripts"] as const) ??
        "all";
      const query = requireText(args, "query");
      const res = await client.requestJson("POST", "/api/memory/search", {
        queries: [query],
        scope,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (sub === "note") {
      const category =
        takeEnumOption(
          args,
          "--category",
          ["user", "feedback", "project", "reference"] as const,
        ) ?? "project";
      const slug = takeOption(args, "--slug") ?? "cli-note";
      const content = requireText(args, "note content");
      const res = await client.requestJson("POST", "/api/memory/note", {
        category,
        slug,
        content,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (sub === "write") {
      const relPath = args.shift();
      if (!relPath) throw new Error("memory path is required");
      const content = requireText(args, "content");
      const res = await client.requestJson("POST", "/api/memory/write", {
        path: relPath,
        content,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    throw new Error(`Unknown memory subcommand '${sub}'`);
  }

  if (command === "dream") {
    const asJson = takeFlag(args, "--json");
    const force = takeFlag(args, "--force");
    const backend = takeOption(args, "--backend");
    const model = takeOption(args, "--model");
    assertNoUnknownFlags(args);
    const res = await client.requestJson("POST", "/api/dream", {
      force,
      ...(backend ? { backend: parseBackend(backend) } : {}),
      ...(model ? { model } : {}),
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Dream ${String(res.dreamId)} completed (snapshot=${String(res.snapshotId)}, modified=${((res.modifiedFiles as string[]) ?? []).join(",") || "none"}, removedInbox=${((res.removedInboxNotes as string[]) ?? []).length})\n`,
      );
    }
    return;
  }

  if (command === "recall") {
    const asJson = takeFlag(args, "--json");
    const offset = takeNonNegativeIntOption(args, "--offset");
    const limit = takePositiveIntOption(args, "--limit");
    assertNoUnknownFlags(args);
    const ref = requireText(args.slice(0, 1), "entity-ref");
    const res = await client.requestJson("POST", "/api/recall", {
      ref,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`${String(res.content ?? "")}\n`);
    }
    return;
  }

  if (command === "inspect") {
    const asJson = takeFlag(args, "--json");
    const head = takeOption(args, "--head");
    const foldTrigger = takeOption(args, "--fold-trigger");
    assertNoUnknownFlags(args);
    const target = requireText(args.slice(0, 1), "target-id");
    const params = new URLSearchParams();
    if (head) params.set("head", head);
    if (foldTrigger) params.set("foldTrigger", foldTrigger);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const res = await client.requestJson(
      "GET",
      `/api/inspect/${encodeURIComponent(target)}${qs}`,
    );
    const report = res.report as unknown as SessionContextInspection;
    process.stdout.write(
      asJson
        ? `${JSON.stringify(report, null, 2)}\n`
        : formatContextInspectionReport(report),
    );
    return;
  }

  if (command === "search") {
    const asJson = takeFlag(args, "--json");
    const sessionId = takeOption(args, "--session");
    const query = requireText(args, "query");
    const params = new URLSearchParams({ q: query });
    if (sessionId) params.set("sessionId", sessionId);
    const res = await client.requestJson(
      "GET",
      `/api/search?${params.toString()}`,
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res.hits, null, 2)}\n`);
    } else {
      for (const hit of (res.hits as Array<Record<string, unknown>>) ?? []) {
        const snippet = String(hit.userText || hit.assistantText || "")
          .replace(/\s+/g, " ")
          .slice(0, 96);
        process.stdout.write(
          `${String(hit.sessionId)}  turn=${String(hit.turnId)}  ${snippet}\n`,
        );
      }
    }
    return;
  }

  if (command === "events") {
    const afterSeq = takeNonNegativeIntOption(args, "--after") ?? 0;
    const botId = takeOption(args, "--bot");
    const jobId = takeOption(args, "--job");
    const limit = takePositiveIntOption(args, "--limit") ?? Infinity;
    assertNoUnknownFlags(args);
    const params = new URLSearchParams({ afterSeq: String(afterSeq) });
    if (botId) params.set("botId", botId);
    if (jobId) params.set("jobId", jobId);

    let count = 0;
    for await (const frame of client.streamSse(
      "GET",
      `/api/events?${params.toString()}`,
    )) {
      process.stdout.write(`${frame.data}\n`);
      count += 1;
      if (count >= limit) break;
    }
    return;
  }

  throw new Error(`Unknown command '${command}'\n\n${USAGE}`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `Error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
