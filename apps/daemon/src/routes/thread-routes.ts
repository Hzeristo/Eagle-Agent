import { randomUUID } from "node:crypto";
import {
  assertSafeId,
  decodeWithSchema,
  omitUndefined,
  UserThreadCommandSchema,
} from "@mas-chat/protocol";
import {
  BadRequestError,
  readJsonBody,
  safeDecodePathParam,
  sendJson,
} from "../http-utils.js";
import {
  bodyDecoders,
  queryOptBoolean,
  queryOptNonEmptyString,
  resolveOptionalBindingInput,
  type SubRouteHandler,
} from "../route-decoders.js";

const failBadRequest = (message: string): never => {
  throw new BadRequestError(message);
};

export const handleThreadRoutes: SubRouteHandler = async (
  deps,
  req,
  res,
  method,
  pathname,
  url,
) => {
  const { config, workbench } = deps;

  if (method === "GET" && pathname === "/api/threads") {
    const includeArchived = queryOptBoolean(url, "includeArchived");
    const parentThreadIdRaw = queryOptNonEmptyString(url, "parentThreadId");
    const rootsOnly = queryOptBoolean(url, "rootsOnly");
    const parentThreadId =
      rootsOnly === true
        ? null
        : parentThreadIdRaw !== undefined
          ? assertSafeId(parentThreadIdRaw)
          : undefined;
    const threads = await workbench.listThreads(
      omitUndefined({ includeArchived, parentThreadId }),
    );
    sendJson(res, 200, { ok: true, threads });
    return true;
  }

  if (method === "POST" && pathname === "/api/threads") {
    const body = await readJsonBody(req);
    if (body.parentThreadId !== undefined && body.parentThreadId !== null) {
      throw new BadRequestError(
        "parentThreadId is not permitted on POST /api/threads; child subagents are spawned via subagent tool",
      );
    }
    if (body.mountPolicy !== undefined) {
      throw new BadRequestError(
        "mountPolicy cannot be overridden via POST /api/threads",
      );
    }
    const threadIdRaw = bodyDecoders.optNonEmptyString(
      body.threadId,
      "threadId",
    );
    const threadId = threadIdRaw ? assertSafeId(threadIdRaw) : undefined;
    const title = bodyDecoders.optNonEmptyString(body.title, "title", {
      maxLength: 160,
    });
    const objective = bodyDecoders.optNonEmptyString(
      body.objective,
      "objective",
    );
    const maxToolRounds = bodyDecoders.optSafeInt(
      body.maxToolRounds,
      "maxToolRounds",
      { min: 1, max: 64 },
    );
    const binding = resolveOptionalBindingInput(
      config,
      body.provider ?? body.backend,
      body.model,
    );

    const thread = await workbench.createRootThread(
      omitUndefined({
        threadId,
        title,
        objective,
        binding,
        maxToolRounds,
      }),
    );
    sendJson(res, 201, { ok: true, thread });
    return true;
  }

  const commandMatch = /^\/api\/threads\/([^/]+)\/commands$/.exec(pathname);
  if (method === "POST" && commandMatch) {
    const threadId = assertSafeId(
      safeDecodePathParam(commandMatch[1]!, "threadId"),
    );
    const rawBody = await readJsonBody(req);
    const withCommandId =
      rawBody.commandId === undefined
        ? { ...rawBody, commandId: `cmd_${randomUUID().slice(0, 12)}` }
        : rawBody;
    const command = decodeWithSchema(
      UserThreadCommandSchema,
      withCommandId,
      failBadRequest,
      "command",
    );
    const receipt = await workbench.dispatchUserCommand(threadId, command);
    sendJson(res, 202, { ok: receipt.accepted, ...receipt });
    return true;
  }

  const detailMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
  if (detailMatch) {
    const threadId = assertSafeId(
      safeDecodePathParam(detailMatch[1]!, "threadId"),
    );
    if (method === "GET") {
      const detail = await workbench.getThreadDetail(threadId);
      sendJson(res, 200, { ok: true, ...detail });
      return true;
    }
    if (method === "PATCH") {
      const body = await readJsonBody(req);
      const title = bodyDecoders.reqNonEmptyString(body.title, "title", {
        maxLength: 160,
      });
      const thread = await workbench.renameThread(threadId, title);
      sendJson(res, 200, { ok: true, thread });
      return true;
    }
  }

  return false;
};
