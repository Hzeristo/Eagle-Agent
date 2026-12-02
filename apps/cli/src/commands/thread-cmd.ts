import { randomUUID } from "node:crypto";
import { parseBackend, type AppConfig } from "@mas-chat/config";
import {
  assertEntityRef,
  assertSafeId,
  BUSY_SUBMIT_POLICIES,
  CellState,
  omitUndefined,
  THREAD_EXIT_KINDS,
  THREAD_INTERRUPT_MODES,
  WorkspaceEvent,
  type JsonObject,
  type ThreadSummarySnapshot,
} from "@mas-chat/protocol";
import { runWithCliArgs, splitCliSubcommand } from "../args.js";
import { connectDaemonClient } from "../daemon-client.js";
import { consoleWriter, renderWorkspaceEvent } from "../render.js";

function formatThreadRow(t: ThreadSummarySnapshot): string {
  const role = t.parentThreadId ? `sub(${t.parentThreadId})` : "root";
  const label = t.title ?? t.objective ?? "";
  return `${t.threadId}  [${role}]  ${t.binding.provider}/${t.binding.model}  state=${t.state._tag}${label ? `  ${label}` : ""}`;
}

export async function runSayCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  await runThreadSubmit(config, rawArgs, true);
}

async function runThreadSubmit(
  config: AppConfig,
  rawArgs: readonly string[],
  defaultWait: boolean,
): Promise<void> {
  const parsed = runWithCliArgs(rawArgs, (cli) => {
    const asJson = cli.flag("--json");
    const noAutoStart = cli.flag("--no-autostart");
    const rollover = cli.flag("--rollover");
    const noWait = cli.flag("--no-wait");
    const wait = defaultWait ? !noWait : cli.flag("--wait");
    const busyPolicy =
      cli.optEnum("--busy", BUSY_SUBMIT_POLICIES) ?? "coalesce_or_steer";
    const refs = cli.allOptions("--ref").map((r) => assertEntityRef(r));
    const [rawId, prompt] = cli.leadAndRestText("thread-id", "prompt");
    return {
      asJson,
      noAutoStart,
      rollover,
      wait,
      busyPolicy,
      refs,
      threadId: assertSafeId(rawId),
      prompt,
    };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !parsed.noAutoStart,
  });

  const commandId = `cmd_${randomUUID().slice(0, 12)}`;
  const body: JsonObject = omitUndefined({
    _tag: "Submit",
    commandId,
    prompt: parsed.prompt,
    busyPolicy: parsed.busyPolicy,
    refs: parsed.refs.length > 0 ? parsed.refs : undefined,
    rollover: parsed.rollover ? true : undefined,
  });

  if (!parsed.wait) {
    const receipt = await client.requestJson(
      "POST",
      `/api/threads/${encodeURIComponent(parsed.threadId)}/commands`,
      body,
    );
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return;
  }

  const status = await client.requestJson("GET", "/api/status");
  const cursor = status.cursor as { latestSeq?: number } | undefined;
  const afterSeq = cursor?.latestSeq ?? 0;

  const receipt = await client.requestJson(
    "POST",
    `/api/threads/${encodeURIComponent(parsed.threadId)}/commands`,
    body,
  );
  if (parsed.asJson) {
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  }

  const params = new URLSearchParams({
    afterSeq: String(afterSeq),
    threadId: parsed.threadId,
  });
  for await (const frame of client.streamSse("GET", `/api/events?${params.toString()}`)) {
    if (!frame.data) continue;
    let ev: WorkspaceEvent;
    try {
      ev = JSON.parse(frame.data) as WorkspaceEvent;
    } catch {
      continue;
    }
    if (parsed.asJson) {
      process.stdout.write(`${frame.data}\n`);
    } else {
      renderWorkspaceEvent(ev, consoleWriter);
    }
    if (WorkspaceEvent.$is("TurnCommitted")(ev)) {
      break;
    }
    if (
      WorkspaceEvent.$is("ThreadStateChanged")(ev) &&
      (CellState.$is("Suspended")(ev.thread.state) ||
        CellState.$is("Archived")(ev.thread.state))
    ) {
      break;
    }
  }
}

export async function runThreadCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { sub, rest } = splitCliSubcommand(rawArgs, {
    defaultSubcommand: "list",
    groupName: "thread",
  });

  if (sub === "list") {
    const parsed = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const includeArchived = cli.flag("--all");
      const rootsOnly = cli.flag("--roots");
      const parentRaw = cli.optString("--parent");
      cli.noPositionals();
      return {
        asJson,
        noAutoStart,
        includeArchived,
        rootsOnly,
        parentThreadId: parentRaw ? assertSafeId(parentRaw) : undefined,
      };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const params = new URLSearchParams();
    if (parsed.includeArchived) params.set("includeArchived", "1");
    if (parsed.rootsOnly) params.set("rootsOnly", "1");
    if (parsed.parentThreadId) params.set("parentThreadId", parsed.parentThreadId);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const res = await client.requestJson("GET", `/api/threads${qs}`);
    const threads = (res.threads as unknown as ThreadSummarySnapshot[]) ?? [];
    if (parsed.asJson) {
      process.stdout.write(`${JSON.stringify(threads, null, 2)}\n`);
    } else if (threads.length === 0) {
      process.stdout.write("No threads.\n");
    } else {
      for (const t of threads) {
        process.stdout.write(`${formatThreadRow(t)}\n`);
      }
    }
    return;
  }

  if (sub === "create") {
    const parsed = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const title = cli.optString("--title");
      const objective = cli.optString("--objective");
      const backendRaw = cli.optString("--backend");
      const model = cli.optString("--model");
      const maxToolRounds = cli.optInt("--max-rounds", { min: 1, max: 64 });
      cli.noPositionals();
      return {
        asJson,
        noAutoStart,
        title,
        objective,
        backend: backendRaw ? parseBackend(backendRaw) : undefined,
        model,
        maxToolRounds,
      };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const res = await client.requestJson(
      "POST",
      "/api/threads",
      omitUndefined({
        title: parsed.title,
        objective: parsed.objective,
        backend: parsed.backend,
        model: parsed.model,
        maxToolRounds: parsed.maxToolRounds,
      }),
    );
    const thread = res.thread as unknown as ThreadSummarySnapshot;
    if (parsed.asJson) {
      process.stdout.write(`${JSON.stringify(thread, null, 2)}\n`);
    } else {
      process.stdout.write(`Created ${formatThreadRow(thread)}\n`);
    }
    return;
  }

  if (sub === "rename") {
    const parsed = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const [rawId, title] = cli.leadAndRestText("thread-id", "title");
      return {
        asJson,
        noAutoStart,
        threadId: assertSafeId(rawId),
        title,
      };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const res = await client.requestJson(
      "PATCH",
      `/api/threads/${encodeURIComponent(parsed.threadId)}`,
      { title: parsed.title },
    );
    const thread = res.thread as unknown as ThreadSummarySnapshot;
    if (parsed.asJson) {
      process.stdout.write(`${JSON.stringify(thread, null, 2)}\n`);
    } else {
      process.stdout.write(`Renamed ${formatThreadRow(thread)}\n`);
    }
    return;
  }

  if (sub === "show") {
    const parsed = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const threadId = assertSafeId(cli.onePositional("thread-id"));
      return { asJson, noAutoStart, threadId };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const res = await client.requestJson(
      "GET",
      `/api/threads/${encodeURIComponent(parsed.threadId)}`,
    );
    if (parsed.asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const thread = res.thread as unknown as ThreadSummarySnapshot;
      const turns = (res.turns as Array<Record<string, unknown>>) ?? [];
      process.stdout.write(`${formatThreadRow(thread)}  turns=${turns.length}\n`);
      for (const turn of turns.slice(-5)) {
        const user = String(turn.userText ?? "").replace(/\s+/g, " ").slice(0, 80);
        process.stdout.write(`  - ${String(turn.turnId)} [${String(turn.status)}] ${user}\n`);
      }
    }
    return;
  }

  if (sub === "submit") {
    await runThreadSubmit(config, rest, false);
    return;
  }

  if (sub === "interrupt") {
    const parsed = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const mode =
        cli.optEnum("--mode", THREAD_INTERRUPT_MODES) ?? "preempt_step";
      const [rawId, text] = cli.leadAndOptionalRestText("thread-id");
      return { noAutoStart, mode, threadId: assertSafeId(rawId), text };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const receipt = await client.requestJson(
      "POST",
      `/api/threads/${encodeURIComponent(parsed.threadId)}/commands`,
      omitUndefined({
        _tag: "Interrupt",
        commandId: `cmd_${randomUUID().slice(0, 12)}`,
        mode: parsed.mode,
        text: parsed.text,
      }),
    );
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return;
  }

  if (sub === "resolve") {
    const parsed = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const callId = cli.reqString("--call");
      const [rawId, answer] = cli.leadAndRestText("thread-id", "answer");
      return { noAutoStart, callId, threadId: assertSafeId(rawId), answer };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    let output: JsonObject = { ok: true, answer: parsed.answer };
    if (parsed.answer.trim().startsWith("{")) {
      try {
        output = JSON.parse(parsed.answer) as JsonObject;
      } catch {
        // Treat as plain answer string.
      }
    }
    const receipt = await client.requestJson(
      "POST",
      `/api/threads/${encodeURIComponent(parsed.threadId)}/commands`,
      {
        _tag: "ResolveCall",
        commandId: `cmd_${randomUUID().slice(0, 12)}`,
        callId: parsed.callId,
        output,
      },
    );
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return;
  }

  if (sub === "rewind") {
    const parsed = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const resetContextStart = cli.flag("--reset-frame");
      const [rawId, rawTurnId] = cli.twoPositionals("thread-id", "turn-id");
      return {
        noAutoStart,
        resetContextStart,
        threadId: assertSafeId(rawId),
        toTurnId: assertSafeId(rawTurnId),
      };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const receipt = await client.requestJson(
      "POST",
      `/api/threads/${encodeURIComponent(parsed.threadId)}/commands`,
      omitUndefined({
        _tag: "Rewind",
        commandId: `cmd_${randomUUID().slice(0, 12)}`,
        toTurnId: parsed.toTurnId,
        resetContextStart: parsed.resetContextStart ? true : undefined,
      }),
    );
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return;
  }

  if (sub === "archive") {
    const parsed = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const exitKind = cli.optEnum("--exit", THREAD_EXIT_KINDS);
      const threadId = assertSafeId(cli.onePositional("thread-id"));
      return { noAutoStart, exitKind, threadId };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const receipt = await client.requestJson(
      "POST",
      `/api/threads/${encodeURIComponent(parsed.threadId)}/commands`,
      omitUndefined({
        _tag: "Archive",
        commandId: `cmd_${randomUUID().slice(0, 12)}`,
        exitKind: parsed.exitKind,
      }),
    );
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown thread subcommand '${sub}'`);
}
