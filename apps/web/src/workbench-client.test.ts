import { describe, expect, it } from "vitest";
import {
  TurnStreamDeltaPayload,
  WorkspaceEvent,
} from "@mas-chat/protocol";
import {
  createWorkbenchApiClient,
  WORKBENCH_TOKEN_HEADER,
  type StreamHandshakePayload,
} from "./workbench-client.js";

function makeSseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(enc.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("WorkbenchApiClient (Schema v5 Pure WorkspaceEvent SSE)", () => {
  it("attaches x-mas-workbench-token header on JSON & command requests", async () => {
    let seenHeaders: HeadersInit | undefined;
    let seenUrl = "";
    let seenMethod = "";
    let seenBody = "";
    const client = createWorkbenchApiClient({
      getToken: () => "wb-secret-token",
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenMethod = String(init?.method ?? "GET");
        seenBody = typeof init?.body === "string" ? init.body : "";
        seenHeaders = init?.headers;
        if (seenMethod === "PATCH") {
          return new Response(
            JSON.stringify({
              ok: true,
              thread: {
                threadId: "thr_1",
                title: "Renamed Session",
                titleSource: "user",
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true, accepted: true }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const res = await client.dispatchThreadCommand("thr_1", {
      _tag: "Submit",
      commandId: "cmd_1",
      prompt: "Hello",
      busyPolicy: "queue",
    });
    expect(res.ok).toBe(true);
    expect(seenUrl).toBe("/api/threads/thr_1/commands");
    expect(seenMethod).toBe("POST");
    expect((seenHeaders as Record<string, string>)[WORKBENCH_TOKEN_HEADER]).toBe(
      "wb-secret-token",
    );

    const renameRes = await client.renameThread("thr_1", "Renamed Session");
    expect(seenUrl).toBe("/api/threads/thr_1");
    expect(seenMethod).toBe("PATCH");
    expect(JSON.parse(seenBody)).toEqual({ title: "Renamed Session" });
    expect((seenHeaders as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
    expect((seenHeaders as Record<string, string>)[WORKBENCH_TOKEN_HEADER]).toBe(
      "wb-secret-token",
    );
    expect(renameRes).toEqual({
      ok: true,
      thread: {
        threadId: "thr_1",
        title: "Renamed Session",
        titleSource: "user",
      },
    });
  });

  it("delivers handshake, boot-change resync trigger, and unsequenced TurnStreamDelta + sequenced WorkspaceEvents", async () => {
    const events: WorkspaceEvent[] = [];
    const handshakes: StreamHandshakePayload[] = [];
    let resyncCount = 0;
    let stop: (() => void) | undefined;

    const deltaEv = WorkspaceEvent.TurnStreamDelta({
      at: "2026-12-01T00:00:00.000Z",
      threadId: "thr_1",
      turnId: "t_1",
      delta: TurnStreamDeltaPayload.AssistantText({
        stepIndex: 0,
        itemId: "m1",
        phase: "final_answer",
        text: "chunk",
      }),
    });
    const resEv = WorkspaceEvent.WorkspaceResourceChanged({
      seq: 12,
      at: "2026-12-01T00:00:01.000Z",
      resource: "board",
      revisionOrId: 3,
    });

    const client = createWorkbenchApiClient({
      getToken: () => "tok",
      fetchImpl: async () =>
        makeSseResponse([
          `event: stream_handshake\ndata: ${JSON.stringify({
            bootId: "boot_new",
            latestSeq: 12,
            oldestReplaySeq: 1,
            afterSeq: 5,
            resetRequired: false,
          })}\n\n`,
          `event: TurnStreamDelta\ndata: ${JSON.stringify(deltaEv)}\n\n`,
          `id: 12\nevent: WorkspaceResourceChanged\ndata: ${JSON.stringify(resEv)}\n\n`,
        ]),
    });

    await new Promise<void>((resolve) => {
      stop = client.connectWorkspaceEvents({
        getKnownBootId: () => "boot_old",
        getLastSeq: () => 5,
        onHandshake: (hs) => handshakes.push(hs),
        onResyncRequired: () => {
          resyncCount += 1;
        },
        onEvent: (ev) => {
          events.push(ev);
          if (events.length === 2) {
            stop?.();
            resolve();
          }
        },
      });
    });

    expect(handshakes.length).toBe(1);
    expect(resyncCount).toBe(1);
    expect(events.map((e) => e._tag)).toEqual([
      "TurnStreamDelta",
      "WorkspaceResourceChanged",
    ]);
  });
});
