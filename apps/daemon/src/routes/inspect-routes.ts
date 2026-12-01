import {
  assertNever,
  assertSafeId,
  inspectSessionContext,
  isErrnoCode,
  isJsonObject,
  omitUndefined,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";
import {
  NotFoundError,
  readJsonBody,
  safeDecodePathParam,
  sendJson,
} from "../http-utils.js";
import {
  bodyDecoders,
  parseSafeIntText,
  queryOptBoolean,
  queryOptNonEmptyString,
  queryOptSafeInt,
  queryRawParam,
  queryReqNonEmptyString,
  type SubRouteHandler,
} from "../route-decoders.js";

function statusForRecallFailure(result: JsonObject): number {
  const err = isJsonObject(result.error) ? result.error : undefined;
  const category = err?.category as DomainErrorCategory | undefined;
  if (!category) return 400;
  switch (category) {
    case "bad_request":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "payload_too_large":
      return 413;
    case "unprocessable":
      return 422;
    case "rate_limited":
      return 429;
    case "upstream_failure":
      return 502;
    default:
      return assertNever(category);
  }
}

export const handleInspectRoutes: SubRouteHandler = async (
  deps,
  req,
  res,
  method,
  pathname,
  url,
) => {
  const { config, kernel } = deps;

  if (method === "POST" && pathname === "/api/recall") {
    const body = await readJsonBody(req);
    const ref = bodyDecoders.reqNonEmptyString(body.ref, "ref");
    const offset = bodyDecoders.optSafeInt(body.offset, "offset", { min: 0 });
    const limit = bodyDecoders.optSafeInt(body.limit, "limit", {
      min: 1,
      max: 12_000,
    });
    const result = await kernel.recall(omitUndefined({ ref, offset, limit }));
    sendJson(
      res,
      result.ok === false ? statusForRecallFailure(result) : 200,
      result,
    );
    return true;
  }

  const inspectMatch = /^\/api\/inspect\/([^/]+)$/.exec(pathname);
  if (method === "GET" && inspectMatch) {
    const threadId = assertSafeId(
      safeDecodePathParam(inspectMatch[1]!, "threadId"),
    );
    const thread = kernel.stateStore.getThread(threadId);
    if (!thread) {
      throw new NotFoundError(`Unknown thread '${threadId}'`);
    }

    const headTurnId = queryOptNonEmptyString(url, "head");
    const rawFold = queryRawParam(url, "foldTrigger");
    let foldTriggerChars: number | null | undefined = config.foldTriggerChars;
    if (rawFold !== undefined) {
      const normalized = rawFold.trim().toLowerCase();
      if (["off", "none", "0", "false"].includes(normalized)) {
        foldTriggerChars = null;
      } else {
        foldTriggerChars = parseSafeIntText(rawFold, "foldTrigger", { min: 1 });
      }
    }

    let snapshot;
    try {
      snapshot = await kernel.journalStore.getSession(threadId);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        throw new NotFoundError(`Thread '${threadId}' has no journal yet`);
      }
      throw error;
    }

    const activePrompt =
      thread.parentThreadId === null
        ? config.readPrompt()
        : config.readSubagentPrompt();
    const systemInstructions =
      thread.frozenInstructions ?? activePrompt.developerPrompt;
    const customSpecs = kernel.composeToolHostForThread(thread).specs;

    const report = inspectSessionContext(
      snapshot.records,
      snapshot.metadata.binding,
      omitUndefined({
        headTurnId,
        customSpecs,
        foldTriggerChars,
        developerPrompt: systemInstructions,
      }),
    );
    sendJson(res, 200, { ok: true, report });
    return true;
  }

  if (method === "GET" && pathname === "/api/search") {
    const q = queryReqNonEmptyString(url, "q");
    const threadIdRaw = queryOptNonEmptyString(url, "threadId");
    const threadId = threadIdRaw ? assertSafeId(threadIdRaw) : undefined;
    const includeArchived = queryOptBoolean(url, "includeArchived");
    const limit = queryOptSafeInt(url, "limit", { min: 1, max: 200 });
    const hits = kernel.searchTurns(
      q,
      omitUndefined({ threadId, includeArchived, limit }),
    );
    sendJson(res, 200, { ok: true, hits });
    return true;
  }

  if (method === "GET" && pathname === "/api/usage") {
    const day = queryOptNonEmptyString(url, "day");
    const usage = kernel.getUsageSummary(day);
    sendJson(res, 200, { ok: true, usage });
    return true;
  }

  return false;
};
