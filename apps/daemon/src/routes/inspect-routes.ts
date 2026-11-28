import {
  inspectSessionContext,
  isErrnoCode,
  isJsonObject,
  type JsonObject,
} from "@mas-chat/protocol";
import {
  BadRequestError,
  NotFoundError,
  readJsonBody,
  safeDecodePathParam,
  sendJson,
} from "../http-utils.js";
import {
  bodyDecoders,
  parseSafeIntText,
  queryOptNonEmptyString,
  queryRawParam,
  queryReqNonEmptyString,
  type SubRouteHandler,
} from "../route-decoders.js";

function statusForRecallFailure(result: JsonObject): number {
  const err = isJsonObject(result.error) ? result.error : undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  if (code === "ref_not_authorized") return 403;
  if (
    code === "not_found" ||
    code === "unknown_run" ||
    code === "unknown_turn" ||
    code === "unknown_epoch"
  ) {
    return 404;
  }
  return 400;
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
    const result = await kernel.recall({
      ref,
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
    });
    sendJson(
      res,
      result.ok === false ? statusForRecallFailure(result) : 200,
      result,
    );
    return true;
  }

  const inspectMatch = /^\/api\/inspect\/([^/]+)$/.exec(pathname);
  if (method === "GET" && inspectMatch) {
    const rawTarget = safeDecodePathParam(inspectMatch[1]!, "target");
    const bot = kernel.stateStore.getBot(rawTarget);
    if (bot && !bot.activeEpochId) {
      throw new BadRequestError(
        `Bot '${rawTarget}' has no active epoch to inspect`,
      );
    }
    const runId = bot ? bot.activeEpochId! : rawTarget;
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
      snapshot = await kernel.journalStore.inspectRun(runId);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        throw new NotFoundError(`Unknown bot, epoch, or job '${rawTarget}'`);
      }
      throw error;
    }

    const epoch = kernel.stateStore.getEpoch(runId);
    const isJob = !epoch && kernel.stateStore.getJob(runId) !== undefined;
    const systemInstructions =
      epoch?.frozenInstructions ??
      (isJob
        ? config.readWorkerPrompt().developerPrompt
        : config.readPrompt().developerPrompt);
    const customSpecs = kernel.backends.createToolHostForRole({
      provider: snapshot.metadata.binding.provider,
      actor: isJob ? "worker" : "bot",
    })?.specs;

    const report = inspectSessionContext(
      snapshot.records,
      snapshot.metadata.binding,
      {
        ...(headTurnId ? { headTurnId } : {}),
        ...(customSpecs ? { customSpecs } : {}),
        foldTriggerChars,
        developerPrompt: systemInstructions,
      },
    );
    sendJson(res, 200, { ok: true, report });
    return true;
  }

  if (method === "GET" && pathname === "/api/search") {
    const q = queryReqNonEmptyString(url, "q");
    const sessionId = queryOptNonEmptyString(url, "sessionId");
    const hits = await kernel.journalStore.searchTurns(q, {
      ...(sessionId ? { sessionId } : {}),
    });
    sendJson(res, 200, { ok: true, hits });
    return true;
  }

  return false;
};
