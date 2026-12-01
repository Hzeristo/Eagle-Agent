import { Effect, Stream } from "effect";
import { publicConfig } from "@mas-chat/config";
import {
  assertSafeId,
  omitUndefined,
  workspaceEventSeq,
} from "@mas-chat/protocol";
import { BadRequestError, sendJson } from "../http-utils.js";
import {
  parseSafeIntText,
  queryOptBoolean,
  queryOptNonEmptyString,
  queryOptSafeInt,
  type SubRouteHandler,
} from "../route-decoders.js";
import { runScopedSseEffect } from "../turn-stream.js";

export const handleSystemRoutes: SubRouteHandler = async (
  deps,
  req,
  res,
  method,
  pathname,
  url,
) => {
  const { config, kernel, runtime, sseCleanups, startedAt } = deps;

  if (method === "GET" && pathname === "/api/status") {
    const prompt = config.readPrompt();
    const subagentPrompt = config.readSubagentPrompt();
    const threads = kernel.listThreads({ includeArchived: true });
    const usage = kernel.getUsageSummary();
    const cursor = kernel.getEventStreamCursor();
    const activeFibers = await kernel.activeFiberCount();

    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      startedAt,
      dataDirectory: config.dataDirectory,
      promptVersion: prompt.version,
      subagentPromptVersion: subagentPrompt.version,
      config: publicConfig(config),
      dailySubagentBudgetUsd: config.daemon.dailySubagentBudgetUsd,
      foldTriggerChars: config.foldTriggerChars,
      frameCeilingChars: config.daemon.frameCeilingChars,
      activeFibers,
      activeQueues: kernel.activeQueueCount(),
      unconsumedFrictionCount:
        kernel.stateStore.countUnconsumedFrictionEvents(),
      threads,
      usage,
      cursor,
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/events") {
    const lastEventIdHeader = req.headers["last-event-id"];
    let afterSeq: number | undefined;
    if (lastEventIdHeader !== undefined) {
      if (
        typeof lastEventIdHeader !== "string" ||
        lastEventIdHeader.trim() === ""
      ) {
        throw new BadRequestError(
          "Last-Event-ID header must be a non-negative integer",
        );
      }
      afterSeq = parseSafeIntText(lastEventIdHeader, "Last-Event-ID", {
        min: 0,
      });
    } else {
      afterSeq = queryOptSafeInt(url, "afterSeq", { min: 0 });
    }

    const threadIdRaw = queryOptNonEmptyString(url, "threadId");
    const threadId = threadIdRaw ? assertSafeId(threadIdRaw) : undefined;
    const wantHandshake = queryOptBoolean(url, "handshake") === true;

    const cursor = kernel.getEventStreamCursor();
    const oldest = cursor.oldestReplaySeq ?? cursor.latestSeq + 1;
    const resetRequired =
      afterSeq !== undefined &&
      (afterSeq > cursor.latestSeq || (afterSeq > 0 && afterSeq + 1 < oldest));

    await runtime.runPromise(
      runScopedSseEffect(
        {
          req,
          res,
          sseCleanups,
          extraHeaders: {
            "X-Mas-Boot-Id": cursor.bootId,
            "X-Mas-Oldest-Seq": String(cursor.oldestReplaySeq ?? 0),
            "X-Mas-Latest-Seq": String(cursor.latestSeq),
          },
        },
        (writer) =>
          Effect.gen(function* () {
            if (wantHandshake && !writer.isClosed) {
              if (
                !writer.writeFrame({
                  event: "stream_handshake",
                  data: { ...cursor, afterSeq: afterSeq ?? cursor.latestSeq, resetRequired },
                })
              ) {
                return;
              }
            }
            const stream = kernel.subscribeEvents(
              omitUndefined({ afterSeq, threadId }),
            );
            yield* stream.pipe(
              Stream.takeWhile(() => !writer.isClosed),
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  const seq = workspaceEventSeq(ev);
                  writer.writeFrame(
                    omitUndefined({
                      id: seq,
                      event: ev._tag,
                      data: ev,
                    }),
                  );
                }),
              ),
            );
          }),
      ),
    );
    return true;
  }

  if (method === "POST" && pathname === "/api/shutdown") {
    sendJson(res, 200, { ok: true, shuttingDown: true });
    setImmediate(() => {
      deps.onShutdownRequested?.();
      void deps.closeServer();
    });
    return true;
  }

  return false;
};
