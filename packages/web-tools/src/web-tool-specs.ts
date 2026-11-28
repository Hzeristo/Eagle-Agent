import {
  clampInlineStubText,
  describeToolErrorOutcome,
  isJsonObject,
  parseToolResultObject,
  stringListFromJson,
  summarizeReadSpanOutcome,
  summarizeSearchResultStub,
  type ProtocolToolSpec,
} from "@mas-chat/protocol";

export const WEB_TOOL_SPECS: Readonly<
  Record<"baka_tsuki" | "read_web", ProtocolToolSpec>
> = {
  baka_tsuki: {
    name: "baka_tsuki",
    kind: "local",
    foldHint:
      "local Baka-Tsuki snapshots remain cached—call baka_tsuki with pages and start_line/end_line (or recall on doc:<id>) if exact unquoted lines are needed",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const result = failed ? { ok: false, ...rawResult } : rawResult;
      const rawAction =
        typeof args?.action === "string" ? args.action.trim() : "";
      if (!rawAction && failed) {
        return `baka_tsuki() -> ${describeToolErrorOutcome(result)}`;
      }
      const action = rawAction || "read";

      if (action === "search") {
        const q =
          typeof args?.query === "string"
            ? clampInlineStubText(args.query, 40)
            : "";
        if (failed) {
          return `baka_tsuki.search(query=${JSON.stringify(q)}) -> ${describeToolErrorOutcome(result)}`;
        }
        const count = Array.isArray(result?.results) ? result.results.length : 0;
        return `baka_tsuki.search(query=${JSON.stringify(q)}) -> ${count} title matches`;
      }
      if (action === "index") {
        const page =
          typeof args?.page === "string"
            ? clampInlineStubText(args.page, 56)
            : "";
        if (failed) {
          return `baka_tsuki.index(page=${JSON.stringify(page)}) -> ${describeToolErrorOutcome(result)}`;
        }
        const subpages = Array.isArray(result?.subpages)
          ? result.subpages.length
          : 0;
        const sections = Array.isArray(result?.sections)
          ? result.sections.length
          : 0;
        return `baka_tsuki.index(page=${JSON.stringify(page)}) -> ${subpages} subpages, ${sections} sections`;
      }

      const pages = stringListFromJson(args?.pages);
      const queries = stringListFromJson(args?.queries);
      if (queries.length > 0) {
        const scope =
          pages.length === 1
            ? `baka_tsuki.read(page=${JSON.stringify(clampInlineStubText(pages[0]!, 56))}`
            : `baka_tsuki.read(pages=${pages.length}`;
        return summarizeSearchResultStub(scope, queries, result);
      }

      const canonicalTitle =
        result &&
        isJsonObject(result.document) &&
        typeof result.document.title === "string"
          ? result.document.title
          : (pages[0] ?? "");
      return `baka_tsuki.read(page=${JSON.stringify(clampInlineStubText(canonicalTitle, 64))}) -> ${summarizeReadSpanOutcome(args, result)}`;
    },
  },

  read_web: {
    name: "read_web",
    kind: "local",
    foldHint:
      "local web snapshots remain cached—call read_web with urls and start_line/end_line (or recall on doc:<id>) if exact unquoted lines are needed",
    formatMechanicalStub(part) {
      const args = part.arguments;
      const rawResult = parseToolResultObject(part.result);
      const failed = part.isError || rawResult?.ok === false;
      const result = failed ? { ok: false, ...rawResult } : rawResult;
      const urls = stringListFromJson(args?.urls);
      const queries = stringListFromJson(args?.queries);
      if (queries.length > 0) {
        const scope =
          urls.length === 1
            ? `read_web(url=${JSON.stringify(clampInlineStubText(urls[0]!, 64))}`
            : `read_web(urls=${urls.length}`;
        return summarizeSearchResultStub(scope, queries, result);
      }
      const targetUrl = urls[0] ?? "";
      return `read_web(url=${JSON.stringify(clampInlineStubText(targetUrl, 72))}) -> ${summarizeReadSpanOutcome(args, result)}`;
    },
  },
};
