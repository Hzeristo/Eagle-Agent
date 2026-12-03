import { describe, expect, it } from "vitest";
import {
  buildFoldedHistoryFromTurns,
  foldColdTurn,
  HEAVY_WORKING_SET_CHARS,
  measureTurnScaffolding,
  renderHistoryAtWatermark,
} from "./folding.js";
import type { ResolvedTurn, RunConfigurationSnapshot } from "./types.js";

const openaiConfig: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  tools: [],
};

const geminiConfig: RunConfigurationSnapshot = {
  model: "gemini-4-argon",
  background: true,
  stream: true,
  store: true,
  tools: [],
};

function makeOpenAITurn(
  turnId: string,
  parentTurnId: string | null,
  options: {
    commentary?: string;
    encryptedLen?: number;
    finalText?: string;
    foldedThroughTurnId?: string | null;
    reasoningSummary?: string;
    toolCalls?: Array<{
      args: Record<string, unknown>;
      callId: string;
      name: string;
      result: Record<string, unknown>;
    }>;
    userText?: string;
  } = {},
): ResolvedTurn {
  const outputItems: ResolvedTurn["outputItems"] = [];
  if (options.reasoningSummary || options.encryptedLen) {
    outputItems.push({
      id: `rs_${turnId}`,
      type: "reasoning",
      encrypted_content: "E".repeat(options.encryptedLen ?? 128),
      summary: options.reasoningSummary
        ? [{ type: "summary_text", text: options.reasoningSummary }]
        : [],
    });
  }
  if (options.commentary) {
    outputItems.push({
      id: `msg_comm_${turnId}`,
      type: "message",
      role: "assistant",
      phase: "commentary",
      content: [{ type: "output_text", text: options.commentary }],
    });
  }
  for (const call of options.toolCalls ?? []) {
    outputItems.push({
      id: `fc_${call.callId}`,
      type: "function_call",
      call_id: call.callId,
      name: call.name,
      arguments: JSON.stringify(call.args),
    });
    outputItems.push({
      type: "function_call_output",
      call_id: call.callId,
      output: JSON.stringify(call.result),
    });
  }
  outputItems.push({
    id: `msg_final_${turnId}`,
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [
      {
        type: "output_text",
        text: options.finalText ?? `Final answer for ${turnId}`,
      },
    ],
  });

  return {
    turnId,
    parentTurnId,
    lineage: { parentTurnId },
    frame: {
      startTurnId: parentTurnId === null ? turnId : "t1",
      frozenInstructions: "system prompt",
      foldedThroughTurnId: options.foldedThroughTurnId ?? null,
      seenBoardRev: 0,
    },
    startedAt: "2026-11-26T00:00:00.000Z",
    at: "2026-11-26T00:00:05.000Z",
    status: "completed",
    configuration: { ...openaiConfig },
    inputItems: [{ role: "user", content: options.userText ?? `Ask ${turnId}` }],
    outputItems,
  };
}

function makeGeminiTurn(
  turnId: string,
  parentTurnId: string | null,
  options: {
    finalText?: string;
    foldedThroughTurnId?: string | null;
    signatureLen?: number;
    thoughtSummary?: string;
    toolCalls?: Array<{
      args: Record<string, unknown>;
      callId: string;
      name: string;
      result: Record<string, unknown>;
    }>;
    transitionalText?: string;
    userText?: string;
  } = {},
): ResolvedTurn {
  const outputItems: ResolvedTurn["outputItems"] = [
    {
      type: "thought",
      signature: "S".repeat(options.signatureLen ?? 64),
      summary: options.thoughtSummary
        ? [{ type: "text", text: options.thoughtSummary }]
        : [],
    },
  ];

  if (options.transitionalText) {
    outputItems.push({
      type: "model_output",
      content: [{ type: "text", text: options.transitionalText }],
    });
  }

  for (const call of options.toolCalls ?? []) {
    outputItems.push({
      type: "function_call",
      id: call.callId,
      name: call.name,
      signature: "C".repeat(options.signatureLen ?? 64),
      arguments: call.args as ResolvedTurn["outputItems"][number],
    });
    outputItems.push({
      type: "function_result",
      call_id: call.callId,
      name: call.name,
      is_error: false,
      result: call.result as ResolvedTurn["outputItems"][number],
    });
  }

  outputItems.push({
    type: "model_output",
    content: [
      {
        type: "text",
        text: options.finalText ?? `Gemini final prose for ${turnId}`,
      },
    ],
  });

  return {
    turnId,
    parentTurnId,
    lineage: { parentTurnId },
    frame: {
      startTurnId: parentTurnId === null ? turnId : "t1",
      frozenInstructions: "system prompt",
      foldedThroughTurnId: options.foldedThroughTurnId ?? null,
      seenBoardRev: 0,
    },
    startedAt: "2026-11-26T00:00:00.000Z",
    at: "2026-11-26T00:00:05.000Z",
    status: "completed",
    configuration: { ...geminiConfig },
    inputItems: [
      {
        type: "user_input",
        content: [{ type: "text", text: options.userText ?? `Ask ${turnId}` }],
      },
    ],
    outputItems,
  };
}

describe("Context Folding core (0-token mechanical stubs, zero sidecar digests)", () => {
  it("excludes base64 cryptographic signatures and encrypted_content from scaffolding metrics", () => {
    const geminiChat = makeGeminiTurn("t1", null, {
      signatureLen: 60_000,
      thoughtSummary: "Short visible thought",
    });
    const gmMetrics = measureTurnScaffolding(geminiChat, "gemini");
    expect(gmMetrics.hasTools).toBe(false);
    expect(gmMetrics.toolCallCount).toBe(0);
    expect(gmMetrics.toolPayloadChars).toBe(0);
    expect(gmMetrics.scaffoldingChars).toBe("Short visible thought".length);

    const openaiChat = makeOpenAITurn("t2", null, {
      encryptedLen: 75_000,
      reasoningSummary: "Brief reasoning",
      commentary: "Checking notes",
    });
    const oaMetrics = measureTurnScaffolding(openaiChat, "openai");
    expect(oaMetrics.hasTools).toBe(false);
    expect(oaMetrics.toolPayloadChars).toBe(0);
    expect(oaMetrics.scaffoldingChars).toBe(
      "Brief reasoning".length + "Checking notes".length,
    );
  });

  it("preserves mid-turn <steer_update> items as SteerTurnPart anchors during cold-turn folding on both OpenAI and Gemini", () => {
    const oaSteered: ResolvedTurn = {
      ...makeOpenAITurn("oa-steered", null, { userText: "先看 3907" }),
      outputItems: [
        {
          id: "msg_pre",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "旧方向初步回答" }],
        },
        {
          role: "user",
          content: "<steer_update>\n改查 3908 第 797 行\n</steer_update>",
        },
        {
          id: "fc_3908",
          type: "function_call",
          call_id: "c_3908",
          name: "baka_tsuki",
          arguments: JSON.stringify({
            action: "read",
            pages: ["White_Album_2:Script/3908"],
          }),
        },
        {
          type: "function_call_output",
          call_id: "c_3908",
          output: JSON.stringify({
            ok: true,
            start_line: 1,
            end_line: 797,
            document: { title: "White_Album_2:Script/3908", line_count: 797 },
            content: "雪".repeat(15_000),
          }),
        },
        {
          id: "msg_post",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "转向后核定 3908 第 797 行。" }],
        },
      ],
    };

    const oaFolded = foldColdTurn(oaSteered, "openai");
    expect(oaFolded).toEqual([
      { role: "user", content: "先看 3907" },
      {
        role: "user",
        content: "<steer_update>\n改查 3908 第 797 行\n</steer_update>",
      },
      expect.objectContaining({
        type: "message",
        role: "assistant",
        phase: "commentary",
        content: expect.stringContaining("<folded_tool_trace>"),
      }),
      expect.objectContaining({
        id: "msg_post",
        phase: "final_answer",
      }),
    ]);
    expect(JSON.stringify(oaFolded)).not.toContain("雪".repeat(100));

    const gmSteered: ResolvedTurn = {
      ...makeGeminiTurn("gm-steered", null, { userText: "先看 3907" }),
      outputItems: [
        {
          type: "thought",
          signature: "S".repeat(64),
          summary: [{ type: "text", text: "Step 0 thought" }],
        },
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text: "<steer_update>\n改查 3908 第 797 行\n</steer_update>",
            },
          ],
        },
        {
          type: "function_call",
          id: "c_3908",
          name: "baka_tsuki",
          signature: "C".repeat(64),
          arguments: { action: "read", pages: ["White_Album_2:Script/3908"] },
        },
        {
          type: "function_result",
          call_id: "c_3908",
          name: "baka_tsuki",
          is_error: false,
          result: {
            ok: true,
            start_line: 1,
            end_line: 797,
            content: "冬".repeat(15_000),
          },
        },
        {
          type: "model_output",
          content: [{ type: "text", text: "Gemini 转向后最终结论。" }],
        },
      ],
    };

    const gmFolded = foldColdTurn(gmSteered, "gemini");
    expect(gmFolded).toHaveLength(3);
    expect(gmFolded[0]).toEqual({
      type: "user_input",
      content: [{ type: "text", text: "先看 3907" }],
    });
    expect(JSON.stringify(gmFolded[1])).toContain("改查 3908 第 797 行");
    expect(JSON.stringify(gmFolded[1])).toContain("<folded_tool_trace>");
    expect(gmFolded[2]).toEqual({
      type: "model_output",
      content: [{ type: "text", text: "Gemini 转向后最终结论。" }],
    });
  });

  it("protects a heavy working-set anchor turn across subsequent chat and lightweight index turns", () => {
    const t1 = makeOpenAITurn("t1", null, {
      toolCalls: [
        {
          callId: "c1",
          name: "baka_tsuki",
          args: { action: "read", pages: ["White_Album_2:Script/1001"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 600,
            document: { title: "White_Album_2:Script/1001", line_count: 600 },
            content: "あ".repeat(30_000),
          },
        },
      ],
    });
    const t2 = makeOpenAITurn("t2", "t1", {
      toolCalls: [
        {
          callId: "c2",
          name: "baka_tsuki",
          args: { action: "read", pages: ["White_Album_2:Script/3907"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 792,
            document: { title: "White_Album_2:Script/3907", line_count: 792 },
            content: "雪".repeat(40_000),
          },
        },
      ],
    });
    expect(measureTurnScaffolding(t2, "openai").toolPayloadChars).toBeGreaterThan(
      HEAVY_WORKING_SET_CHARS,
    );

    const t3 = makeOpenAITurn("t3", "t2", { reasoningSummary: "Thinking 3" });
    const t4 = makeOpenAITurn("t4", "t3", { reasoningSummary: "Thinking 4" });
    const t5 = makeOpenAITurn("t5", "t4", {
      toolCalls: [
        {
          callId: "c5",
          name: "baka_tsuki",
          args: { action: "index", page: "White_Album_2" },
          result: { ok: true, subpages: ["a", "b"], pad: "x".repeat(3_000) },
        },
      ],
    });

    const turns = [t1, t2, t3, t4, t5];
    const plan = buildFoldedHistoryFromTurns(turns, "openai", "t5", null, 25_000);
    expect(plan.foldedThroughTurnId).toBe("t1");
    const serialized = JSON.stringify(plan.history);
    expect(serialized).not.toContain("あ".repeat(100));
    expect(serialized).toContain("雪".repeat(100));
  });

  it("advances watermarks monotonically while keeping already-cold prefix bytes 100% identical and honoring contextStartTurnId", () => {
    const t1 = makeOpenAITurn("t1", null, {
      toolCalls: [
        {
          callId: "c1",
          name: "baka_tsuki",
          args: { action: "read", pages: ["White_Album_2:Script/1001"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 500,
            document: { title: "White_Album_2:Script/1001", line_count: 500 },
            content: "甲".repeat(25_000),
          },
        },
      ],
    });
    const t2 = makeOpenAITurn("t2", "t1", {
      toolCalls: [
        {
          callId: "c2",
          name: "baka_tsuki",
          args: { action: "read", pages: ["White_Album_2:Script/1002"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 500,
            document: { title: "White_Album_2:Script/1002", line_count: 500 },
            content: "乙".repeat(25_000),
          },
        },
      ],
    });
    const t3 = makeOpenAITurn("t3", "t2", {
      toolCalls: [
        {
          callId: "c3",
          name: "baka_tsuki",
          args: { action: "read", pages: ["White_Album_2:Script/2001"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 600,
            document: { title: "White_Album_2:Script/2001", line_count: 600 },
            content: "丙".repeat(25_000),
          },
        },
      ],
    });
    const t4 = makeOpenAITurn("t4", "t3", { reasoningSummary: "Follow-up" });

    const frame1 = buildFoldedHistoryFromTurns(
      [t1, t2, t3, t4],
      "openai",
      "t4",
      null,
      40_000,
    );
    expect(frame1.foldedThroughTurnId).toBe("t2");
    const frame1ColdSliceCount =
      foldColdTurn(t1, "openai").length + foldColdTurn(t2, "openai").length;
    const frame1ColdPrefix = frame1.history.slice(0, frame1ColdSliceCount);

    const t5 = makeOpenAITurn("t5", "t4", {
      foldedThroughTurnId: frame1.foldedThroughTurnId,
      toolCalls: [
        {
          callId: "c5",
          name: "read_web",
          args: { urls: ["https://example.com/essay"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 300,
            document: { title: "Essay", line_count: 300 },
            content: "丁".repeat(25_000),
          },
        },
      ],
    });
    const t6 = makeOpenAITurn("t6", "t5", {
      foldedThroughTurnId: "t2",
      toolCalls: [
        {
          callId: "c6",
          name: "baka_tsuki",
          args: { action: "read", pages: ["White_Album_2:Script/3907"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 792,
            document: { title: "White_Album_2:Script/3907", line_count: 792 },
            content: "戊".repeat(25_000),
          },
        },
      ],
    });
    const t7 = makeOpenAITurn("t7", "t6", {
      foldedThroughTurnId: "t2",
      reasoningSummary: "Latest turn",
    });

    const frame2 = buildFoldedHistoryFromTurns(
      [t1, t2, t3, t4, t5, t6, t7],
      "openai",
      "t7",
      null,
      40_000,
    );
    expect(frame2.foldedThroughTurnId).toBe("t5");
    expect(frame2.history.slice(0, frame1ColdSliceCount)).toEqual(frame1ColdPrefix);

    expect(
      renderHistoryAtWatermark(
        [t1, t2, t3, t4, t5, t6, t7],
        "openai",
        "t7",
        null,
        frame2.foldedThroughTurnId,
      ),
    ).toEqual(frame2.history);

    // Context Frame Rollover starting at t6 drops t1..t5 cleanly
    const rolledFrame = buildFoldedHistoryFromTurns(
      [t1, t2, t3, t4, t5, t6, t7],
      "openai",
      "t7",
      "t6",
      40_000,
    );
    expect(rolledFrame.foldedThroughTurnId).toBeNull();
    expect(JSON.stringify(rolledFrame.history)).not.toContain("Ask t1");
    expect(JSON.stringify(rolledFrame.history)).toContain("Ask t6");
  });

  it("renders voice-safe cold turns on both OpenAI (commentary phase) and Gemini (user_input tail, pure model_output)", () => {
    const oaToolTurn = makeOpenAITurn("oa-1", null, {
      userText: "请核对 3907 结尾",
      commentary: "先拉取全文",
      finalText: "冬马在雪夜作出了决断。",
      toolCalls: [
        {
          callId: "call_1",
          name: "baka_tsuki",
          args: {
            action: "read",
            pages: ["White_Album_2:Script/3907"],
            queries: ["空港"],
          },
          result: {
            ok: true,
            results: [
              {
                document: { title: "White_Album_2:Script/3907" },
                matches: [{ match_lines: [412, 780] }],
              },
            ],
          },
        },
      ],
    });

    const customSpecs = {
      baka_tsuki: {
        name: "baka_tsuki",
        kind: "local" as const,
        foldHint:
          "cached Baka-Tsuki snapshots remain available via baka_tsuki(pages, start_line, end_line)",
        formatMechanicalStub: () =>
          'baka_tsuki.read(page="White_Album_2:Script/3907", queries=["空港"]) -> hits in White_Album_2:Script/3907 lines 412,780',
      },
    };

    const oaFolded = foldColdTurn(oaToolTurn, "openai", customSpecs);
    expect(oaFolded).toHaveLength(3);
    expect(oaFolded[0]).toEqual({ role: "user", content: "请核对 3907 结尾" });
    expect(oaFolded[1]).toMatchObject({
      type: "message",
      role: "assistant",
      phase: "commentary",
    });
    expect(String(oaFolded[1]?.content)).toContain("<folded_tool_trace>");
    expect(String(oaFolded[1]?.content)).toContain("lines 412,780");
    expect(String(oaFolded[1]?.content)).toContain(
      "cached Baka-Tsuki snapshots remain available",
    );
    expect(oaFolded[2]).toMatchObject({
      type: "message",
      role: "assistant",
      phase: "final_answer",
    });

    const genericFolded = foldColdTurn(oaToolTurn, "openai");
    expect(String(genericFolded[1]?.content)).toContain(
      "(Raw tool payloads folded; re-read the referenced source range via recall if exact unquoted lines are needed.)",
    );

    const oaChatTurn = makeOpenAITurn("oa-2", "oa-1", {
      userText: "继续说说",
      reasoningSummary: "Internal",
      finalText: "接着前文展开。",
    });
    expect(foldColdTurn(oaChatTurn, "openai")).toHaveLength(2);

    const gmToolTurn = makeGeminiTurn("gm-1", null, {
      userText: "查一下 3907",
      transitionalText: "我去翻一下原文……",
      finalText: "这一节的台词克制而锋利。",
      toolCalls: [
        {
          callId: "gcall_1",
          name: "baka_tsuki",
          args: { action: "read", pages: ["White_Album_2:Script/3907"] },
          result: {
            ok: true,
            start_line: 1,
            end_line: 792,
            document: { title: "White_Album_2:Script/3907", line_count: 792 },
            content: "raw script",
          },
        },
      ],
    });
    const gmFolded = foldColdTurn(gmToolTurn, "gemini");
    expect(gmFolded).toHaveLength(2);
    expect(gmFolded[0]?.type).toBe("user_input");
    expect(JSON.stringify(gmFolded[0])).toContain("<folded_tool_trace>");
    expect(gmFolded[1]).toEqual({
      type: "model_output",
      content: [{ type: "text", text: "这一节的台词克制而锋利。" }],
    });
    expect(JSON.stringify(gmFolded[1])).not.toContain("folded_tool_trace");
    expect(JSON.stringify(gmFolded)).not.toContain("我去翻一下原文");
    expect(JSON.stringify(gmToolTurn.inputItems)).not.toContain(
      "folded_tool_trace",
    );

    const bypassed = buildFoldedHistoryFromTurns(
      [gmToolTurn],
      "gemini",
      "gm-1",
      null,
      null,
    );
    expect(bypassed.foldedThroughTurnId).toBeNull();
    expect(bypassed.history).toEqual([
      ...gmToolTurn.inputItems,
      ...gmToolTurn.outputItems,
    ]);
  });
});
