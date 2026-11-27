import {
  PROTOCOL_TOOL_SPECS,
  type JsonObject,
  type LocalToolHost,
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
  webToolDefinitions,
  WEB_TOOL_TIMEOUT_MS,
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

export function createWebTools(
  settings: WebToolsSettings,
  dependencies: { download?: Downloader } = {},
): LocalWebTools & LocalToolHost {
  const pack = createWebToolPack(settings, dependencies);
  const definitions = pack.definitions as readonly WebToolDefinition[];
  const byName = new Map(definitions.map((def) => [def.name, def] as const));

  return {
    definitions,
    definitionFor(name: string) {
      return byName.get(name);
    },
    execute(
      name,
      arguments_,
      invocationId,
      signal?: AbortSignal,
      context?: Partial<import("@mas-chat/protocol").ToolInvocationContext>,
    ) {
      return pack.execute(
        name,
        arguments_,
        {
          actor: context?.actor ?? "bot",
          ...(context?.actorId ? { actorId: context.actorId } : {}),
          invocationId,
          sessionId: context?.sessionId ?? "",
          turnId: context?.turnId ?? "",
          ...(context?.interactionIndex === undefined
            ? {}
            : { interactionIndex: context.interactionIndex }),
          ...(context?.allowedCapabilities === undefined
            ? {}
            : { allowedCapabilities: context.allowedCapabilities }),
          ...(context?.allowedRefs === undefined
            ? {}
            : { allowedRefs: context.allowedRefs }),
        },
        signal,
      );
    },
  };
}
