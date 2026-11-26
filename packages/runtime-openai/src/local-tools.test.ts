import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import {
  buildNativeHistory,
  resolveTurns,
  RunInterruptedError,
  type JsonObject,
  type NativeItem,
  type NormalizedEvent,
} from "@mas-chat/protocol";
import { SessionStore } from "@mas-chat/storage";
import type { LocalWebTools } from "@mas-chat/web-tools";
import { OpenAIBackend } from "./backend.js";
import { StreamEndedWithoutTerminalError } from "./errors.js";
import { createOpenAIBackend } from "./factory.js";
import { projectOpenAITurn } from "./projection.js";
import type { ResponsesTransport } from "./transport.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const binding = {
  provider: "openai",
  api: "responses",
  model: "gpt-6-astra",
} as const;

async function* streamEvents(events: JsonObject[]) {
  yield* structuredClone(events);
}

async function collect(events: AsyncIterable<NormalizedEvent>) {
  const output: NormalizedEvent[] = [];
  for await (const event of events) output.push(event);
  return output;
}

function functionCallResponseEvents(
  responseId: string,
  callId = "call_bt_1",
  itemId = `fc_${responseId}`,
  name = "baka_tsuki",
  argsRaw = JSON.stringify({
    action: "read",
    pages: ["White Album 2/Script/3907"],
    start_line: 1,
    end_line: 189,
  }),
): JsonObject[] {
  const half = Math.ceil(argsRaw.length / 2);
  const reasoningItem: NativeItem = {
    id: `rs_${responseId}`,
    type: "reasoning",
    encrypted_content: `enc_${responseId}`,
    summary: [{ type: "summary_text", text: "**核对雪原原文**\n先读取 3907 开头。" }],
  };
  const commentaryItem: NativeItem = {
    id: `msg_c_${responseId}`,
    type: "message",
    role: "assistant",
    phase: "commentary",
    status: "completed",
    content: [{ type: "output_text", text: "先翻阅 3907 台本。", annotations: [] }],
  };
  const callItem: NativeItem = {
    id: itemId,
    type: "function_call",
    call_id: callId,
    name,
    arguments: argsRaw,
    status: "completed",
  };
  return [
    {
      type: "response.created",
      sequence_number: 0,
      response: { id: responseId, status: "queued", output: [] },
    },
    {
      type: "response.in_progress",
      sequence_number: 1,
      response: { id: responseId, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      sequence_number: 2,
      output_index: 0,
      item: { id: `rs_${responseId}`, type: "reasoning", summary: [] },
    },
    {
      type: "response.output_item.done",
      sequence_number: 3,
      output_index: 0,
      item: reasoningItem,
    },
    {
      type: "response.output_item.added",
      sequence_number: 4,
      output_index: 1,
      item: {
        id: itemId,
        type: "function_call",
        call_id: callId,
        name,
        arguments: "",
        status: "in_progress",
      },
    },
    {
      type: "response.function_call_arguments.delta",
      sequence_number: 5,
      output_index: 1,
      item_id: itemId,
      delta: argsRaw.slice(0, half),
    },
    {
      type: "response.function_call_arguments.delta",
      sequence_number: 6,
      output_index: 1,
      item_id: itemId,
      delta: argsRaw.slice(half),
    },
    {
      type: "response.function_call_arguments.done",
      sequence_number: 7,
      output_index: 1,
      item_id: itemId,
      arguments: argsRaw,
    },
    {
      type: "response.output_item.done",
      sequence_number: 8,
      output_index: 1,
      item: callItem,
    },
    {
      type: "response.completed",
      sequence_number: 9,
      response: {
        id: responseId,
        status: "completed",
        output: [reasoningItem, commentaryItem, callItem],
      },
    },
  ];
}

function finalAnswerEvents(
  responseId: string,
  text = "雪不会下了，澄碧的天空值得信任。",
): JsonObject[] {
  const finalMsg: NativeItem = {
    id: `msg_${responseId}`,
    type: "message",
    role: "assistant",
    phase: "final_answer",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return [
    {
      type: "response.created",
      sequence_number: 0,
      response: { id: responseId, status: "queued", output: [] },
    },
    {
      type: "response.in_progress",
      sequence_number: 1,
      response: { id: responseId, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      sequence_number: 2,
      output_index: 0,
      item: {
        id: `msg_${responseId}`,
        type: "message",
        role: "assistant",
        phase: "final_answer",
        status: "in_progress",
        content: [],
      },
    },
    {
      type: "response.output_text.delta",
      sequence_number: 3,
      output_index: 0,
      item_id: `msg_${responseId}`,
      delta: text,
    },
    {
      type: "response.output_item.done",
      sequence_number: 4,
      output_index: 0,
      item: finalMsg,
    },
    {
      type: "response.completed",
      sequence_number: 5,
      response: {
        id: responseId,
        status: "completed",
        output: [finalMsg],
        usage: { total_tokens: 320 },
      },
    },
  ];
}

async function setup(
  sequence: JsonObject[][] = [
    functionCallResponseEvents("resp_0"),
    finalAnswerEvents("resp_1"),
  ],
  options: { maxToolRounds?: number; rejectBackground?: boolean } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-openai-tools-"));
  roots.push(root);
  const store = new SessionStore(root);
  await store.createSession("session", binding);
  let index = 0;
  const requests: ResponseCreateParamsStreaming[] = [];
  const create = vi.fn(async (request: ResponseCreateParamsStreaming) => {
    requests.push(structuredClone(request));
    if (request.background === true && options.rejectBackground) {
      throw Object.assign(new Error("400 Unsupported parameter: background"), {
        status: 400,
      });
    }
    return streamEvents(sequence[index++]!);
  });
  const resume = vi.fn(async () => streamEvents([]));
  const cancel = vi.fn(async (id: string): Promise<JsonObject> => ({
    id,
    status: "cancelled",
    output: [],
  }));
  const transport: ResponsesTransport = { create, resume, cancel };
  const execute = vi.fn(
    async (): Promise<JsonObject> => ({
      ok: true,
      document: { page: "White Album 2/Script/3907", line_count: 792 },
      start_line: 1,
      end_line: 189,
      has_more: true,
      next_line: 190,
      continuation:
        "Returned lines 1–189 of 792. Call with start_line: 190 to read further.",
      content: "1: 春希 | 「……」\n189: 春希 | 「白い、雪だ…」",
    }),
  );
  const tools: LocalWebTools = { execute };
  let turnCounter = 0;
  const backend = new OpenAIBackend(
    store,
    transport,
    {
      backgroundFallback: "on_unsupported",
      localWebToolsEnabled: true,
      maxToolRounds: options.maxToolRounds ?? 6,
      model: binding.model,
    },
    () => `turn-${++turnCounter}`,
    tools,
  );
  return { store, backend, transport, requests, create, resume, cancel, execute, tools };
}

describe("OpenAI Responses local tool continuations", () => {
  it("executes the complete multi-response function-calling protocol through the official OpenAI SDK over local HTTP SSE and replays full native history on turn 2", async () => {
    const { store, tools, execute } = await setup();
    const wireRequests: JsonObject[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      wireRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const batch =
        wireRequests.length === 1
          ? functionCallResponseEvents("sdk_resp_0")
          : wireRequests.length === 2
            ? finalAnswerEvents("sdk_resp_1")
            : finalAnswerEvents("sdk_resp_2", "第二轮承接无损历史。");
      res.end(
        batch
          .map((ev) => `event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`)
          .join(""),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      let turnCounter = 0;
      const backend = createOpenAIBackend(
        {
          apiKey: "fixture-openai-key",
          baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          model: binding.model,
          localWebTools: { directory: path.join(store.rootDirectory, "web-docs") },
        },
        { store, webTools: tools, ids: () => `turn-${++turnCounter}` },
      );

      const turn1Events = await collect(
        backend.start(backend.promptInput("细读 3907 雪原"), {
          session: await store.inspectSession("session"),
        }),
      );
      expect(execute).toHaveBeenCalledTimes(1);
      expect(wireRequests).toHaveLength(2);
      expect(wireRequests[0]).toMatchObject({
        store: false,
        background: true,
        stream: true,
      });
      expect(wireRequests[0]).not.toHaveProperty("previous_response_id");
      expect(wireRequests[0]!.tools).toContainEqual(
        expect.objectContaining({
          type: "function",
          name: "baka_tsuki",
          strict: false,
        }),
      );
      expect(wireRequests[0]!.tools).toContainEqual(
        expect.objectContaining({
          type: "function",
          name: "read_web",
          strict: false,
        }),
      );

      // Continuation request replays encrypted reasoning, commentary phase, function_call, and function_call_output.
      expect(wireRequests[1]!.store).toBe(false);
      expect(wireRequests[1]).not.toHaveProperty("previous_response_id");
      expect(wireRequests[1]!.input).toEqual([
        { role: "user", content: "细读 3907 雪原" },
        expect.objectContaining({
          type: "reasoning",
          encrypted_content: "enc_sdk_resp_0",
        }),
        expect.objectContaining({
          type: "message",
          phase: "commentary",
        }),
        expect.objectContaining({
          type: "function_call",
          call_id: "call_bt_1",
          name: "baka_tsuki",
        }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_bt_1",
        }),
      ]);

      // Only one terminal event emitted for the entire multi-response turn.
      expect(turn1Events.filter((e) => e.kind === "terminal")).toHaveLength(1);
      expect(turn1Events.at(-1)).toMatchObject({
        kind: "terminal",
        status: "completed",
      });

      // Turn 2 replays complete native item chain from Turn 1 verbatim.
      await collect(
        backend.start(backend.promptInput("继续谈那串脚印"), {
          session: await store.inspectSession("session"),
        }),
      );
      expect(wireRequests).toHaveLength(3);
      expect(wireRequests[2]!.input).toEqual([
        { role: "user", content: "细读 3907 雪原" },
        expect.objectContaining({
          type: "reasoning",
          encrypted_content: "enc_sdk_resp_0",
        }),
        expect.objectContaining({ type: "message", phase: "commentary" }),
        expect.objectContaining({ type: "function_call", call_id: "call_bt_1" }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_bt_1",
        }),
        expect.objectContaining({
          type: "message",
          phase: "final_answer",
        }),
        { role: "user", content: "继续谈那串脚印" },
      ]);

      // Projection merges function_call + function_call_output into 1 completed literary process step.
      const records = await store.readJournal("session");
      const resolved = resolveTurns(records);
      const projected = projectOpenAITurn(resolved[0]!, records);
      expect(projected.processSteps).toEqual([
        expect.objectContaining({ kind: "reasoning", title: "核对雪原原文" }),
        expect.objectContaining({
          kind: "tool",
          status: "completed",
          title: "细读《White Album 2/Script/3907》 第 1–189 行",
        }),
      ]);
      expect(projected.assistantMessages).toHaveLength(2);
      expect(projected.assistantMessages[0]?.phase).toBe("commentary");
      expect(projected.assistantMessages[1]?.phase).toBe("final_answer");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("resets sequence_number cursor on interaction.input and resumes mid-continuation via attach", async () => {
    const partialSecondResponse = finalAnswerEvents("resp_1").slice(0, 3);
    const remainingSecondResponse = finalAnswerEvents("resp_1").slice(2); // includes duplicate seq 2
    const { store, backend, resume } = await setup([
      functionCallResponseEvents("resp_0"),
      partialSecondResponse,
    ]);

    await expect(
      collect(
        backend.start(backend.promptInput("Read"), {
          session: await store.inspectSession("session"),
        }),
      ),
    ).rejects.toBeInstanceOf(StreamEndedWithoutTerminalError);

    // Simulate an interrupted background stream before failure by inspecting a fresh session mid-continuation:
    const root2 = await mkdtemp(path.join(tmpdir(), "chatter-openai-attach-"));
    roots.push(root2);
    const store2 = new SessionStore(root2);
    await store2.createSession("s2", binding);
    let callIdx = 0;
    const resumeMock = vi.fn(async () => streamEvents(remainingSecondResponse));
    const disconnectingTransport: ResponsesTransport = {
      create: vi.fn(async () => {
        callIdx += 1;
        if (callIdx === 1) return streamEvents(functionCallResponseEvents("r0"));
        return (async function* () {
          for (const ev of partialSecondResponse) yield ev;
          throw new Error("socket hang up");
        })();
      }),
      resume: resumeMock,
      cancel: vi.fn(async (id) => ({ id, status: "cancelled", output: [] })),
    };
    const tools: LocalWebTools = {
      execute: vi.fn(async () => ({
        ok: true,
        start_line: 1,
        end_line: 1,
        has_more: false,
        content: "1: ok",
      })),
    };

    // Write events up to r1 seq 2 without failing turn (as when process restarts mid-stream):
    await store2.beginTurn("s2", "t1", [{ role: "user", content: "Q" }], {
      model: "gpt-6-astra",
      background: true,
      store: false,
      stream: true,
      tools: [],
    });
    for (const ev of functionCallResponseEvents("r0")) {
      const isEnd = ev.type === "response.completed";
      await store2.recordEvent("s2", "t1", "r0", ev, {
        status: "in_progress",
        interactionIndex: 0,
        sequenceNumber: ev.sequence_number as number,
        ...(isEnd
          ? { reducedItems: (ev.response as { output: NativeItem[] }).output }
          : {}),
      });
    }
    await store2.recordToolResult("s2", "t1", 0, "call_bt_1", {
      type: "function_call_output",
      call_id: "call_bt_1",
      output: JSON.stringify({ ok: true }),
    });
    await store2.beginInteraction("s2", "t1", 1, 4, [{ role: "user", content: "Q" }], {
      model: "gpt-6-astra",
      background: true,
      store: false,
      stream: true,
      tools: [],
    });
    expect((await store2.getMetadata("s2")).lastSequenceNumber).toBe(-1);

    for (const ev of partialSecondResponse) {
      await store2.recordEvent("s2", "t1", "resp_1", ev, {
        status: "in_progress",
        interactionIndex: 1,
        sequenceNumber: ev.sequence_number as number,
      });
    }
    expect((await store2.getMetadata("s2")).lastSequenceNumber).toBe(2);

    const resumedBackend = new OpenAIBackend(
      store2,
      disconnectingTransport,
      { localWebToolsEnabled: true },
      () => "unused",
      tools,
    );
    const attachedEvents = await collect(
      resumedBackend.attach(await store2.inspectSession("s2")),
    );
    expect(resumeMock).toHaveBeenCalledWith("resp_1", 2, undefined);
    expect(
      attachedEvents
        .filter((e) => e.kind === "assistant_text" && e.delta)
        .map((e) => (e as { delta?: string }).delta)
        .join(""),
    ).toBe("雪不会下了，澄碧的天空值得信任。");
    expect((await store2.getMetadata("s2")).status).toBe("completed");
    void resume;
  });

  it("cancels cleanly between durable tool result and continuation without launching another Response", async () => {
    const { store, backend, create, cancel } = await setup();
    const iterator = backend.start(backend.promptInput("Read"), {
      session: await store.inspectSession("session"),
    });
    while (true) {
      const next = await iterator.next();
      if (next.value?.sourceType === "local.tool.result") break;
    }

    const cancelled = await backend.cancel(await store.inspectSession("session"));
    expect(cancelled).toMatchObject({
      kind: "terminal",
      status: "cancelled",
      sourceType: "local.abort",
    });
    expect(await iterator.next()).toMatchObject({ done: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
    expect((await store.readJournal("session")).at(-1)).toMatchObject({
      kind: "turn.output",
      status: "cancelled",
      items: expect.arrayContaining([
        expect.objectContaining({ type: "function_call", call_id: "call_bt_1" }),
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_bt_1",
        }),
      ]),
    });
  });

  it("does not let a stale remote cancellation overwrite a newer interaction in the same turn", async () => {
    const { store, backend, cancel, create } = await setup([
      functionCallResponseEvents("resp_0"),
      finalAnswerEvents("resp_1"),
    ]);
    let resolveCancel!: (value: JsonObject) => void;
    cancel.mockImplementation(
      () => new Promise((resolve) => { resolveCancel = resolve; }),
    );

    const iterator = backend.start(backend.promptInput("Read"), {
      session: await store.inspectSession("session"),
    });
    // Pause during resp_0 streaming before response.completed:
    await iterator.next();
    await iterator.next();
    const snapshotDuringResp0 = await store.inspectSession("session");
    const pendingCancel = backend.cancel(snapshotDuringResp0);

    // Advance stream through local tool execution into resp_1:
    while (true) {
      const next = await iterator.next();
      if (next.done || next.value?.responseId === "resp_1") break;
    }

    resolveCancel({ id: "resp_0", status: "cancelled", output: [] });
    await expect(pendingCancel).rejects.toBeInstanceOf(RunInterruptedError);

    while (!(await iterator.next()).done) {
      // Drain resp_1 to completion.
    }
    expect(create).toHaveBeenCalledTimes(2);
    expect((await store.getMetadata("session")).status).toBe("completed");
  });

  it("preserves foreground fallback mode across multi-round local tool continuations", async () => {
    const { store, backend, requests } = await setup(
      [functionCallResponseEvents("resp_fg_0"), finalAnswerEvents("resp_fg_1")],
      { rejectBackground: true },
    );

    const events = await collect(
      backend.start(backend.promptInput("Read foreground"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    // Attempt 1 tried background: true -> 400 -> fallback foreground (undefined) -> continuation inherits foreground (undefined)
    expect(requests.map((r) => r.background)).toEqual([
      true,
      undefined,
      undefined,
    ]);
    expect(requests.every((r) => r.store === false)).toBe(true);
  });

  it("handles malformed JSON tool arguments without crashing and gives one graceful wind-down round at maxToolRounds", async () => {
    const { store, backend, create, execute } = await setup(
      [
        functionCallResponseEvents(
          "resp_bad_json",
          "call_bad",
          "fc_bad",
          "baka_tsuki",
          "{unterminated",
        ),
        functionCallResponseEvents("resp_over_budget", "call_over", "fc_over"),
        finalAnswerEvents("resp_wind_down", "基于已有证据收束。"),
      ],
      { maxToolRounds: 1 },
    );

    const events = await collect(
      backend.start(backend.promptInput("Read"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(3);
    const records = await store.readJournal("session");
    const toolResults = records.filter((r) => r.kind === "tool.result");
    expect(JSON.parse(String(toolResults[0]!.item.output))).toMatchObject({
      ok: false,
      error: { code: "arguments" },
    });
    expect(JSON.parse(String(toolResults[1]!.item.output))).toMatchObject({
      ok: false,
      error: { code: "tool_budget_exceeded" },
    });
  });

  it("terminates with local.tool_round_limit incomplete if the model keeps calling tools after budget wind-down", async () => {
    const { store, backend, create } = await setup(
      [
        functionCallResponseEvents("resp_0", "call_0"),
        functionCallResponseEvents("resp_1", "call_1"),
        functionCallResponseEvents("resp_2", "call_2"),
      ],
      { maxToolRounds: 1 },
    );

    const events = await collect(
      backend.start(backend.promptInput("Loop"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "incomplete",
      sourceType: "local.tool_round_limit",
    });
    expect(create).toHaveBeenCalledTimes(3);
    expect((await store.getMetadata("session")).status).toBe("incomplete");
  });

  it("retries transient continuation create failures before receiving a response ID", async () => {
    const { store, backend, create } = await setup([
      functionCallResponseEvents("resp_0"),
      finalAnswerEvents("resp_1"),
    ]);
    let callCount = 0;
    create.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return streamEvents(functionCallResponseEvents("resp_0"));
      }
      if (callCount === 2) {
        throw Object.assign(new Error("503 Service Unavailable"), {
          status: 503,
        });
      }
      return streamEvents(finalAnswerEvents("resp_1"));
    });

    const events = await collect(
      backend.start(backend.promptInput("Read with retry"), {
        session: await store.inspectSession("session"),
      }),
    );
    expect(create).toHaveBeenCalledTimes(3);
    expect(events.at(-1)).toMatchObject({
      kind: "terminal",
      status: "completed",
    });
    expect((await store.getMetadata("session")).status).toBe("completed");
  });
});
