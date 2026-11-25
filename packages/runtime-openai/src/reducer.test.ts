import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { JsonObject } from "@mas-chat/protocol";

import { ResponseSequenceError } from "./errors.js";
import {
  createResponseProjection,
  extractFunctionCalls,
  reduceResponseEvent,
} from "./reducer.js";

async function loadFixture(): Promise<JsonObject[]> {
  const text = await readFile(
    new URL("../test/fixtures/interleaved-web-search.jsonl", import.meta.url),
    "utf8",
  );
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as JsonObject);
}

describe("response event reducer", () => {
  it("preserves interleaved reasoning, hosted-tool, commentary, and final state", async () => {
    let state = createResponseProjection();
    const normalizedKinds: string[] = [];

    for (const event of await loadFixture()) {
      const result = reduceResponseEvent(state, event);
      state = result.state;
      normalizedKinds.push(...result.normalized.map((item) => item.kind));
    }

    expect(state.responseId).toBe("resp_fixture");
    expect(state.lastSequenceNumber).toBe(18);
    expect(state.status).toBe("completed");
    expect(state.reasoning.rs_fixture?.summary).toBe("I should search first. ");
    expect(state.tools.ws_fixture).toMatchObject({
      status: "completed",
      toolType: "web_search_call",
      action: {
        type: "search",
        queries: ["stateless Responses replay"],
      },
    });
    expect(state.assistantMessages.msg_commentary).toMatchObject({
      phase: "commentary",
      text: "I found the relevant state guidance.",
    });
    expect(state.assistantMessages.msg_final).toMatchObject({
      phase: "final_answer",
      text: "Replay every native output item.",
    });
    expect(state.assistantMessages.msg_final?.annotations).toHaveLength(1);
    expect(state.usage).toMatchObject({ total_tokens: 150 });
    expect(normalizedKinds).toContain("reasoning");
    expect(normalizedKinds).toContain("tool");
    expect(normalizedKinds).toContain("annotation");
    expect(normalizedKinds.at(-1)).toBe("terminal");
  });

  it("drops duplicate replay and accepts sparse sequence numbers", async () => {
    const fixture = await loadFixture();
    let state = createResponseProjection();

    for (const event of fixture.slice(0, 10)) {
      state = reduceResponseEvent(state, event).state;
    }

    const duplicate = reduceResponseEvent(state, fixture[8]!);
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.state).toBe(state);

    const sparse = reduceResponseEvent(state, fixture[11]!);
    expect(sparse.duplicate).toBe(false);
    expect(sparse.state.lastSequenceNumber).toBe(11);
  });

  it("rejects invalid sequence numbers", () => {
    expect(() =>
      reduceResponseEvent(createResponseProjection(), {
        type: "response.created",
        sequence_number: -1,
        response: { id: "resp_invalid", status: "queued", output: [] },
      }),
    ).toThrow(ResponseSequenceError);
  });

  it("rejects malformed native output at the provider boundary", () => {
    expect(() => reduceResponseEvent(createResponseProjection(), {
      type: "response.completed",
      sequence_number: 0,
      response: { id: "response", status: "completed", output: [null] },
    })).toThrow("native objects");
  });

  it("accepts an unsequenced lifecycle bootstrap without advancing the cursor", () => {
    const bootstrap = reduceResponseEvent(createResponseProjection(), {
      type: "response.created",
      response: { id: "resp_bootstrap", status: "queued", output: [] },
    });

    expect(bootstrap.unsequenced).toBe(true);
    expect(bootstrap.state.responseId).toBe("resp_bootstrap");
    expect(bootstrap.state.lastSequenceNumber).toBe(-1);

    const firstSequenced = reduceResponseEvent(bootstrap.state, {
      type: "response.in_progress",
      sequence_number: 0,
      response: { id: "resp_bootstrap", status: "in_progress", output: [] },
    });
    expect(firstSequenced.unsequenced).toBeUndefined();
    expect(firstSequenced.state.lastSequenceNumber).toBe(0);
  });

  it("reports the shape of an unsequenced content event", () => {
    expect(() =>
      reduceResponseEvent(createResponseProjection(), {
        type: "response.output_text.delta",
        delta: "diagnose me",
      }),
    ).toThrowError(
      expect.objectContaining({
        name: "ResponseSequenceError",
        message: "Response event missing sequence_number: expected 0",
        eventType: "response.output_text.delta",
        eventKeys: ["delta", "type"],
      }),
    );
  });

  it.each([
    ["response.failed", "failed"],
    ["response.incomplete", "incomplete"],
    ["response.cancelled", "cancelled"],
  ] as const)("keeps %s as a distinct terminal outcome", (type, status) => {
    let state = reduceResponseEvent(createResponseProjection(), {
      type: "response.created",
      sequence_number: 0,
      response: { id: "resp_terminal", status: "queued", output: [] },
    }).state;
    const result = reduceResponseEvent(state, {
      type,
      sequence_number: 1,
      response: { id: "resp_terminal", status, output: [] },
    });
    state = result.state;

    expect(state.status).toBe(status);
    expect(result.normalized).toContainEqual(
      expect.objectContaining({ kind: "terminal", status }),
    );
  });

  it("accepts an unsequenced terminal event without rewinding the cursor", () => {
    let state = reduceResponseEvent(createResponseProjection(), {
      type: "response.created",
      sequence_number: 0,
      response: { id: "resp_unsequenced_terminal", status: "in_progress", output: [] },
    }).state;
    state = reduceResponseEvent(state, {
      type: "response.in_progress",
      sequence_number: 1,
      response: { id: "resp_unsequenced_terminal", status: "in_progress", output: [] },
    }).state;

    const result = reduceResponseEvent(state, {
      type: "response.failed",
      response: { id: "resp_unsequenced_terminal", status: "failed", output: [] },
    });

    expect(result.unsequenced).toBe(true);
    expect(result.state.lastSequenceNumber).toBe(1);
    expect(result.normalized).toContainEqual(
      expect.objectContaining({
        kind: "terminal",
        status: "failed",
      }),
    );
    expect(result.normalized.at(-1)?.sequenceNumber).toBeUndefined();
  });

  it("preserves a failed hosted-tool item separately from run failure", () => {
    let state = reduceResponseEvent(createResponseProjection(), {
      type: "response.created",
      sequence_number: 0,
      response: { id: "resp_tool", status: "queued", output: [] },
    }).state;
    const result = reduceResponseEvent(state, {
      type: "response.output_item.done",
      sequence_number: 1,
      output_index: 0,
      item: {
        id: "tool_1",
        type: "code_interpreter_call",
        status: "failed",
      },
    });
    state = result.state;

    expect(state.status).toBe("queued");
    expect(state.tools.tool_1).toMatchObject({
      toolType: "code_interpreter_call",
      status: "failed",
    });
  });

  it("reduces streaming function_call arguments and keeps status in_progress until local execution", () => {
    const argsJson = JSON.stringify({
      action: "read",
      pages: ["White Album 2/Script/3907"],
      start_line: 677,
      end_line: 792,
    });
    let state = createResponseProjection();
    for (const ev of [
      {
        type: "response.created",
        sequence_number: 0,
        response: { id: "resp_fc", status: "queued", output: [] },
      },
      {
        type: "response.output_item.added",
        sequence_number: 1,
        output_index: 0,
        item: {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "baka_tsuki",
          arguments: "",
          status: "in_progress",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        sequence_number: 2,
        output_index: 0,
        item_id: "fc_1",
        delta: argsJson.slice(0, 24),
      },
      {
        type: "response.function_call_arguments.done",
        sequence_number: 3,
        output_index: 0,
        item_id: "fc_1",
        arguments: argsJson,
      },
      {
        type: "response.output_item.done",
        sequence_number: 4,
        output_index: 0,
        item: {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "baka_tsuki",
          arguments: argsJson,
          status: "completed",
        },
      },
    ] as JsonObject[]) {
      state = reduceResponseEvent(state, ev).state;
    }

    expect(state.tools.fc_1).toMatchObject({
      id: "fc_1",
      callId: "call_1",
      name: "baka_tsuki",
      toolType: "function_call",
      status: "in_progress",
      action: {
        action: "read",
        pages: ["White Album 2/Script/3907"],
        start_line: 677,
        end_line: 792,
      },
    });

    const completed = reduceResponseEvent(state, {
      type: "response.completed",
      sequence_number: 5,
      response: {
        id: "resp_fc",
        status: "completed",
        output: [
          {
            id: "fc_1",
            type: "function_call",
            call_id: "call_1",
            name: "baka_tsuki",
            arguments: argsJson,
            status: "completed",
          },
        ],
      },
    });
    expect(extractFunctionCalls(completed.terminal!.items)).toEqual([
      {
        callId: "call_1",
        itemId: "fc_1",
        name: "baka_tsuki",
        rawArguments: argsJson,
      },
    ]);
  });
});
