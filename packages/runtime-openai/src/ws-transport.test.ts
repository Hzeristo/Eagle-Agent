import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import type OpenAI from "openai";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@mas-chat/protocol";
import { buildStatelessResponseRequest } from "./request.js";
import { OpenAIResponsesTransport } from "./transport.js";
import {
  OpenAIWarmWebSocketPool,
  resolveResponsesWebSocketUrl,
} from "./ws-transport.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function encodeServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function attachClientFrameReader(
  socket: Duplex,
  onJsonMessage: (msg: JsonObject) => void,
): void {
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0]! & 0x0f;
      const masked = (buffer[1]! & 0x80) !== 0;
      let payloadLen = buffer[1]! & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + payloadLen) return;

      let payload = buffer.subarray(
        offset + maskBytes,
        offset + maskBytes + payloadLen,
      );
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          unmasked[i] = payload[i]! ^ mask[i % 4]!;
        }
        payload = unmasked;
      }
      buffer = buffer.subarray(offset + maskBytes + payloadLen);

      if (opcode === 0x8) {
        socket.end(Buffer.from([0x88, 0x00]));
        return;
      }
      if (opcode === 0x1) {
        onJsonMessage(JSON.parse(payload.toString("utf8")) as JsonObject);
      }
    }
  });
}

async function startMockResponsesWsServer(options: {
  onClientEvent: (
    msg: JsonObject,
    sendServerEvent: (ev: JsonObject) => void,
    socket: Duplex,
  ) => void;
  rejectUpgradeStatus?: number;
}): Promise<{
  authHeaders: string[];
  baseURL: string;
  upgradeCount: () => number;
  upgradePaths: string[];
}> {
  let upgrades = 0;
  const authHeaders: string[] = [];
  const upgradePaths: string[] = [];
  const sockets = new Set<Duplex>();

  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    upgrades += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    authHeaders.push(String(req.headers.authorization ?? ""));
    upgradePaths.push(req.url ?? "");

    if (options.rejectUpgradeStatus) {
      socket.write(
        `HTTP/1.1 ${options.rejectUpgradeStatus} Bad Gateway\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }

    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    const sendServerEvent = (ev: JsonObject): void => {
      if (!socket.destroyed) {
        socket.write(encodeServerTextFrame(JSON.stringify(ev)));
      }
    };

    attachClientFrameReader(socket, (msg) => {
      options.onClientEvent(msg, sendServerEvent, socket);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    authHeaders,
    upgradePaths,
    upgradeCount: () => upgrades,
  };
}

describe("OpenAI `/v1/responses` Warm WebSocket Transport", () => {
  it("normalizes HTTP/HTTPS baseURLs to `/v1/responses` WebSocket endpoints without duplicating `/v1`", () => {
    expect(resolveResponsesWebSocketUrl("https://api.openai.com/v1")).toBe(
      "wss://api.openai.com/v1/responses",
    );
    expect(resolveResponsesWebSocketUrl("http://127.0.0.1:8080")).toBe(
      "ws://127.0.0.1:8080/v1/responses",
    );
    expect(
      resolveResponsesWebSocketUrl("https://gateway.example.com/openai/v1/"),
    ).toBe("wss://gateway.example.com/openai/v1/responses");
  });

  it("reuses one persistent WebSocket across prewarm + multiple foreground streams, multiplexes stream_id lanes, and evicts idle sockets via Effect Clock", async () => {
    const receivedFrames: JsonObject[] = [];
    const srv = await startMockResponsesWsServer({
      onClientEvent(msg, send) {
        receivedFrames.push(msg);
        if (msg.generate === false) {
          return;
        }
        const lane = String(msg.stream_id ?? "");
        const promptText = JSON.stringify(msg.input);
        const tag = promptText.includes("second") ? "two" : "one";
        setTimeout(() => {
          send({
            type: "response.created",
            stream_id: lane,
            sequence_number: 1,
            response: { id: `resp-${tag}`, status: "in_progress" },
          });
          send({
            type: "response.completed",
            stream_id: lane,
            sequence_number: 2,
            response: {
              id: `resp-${tag}`,
              status: "completed",
              output: [],
            },
          });
        }, tag === "one" ? 20 : 5);
      },
    });

    const testRuntime = ManagedRuntime.make(TestClock.layer());
    cleanups.push(async () => {
      await testRuntime.dispose();
    });

    const pool = new OpenAIWarmWebSocketPool({
      apiKey: "sk-test-ws",
      baseURL: srv.baseURL,
      idleLeaseMs: 120_000,
      runtime: testRuntime,
    });
    cleanups.push(async () => pool.resetConnections());

    await pool.prewarm({
      model: "gpt-6-astra",
      instructions: "Frozen frame system prompt",
      promptCacheKey: "cache-1",
    });

    const req1 = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "first" }],
      { threadId: "s1" },
      false,
    );
    const req2 = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "second" }],
      { threadId: "s1" },
      false,
    );

    // Concurrent multiplexed lanes on the SAME warm socket!
    const [s1, s2] = await Promise.all([
      pool.createStream(req1),
      pool.createStream(req2),
    ]);
    const collect = async (iter: AsyncIterable<JsonObject>) => {
      const out: JsonObject[] = [];
      for await (const ev of iter) out.push(ev);
      return out;
    };
    const [events1, events2] = await Promise.all([collect(s1), collect(s2)]);

    expect(srv.upgradeCount()).toBe(1);
    expect(srv.authHeaders).toEqual(["Bearer sk-test-ws"]);
    expect(srv.upgradePaths).toEqual(["/v1/responses"]);
    expect(receivedFrames).toHaveLength(3);
    expect(receivedFrames[0]).toMatchObject({
      type: "response.create",
      generate: false,
      store: false,
    });
    expect(receivedFrames[1]).not.toHaveProperty("stream");
    expect(receivedFrames[1]).not.toHaveProperty("background");
    expect(receivedFrames[1]?.store).toBe(false);

    expect(events1.map((e) => (e.response as JsonObject)?.id)).toEqual([
      "resp-one",
      "resp-one",
    ]);
    expect(events1[0]).not.toHaveProperty("stream_id");
    expect(events2.map((e) => (e.response as JsonObject)?.id)).toEqual([
      "resp-two",
      "resp-two",
    ]);

    // Advance virtual TestClock by 119s -> socket still open; at 120s -> evicted cleanly!
    expect(pool.hasOpenSocket).toBe(true);
    await testRuntime.runPromise(TestClock.adjust("119 seconds"));
    expect(pool.hasOpenSocket).toBe(true);
    await testRuntime.runPromise(TestClock.adjust("1 second"));
    expect(pool.hasOpenSocket).toBe(false);

    const s3 = await pool.createStream(req1);
    const events3 = await collect(s3);
    expect(events3).toHaveLength(2);
    expect(srv.upgradeCount()).toBe(2);
  });

  it("keeps background:true runs on durable HTTP SSE while transparently falling back to HTTP SSE if WS Upgrade is blocked", async () => {
    const blockedWs = await startMockResponsesWsServer({
      rejectUpgradeStatus: 502,
      onClientEvent() {},
    });

    const httpCalls: Array<{ background: boolean }> = [];
    const mockClient = {
      responses: {
        async create(req: { background?: boolean }) {
          httpCalls.push({ background: req.background === true });
          return (async function* () {
            yield {
              type: "response.completed",
              sequence_number: 1,
              response: { id: "http-resp", status: "completed", output: [] },
            };
          })();
        },
      },
    } as unknown as OpenAI;

    const pool = new OpenAIWarmWebSocketPool({
      apiKey: "sk-test",
      baseURL: blockedWs.baseURL,
    });
    cleanups.push(async () => pool.resetConnections());

    const transport = new OpenAIResponsesTransport(mockClient, {
      wsPool: pool,
    });

    const bgReq = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "durable bg" }],
      {},
      true,
    );
    const bgEvents: JsonObject[] = [];
    for await (const ev of await transport.create(bgReq)) bgEvents.push(ev);
    expect(blockedWs.upgradeCount()).toBe(0);
    expect(httpCalls).toEqual([{ background: true }]);

    const fgReq = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "foreground burst" }],
      {},
      false,
    );
    const fgEvents: JsonObject[] = [];
    for await (const ev of await transport.create(fgReq)) fgEvents.push(ev);
    expect(blockedWs.upgradeCount()).toBe(1);
    expect(httpCalls).toEqual([{ background: true }, { background: false }]);
    expect(fgEvents).toHaveLength(1);
  });
});
