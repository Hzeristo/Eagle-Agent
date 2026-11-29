import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoogleGenAI } from "@google/genai";
import { GeminiIdleTimeoutError } from "./errors.js";
import { buildGeminiRequest } from "./request.js";
import { createGoogleInteractionsTransport, GoogleInteractionsTransport } from "./transport.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});
const request = buildGeminiRequest(
  [],
  [{ type: "user_input", content: [{ type: "text", text: "fixture" }] }],
  {},
);
async function endpoint(
  serve: (response: ServerResponse, request: IncomingMessage) => void,
  timeoutMs = 200,
) {
  const server = createServer(async (input, response) => {
    for await (const _chunk of input) {
      /* Read the local fixture request. */
    }
    serve(response, input);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return createGoogleInteractionsTransport(
    "fixture-key",
    `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    timeoutMs,
  );
}

describe("Gemini SDK transport", () => {
  it("requests resumed events with the opaque cursor and excludes submitted input", async () => {
    let query: URLSearchParams | undefined;
    let route: string | undefined;
    const transport = await endpoint((response, input) => {
      const url = new URL(input.url!, "http://localhost");
      query = url.searchParams;
      route = url.pathname;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end('data: {"event_type":"interaction.completed","event_id":"opaque:end","interaction":{"status":"completed"}}\n\n');
    });
    const events = [];
    for await (const event of await transport.resume("task", "opaque:cursor/100")) events.push(event);
    expect(route).toBe("/v1beta/interactions/task");
    expect(query!.get("stream")).toBe("true");
    expect(query!.get("include_input")).toBe("false");
    expect(query!.get("last_event_id")).toBe("opaque:cursor/100");
    expect(events[0]).toMatchObject({ event_id: "opaque:end" });
  });

  it("retrieves the native JSON without SDK HTTP wrappers or computed output fields", async () => {
    const native = {
      id: "task", status: "completed", steps: [
        { type: "model_output", content: [{ type: "text", text: "answer" }] },
      ],
    };
    let includeInput: string | null = null;
    const transport = await endpoint((response, input) => {
      includeInput = new URL(input.url!, "http://localhost").searchParams.get("include_input");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(native));
    });
    expect(await transport.retrieve("task")).toEqual(native);
    expect(includeInput).toBe("false");
  });

  it("reuses warm Keep-Alive sockets across steps and rotates cleanly after resetConnections()", async () => {
    const serverTimeouts: Array<string | string[] | undefined> = [];
    const connectionHeaders: Array<string | string[] | undefined> = [];
    const remotePorts: Array<number | undefined> = [];

    const transport = await endpoint((response, input) => {
      serverTimeouts.push(input.headers["x-server-timeout"]);
      connectionHeaders.push(input.headers.connection);
      remotePorts.push(input.socket.remotePort);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        'data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n',
      );
    });

    const settlePool = () =>
      new Promise<void>((resolve) => setTimeout(resolve, 20));

    for await (const _ev of await transport.create(request)) {
      /* drain step 1 */
    }
    await settlePool();
    for await (const _ev of await transport.create(request)) {
      /* drain step 2 over warm pooled socket */
    }

    expect(serverTimeouts).toEqual(["1800", "1800"]);
    expect(connectionHeaders).toEqual(["keep-alive", "keep-alive"]);
    expect(remotePorts[0]).toBeDefined();
    expect(remotePorts[1]).toBe(remotePorts[0]);

    // Simulate OS wake-from-sleep pool rotation: next call sends Connection: close once, then resumes keep-alive!
    await transport.resetConnections?.();
    await settlePool();
    for await (const _ev of await transport.create(request)) {
      /* drain post-wake step 3 */
    }
    await settlePool();
    for await (const _ev of await transport.create(request)) {
      /* drain step 4 */
    }
    await settlePool();
    await transport.create(request).then(async (s) => {
      for await (const _ev of s) {
        /* drain step 5 over rotated warm socket */
      }
    });
    expect(connectionHeaders[2]).toBe("close");
    expect(connectionHeaders[3]).toBe("keep-alive");
    expect(connectionHeaders[4]).toBe("keep-alive");
    expect(remotePorts[3]).not.toBe(remotePorts[2]);
    expect(remotePorts[4]).toBe(remotePorts[3]);
  });

  it("allows six-minute waits for both response and events with the default timeout", async () => {
    vi.useFakeTimers();
    const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 6 * 60 * 1000));
    const client = {
      interactions: {
        async create() {
          await wait();
          return (async function* () {
            await wait();
            yield { event_type: "interaction.created", interaction: { status: "in_progress" } };
          })();
        },
      },
    } as unknown as GoogleGenAI;
    const transport = new GoogleInteractionsTransport(client);
    const creating = transport.create(request);
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    const stream = await creating;
    const next = stream[Symbol.asyncIterator]().next();
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    await expect(next).resolves.toMatchObject({
      done: false, value: { event_type: "interaction.created" },
    });
    await stream[Symbol.asyncIterator]().return?.();
  });

  it("aborts a connection that never responds", async () => {
    const transport = await endpoint(() => {});
    await expect(transport.create(request)).rejects.toBeInstanceOf(
      GeminiIdleTimeoutError,
    );
  });

  it("aborts a stream whose socket remains open without events", async () => {
    const transport = await endpoint((response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
    });
    const stream = await transport.create(request);
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(
      GeminiIdleTimeoutError,
    );
  });

  it("resets the idle deadline after each event instead of limiting total runtime", async () => {
    const events = [
      {
        event_type: "interaction.created",
        interaction: { id: "fixture-id", status: "in_progress" },
      },
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      {
        event_type: "step.delta",
        index: 0,
        delta: { type: "text", text: "answer" },
      },
      { event_type: "step.stop", index: 0 },
      {
        event_type: "interaction.completed",
        interaction: { id: "fixture-id", status: "completed" },
      },
    ];
    const transport = await endpoint((response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      let index = 0;
      const emit = () => {
        const event = events[index++];
        if (!event) {
          clearInterval(timer);
          response.end();
          return;
        }
        response.write(
          `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`,
        );
      };
      const timer = setInterval(emit, 80);
      response.on("close", () => clearInterval(timer));
      emit();
    });
    let count = 0;
    for await (const _event of await transport.create(request)) count++;
    expect(count).toBe(events.length);
  });

  it("preserves user cancellation as cancellation rather than idle timeout", async () => {
    const transport = await endpoint((response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
    }, 1000);
    const abort = new AbortController();
    const stream = await transport.create(request, abort.signal);
    const pending = stream[Symbol.asyncIterator]().next();
    abort.abort(new Error("user-stop"));
    await expect(pending).rejects.toThrow("user-stop");
  });

  it("deterministically aborts the SDK signal and closes the iterator on pre-start or early consumer return() (P2-1)", async () => {
    const signals: AbortSignal[] = [];
    let closedPreStart = false;
    let closedMidStream = false;

    const client = {
      interactions: {
        async create(_req: unknown, options: { signal: AbortSignal }) {
          signals.push(options.signal);
          const callNumber = signals.length;
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  return {
                    done: false,
                    value: {
                      event_type: "interaction.created",
                      interaction: { id: `id-${callNumber}`, status: "in_progress" },
                    },
                  };
                },
                async return() {
                  if (callNumber === 1) closedPreStart = true;
                  else closedMidStream = true;
                  return { done: true, value: undefined };
                },
              };
            },
          };
        },
      },
    } as unknown as GoogleGenAI;

    const transport = new GoogleInteractionsTransport(client);

    // Case 1: return() called BEFORE first next()
    const stream1 = await transport.create(request);
    await stream1[Symbol.asyncIterator]().return?.();
    expect(signals[0]!.aborted).toBe(true);
    expect(closedPreStart).toBe(true);

    // Case 2: early break inside for-await loop
    const stream2 = await transport.create(request);
    for await (const _event of stream2) {
      break;
    }
    expect(signals[1]!.aborted).toBe(true);
    expect(closedMidStream).toBe(true);
  });
});
