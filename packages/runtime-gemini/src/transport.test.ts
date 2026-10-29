import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { GeminiIdleTimeoutError } from "./errors.js";
import { buildGeminiRequest } from "./request.js";
import { createGoogleInteractionsTransport } from "./transport.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const request = buildGeminiRequest(
  [],
  [{ type: "user_input", content: [{ type: "text", text: "fixture" }] }],
  { sessionId: "session" },
);
async function endpoint(
  serve: (response: ServerResponse) => void,
  timeoutMs = 200,
) {
  const server = createServer(async (input, response) => {
    for await (const _chunk of input) {
      /* Read the local fixture request. */
    }
    serve(response);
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

describe("Gemini SDK idle timeout", () => {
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
});
