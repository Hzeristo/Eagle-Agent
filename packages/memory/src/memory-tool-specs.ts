import {
  describeToolErrorOutcome,
  formatStandardFieldFallback,
  parseToolResultObject,
  stringListFromJson,
  summarizeReadSpanOutcome,
  type ProtocolToolSpec,
} from "@mas-chat/protocol";

export const MEMORY_TOOL_SPECS: Readonly<
  Record<"board" | "memory", ProtocolToolSpec>
> = {
  memory: {
    name: "memory",
    kind: "local",
    foldHint:
      "call memory.read with path and start_line/end_line if exact memory lines are needed",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const action = typeof args?.action === "string" ? args.action.trim() : "";
      if (action === "read" && typeof args?.path === "string") {
        return failed
          ? `memory.read(path=${JSON.stringify(args.path)}) -> ${describeToolErrorOutcome(rawResult)}`
          : `memory.read(path=${JSON.stringify(args.path)}) -> ${summarizeReadSpanOutcome(args, rawResult)}`;
      }
      if (action === "search") {
        const queries = stringListFromJson(args?.queries);
        const hits = Array.isArray(rawResult?.hits)
          ? rawResult.hits.length
          : Array.isArray(rawResult?.results)
            ? rawResult.results.length
            : 0;
        return failed
          ? `memory.search(queries=${JSON.stringify(queries.slice(0, 4))}) -> ${describeToolErrorOutcome(rawResult)}`
          : `memory.search(queries=${JSON.stringify(queries.slice(0, 4))}) -> ${hits} hits`;
      }
      if (action === "note") {
        const slug = typeof args?.slug === "string" ? args.slug : "";
        return failed
          ? `memory.note(slug=${JSON.stringify(slug)}) -> ${describeToolErrorOutcome(rawResult)}`
          : `memory.note(slug=${JSON.stringify(slug)}) -> appended`;
      }
      if (action === "index") {
        return failed
          ? `memory.index() -> ${describeToolErrorOutcome(rawResult)}`
          : "memory.index() -> ok";
      }
      return formatStandardFieldFallback("memory", args, rawResult, failed);
    },
  },

  board: {
    name: "board",
    kind: "local",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const action =
        typeof args?.action === "string" ? args.action.trim() : "patch";
      const rev =
        typeof rawResult?.revision === "number"
          ? `rev=${rawResult.revision}`
          : "ok";
      return failed
        ? `board.${action}() -> ${describeToolErrorOutcome(rawResult)}`
        : `board.${action}() -> ${rev}`;
    },
  },
};
