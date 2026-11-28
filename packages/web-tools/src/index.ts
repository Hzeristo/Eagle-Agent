import type { ToolPack } from "@mas-chat/protocol";
import { WEB_TOOL_SPECS } from "./web-tool-specs.js";
import {
  indexBakaTsukiPage,
  loadBakaTsukiPages,
  searchBakaTsuki,
} from "./baka-tsuki-source.js";
import {
  parseCommand,
  resolveWebToolDefinitions,
  resolveWebToolOperations,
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
  resolveWebToolOperations,
  WEB_TOOL_TIMEOUT_MS,
  type WebToolDefinition,
  type WebToolSelection,
} from "./commands.js";
export {
  createPinnedLookup,
  downloadPage,
  isPrivateAddress,
  publicAddress,
} from "./network.js";
export { SnapshotStore } from "./snapshot-store.js";
export { WEB_TOOL_SPECS } from "./web-tool-specs.js";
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
  const operations = resolveWebToolOperations(settings);

  return {
    name: "web-tools",
    definitions,
    operations,
    specs: {
      read_web: WEB_TOOL_SPECS.read_web,
      baka_tsuki: WEB_TOOL_SPECS.baka_tsuki,
    },
    async execute(name, arguments_, context, parentSignal) {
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
          for (const doc of batch.documents) {
            context.mintAuthorizedRef?.(`doc:${doc.document_id}`);
          }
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
        for (const doc of batch.documents) {
          context.mintAuthorizedRef?.(`doc:${doc.document_id}`);
        }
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
