import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveAmbientProvider } from "@mas-chat/config";
import { isErrnoCode, TOOL_CAPABILITY_SCOPES } from "@mas-chat/protocol";
import {
  assertSafeId,
  TERMINAL_DELIVERABLE_DISPOSITIONS,
  WORKER_JOB_STATUSES,
} from "@mas-chat/storage";
import {
  BadRequestError,
  NotFoundError,
  readJsonBody,
  safeDecodePathParam,
  sendJson,
} from "../http-utils.js";
import {
  bodyDecoders,
  DELIVERY_POLICIES,
  queryOptBoolean,
  queryOptEnum,
  queryOptNonEmptyString,
  queryOptSafeInt,
  resolveOptionalBindingInput,
  WORKER_STEER_MODES,
  WORKER_VISIBILITIES,
  type SubRouteHandler,
} from "../route-decoders.js";
import { loadProjectedTurnsForRun } from "../turn-projection.js";

export const handleJobRoutes: SubRouteHandler = async (
  deps,
  req,
  res,
  method,
  pathname,
  url,
) => {
  const { config, kernel } = deps;

  if (method === "GET" && pathname === "/api/jobs") {
    const status = queryOptEnum(url, "status", WORKER_JOB_STATUSES);
    const ownerBotId = queryOptNonEmptyString(url, "ownerBotId");
    const limit = queryOptSafeInt(url, "limit", { min: 1, max: 500 }) ?? 100;
    const jobs = kernel.stateStore.listJobs({
      limit,
      ...(status ? { status } : {}),
      ...(ownerBotId ? { ownerBotId } : {}),
    });
    sendJson(res, 200, { ok: true, jobs });
    return true;
  }

  if (method === "POST" && pathname === "/api/jobs") {
    const body = await readJsonBody(req);
    const objective = bodyDecoders.reqNonEmptyString(
      body.objective,
      "objective",
      { trim: false },
    );
    const refs =
      bodyDecoders.optStringArray(body.refs, "refs", {
        nonEmptyItems: true,
      }) ?? [];
    const rubricRefs =
      bodyDecoders.optStringArray(body.rubricRefs, "rubricRefs", {
        nonEmptyItems: true,
      }) ?? [];
    const scopeKeys = bodyDecoders.optStringArray(body.scopeKeys, "scopeKeys", {
      nonEmptyItems: true,
    });
    const rawCaps = bodyDecoders.optStringArray(
      body.allowedCapabilities,
      "allowedCapabilities",
    );
    const allowedCapabilities = rawCaps?.map((cap, idx) =>
      bodyDecoders.reqEnum(
        cap,
        `allowedCapabilities[${idx}]`,
        TOOL_CAPABILITY_SCOPES,
      ),
    );
    const deliveryPolicy =
      bodyDecoders.optEnum(
        body.deliveryPolicy,
        "deliveryPolicy",
        DELIVERY_POLICIES,
      ) ?? "notify";
    const visibility =
      bodyDecoders.optEnum(
        body.visibility,
        "visibility",
        WORKER_VISIBILITIES,
      ) ?? "standard";
    const ownerBotId = bodyDecoders.optNonEmptyString(
      body.ownerBotId,
      "ownerBotId",
    );
    const groupId = bodyDecoders.optNonEmptyString(body.groupId, "groupId");
    const jobId = bodyDecoders.optNonEmptyString(body.jobId, "jobId");
    const maxToolRounds = bodyDecoders.optSafeInt(
      body.maxToolRounds,
      "maxToolRounds",
      { min: 1 },
    );
    const uncachedTokenBudget = bodyDecoders.optSafeInt(
      body.uncachedTokenBudget,
      "uncachedTokenBudget",
      { min: 1 },
    );
    const waitBody = bodyDecoders.optBoolean(body.wait, "wait");
    const waitQuery = queryOptBoolean(url, "wait");
    if (
      waitBody !== undefined &&
      waitQuery !== undefined &&
      waitBody !== waitQuery
    ) {
      throw new BadRequestError("Conflicting wait parameter in body and query");
    }
    const wait = (waitBody ?? waitQuery) === true;

    const ownerBot = ownerBotId
      ? kernel.stateStore.getBot(ownerBotId)
      : undefined;
    const ownerProvider = (ownerBot?.workerBinding ?? ownerBot?.binding)
      ?.provider;
    const fallbackProvider =
      body.backend === undefined && body.model !== undefined
        ? (ownerProvider ??
          resolveAmbientProvider(config, {
            activeBots: kernel.stateStore.listBots(),
          }))
        : ownerProvider;
    const binding = resolveOptionalBindingInput(
      config,
      body.backend,
      body.model,
      fallbackProvider,
    );

    const created = await kernel.workerPool.dispatchJob({
      objective,
      refs,
      rubricRefs,
      deliveryPolicy,
      visibility,
      ...(scopeKeys ? { scopeKeys } : {}),
      ...(allowedCapabilities ? { allowedCapabilities } : {}),
      ...(binding ? { binding } : {}),
      ...(ownerBotId ? { ownerBotId } : {}),
      ...(groupId ? { groupId } : {}),
      ...(jobId ? { jobId } : {}),
      ...(maxToolRounds !== undefined ? { maxToolRounds } : {}),
      ...(uncachedTokenBudget !== undefined ? { uncachedTokenBudget } : {}),
    });

    const job = wait
      ? await kernel.workerPool.waitForJob(created.jobId)
      : created;
    sendJson(res, 200, { ok: true, job });
    return true;
  }

  const jobRouteMatch = /^\/api\/jobs\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  if (jobRouteMatch) {
    const jobId = safeDecodePathParam(jobRouteMatch[1]!, "jobId");
    const subAction = jobRouteMatch[2];

    if (method === "GET" && !subAction) {
      assertSafeId(jobId);
      const wait = queryOptBoolean(url, "wait") === true;
      const includeTurns = queryOptBoolean(url, "includeTurns") === true;
      const job = wait
        ? await kernel.workerPool.waitForJob(jobId)
        : kernel.stateStore.getJob(jobId);
      if (!job) throw new NotFoundError(`Unknown job '${jobId}'`);

      let deliverable: unknown;
      const delivPath = path.join(
        kernel.journalStore.jobDirectory(jobId),
        "deliverable.json",
      );
      try {
        deliverable = JSON.parse(await readFile(delivPath, "utf8"));
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }
      const turns = includeTurns
        ? await loadProjectedTurnsForRun(kernel.journalStore, jobId)
        : undefined;
      const relatedRefs = kernel.stateStore.getOneHopRelatedRefs(`job:${jobId}`);
      sendJson(res, 200, {
        ok: true,
        job,
        isRunning: kernel.workerPool.isJobRunning(jobId),
        ...(deliverable === undefined ? {} : { deliverable }),
        ...(turns === undefined ? {} : { turns }),
        relatedRefs,
      });
      return true;
    }

    if (method === "POST" && subAction === "steer") {
      const body = await readJsonBody(req);
      const message = bodyDecoders.reqNonEmptyString(body.message, "message", {
        trim: false,
      });
      const mode =
        bodyDecoders.optEnum(body.mode, "mode", WORKER_STEER_MODES) ?? "steer";
      const outcome = await kernel.workerPool.steerJob(jobId, message, mode);
      sendJson(res, 200, { ok: true, jobId, ...outcome });
      return true;
    }

    if (method === "POST" && subAction === "cancel") {
      const job = await kernel.workerPool.cancelJob(jobId);
      sendJson(res, 200, { ok: true, job });
      return true;
    }

    if (method === "POST" && subAction === "disposition") {
      const body = await readJsonBody(req);
      const disposition = bodyDecoders.reqEnum(
        body.disposition,
        "disposition",
        TERMINAL_DELIVERABLE_DISPOSITIONS,
      );
      const job = kernel.workerPool.recordDeliverableDisposition(
        jobId,
        disposition,
      );
      sendJson(res, 200, { ok: true, job });
      return true;
    }
  }

  return false;
};
