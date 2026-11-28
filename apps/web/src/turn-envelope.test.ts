import { describe, expect, it } from "vitest";
import { JOURNAL_SCHEMA_VERSION, type JournalRecord } from "@mas-chat/protocol";
import { projectSanitizedPartsForWeb, projectTurnForWeb } from "./process-format.js";
import {
  extractInlineEntityRefs,
  parseComposedUserEnvelope,
} from "./turn-envelope.js";

describe("turn-envelope & sanitized presentation projection", () => {
  it("strips prior_epoch_cushion, board_delta, trigger_batch, and live_state while extracting structured triggers", () => {
    const raw = [
      `<prior_epoch_cushion ref="epoch:ep_prev_1">`,
      `<turn id="t0">\nUser: 旧问题\nAssistant: 旧回答\n</turn>`,
      `</prior_epoch_cushion>`,
      "",
      "请结合刚才的后台考据结果，分析冬马曜子这段台词的潜台词。",
      "",
      `<board_delta from="2" to="3">\n## 当前焦点\n+ 核查终章曜子登场\n</board_delta>`,
      "",
      `<trigger_batch count="1">`,
      `  <trigger id="12" source="worker" kind="worker_completed" ref="job:job_wa2_01">`,
      `已完成《Concluding Chapter · Script/2012》检索，详见 doc:snap3907 与 board#当前焦点。`,
      `  </trigger>`,
      `</trigger_batch>`,
      "",
      `<live_state>\n  <bots>\n    <bot id="astra" model="gpt-6-astra" status="running" />\n  </bots>\n</live_state>`,
    ].join("\n");

    const parsed = parseComposedUserEnvelope(raw);
    expect(parsed.cleanUserText).toBe(
      "请结合刚才的后台考据结果，分析冬马曜子这段台词的潜台词。",
    );
    expect(parsed.priorEpochRef).toBe("epoch:ep_prev_1");
    expect(parsed.hasLiveState).toBe(true);
    expect(parsed.boardDeltaXml).toContain("<board_delta");
    expect(parsed.triggers).toEqual([
      {
        id: "12",
        source: "worker",
        kind: "worker_completed",
        ref: "job:job_wa2_01",
        jobId: "job_wa2_01",
        body: "已完成《Concluding Chapter · Script/2012》检索，详见 doc:snap3907 与 board#当前焦点。",
      },
    ]);
  });

  it("parses <neutral_review_packet> into neutral question + primary evidence EntityRefs", () => {
    const raw = [
      `<neutral_review_packet group="grp_audit_1">`,
      `Evaluate the following question independently from primary evidence without assuming prior conclusions.`,
      `Question: 请仅凭台本原文核验春希此处的陈述是否前后矛盾？`,
      `Primary Evidence Refs (inspect via recall): turn:astra/t_42, doc:snap3907, mem:topics/reading-craft.md`,
      `</neutral_review_packet>`,
      "",
      `<live_state />`,
    ].join("\n");

    const parsed = parseComposedUserEnvelope(raw);
    expect(parsed.cleanUserText).toBe(
      "请仅凭台本原文核验春希此处的陈述是否前后矛盾？",
    );
    expect(parsed.neutralReview).toEqual({
      groupId: "grp_audit_1",
      question: "请仅凭台本原文核验春希此处的陈述是否前后矛盾？",
      refs: [
        "turn:astra/t_42",
        "doc:snap3907",
        "mem:topics/reading-craft.md",
      ],
    });
  });

  it("extracts valid Unicode and line-anchored EntityRefs while ignoring host paths", () => {
    const prose =
      "参见 board#当前焦点、archive:2026-11#当前焦点，以及 mem:topics/reading-craft.md#L10-L28、job:job_99、artifact:job_99/table.json；忽略 /Users/hzer/.ssh/id_rsa 与 mem:../escape.md。";
    expect(extractInlineEntityRefs(prose)).toEqual([
      "board#当前焦点",
      "archive:2026-11#当前焦点",
      "mem:topics/reading-craft.md#L10-L28",
      "job:job_99",
      "artifact:job_99/table.json",
    ]);
  });

  it("projects Gemini 2-level thoughts, local tool steps, and mid-turn <steer_update> cleanly", () => {
    const at = "2026-11-28T00:00:00.000Z";
    const turnRecord: JournalRecord = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId: "ep_1",
      at,
      kind: "turn.committed",
      turnId: "g1",
      startedAt: at,
      lineage: { parentTurnId: null },
      inputItems: [
        { type: "user_input", content: [{ type: "text", text: "查一下曜子" }] },
      ],
      configuration: {
        model: "gemini-4-argon",
        background: true,
        stream: true,
        store: true,
        tools: [],
      },
      status: "completed",
      outputItems: [
        {
          type: "thought",
          summary: [
            {
              type: "text",
              text: "**锁定终章台本**\n\n先在 Script/2012 中寻检曜子的关键对话。",
            },
          ],
        },
        {
          type: "function_call",
          id: "c1",
          name: "baka_tsuki",
          arguments: {
            action: "read",
            pages: ["White Album 2:Concluding Chapter:Script/2012"],
            queries: ["曜子"],
          },
        },
        {
          type: "function_result",
          call_id: "c1",
          name: "baka_tsuki",
          result: {
            ok: true,
            results: [{ target: "p1", matches: [{ match_lines: [108, 120] }] }],
          },
        },
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text: "<steer_update>\n顺便核对第 120 行之后的舞台指示\n</steer_update>",
            },
          ],
        },
        {
          type: "model_output",
          content: [{ type: "text", text: "曜子在终章第 108 行登场。" }],
        },
      ],
    };

    const projected = projectTurnForWeb(turnRecord, "gemini");
    expect(projected.userText).toBe("查一下曜子");
    expect(projected.processSteps).toEqual([
      {
        kind: "reasoning",
        id: "g1:step:0",
        title: "锁定终章台本",
        text: "先在 Script/2012 中寻检曜子的关键对话。",
        expandable: true,
      },
      {
        kind: "tool",
        id: "g1:step:1",
        toolType: "function_result",
        status: "completed",
        icon: "search",
        title: "在《Concluding Chapter · Script/2012》中寻检「曜子」",
        detail: "命中 2 处",
      },
      {
        kind: "reasoning",
        id: "g1:step:3",
        title: "转向指令：顺便核对第 120 行之后的舞台指示",
        text: "",
        expandable: false,
      },
    ]);
    expect(projected.assistantMessages).toEqual([
      {
        id: "g1:step:4",
        phase: "unknown",
        text: "曜子在终章第 108 行登场。",
        citations: [],
      },
    ]);

    // Verify direct sanitized DTO mapping produces identical output without raw arguments/results
    const fromDto = projectSanitizedPartsForWeb(
      [
        {
          kind: "steer",
          id: "s1",
          text: "改查雪菜线",
        },
      ],
      "openai",
      "原问题",
    );
    expect(fromDto.processSteps).toEqual([
      {
        kind: "reasoning",
        id: "s1",
        title: "转向指令：改查雪菜线",
        text: "",
        expandable: false,
      },
    ]);
  });
});
