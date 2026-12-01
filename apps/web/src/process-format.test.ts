import { describe, expect, it } from "vitest";
import { extractToolActivityDescriptor } from "@mas-chat/protocol";
import {
  describeToolActivity,
  splitReasoningHeadline,
  summarizeProcessSteps,
} from "./process-format.js";

describe("Web presentation process-format", () => {
  it("splits Gemini thoughts into two-level headlines and keeps OpenAI reasoning single-level", () => {
    expect(
      splitReasoningHeadline(
        "**核对终章行号**\n\n先检查 ScriptChart 中曜子登场的编号，再精读上下文。",
        true,
      ),
    ).toEqual({
      title: "核对终章行号",
      text: "先检查 ScriptChart 中曜子登场的编号，再精读上下文。",
      expandable: true,
    });

    expect(
      splitReasoningHeadline("**核对终章行号**\n\nEncrypted summary text.", false),
    ).toEqual({
      title: "核对终章行号",
      text: "",
      expandable: false,
    });

    expect(splitReasoningHeadline("简短确认路线。", true)).toEqual({
      title: "简短确认路线。",
      text: "",
      expandable: false,
    });
  });

  it("formats structured ToolActivityDescriptor into literary Chinese UI labels", () => {
    expect(
      describeToolActivity({
        toolType: "function_result",
        name: "baka_tsuki",
        phase: "done",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: "baka_tsuki",
          arguments: { action: "search", query: "White Album 2" },
          result: { ok: true, results: [{ title: "White Album 2" }] },
        }),
      }),
    ).toEqual({
      icon: "search",
      title: "在书架中查找《White Album 2》",
      detail: "找到 1 条书目",
    });

    expect(
      describeToolActivity({
        toolType: "function_result",
        name: "baka_tsuki",
        phase: "done",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: "baka_tsuki",
          arguments: {
            action: "read",
            pages: [
              "White Album 2:Concluding Chapter:Script/2012",
              "White Album 2:Concluding Chapter:Script/2013",
            ],
            queries: ["chicken", "鶏"],
          },
          result: {
            ok: true,
            results: [{ target: "p1", matches: [{ match_lines: [12, 44] }] }],
          },
        }),
      }),
    ).toEqual({
      icon: "search",
      title: "在 2 节文本中寻检「chicken / 鶏」",
      detail: "命中 2 处",
    });

    expect(
      describeToolActivity({
        toolType: "function_result",
        name: "baka_tsuki",
        phase: "done",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: "baka_tsuki",
          arguments: {
            action: "read",
            pages: ["White Album 2:Concluding Chapter:Script/2012"],
            start_line: 420,
            end_line: 460,
          },
        }),
      }),
    ).toEqual({
      icon: "book",
      title: "细读《Concluding Chapter · Script/2012》 第 420–460 行",
    });

    expect(
      summarizeProcessSteps([
        { kind: "tool" },
        { kind: "tool", status: "failed" },
        { kind: "reasoning" },
      ]),
    ).toBe("调用了 2 次工具 · 经过 1 步思考 · 1 处受阻");

    expect(
      describeToolActivity({
        toolType: "function_result",
        name: "recall",
        phase: "done",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: "recall",
          arguments: { refs: ["thread:sub_1", "doc:3907"] },
          result: { ok: true, spilled_chars: 1800 },
        }),
      }),
    ).toEqual({
      icon: "book",
      title: "召回了〈thread:sub_1 等 2 项〉",
      detail: "尚余 1800 字可续读",
    });

    expect(
      describeToolActivity({
        toolType: "function_result",
        name: "subagent",
        phase: "done",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: "subagent",
          arguments: { action: "spawn" },
          result: { ok: true, thread_id: "sub_42" },
        }),
      }),
    ).toEqual({
      icon: "tool",
      title: "已调度子执行串 (spawn) · sub_42",
    });

    expect(
      describeToolActivity({
        toolType: "function_result",
        name: "baka_tsuki",
        phase: "failed",
        descriptor: extractToolActivityDescriptor({
          toolType: "function_result",
          name: "baka_tsuki",
          arguments: { action: "read", pages: ["White Album 2:Script/2012"] },
          result: {
            ok: false,
            error: {
              code: "tool_budget_exceeded",
              message: "Local tool budget reached",
            },
          },
        }),
      }),
    ).toMatchObject({
      icon: "book",
      title: "细读《White Album 2 · Script/2012》受阻",
      detail: "已达单轮翻阅上限",
      errorText: expect.stringContaining("已触及单轮本地工具翻阅预算上限"),
    });
  });
});
