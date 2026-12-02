import {
  assertNever,
  assertSafeId,
  isJsonObject,
  omitUndefined,
  type DomainErrorCategory,
  type JsonObject,
} from "@mas-chat/protocol";
import {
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
  const { workbench } = deps;

  if (method === "POST" && pathname === "/api/recall") {
    const body = await readJsonBody(req);
    const ref = bodyDecoders.reqNonEmptyString(body.ref, "ref");
    const offset = bodyDecoders.optSafeInt(body.offset, "offset", { min: 0 });
    const limit = bodyDecoders.optSafeInt(body.limit, "limit", {
      min: 1,
      max: 12_000,
    });
    const result = await workbench.recall(omitUndefined({ ref, offset, limit }));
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
    const headRaw = queryOptNonEmptyString(url, "head");
    const headTurnId = headRaw !== undefined ? assertSafeId(headRaw) : null;
    const rawFold = queryRawParam(url, "foldTrigger");
    let foldTriggerChars: number | null | undefined;
    if (rawFold !== undefined) {
      const normalized = rawFold.trim().toLowerCase();
      if (["off", "none", "0", "false"].includes(normalized)) {
        foldTriggerChars = null;
      } else {
        foldTriggerChars = parseSafeIntText(rawFold, "foldTrigger", { min: 1 });
      }
    }

    const report = await workbench.inspectThreadContext(
      threadId,
      omitUndefined({ headTurnId, foldTriggerChars }),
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
    const hits = workbench.searchTurns(
      q,
      omitUndefined({ threadId, includeArchived, limit }),
    );
    sendJson(res, 200, { ok: true, hits });
    return true;
  }

  if (method === "GET" && pathname === "/api/usage") {
    const day = queryOptNonEmptyString(url, "day");
    const usage = workbench.getUsageSummary(day);
    sendJson(res, 200, { ok: true, usage });
    return true;
  }

  return false;
};
