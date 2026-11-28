import { resolveAmbientProvider } from "@mas-chat/config";
import { buildLiveStateXml } from "@mas-chat/daemon-core";
import { MEMORY_SEARCH_SCOPES } from "@mas-chat/memory";
import { INBOX_CATEGORIES } from "@mas-chat/protocol";
import { readJsonBody, sendJson } from "../http-utils.js";
import {
  bodyDecoders,
  queryOptSafeInt,
  queryReqNonEmptyString,
  resolveOptionalBindingInput,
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
  const { config, kernel } = deps;

  if (method === "GET" && pathname === "/api/board") {
    const board = await kernel.boardStore.read();
    const liveStateXml = buildLiveStateXml(kernel.stateStore);
    sendJson(res, 200, { ok: true, board, liveStateXml });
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
    const author = bodyDecoders.optNonEmptyString(body.author, "author") ?? "user";

    const outcome = await kernel.boardStore.patch({
      ...(baseRevision === undefined ? {} : { baseRevision }),
      ...(content !== undefined ? { content } : {}),
      ...(section !== undefined ? { section } : {}),
      ...(sectionContent !== undefined ? { sectionContent } : {}),
      ...(deleteSection !== undefined ? { deleteSection } : {}),
      author,
    });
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
    const author = bodyDecoders.optNonEmptyString(body.author, "author") ?? "user";
    const archived = await kernel.boardStore.archiveSection({
      section,
      ...(baseRevision === undefined ? {} : { baseRevision }),
      ...(summaryNote !== undefined ? { summaryNote } : {}),
      author,
    });
    sendJson(res, 200, archived);
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/index") {
    const index = await kernel.memoryStore.inspectIndex();
    sendJson(res, 200, { ok: true, ...index });
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/file") {
    const relPath = queryReqNonEmptyString(url, "path");
    const doc = await kernel.memoryStore.readRawDocument(relPath);
    sendJson(res, 200, { ok: true, ...doc });
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/read") {
    const relPath = queryReqNonEmptyString(url, "path");
    const startLine = queryOptSafeInt(url, "startLine", { min: 1 });
    const endLine = queryOptSafeInt(url, "endLine", { min: 1 });
    const span = await kernel.memoryStore.readSpan(relPath, {
      actor: "user",
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    });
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
    const result = await kernel.memoryStore.search(queries, { scope });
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
    const note = await kernel.memoryStore.appendInboxNote({
      category,
      slug,
      content,
    });
    sendJson(res, 200, { ok: true, ...note });
    return true;
  }

  if (method === "POST" && pathname === "/api/memory/write") {
    const body = await readJsonBody(req);
    const relPath = bodyDecoders.reqNonEmptyString(body.path, "path");
    const content = bodyDecoders.reqString(body.content, "content");
    const written = await kernel.memoryStore.writeManagedFile(relPath, content);
    sendJson(res, 200, { ok: true, ...written });
    return true;
  }

  if (method === "POST" && pathname === "/api/dream") {
    const body = await readJsonBody(req);
    const force = bodyDecoders.optBoolean(body.force, "force");
    const fallbackProvider =
      body.backend === undefined && body.model !== undefined
        ? resolveAmbientProvider(config, {
            activeBots: kernel.stateStore.listBots(),
          })
        : undefined;
    const binding = resolveOptionalBindingInput(
      config,
      body.backend,
      body.model,
      fallbackProvider,
    );
    const outcome = await kernel.dreamRunner.runDream({
      ...(binding ? { binding } : {}),
      ...(force !== undefined ? { force } : {}),
    });
    sendJson(res, 200, { ok: true, ...outcome });
    return true;
  }

  return false;
};
