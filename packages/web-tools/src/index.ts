import type { JsonObject } from "@mas-chat/protocol";
import { parseCommand } from "./commands.js";
import { documentMetadata, extractDocument, sha256Hex } from "./extract.js";
import { downloadPage, WebToolError, type Downloader } from "./network.js";
import { readRange, readSearch } from "./reader.js";
import { SnapshotStore } from "./snapshot-store.js";

export { webToolDefinitions } from "./commands.js";
export { downloadPage, publicAddress } from "./network.js";

export interface LocalWebTools {
  execute(
    name: string,
    arguments_: JsonObject,
    invocationId: string,
    signal?: AbortSignal,
  ): Promise<JsonObject>;
}

export interface WebToolsSettings {
  readonly directory: string;
}

const TOOL_TIMEOUT_MS = 30000;
const PREVIEW_LINES = 5;
const PREVIEW_LINE_CLIP = 500;

export function createWebTools(
  settings: WebToolsSettings,
  dependencies: { download?: Downloader } = {},
): LocalWebTools {
  const store = new SnapshotStore(settings.directory);
  const download = dependencies.download ?? downloadPage;

  return {
    async execute(name, arguments_, invocationId, parentSignal) {
      const signal = parentSignal
        ? AbortSignal.any([parentSignal, AbortSignal.timeout(TOOL_TIMEOUT_MS)])
        : AbortSignal.timeout(TOOL_TIMEOUT_MS);
      try {
        const command = parseCommand(name, arguments_);
        signal.throwIfAborted();

        if (command.name === "fetch_page") {
          const id = sha256Hex(invocationId);
          const document = await store.loadOrSave(id, async () =>
            extractDocument(
              await download(command.url, signal),
              command.url.href,
              id,
            ),
          );
          const preview = document.lines
            .slice(0, PREVIEW_LINES)
            .map((line, index) => {
              const text = line.text.slice(0, PREVIEW_LINE_CLIP);
              return {
                line: index + 1,
                text,
                ...(text.length < line.text.length ? { truncated: true } : {}),
              };
            });
          const hasMoreLines = document.lines.length > PREVIEW_LINES;
          const previewOnly =
            hasMoreLines || preview.some((line) => line.truncated === true);
          return {
            ok: true,
            document: documentMetadata(document),
            preview,
            preview_only: previewOnly,
            ...(hasMoreLines ? { next_line: PREVIEW_LINES + 1 } : {}),
          };
        }

        if (command.name === "read_search") {
          return await readSearch(command, (id) => store.load(id));
        }
        return readRange(await store.load(command.id), command);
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
