import { Effect, Stream } from "effect";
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
  const { closeServer, onShutdownRequested, runtime, sseCleanups, startedAt, workbench } =
    deps;

  if (method === "GET" && pathname === "/api/status") {
    const status = await workbench.getRuntimeStatus(startedAt);
    sendJson(res, 200, { ok: true, ...status });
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

    const cursor = workbench.getEventStreamCursor();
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
                  data: {
                    ...cursor,
                    afterSeq: afterSeq ?? cursor.latestSeq,
                    resetRequired,
                  },
                })
              ) {
                return;
              }
            }
            const stream = workbench.subscribeEvents(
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
    sendJson(res, 202, { ok: true, shuttingDown: true });
    onShutdownRequested?.();
    void closeServer();
    return true;
  }

  return false;
};
