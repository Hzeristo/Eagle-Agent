import { randomUUID } from "node:crypto";
import {
  assertSafeId,
  decodeWithSchema,
  omitUndefined,
  ThreadCommandSchema,
  ThreadMountPolicySchema,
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
  const { config, kernel } = deps;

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
    const threads = kernel.listThreads(
      omitUndefined({ includeArchived, parentThreadId }),
    );
    sendJson(res, 200, { ok: true, threads });
    return true;
  }

  if (method === "POST" && pathname === "/api/threads") {
    const body = await readJsonBody(req);
    const threadIdRaw = bodyDecoders.optNonEmptyString(body.threadId, "threadId");
    const threadId = threadIdRaw ? assertSafeId(threadIdRaw) : undefined;
    const parentRaw =
      body.parentThreadId === null
        ? null
        : bodyDecoders.optNonEmptyString(body.parentThreadId, "parentThreadId");
    const parentThreadId =
      typeof parentRaw === "string"
        ? assertSafeId(parentRaw)
        : parentRaw;
    const title = bodyDecoders.optNonEmptyString(body.title, "title");
    const objective = bodyDecoders.optNonEmptyString(body.objective, "objective");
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
    const mountPolicy =
      body.mountPolicy !== undefined
        ? decodeWithSchema(
            ThreadMountPolicySchema,
            body.mountPolicy,
            failBadRequest,
            "mountPolicy",
          )
        : undefined;

    const thread = await kernel.createThread(
      omitUndefined({
        threadId,
        parentThreadId,
        title,
        objective,
        binding,
        maxToolRounds,
        mountPolicy,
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
      ThreadCommandSchema,
      withCommandId,
      failBadRequest,
      "command",
    );
    const receipt = await kernel.dispatchCommand(threadId, command);
    sendJson(res, 202, { ok: receipt.accepted, ...receipt });
    return true;
  }

  const detailMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
  if (method === "GET" && detailMatch) {
    const threadId = assertSafeId(
      safeDecodePathParam(detailMatch[1]!, "threadId"),
    );
    const detail = await kernel.getThreadDetail(threadId);
    sendJson(res, 200, { ok: true, ...detail });
    return true;
  }

  return false;
};
