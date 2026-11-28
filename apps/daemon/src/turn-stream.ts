import type http from "node:http";
import { toErrorRecord, type NormalizedEvent } from "@mas-chat/protocol";
import {
  openSseStream,
  sendDaemonError,
  sendJson,
  wantsEventStream,
  writeSseFrame,
} from "./http-utils.js";

export interface StartedBotTurnStream {
  readonly botId: string;
  readonly epochId: string;
  readonly events: AsyncIterable<NormalizedEvent>;
  readonly turnId: string;
}

/**
 * Drains a live Bot turn (`say` / `review`) inside `activeTurnDrains` so an HTTP client
 * disconnecting mid-turn never aborts or corrupts the committed prefix, while streaming
 * SSE frames (or returning a terminal JSON summary when `?stream=0`) with zero unbounded
 * delta array retention in V8 heap.
 */
export function driveBotTurnStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  activeTurnDrains: Set<Promise<void>>,
  started: StartedBotTurnStream,
): Promise<void> {
  const streamMode = wantsEventStream(req, url);
  let clientConnected = true;
  let liveForward: ((ev: NormalizedEvent) => void) | undefined;
  let preAttachEvents: NormalizedEvent[] | undefined = streamMode ? [] : undefined;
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

  openSseStream(res, {
    "X-Mas-Bot-Id": started.botId,
    "X-Mas-Epoch-Id": started.epochId,
    "X-Mas-Turn-Id": started.turnId,
  });
  writeSseFrame(res, {
    event: "turn_started",
    data: {
      botId: started.botId,
      epochId: started.epochId,
      turnId: started.turnId,
    },
  });

  const onDisconnect = () => {
    clientConnected = false;
  };
  res.on("close", onDisconnect);

  if (preAttachEvents) {
    for (const past of preAttachEvents) {
      if (clientConnected) {
        writeSseFrame(res, { event: "turn_event", data: past });
      }
    }
    preAttachEvents = undefined;
  }

  liveForward = (ev: NormalizedEvent) => {
    if (clientConnected) {
      writeSseFrame(res, { event: "turn_event", data: ev });
    }
  };

  return new Promise<void>((resolve) => {
    const finishHttp = () => {
      liveForward = undefined;
      res.off("close", onDisconnect);
      if (clientConnected && !res.destroyed && !res.writableEnded) {
        if (streamError) {
          writeSseFrame(res, {
            event: "turn_event",
            data: {
              kind: "error",
              sourceType: "server.error",
              error: toErrorRecord(streamError),
            },
          });
        }
        res.end();
      }
      resolve();
    };
    res.once("close", finishHttp);
    void trackedDrain.then(finishHttp);
  });
}
