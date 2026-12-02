import {
  INBOX_CATEGORIES,
  MEMORY_SEARCH_SCOPES,
  omitUndefined,
} from "@mas-chat/protocol";
import { readJsonBody, sendJson } from "../http-utils.js";
import {
  bodyDecoders,
  queryOptSafeInt,
  queryReqNonEmptyString,
  type SubRouteHandler,
} from "../route-decoders.js";

export const handleBoardAndMemoryRoutes: SubRouteHandler = async (
  deps,
  req,
  res,
  method,
  pathname,
  url,
) => {
  const { workbench } = deps;

  if (method === "GET" && pathname === "/api/board") {
    const board = await workbench.board.read();
    sendJson(res, 200, { ok: true, board });
    return true;
  }

  if (method === "POST" && pathname === "/api/board/patch") {
    const body = await readJsonBody(req);
    const baseRevision = bodyDecoders.optSafeInt(
      body.baseRevision,
      "baseRevision",
      { min: 0 },
    );
    const content = bodyDecoders.optString(body.content, "content");
    const section = bodyDecoders.optString(body.section, "section");
    const sectionContent = bodyDecoders.optString(
      body.sectionContent,
      "sectionContent",
    );
    const deleteSection = bodyDecoders.optString(
      body.deleteSection,
      "deleteSection",
    );
    const author =
      bodyDecoders.optNonEmptyString(body.author, "author") ?? "user";

    const outcome = await workbench.board.patch(
      omitUndefined({
        baseRevision,
        content,
        section,
        sectionContent,
        deleteSection,
        author,
      }),
    );
    if (!outcome.ok) {
      sendJson(res, 409, {
        ...outcome,
        error: {
          code: "board_conflict",
          message: `Semantic conflict on BOARD.md at revision ${outcome.headRevision}`,
        },
      });
      return true;
    }
    sendJson(res, 200, outcome);
    return true;
  }

  if (method === "POST" && pathname === "/api/board/archive") {
    const body = await readJsonBody(req);
    const section = bodyDecoders.reqNonEmptyString(body.section, "section");
    const baseRevision = bodyDecoders.optSafeInt(
      body.baseRevision,
      "baseRevision",
      { min: 0 },
    );
    const summaryNote = bodyDecoders.optString(body.summaryNote, "summaryNote");
    const author =
      bodyDecoders.optNonEmptyString(body.author, "author") ?? "user";
    const archived = await workbench.board.archiveSection(
      omitUndefined({ section, baseRevision, summaryNote, author }),
    );
    sendJson(res, 200, archived);
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/index") {
    const index = await workbench.memory.inspectIndex();
    sendJson(res, 200, { ok: true, ...index });
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/file") {
    const relPath = queryReqNonEmptyString(url, "path");
    const doc = await workbench.memory.readDocument(relPath);
    sendJson(res, 200, { ok: true, ...doc });
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/read") {
    const relPath = queryReqNonEmptyString(url, "path");
    const startLine = queryOptSafeInt(url, "startLine", { min: 1 });
    const endLine = queryOptSafeInt(url, "endLine", { min: 1 });
    const span = await workbench.memory.readSpan(
      relPath,
      omitUndefined({ startLine, endLine }),
    );
    sendJson(res, 200, span);
    return true;
  }

  if (method === "POST" && pathname === "/api/memory/search") {
    const body = await readJsonBody(req);
    const queries = bodyDecoders.reqStringArray(body.queries, "queries", {
      minItems: 1,
      nonEmptyItems: true,
    });
    const scope =
      bodyDecoders.optEnum(body.scope, "scope", MEMORY_SEARCH_SCOPES) ?? "all";
    const result = await workbench.memory.search(queries, { scope });
    sendJson(res, 200, { ok: true, scope, ...result });
    return true;
  }

  if (method === "POST" && pathname === "/api/memory/note") {
    const body = await readJsonBody(req);
    const category = bodyDecoders.reqEnum(
      body.category,
      "category",
      INBOX_CATEGORIES,
    );
    const slug = bodyDecoders.reqNonEmptyString(body.slug, "slug");
    const content = bodyDecoders.reqNonEmptyString(body.content, "content", {
      trim: false,
    });
    const author =
      bodyDecoders.optNonEmptyString(body.author, "author") ?? "user";
    const note = await workbench.memory.appendInboxNote({
      category,
      slug,
      content,
      author,
    });
    sendJson(res, 200, { ok: true, ...note });
    return true;
  }

  if (method === "POST" && pathname === "/api/memory/write") {
    const body = await readJsonBody(req);
    const relPath = bodyDecoders.reqNonEmptyString(body.path, "path");
    const content = bodyDecoders.reqString(body.content, "content");
    const author =
      bodyDecoders.optNonEmptyString(body.author, "author") ?? "user";
    const written = await workbench.memory.writeFile(relPath, content, author);
    sendJson(res, 200, { ok: true, ...written });
    return true;
  }

  if (method === "POST" && pathname === "/api/dream") {
    sendJson(res, 501, {
      ok: false,
      error: {
        code: "not_implemented",
        message:
          "Dream consolidation is scheduled for re-mounting as a standard system Thread in Slice 7.",
      },
    });
    return true;
  }

  return false;
};
