import { parseBackend, type AppConfig } from "@mas-chat/config";
import {
  TERMINAL_DELIVERABLE_DISPOSITIONS,
  WORKER_JOB_STATUSES,
  type TerminalDeliverableDisposition,
} from "@mas-chat/storage";
import { runWithCliArgs, splitCliSubcommand } from "../args.js";
import { connectDaemonClient } from "../daemon-client.js";

const DELIVERY_POLICIES = ["notify", "stage_silent"] as const;
const WORKER_VISIBILITIES = ["standard", "isolated"] as const;
const WORKER_STEER_MODES = ["steer", "preempt_step"] as const;

export async function runJobCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { sub, rest } = splitCliSubcommand(rawArgs, { groupName: "job" });

  if (sub === "spawn") {
    const parsed = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const ownerBotId = cli.optString("--bot");
      const backendRaw = cli.optString("--backend");
      const model = cli.optString("--model");
      const refs = cli.allOptions("--ref");
      const rubricRefs = cli.allOptions("--rubric");
      const deliveryPolicy = cli.optEnum("--policy", DELIVERY_POLICIES);
      const visibility = cli.optEnum("--visibility", WORKER_VISIBILITIES);
      const groupId = cli.optString("--group");
      const wait = cli.flag("--wait");
      const objective = cli.restText("objective");
      return {
        asJson,
        noAutoStart,
        ownerBotId,
        backend: backendRaw ? parseBackend(backendRaw) : undefined,
        model,
        refs,
        rubricRefs,
        deliveryPolicy,
        visibility,
        groupId,
        wait,
        objective,
      };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const res = await client.requestJson("POST", "/api/jobs", {
      objective: parsed.objective,
      refs: parsed.refs,
      rubricRefs: parsed.rubricRefs,
      wait: parsed.wait,
      ...(parsed.ownerBotId ? { ownerBotId: parsed.ownerBotId } : {}),
      ...(parsed.backend ? { backend: parsed.backend } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(parsed.deliveryPolicy
        ? { deliveryPolicy: parsed.deliveryPolicy }
        : {}),
      ...(parsed.visibility ? { visibility: parsed.visibility } : {}),
      ...(parsed.groupId ? { groupId: parsed.groupId } : {}),
    });
    if (parsed.asJson) {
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
    const parsed = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const status = cli.optEnum("--status", WORKER_JOB_STATUSES);
      const ownerBotId = cli.optString("--bot");
      const limit = cli.optInt("--limit", { min: 1, max: 500 });
      cli.noPositionals();
      return { asJson, noAutoStart, status, ownerBotId, limit };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const params = new URLSearchParams();
    if (parsed.status) params.set("status", parsed.status);
    if (parsed.ownerBotId) params.set("ownerBotId", parsed.ownerBotId);
    if (parsed.limit !== undefined) params.set("limit", String(parsed.limit));
    const qs = params.toString() ? `?${params.toString()}` : "";
    const res = await client.requestJson("GET", `/api/jobs${qs}`);
    if (parsed.asJson) {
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
    const { jobId, noAutoStart, wait } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      const w = cli.flag("--wait");
      const id = cli.onePositional("job-id");
      return { jobId: id, noAutoStart: noAuto, wait: w };
    });

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson(
      "GET",
      `/api/jobs/${encodeURIComponent(jobId)}${wait ? "?wait=1" : ""}`,
    );
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === "steer") {
    const { jobId, message, mode, noAutoStart } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      const steerMode = cli.optEnum("--mode", WORKER_STEER_MODES) ?? "steer";
      const [id, msg] = cli.leadAndRestText("job-id", "message");
      return { jobId: id, message: msg, mode: steerMode, noAutoStart: noAuto };
    });

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson(
      "POST",
      `/api/jobs/${encodeURIComponent(jobId)}/steer`,
      { message, mode },
    );
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === "cancel") {
    const { asJson, jobId, noAutoStart } = runWithCliArgs(rest, (cli) => {
      const json = cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      const id = cli.onePositional("job-id");
      return { asJson: json, jobId: id, noAutoStart: noAuto };
    });

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson(
      "POST",
      `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
      {},
    );
    process.stdout.write(`${JSON.stringify(asJson ? res.job : res, null, 2)}\n`);
    return;
  }

  if (sub === "disposition") {
    const { asJson, disposition, jobId, noAutoStart } = runWithCliArgs(
      rest,
      (cli) => {
        const json = cli.flag("--json");
        const noAuto = cli.flag("--no-autostart");
        const [id, rawDisp] = cli.twoPositionals("job-id", "disposition");
        if (
          !(TERMINAL_DELIVERABLE_DISPOSITIONS as readonly string[]).includes(
            rawDisp,
          )
        ) {
          throw new Error(
            `disposition must be one of: ${TERMINAL_DELIVERABLE_DISPOSITIONS.join(", ")}`,
          );
        }
        return {
          asJson: json,
          noAutoStart: noAuto,
          jobId: id,
          disposition: rawDisp as TerminalDeliverableDisposition,
        };
      },
    );

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson(
      "POST",
      `/api/jobs/${encodeURIComponent(jobId)}/disposition`,
      { disposition },
    );
    process.stdout.write(`${JSON.stringify(asJson ? res.job : res, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown job subcommand '${sub}'`);
}
