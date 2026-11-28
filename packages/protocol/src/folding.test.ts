import { describe, expect, it } from "vitest";
import {
  buildFoldedHistoryFromTurns,
  buildTurnDigestPromptSlice,
  foldColdTurn,
  HEAVY_WORKING_SET_CHARS,
  measureTurnScaffolding,
  renderHistoryAtWatermark,
  sanitizeGeneratedDigest,
  shouldPrewarmTurnDigest,
  type ResolvedTurn,
  type RunConfigurationSnapshot,
} from "./index.js";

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
    digest?: string;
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
    startedAt: "2026-11-26T00:00:00.000Z",
    at: "2026-11-26T00:00:05.000Z",
    status: "completed",
    configuration: {
      ...openaiConfig,
      ...(options.foldedThroughTurnId === undefined
        ? {}
        : { foldedThroughTurnId: options.foldedThroughTurnId }),
    },
    inputItems: [{ role: "user", content: options.userText ?? `Ask ${turnId}` }],
    outputItems,
    ...(options.digest === undefined ? {} : { digest: options.digest }),
  };
}

function makeGeminiTurn(
  turnId: string,
  parentTurnId: string | null,
  options: {
    digest?: string;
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
    startedAt: "2026-11-26T00:00:00.000Z",
    at: "2026-11-26T00:00:05.000Z",
    status: "completed",
    configuration: {
      ...geminiConfig,
      ...(options.foldedThroughTurnId === undefined
        ? {}
        : { foldedThroughTurnId: options.foldedThroughTurnId }),
    },
    inputItems: [
      {
        type: "user_input",
        content: [{ type: "text", text: options.userText ?? `Ask ${turnId}` }],
      },
    ],
    outputItems,
    ...(options.digest === undefined ? {} : { digest: options.digest }),
  };
}

describe("Context Folding core (protocol/folding)", () => {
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
    expect(
      buildTurnDigestPromptSlice(oaSteered, "openai").steerUpdates,
    ).toEqual(["改查 3908 第 797 行"]);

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
      content: [{ type: "text", text: "Ask gm-steered" }].map(() => ({
        type: "text",
        text: "先看 3907",
      })),
    });
    expect(JSON.stringify(gmFolded[1])).toContain("改查 3908 第 797 行");
    expect(JSON.stringify(gmFolded[1])).toContain("<folded_tool_trace>");
    expect(gmFolded[2]).toEqual({
      type: "model_output",
      content: [{ type: "text", text: "Gemini 转向后最终结论。" }],
    });
  });

  it("protects a heavy working-set anchor turn across subsequent chat and lightweight index turns", () => {
    // T1: old 30k survey turn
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
    // T2: 40k main chapter under active close reading (>= HEAVY_WORKING_SET_CHARS = 20k)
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

    // T3, T4: pure text discussion; T5: lightweight 3k directory check (< 20k)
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
    // Even with a low trigger of 25_000 chars, T2 MUST remain protected in the hot working set,
    // so only T1 (before the T2 anchor) gets folded!
    const plan = buildFoldedHistoryFromTurns(turns, "openai", "t5", 25_000);
    expect(plan.foldedThroughTurnId).toBe("t1");
    const serialized = JSON.stringify(plan.history);
    expect(serialized).not.toContain("あ".repeat(100));
    expect(serialized).toContain("雪".repeat(100));
  });

  it("advances watermarks monotonically across Epochs while keeping already-cold prefix bytes 100% identical", () => {
    const t1 = makeOpenAITurn("t1", null, {
      digest: "- 核查了 1001 第 1-500 行，排除春希早年支线。",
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
    // T3 is a new heavy anchor (>= 20k), T4 is hot tail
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

    // Epoch 1 at start of Turn 5 (trigger = 40_000): folds T1..T2, keeps T3..T4 hot
    const epoch1 = buildFoldedHistoryFromTurns(
      [t1, t2, t3, t4],
      "openai",
      "t4",
      40_000,
    );
    expect(epoch1.foldedThroughTurnId).toBe("t2");
    const epoch1ColdSliceCount =
      foldColdTurn(t1, "openai").length + foldColdTurn(t2, "openai").length;
    const epoch1ColdPrefix = epoch1.history.slice(0, epoch1ColdSliceCount);

    // Turn 5 seals with foldedThroughTurnId = "t2", Turn 6 adds another 25k, Turn 7 is new heavy anchor, Turn 8 hot tail
    const t5 = makeOpenAITurn("t5", "t4", {
      foldedThroughTurnId: epoch1.foldedThroughTurnId,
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

    // Epoch 2 at start of Turn 8: candidate cold is T3..T5 (25k + 0 + 25k = 50k >= 40k), T6 is new heavy anchor!
    const epoch2 = buildFoldedHistoryFromTurns(
      [t1, t2, t3, t4, t5, t6, t7],
      "openai",
      "t7",
      40_000,
    );
    expect(epoch2.foldedThroughTurnId).toBe("t5");

    // Prefix bytes for T1..T2 in Epoch 2 MUST be 100% identical to Epoch 1!
    const epoch2FirstSegment = epoch2.history.slice(0, epoch1ColdSliceCount);
    expect(epoch2FirstSegment).toEqual(epoch1ColdPrefix);

    // And renderHistoryAtWatermark reproduces the exact array on attach/recovery.
    expect(
      renderHistoryAtWatermark(
        [t1, t2, t3, t4, t5, t6, t7],
        "openai",
        "t7",
        epoch2.foldedThroughTurnId,
      ),
    ).toEqual(epoch2.history);
  });

  it("renders voice-safe cold turns on both OpenAI (commentary phase) and Gemini (user_input tail, pure model_output)", () => {
    const oaToolTurn = makeOpenAITurn("oa-1", null, {
      userText: "请核对 3907 结尾",
      commentary: "先拉取全文",
      finalText: "冬马在雪夜作出了决断。",
      digest: "- 已核对 Script/3907 第 1-792 行；未引用的第 412 行注记了航班时间。",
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
    expect(String(oaFolded[1]?.content)).toContain("航班时间");
    expect(String(oaFolded[1]?.content)).toContain(
      "cached Baka-Tsuki snapshots remain available",
    );
    expect(oaFolded[2]).toMatchObject({
      type: "message",
      role: "assistant",
      phase: "final_answer",
    });

    // Without customSpecs, generic fold trace contains zero hardcoded local tool names:
    const genericFolded = foldColdTurn(oaToolTurn, "openai");
    expect(String(genericFolded[1]?.content)).toContain(
      "(Raw tool payloads folded; re-read the referenced source range if exact unquoted lines are needed.)",
    );

    // Zero-tool OpenAI cold turn omits <folded_tool_trace> completely
    const oaChatTurn = makeOpenAITurn("oa-2", "oa-1", {
      userText: "继续说说",
      reasoningSummary: "Internal",
      finalText: "接着前文展开。",
    });
    expect(foldColdTurn(oaChatTurn, "openai")).toHaveLength(2);

    // Gemini cold turn: strips thought + transitional model_output + function_call + function_result,
    // keeps final model_output 100% pure, and appends <folded_tool_trace> to user_input!
    const gmToolTurn = makeGeminiTurn("gm-1", null, {
      userText: "查一下 3907",
      transitionalText: "我去翻一下原文……",
      finalText: "这一节的台词克制而锋利。",
      digest: "- 核查了 Script/3907 全篇 792 行。",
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
    // Original turn must not be mutated
    expect(JSON.stringify(gmToolTurn.inputItems)).not.toContain(
      "folded_tool_trace",
    );

    // Bypass mode: foldTriggerChars = null leaves everything unfolded
    const bypassed = buildFoldedHistoryFromTurns(
      [gmToolTurn],
      "gemini",
      "gm-1",
      null,
    );
    expect(bypassed.foldedThroughTurnId).toBeNull();
    expect(bypassed.history).toEqual([
      ...gmToolTurn.inputItems,
      ...gmToolTurn.outputItems,
    ]);
  });

  it("identifies prewarm-eligible heavy turns and builds delta-extractive prompt slices", () => {
    const light = makeGeminiTurn("light", null, {
      toolCalls: [
        {
          callId: "c1",
          name: "baka_tsuki",
          args: { action: "search", query: "WA2" },
          result: { ok: true, results: ["White_Album_2"] },
        },
      ],
    });
    expect(shouldPrewarmTurnDigest(light, "gemini")).toBe(false);

    const multiCall = makeGeminiTurn("multi", "light", {
      finalText: "最终回答正文",
      toolCalls: [1, 2, 3].map((n) => ({
        callId: `c_${n}`,
        name: "baka_tsuki",
        args: { action: "index", page: `Page_${n}` },
        result: { ok: true, subpages: [`Sub_${n}`] },
      })),
    });
    expect(shouldPrewarmTurnDigest(multiCall, "gemini")).toBe(true);
    const slice = buildTurnDigestPromptSlice(multiCall, "gemini");
    expect(slice.mechanicalCalls).toHaveLength(3);
    expect(slice.finalAnswerText).toBe("最终回答正文");
    expect(sanitizeGeneratedDigest("```\n- 要点一\n\n- 要点二\n```")).toBe(
      "- 要点一\n- 要点二",
    );
  });
});
