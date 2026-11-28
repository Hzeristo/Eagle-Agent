import { parseBackend, type AppConfig } from "@mas-chat/config";
import { runWithCliArgs, splitCliSubcommand } from "../args.js";
import { connectDaemonClient } from "../daemon-client.js";

const MEMORY_SEARCH_SCOPES = ["all", "memory", "transcripts"] as const;
const INBOX_CATEGORIES = ["user", "feedback", "project", "reference"] as const;

export async function runBoardCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { sub, rest } = splitCliSubcommand(rawArgs, {
    defaultSubcommand: "show",
    groupName: "board",
  });

  if (sub === "show") {
    const { asJson, noAutoStart } = runWithCliArgs(rest, (cli) => {
      const json = cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      cli.noPositionals();
      return { asJson: json, noAutoStart: noAuto };
    });

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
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
    const parsed = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const section = cli.optString("--section");
      const sectionContent = cli.optString("--content");
      const deleteSection = cli.optString("--delete");
      const fullContent = cli.optString("--full");
      const baseRevision = cli.optInt("--base-rev", { min: 0 });
      cli.noPositionals();
      return {
        noAutoStart,
        section,
        sectionContent,
        deleteSection,
        fullContent,
        baseRevision,
      };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const res = await client.requestJson("POST", "/api/board/patch", {
      ...(parsed.baseRevision !== undefined
        ? { baseRevision: parsed.baseRevision }
        : {}),
      ...(parsed.section ? { section: parsed.section } : {}),
      ...(parsed.sectionContent !== undefined
        ? { sectionContent: parsed.sectionContent }
        : {}),
      ...(parsed.deleteSection ? { deleteSection: parsed.deleteSection } : {}),
      ...(parsed.fullContent !== undefined
        ? { content: parsed.fullContent }
        : {}),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === "archive") {
    const parsed = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const section = cli.optString("--section");
      if (!section) {
        throw new Error("--section is required for board archive");
      }
      const summaryNote = cli.optString("--summary");
      const baseRevision = cli.optInt("--base-rev", { min: 0 });
      cli.noPositionals();
      return { noAutoStart, section, summaryNote, baseRevision };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const res = await client.requestJson("POST", "/api/board/archive", {
      section: parsed.section,
      ...(parsed.summaryNote ? { summaryNote: parsed.summaryNote } : {}),
      ...(parsed.baseRevision !== undefined
        ? { baseRevision: parsed.baseRevision }
        : {}),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown board subcommand '${sub}'`);
}

export async function runMemoryCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const { sub, rest } = splitCliSubcommand(rawArgs, {
    defaultSubcommand: "index",
    groupName: "memory",
  });

  if (sub === "index") {
    const { noAutoStart } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      cli.noPositionals();
      return { noAutoStart: noAuto };
    });

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson("GET", "/api/memory/index");
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === "read") {
    const parsed = runWithCliArgs(rest, (cli) => {
      const asJson = cli.flag("--json");
      const noAutoStart = cli.flag("--no-autostart");
      const startLine = cli.optInt("--start", { min: 1 });
      const endLine = cli.optInt("--end", { min: 1 });
      const relPath = cli.onePositional("path");
      return { asJson, noAutoStart, startLine, endLine, relPath };
    });

    const client = await connectDaemonClient(config, {
      autoStart: !parsed.noAutoStart,
    });
    const params = new URLSearchParams({ path: parsed.relPath });
    if (parsed.startLine !== undefined) {
      params.set("startLine", String(parsed.startLine));
    }
    if (parsed.endLine !== undefined) {
      params.set("endLine", String(parsed.endLine));
    }
    const res = await client.requestJson(
      "GET",
      `/api/memory/read?${params.toString()}`,
    );
    if (parsed.asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`${String(res.content ?? "")}\n`);
    }
    return;
  }

  if (sub === "search") {
    const { noAutoStart, query, scope } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      const sc = cli.optEnum("--scope", MEMORY_SEARCH_SCOPES) ?? "all";
      const q = cli.restText("query");
      return { noAutoStart: noAuto, scope: sc, query: q };
    });

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson("POST", "/api/memory/search", {
      queries: [query],
      scope,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === "note") {
    const { category, content, noAutoStart, slug } = runWithCliArgs(
      rest,
      (cli) => {
        cli.flag("--json");
        const noAuto = cli.flag("--no-autostart");
        const cat = cli.optEnum("--category", INBOX_CATEGORIES) ?? "project";
        const sl = cli.optString("--slug") ?? "cli-note";
        const body = cli.restText("note content");
        return {
          noAutoStart: noAuto,
          category: cat,
          slug: sl,
          content: body,
        };
      },
    );

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson("POST", "/api/memory/note", {
      category,
      slug,
      content,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === "write") {
    const { content, noAutoStart, relPath } = runWithCliArgs(rest, (cli) => {
      cli.flag("--json");
      const noAuto = cli.flag("--no-autostart");
      const [targetPath, body] = cli.leadAndRestText("memory path", "content");
      return { noAutoStart: noAuto, relPath: targetPath, content: body };
    });

    const client = await connectDaemonClient(config, { autoStart: !noAutoStart });
    const res = await client.requestJson("POST", "/api/memory/write", {
      path: relPath,
      content,
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown memory subcommand '${sub}'`);
}

export async function runDreamCommand(
  config: AppConfig,
  rawArgs: readonly string[],
): Promise<void> {
  const parsed = runWithCliArgs(rawArgs, (cli) => {
    const asJson = cli.flag("--json");
    const noAutoStart = cli.flag("--no-autostart");
    const force = cli.flag("--force");
    const backendRaw = cli.optString("--backend");
    const model = cli.optString("--model");
    cli.noPositionals();
    return {
      asJson,
      noAutoStart,
      force,
      backend: backendRaw ? parseBackend(backendRaw) : undefined,
      model,
    };
  });

  const client = await connectDaemonClient(config, {
    autoStart: !parsed.noAutoStart,
  });
  const res = await client.requestJson("POST", "/api/dream", {
    force: parsed.force,
    ...(parsed.backend ? { backend: parsed.backend } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
  });
  if (parsed.asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Dream ${String(res.dreamId)} completed (snapshot=${String(res.snapshotId)}, modified=${((res.modifiedFiles as string[]) ?? []).join(",") || "none"}, removedInbox=${((res.removedInboxNotes as string[]) ?? []).length})\n`,
    );
  }
}
