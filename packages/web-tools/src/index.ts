import {
  PROTOCOL_TOOL_SPECS,
  type ToolPack,
} from "@mas-chat/protocol";
import {
  indexBakaTsukiPage,
  loadBakaTsukiPages,
  searchBakaTsuki,
} from "./baka-tsuki-source.js";
import {
  parseCommand,
  resolveWebToolDefinitions,
  WEB_TOOL_TIMEOUT_MS,
  type WebToolDefinition,
  type WebToolSelection,
} from "./commands.js";
import { loadGeneralUrls } from "./general-source.js";
import { formatToolError } from "./html.js";
import { downloadPage, type Downloader } from "./network.js";
import { executeReadBatch } from "./reader.js";
import { SnapshotStore } from "./snapshot-store.js";

export {
  bakaTsukiToolDefinition,
  readWebToolDefinition,
  resolveWebToolDefinitions,
  WEB_TOOL_TIMEOUT_MS,
  type WebToolDefinition,
  type WebToolSelection,
} from "./commands.js";
export { downloadPage, publicAddress } from "./network.js";
export { SnapshotStore } from "./snapshot-store.js";
export type { CachedDocument } from "./model.js";

export interface WebToolsSettings extends WebToolSelection {
  readonly directory: string;
}

export function createWebToolPack(
  settings: WebToolsSettings,
  dependencies: { download?: Downloader } = {},
): ToolPack {
  const store = new SnapshotStore(settings.directory);
  const download = dependencies.download ?? downloadPage;
  const definitions = resolveWebToolDefinitions(settings);

  return {
    name: "web-tools",
    definitions,
    specs: {
      read_web: PROTOCOL_TOOL_SPECS.read_web!,
      baka_tsuki: PROTOCOL_TOOL_SPECS.baka_tsuki!,
    },
    async execute(name, arguments_, _context, parentSignal) {
      const signal = parentSignal
        ? AbortSignal.any([
            parentSignal,
            AbortSignal.timeout(WEB_TOOL_TIMEOUT_MS),
          ])
        : AbortSignal.timeout(WEB_TOOL_TIMEOUT_MS);
      try {
        const command = parseCommand(name, arguments_, settings);
        signal.throwIfAborted();

        if (command.name === "read_web") {
          const batch = await loadGeneralUrls(
            command.urls,
            command.options.refresh,
            store,
            download,
            signal,
            parentSignal,
          );
          return executeReadBatch(batch, command.options);
        }

        if (command.action === "search") {
          return await searchBakaTsuki(command.query, download, signal);
        }
        if (command.action === "index") {
          return await indexBakaTsukiPage(command.page, download, signal);
        }
        const batch = await loadBakaTsukiPages(
          command.pages,
          command.options.refresh,
          store,
          download,
          signal,
          parentSignal,
        );
        return executeReadBatch(batch, command.options);
      } catch (error) {
        if (parentSignal?.aborted) throw parentSignal.reason;
        return {
          ok: false,
          error: formatToolError(
            error,
            signal,
            "Could not read the requested document",
          ),
        };
      }
    },
  };
}
