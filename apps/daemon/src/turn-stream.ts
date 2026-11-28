import type http from "node:http";
import { toErrorRecord, type NormalizedEvent } from "@mas-chat/protocol";
import { sendDaemonError, sendJson, wantsEventStream } from "./http-utils.js";
import { createBoundedSseSink } from "./sse-sink.js";

export interface StartedBotTurnStream {
  readonly botId: string;
  readonly epochId: string;
  readonly events: AsyncIterable<NormalizedEvent>;
  readonly turnId: string;
}

/**
 * Drains a live Bot turn (`say` / `review`) inside `activeTurnDrains` so an HTTP client
 * disconnecting or getting evicted for slow consumption never aborts or corrupts the
 * committed prefix, while streaming bounded SSE frames (or returning a terminal JSON
 * summary when `?stream=0`) with `O(1)` heap residency.
 */
export function driveBotTurnStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  activeTurnDrains: Set<Promise<void>>,
  started: StartedBotTurnStream,
  sseCleanups?: Set<() => void>,
): Promise<void> {
  const streamMode = wantsEventStream(req, url);
  let liveForward: ((ev: NormalizedEvent) => void) | undefined;
  let preAttachEvents: NormalizedEvent[] | undefined = streamMode
    ? []
    : undefined;
  let terminalStatus = "completed";
  let streamError: unknown;
  let assistantText = "";

  const drainTask = (async () => {
    try {
      for await (const event of started.events) {
        if (
          !streamMode &&
          event.kind === "assistant_text" &&
          event.phase === "final_answer" &&
          event.delta
        ) {
          assistantText += event.delta;
        }
        if (event.kind === "terminal") {
          terminalStatus = event.status;
        }
        if (liveForward) {
          liveForward(event);
        } else if (preAttachEvents) {
          preAttachEvents.push(event);
        }
      }
    } catch (error) {
      streamError = error;
    }
  })();

  const trackedDrain = drainTask.finally(() => {
    activeTurnDrains.delete(trackedDrain);
  });
  activeTurnDrains.add(trackedDrain);

  if (!streamMode) {
    return trackedDrain.then(() => {
      if (streamError) {
        sendDaemonError(res, streamError);
        return;
      }
      sendJson(res, 200, {
        ok: true,
        botId: started.botId,
        epochId: started.epochId,
        turnId: started.turnId,
        status: terminalStatus,
        assistantText,
      });
    });
  }

  return new Promise<void>((resolve) => {
    let resolved = false;
    const resolveOnce = () => {
      if (resolved) return;
      resolved = true;
      liveForward = undefined;
      preAttachEvents = undefined;
      resolve();
    };

    const sink = createBoundedSseSink({
      req,
      res,
      ...(sseCleanups ? { sseCleanups } : {}),
      extraHeaders: {
        "X-Mas-Bot-Id": started.botId,
        "X-Mas-Epoch-Id": started.epochId,
        "X-Mas-Turn-Id": started.turnId,
      },
      onClose: () => {
        resolveOnce();
      },
    });

    sink.writeFrame({
      event: "turn_started",
      data: {
        botId: started.botId,
        epochId: started.epochId,
        turnId: started.turnId,
      },
    });

    if (preAttachEvents) {
      for (const past of preAttachEvents) {
        if (sink.isClosed) break;
        sink.writeFrame({ event: "turn_event", data: past });
      }
      preAttachEvents = undefined;
    }

    if (!sink.isClosed) {
      liveForward = (ev: NormalizedEvent) => {
        if (!sink.isClosed) {
          sink.writeFrame({ event: "turn_event", data: ev });
        }
      };
    }

    void trackedDrain.then(() => {
      if (!sink.isClosed) {
        if (streamError) {
          sink.writeFrame({
            event: "turn_event",
            data: {
              kind: "error",
              sourceType: "server.error",
              error: toErrorRecord(streamError),
            },
          });
        }
        sink.close();
      }
      resolveOnce();
    });
  });
}
