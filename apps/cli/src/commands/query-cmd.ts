import type { AppConfig } from "@mas-chat/config";
import type { SessionContextInspection } from "@mas-chat/protocol";
import { runWithCliArgs } from "../args.js";
import { connectDaemonClient } from "../daemon-client.js";
import { formatContextInspectionReport } from "../format.js";

export async function runRecallCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const parsed = runWithCliArgs(rawArgs, (cli) => {
    const asJson = cli.flag("--json");
    const noAutoStart = cli.flag("--no-autostart");
    const offset = cli.optInt("--offset", { min: 0 });
    const limit = cli.optInt("--limit", { min: 1, max: 12_000 });
    const ref = cli.onePositional("entity-ref");
    return { asJson, noAutoStart, offset, limit, ref };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !parsed.noAutoStart,
  });
  const res = await client.requestJson("POST", "/api/recall", {
    ref: parsed.ref,
    ...(parsed.offset !== undefined ? { offset: parsed.offset } : {}),
    ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
  });
  if (parsed.asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${String(res.content ?? "")}\n`);
  }
}

export async function runInspectCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const parsed = runWithCliArgs(rawArgs, (cli) => {
    const asJson = cli.flag("--json");
    const noAutoStart = cli.flag("--no-autostart");
    const head = cli.optString("--head");
    const foldTrigger = cli.optString("--fold-trigger");
    const target = cli.onePositional("target-id");
    return { asJson, noAutoStart, head, foldTrigger, target };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !parsed.noAutoStart,
  });
  const params = new URLSearchParams();
  if (parsed.head) params.set("head", parsed.head);
  if (parsed.foldTrigger) params.set("foldTrigger", parsed.foldTrigger);
  const qs = params.toString() ? `?${params.toString()}` : "";
  const res = await client.requestJson(
    "GET",
    `/api/inspect/${encodeURIComponent(parsed.target)}${qs}`,
  );
  const report = res.report as unknown as SessionContextInspection;
  process.stdout.write(
    parsed.asJson
      ? `${JSON.stringify(report, null, 2)}\n`
      : formatContextInspectionReport(report),
  );
}

export async function runSearchCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const parsed = runWithCliArgs(rawArgs, (cli) => {
    const asJson = cli.flag("--json");
    const noAutoStart = cli.flag("--no-autostart");
    const sessionId = cli.optString("--session");
    const query = cli.restText("query");
    return { asJson, noAutoStart, sessionId, query };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !parsed.noAutoStart,
  });
  const params = new URLSearchParams({ q: parsed.query });
  if (parsed.sessionId) params.set("sessionId", parsed.sessionId);
  const res = await client.requestJson(
    "GET",
    `/api/search?${params.toString()}`,
  );
  if (parsed.asJson) {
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
}

export async function runEventsCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const parsed = runWithCliArgs(rawArgs, (cli) => {
    const noAutoStart = cli.flag("--no-autostart");
    const afterSeq = cli.optInt("--after", { min: 0 }) ?? 0;
    const botId = cli.optString("--bot");
    const jobId = cli.optString("--job");
    const kinds = cli.optString("--kinds");
    const limit = cli.optInt("--limit", { min: 1 }) ?? Infinity;
    cli.noPositionals();
    return { noAutoStart, afterSeq, botId, jobId, kinds, limit };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !parsed.noAutoStart,
  });
  const params = new URLSearchParams({ afterSeq: String(parsed.afterSeq) });
  if (parsed.botId) params.set("botId", parsed.botId);
  if (parsed.jobId) params.set("jobId", parsed.jobId);
  if (parsed.kinds) params.set("kinds", parsed.kinds);

  let count = 0;
  for await (const frame of client.streamSse(
    "GET",
    `/api/events?${params.toString()}`,
  )) {
    process.stdout.write(`${frame.data}\n`);
    count += 1;
    if (count >= parsed.limit) break;
  }
}
