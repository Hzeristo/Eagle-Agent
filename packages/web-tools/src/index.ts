import type { JsonObject } from "@mas-chat/protocol";
import {
  indexBakaTsukiPage,
  loadBakaTsukiPages,
  searchBakaTsuki,
} from "./baka-tsuki-source.js";
import {
  parseCommand,
  resolveWebToolDefinitions,
  type WebToolDefinition,
  type WebToolSelection,
} from "./commands.js";
import { loadGeneralUrls } from "./general-source.js";
import { downloadPage, WebToolError, type Downloader } from "./network.js";
import { executeReadBatch } from "./reader.js";
import { SnapshotStore } from "./snapshot-store.js";

export {
  bakaTsukiToolDefinition,
  readWebToolDefinition,
  resolveWebToolDefinitions,
  webToolDefinitions,
  type WebToolDefinition,
  type WebToolSelection,
} from "./commands.js";
export { downloadPage, publicAddress } from "./network.js";

export interface LocalWebTools {
  readonly definitions?: readonly WebToolDefinition[];
  execute(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
  ): Promise<JsonObject>;
}

export interface WebToolsSettings extends WebToolSelection {
  readonly directory: string;
}

const TOOL_TIMEOUT_MS = 30000;

export function createWebTools(
  settings: WebToolsSettings,
  dependencies: { download?: Downloader } = {},
): LocalWebTools {
  const store = new SnapshotStore(settings.directory);
  const download = dependencies.download ?? downloadPage;
  const definitions = resolveWebToolDefinitions(settings);

  return {
    definitions,
    async execute(name, arguments_, _invocationId, parentSignal) {
      const signal = parentSignal
        ? AbortSignal.any([parentSignal, AbortSignal.timeout(TOOL_TIMEOUT_MS)])
        : AbortSignal.timeout(TOOL_TIMEOUT_MS);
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
        const known = error instanceof WebToolError;
        const code = known
          ? error.code
          : signal.aborted
            ? "timeout"
            : (error as NodeJS.ErrnoException).code === "ENOENT"
              ? "document_not_found"
              : "fetch_failed";
        return {
          ok: false,
          error: {
            code,
            message: known
              ? error.message
              : code === "timeout"
                ? "Web tool exceeded 30 seconds"
                : "Could not read the requested document",
          },
        };
      }
    },
  };
}
