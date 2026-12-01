import { Effect, Fiber } from "effect";
import { parseBackend, type AppConfig } from "@mas-chat/config";
import type { JsonObject, NormalizedEvent } from "@mas-chat/protocol";
import { SIGNAL_STATUSES } from "@mas-chat/storage";
import { runWithCliArgs, splitCliSubcommand } from "../args.js";
import { connectDaemonClient, type DaemonHttpClient } from "../daemon-client.js";
import { consoleWriter, renderEvent } from "../render.js";

const BOT_STEER_MODES = [
  "steer",
  "preempt",
  "preempt_step",
  "coalesce",
  "abort",
] as const;

export async function consumeBotTurnSse(
  client: DaemonHttpClient,
  botId: string,
  route: string,
  body: JsonObject,
): Promise<void> {
  const streamAbort = new AbortController();
  let abortRequested = false;
  let abortPromise: Promise<unknown> | undefined;
  let forceAbortFiber: Fiber.Fiber<void, never> | undefined;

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
    forceAbortFiber = Effect.runFork(
      Effect.sleep("3 seconds").pipe(
        Effect.andThen(Effect.sync(() => streamAbort.abort())),
      ),
    );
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
      } else if (frame.event === "turn_event") {
        const event = JSON.parse(frame.data) as NormalizedEvent;
        renderEvent(event, consoleWriter);
        if (event.kind === "terminal") terminalStatus = event.status;
        else if (event.kind === "error") sawStreamError = true;
      }
    }
    if (abortPromise) await abortPromise;
  } catch (error) {
    if (!abortRequested) throw error;
  } finally {
    if (forceAbortFiber) {
      await Effect.runPromise(Fiber.interrupt(forceAbortFiber));
    }
    process.removeListener("SIGINT", abortOnSignal);
    process.removeListener("SIGTERM", abortOnSignal);
  }

  if (sawStreamError || terminalStatus === "failed") {
    process.exitCode = 1;
  }
}

export async function runBotCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { sub, rest } = splitCliSubcommand(rawArgs, { groupName: "bot" });

  if (sub === "list") {
    const { asJson, noAutoStart } = runWithCliArgs(rest, (cli) => {
      const json = cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      cli.noPositionals();
      return { asJson: json, noAutoStart: noAuto };
    });
    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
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
    const p = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const backend = cli.optString("--backend");
      const model = cli.optString("--model");
      const workerBackend = cli.optString("--worker-backend");
      const workerModel = cli.optString("--worker-model");
      const displayName = cli.optString("--name");
      const maxToolRounds = cli.optInt("--max-tool-rounds", { min: 1 });
      const botId = cli.onePositional("bot-id");
      return {
        asJson,
        noAutoStart,
        botId,
        backend: backend ? parseBackend(backend) : undefined,
        model,
        workerBackend: workerBackend ? parseBackend(workerBackend) : undefined,
        workerModel,
        displayName,
        maxToolRounds,
      };
    });
    const client = await connectDaemonClient(config, {
      autoStart: !p.noAutoStart,
    });
    const res = await client.requestJson("POST", "/api/bots", {
      botId: p.botId,
      ...(p.backend ? { backend: p.backend } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.workerBackend ? { workerBackend: p.workerBackend } : {}),
      ...(p.workerModel ? { workerModel: p.workerModel } : {}),
      ...(p.displayName ? { displayName: p.displayName } : {}),
      ...(p.maxToolRounds !== undefined
        ? { maxToolRounds: p.maxToolRounds }
        : {}),
    });
    if (p.asJson) {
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
    const { botId, noAutoStart } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      return { botId: cli.onePositional("bot-id"), noAutoStart: noAuto };
    });
    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson(
      "GET",
      `/api/bots/${encodeURIComponent(botId)}`,
    );
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === "rollover") {
    const { asJson, botId, noAutoStart } = runWithCliArgs(rest, (cli) => {
      const json = cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      return {
        asJson: json,
        botId: cli.onePositional("bot-id"),
        noAutoStart: noAuto,
      };
    });
    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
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
    const { asJson, botId, noAutoStart, status } = runWithCliArgs(
      rest,
      (cli) => {
        const json = cli.flag("--json");
        const noAuto = cli.flag("--no-autostart");
        const stat = cli.optEnum("--status", SIGNAL_STATUSES);
        return {
          asJson: json,
          botId: cli.onePositional("bot-id"),
          noAutoStart: noAuto,
          status: stat,
        };
      },
    );
    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    const res = await client.requestJson(
      "GET",
      `/api/bots/${encodeURIComponent(botId)}/signals${query}`,
    );
    process.stdout.write(
      `${JSON.stringify(asJson ? res.signals : res, null, 2)}\n`,
    );
    return;
  }

  if (sub === "promote") {
    const { noAutoStart, signalId } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      const rawId = cli.onePositional("signal-id");
      const parsedId = /^[1-9]\d*$/.test(rawId) ? Number(rawId) : Number.NaN;
      if (!Number.isSafeInteger(parsedId) || parsedId < 1) {
        throw new Error(
          `signal-id must be a positive integer, received '${rawId}'`,
        );
      }
      return { noAutoStart: noAuto, signalId: parsedId };
    });
    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson(
      "POST",
      `/api/signals/${signalId}/promote`,
      {},
    );
    process.stdout.write(`${JSON.stringify(res.signal, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown bot subcommand '${sub}'`);
}

export async function runSayCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { backend, botId, model, noAutoStart, prompt } = runWithCliArgs(
    rawArgs,
    (cli) => {
      const noAuto = cli.flag("--no-autostart");
      const backendRaw = cli.optString("--backend");
      const mdl = cli.optString("--model");
      const [id, text] = cli.leadAndRestText("bot-id", "prompt");
      return {
        noAutoStart: noAuto,
        backend: backendRaw ? parseBackend(backendRaw) : undefined,
        model: mdl,
        botId: id,
        prompt: text,
      };
    },
  );
  const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
  await consumeBotTurnSse(
    client,
    botId,
    `/api/bots/${encodeURIComponent(botId)}/say`,
    {
      prompt,
      ...(backend ? { backend } : {}),
      ...(model ? { model } : {}),
    },
  );
}

export async function runSteerCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const p = runWithCliArgs(rawArgs, (cli) => {
    const noAutoStart = cli.flag("--no-autostart");
    const mode = cli.optEnum("--mode", BOT_STEER_MODES) ?? "steer";
    if (mode === "abort") {
      const [botId, reason] = cli.leadAndOptionalRestText("bot-id");
      return { noAutoStart, mode, botId, text: reason };
    }
    const [botId, text] = cli.leadAndRestText("bot-id", "steer text");
    return { noAutoStart, mode, botId, text };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !p.noAutoStart,
  });
  const encoded = encodeURIComponent(p.botId);
  const res =
    p.mode === "abort"
      ? await client.requestJson("POST", `/api/bots/${encoded}/interrupt`, {
          kind: "abort_turn",
          ...(p.text ? { reason: p.text } : {}),
        })
      : p.mode === "steer"
        ? await client.requestJson("POST", `/api/bots/${encoded}/steer`, {
            text: p.text!,
          })
        : p.mode === "preempt" || p.mode === "preempt_step"
          ? await client.requestJson("POST", `/api/bots/${encoded}/interrupt`, {
              kind: "preempt_step",
              steerPrompt: p.text!,
            })
          : await client.requestJson("POST", `/api/bots/${encoded}/interrupt`, {
              kind: "coalesce",
              mergedPrompt: p.text!,
            });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}

export async function runReviewCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const p = runWithCliArgs(rawArgs, (cli) => {
    const noAutoStart = cli.flag("--no-autostart");
    const questionOpt = cli.optString("--question");
    const refs = cli.allOptions("--ref");
    const groupId = cli.optString("--group");
    if (questionOpt !== undefined) {
      if (!questionOpt.trim()) throw new Error("--question must not be empty");
      const reviewerBotId = cli.onePositional("reviewer-bot-id");
      return { noAutoStart, reviewerBotId, question: questionOpt, refs, groupId };
    }
    const [reviewerBotId, question] = cli.leadAndRestText(
      "reviewer-bot-id",
      "question",
    );
    return { noAutoStart, reviewerBotId, question, refs, groupId };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !p.noAutoStart,
  });
  await consumeBotTurnSse(
    client,
    p.reviewerBotId,
    `/api/bots/${encodeURIComponent(p.reviewerBotId)}/review`,
    {
      question: p.question,
      refs: p.refs,
      ...(p.groupId ? { groupId: p.groupId } : {}),
    },
  );
}
