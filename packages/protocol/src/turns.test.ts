import { describe, expect, it } from "vitest";

import {
  buildNativeHistory,
  buildSessionInstructions,
  buildTurnPath,
  classifyActiveTurn,
  describeToolCall,
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnId,
  resolveTurns,
  sanitizeGeneratedTitle,
  splitReasoningHeadline,
  summarizeProcessSteps,
  TurnHistoryError,
  type JournalRecord,
  type RunConfigurationSnapshot,
  type SessionMetadata,
} from "./index.js";

const base = {
  schemaVersion: JOURNAL_SCHEMA_VERSION,
  sessionId: "session-1",
  at: "2026-09-20T00:00:00.000Z",
} as const;

const configuration: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  reasoning: {},
  text: {},
  tools: [],
  include: [],
};

describe("stateless history replay and turn classification", () => {
  it.each(["retry", "edit"] as const)(
    "keeps a completed root %s independent of earlier completed turns",
    (kind) => {
      const records: JournalRecord[] = [
        {
          ...base,
          binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
          kind: "session.created",
        },
      ];
      for (const turnId of ["root", "old-followup", "replacement"]) {
        records.push(
          {
            ...base,
            kind: "turn.input",
            turnId,
            lineage: {
              parentTurnId: turnId === "old-followup" ? "root" : null,
              ...(turnId === "replacement"
                ? { fork: { kind, sourceTurnId: "root" } }
                : {}),
            },
            items: [{ role: "user", content: `${turnId} question` }],
            configuration,
          },
          {
            ...base,
            kind: "turn.output",
            turnId,
            responseId: `resp-${turnId}`,
            status: "completed",
            items: [{ type: "message", role: "assistant", content: `${turnId} answer` }],
          },
        );
      }

      expect(resolveTurns(records).at(-1)?.parentTurnId).toBeNull();
      expect(
        buildTurnPath(records, "replacement").map((turn) => turn.input.turnId),
      ).toEqual(["replacement"]);
      expect(buildNativeHistory(records, "replacement")).toEqual([
        { role: "user", content: "replacement question" },
        { type: "message", role: "assistant", content: "replacement answer" },
      ]);
    },
  );

  it("defaults an omitted parent to the latest completed turn", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
    ];
    for (const turnId of ["first", "second"]) {
      records.push(
        {
          ...base,
          kind: "turn.input",
          turnId,
          items: [{ role: "user", content: `${turnId} question` }],
          configuration,
        },
        {
          ...base,
          kind: "turn.output",
          turnId,
          responseId: `resp-${turnId}`,
          status: "completed",
          items: [{ type: "message", role: "assistant", content: `${turnId} answer` }],
        },
      );
    }

    expect(resolveTurns(records).map((turn) => turn.parentTurnId)).toEqual([
      null,
      "first",
    ]);
    expect(buildNativeHistory(records)).toHaveLength(4);
  });

  it("replays every native output item in order without flattening", () => {
    const reasoning = {
      id: "rs_1",
      type: "reasoning",
      encrypted_content: "opaque-ciphertext",
      summary: [{ type: "summary_text", text: "Checked the source." }],
    };
    const search = {
      id: "ws_1",
      type: "web_search_call",
      status: "completed",
      action: {
        type: "search",
        queries: ["query"],
        sources: [{ type: "url", url: "https://example.com" }],
      },
    };
    const assistant = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      phase: "final_answer",
      status: "completed",
      content: [{ type: "output_text", text: "Answer", annotations: [] }],
    };
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "turn-1",
        items: [{ type: "message", role: "user", content: "Question" }],
        configuration,
      },
      {
        ...base,
        kind: "turn.output",
        turnId: "turn-1",
        responseId: "resp_1",
        status: "completed",
        items: [reasoning, search, assistant],
      },
    ];

    expect(buildNativeHistory(records)).toEqual([
      { type: "message", role: "user", content: "Question" },
      reasoning,
      search,
      assistant,
    ]);
  });

  it("refuses to build the next turn while the current turn is incomplete", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "turn-open",
        items: [{ type: "message", role: "user", content: "Question" }],
        configuration,
      },
    ];

    expect(() => buildNativeHistory(records)).toThrow(TurnHistoryError);
  });

  it("does not treat a terminal event as replayable before output is committed", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "turn-terminal-event",
        lineage: { parentTurnId: null },
        items: [{ type: "message", role: "user", content: "Question" }],
        configuration,
      },
      {
        ...base,
        kind: "response.event",
        eventIndex: 0,
        status: "in_progress",
        turnId: "turn-terminal-event",
        responseId: "resp-terminal-event",
        sequenceNumber: 0,
        event: {
          type: "response.completed",
          sequence_number: 0,
          response: {
            id: "resp-terminal-event",
            status: "completed",
            output: [],
          },
        },
      },
    ];

    expect(latestCompletedTurnId(records)).toBeNull();
  });

  it("does not replay input from a turn aborted before response creation", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "turn-aborted",
        items: [{ type: "message", role: "user", content: "Not delivered" }],
        configuration,
      },
      {
        ...base,
        kind: "turn.aborted",
        turnId: "turn-aborted",
        error: { name: "NetworkError", message: "not sent" },
      },
    ];

    expect(buildNativeHistory(records)).toEqual([]);
  });

  it("replays only the selected completed branch", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "root",
        lineage: { parentTurnId: null },
        items: [{ type: "message", role: "user", content: "Root" }],
        configuration,
      },
      {
        ...base,
        kind: "turn.output",
        turnId: "root",
        responseId: "resp-root",
        status: "completed",
        items: [{ type: "message", role: "assistant", content: "Root answer" }],
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "failed",
        lineage: { parentTurnId: "root" },
        items: [{ type: "message", role: "user", content: "Try this" }],
        configuration,
      },
      {
        ...base,
        kind: "turn.failed",
        turnId: "failed",
        error: { name: "NetworkError", message: "cut off" },
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "retry",
        lineage: {
          parentTurnId: "root",
          fork: { kind: "retry", sourceTurnId: "failed" },
        },
        items: [{ type: "message", role: "user", content: "Try this" }],
        configuration,
      },
      {
        ...base,
        kind: "turn.output",
        turnId: "retry",
        responseId: "resp-retry",
        status: "completed",
        items: [{ type: "message", role: "assistant", content: "Retry answer" }],
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "edit",
        lineage: {
          parentTurnId: "root",
          fork: { kind: "edit", sourceTurnId: "retry" },
        },
        items: [{ type: "message", role: "user", content: "Edited question" }],
        configuration,
      },
      {
        ...base,
        kind: "turn.output",
        turnId: "edit",
        responseId: "resp-edit",
        status: "completed",
        items: [{ type: "message", role: "assistant", content: "Edited answer" }],
      },
    ];

    expect(buildNativeHistory(records, "retry")).toEqual([
      { type: "message", role: "user", content: "Root" },
      { type: "message", role: "assistant", content: "Root answer" },
      { type: "message", role: "user", content: "Try this" },
      { type: "message", role: "assistant", content: "Retry answer" },
    ]);
    expect(buildNativeHistory(records, "failed")).toEqual([
      { type: "message", role: "user", content: "Root" },
      { type: "message", role: "assistant", content: "Root answer" },
      { type: "message", role: "user", content: "Try this" },
    ]);
    expect(buildNativeHistory(records, "edit")).toEqual([
      { type: "message", role: "user", content: "Root" },
      { type: "message", role: "assistant", content: "Root answer" },
      { type: "message", role: "user", content: "Edited question" },
      { type: "message", role: "assistant", content: "Edited answer" },
    ]);
  });

  it("classifies attachable, unknown continuation, and unrecoverable active turns", () => {
    const metaBase: SessionMetadata = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId: "session-1",
      binding: { provider: "gemini", api: "interactions", model: "gemini-4-argon" },
      status: "queued",
      lastEventIndex: 0,
      lastSequenceNumber: -1,
      createdAt: base.at,
      updatedAt: base.at,
      activeTurnId: "t1",
    };
    const bgTurn = resolveTurns([
      { ...base, kind: "session.created", binding: metaBase.binding },
      { ...base, kind: "turn.input", turnId: "t1", items: [], configuration: { ...configuration, store: true } },
    ]);
    const fgTurn = resolveTurns([
      { ...base, kind: "session.created", binding: metaBase.binding },
      { ...base, kind: "turn.input", turnId: "t1", items: [], configuration: { ...configuration, background: false } },
    ]);

    expect(classifyActiveTurn({ ...metaBase, responseId: "task-1" }, bgTurn)).toBe("attachable");
    expect(classifyActiveTurn({ ...metaBase, interactionIndex: 1 }, bgTurn)).toBe("unrecoverable");
    expect(classifyActiveTurn(metaBase, bgTurn)).toBe("unrecoverable");
    expect(classifyActiveTurn({ ...metaBase, responseId: "resp-1" }, fgTurn)).toBe("unrecoverable");
    const { activeTurnId: _none, ...idle } = metaBase;
    expect(classifyActiveTurn(idle, bgTurn)).toBeUndefined();
  });

  it("builds stateless first-turn and continuation instructions consistently", () => {
    const policy = {
      developerPrompt: "Base behavior",
      sessionFollowingInstruction: "Continue this session",
    };
    expect(buildSessionInstructions(false, policy)).toBe("Base behavior");
    expect(buildSessionInstructions(true, policy)).toBe("Base behavior\n\nContinue this session");
    expect(buildSessionInstructions(false, { developerPrompt: null })).toBeUndefined();
    expect(buildSessionInstructions(true, { developerPrompt: null })).toBeUndefined();
    expect(buildSessionInstructions(true, { developerPrompt: "Base", sessionFollowingInstruction: null })).toBe("Base");
    expect(buildSessionInstructions(false, { developerPrompt: "Base", sessionFollowingInstruction: null })).toBe("Base");
  });

  it("ignores session.titled records when resolving turns and native history", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "gemini", api: "interactions", model: "gemini-4-argon" },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.input",
        turnId: "t1",
        items: [{ type: "user_input", content: [{ type: "text", text: "Hi" }] }],
        configuration: { ...configuration, store: true },
      },
      {
        ...base,
        kind: "turn.output",
        turnId: "t1",
        status: "completed",
        items: [{ type: "model_output", content: [{ type: "text", text: "Hello" }] }],
      },
      {
        ...base,
        kind: "session.titled",
        title: "初识寒暄",
        source: "auto",
      },
    ];
    expect(resolveTurns(records)).toHaveLength(1);
    expect(buildNativeHistory(records)).toHaveLength(2);
  });

  it("splits Gemini thoughts into two-level headlines and keeps OpenAI reasoning single-level", () => {
    const geminiMulti = splitReasoningHeadline(
      "**核对终章行号**\n\n先检查 ScriptChart 中曜子登场的编号，再精读上下文。",
      true,
    );
    expect(geminiMulti).toEqual({
      title: "核对终章行号",
      text: "先检查 ScriptChart 中曜子登场的编号，再精读上下文。",
      expandable: true,
    });

    const openaiEncrypted = splitReasoningHeadline(
      "**核对终章行号**\n\nEncrypted summary text.",
      false,
    );
    expect(openaiEncrypted).toEqual({
      title: "核对终章行号",
      text: "",
      expandable: false,
    });

    const shortSingle = splitReasoningHeadline("简短确认路线。", true);
    expect(shortSingle).toEqual({
      title: "简短确认路线。",
      text: "",
      expandable: false,
    });
  });

  it("formats literary reading tool calls and sanitizes generated titles", () => {
    expect(
      describeToolCall({
        toolType: "function_result",
        name: "baka_tsuki",
        arguments: { action: "search", query: "White Album 2" },
        phase: "done",
        result: { ok: true, results: [{ title: "White Album 2" }] },
      }),
    ).toEqual({
      icon: "search",
      title: "在书架中查找《White Album 2》",
      detail: "找到 1 条书目",
    });

    expect(
      describeToolCall({
        toolType: "function_result",
        name: "baka_tsuki",
        arguments: {
          action: "read",
          pages: ["White Album 2:Concluding Chapter:Script/2012", "White Album 2:Concluding Chapter:Script/2013"],
          queries: ["chicken", "鶏"],
        },
        phase: "done",
        result: {
          ok: true,
          results: [
            { target: "p1", matches: [{ match_lines: [12, 44] }] },
          ],
        },
      }),
    ).toEqual({
      icon: "search",
      title: "在 2 节文本中寻检「chicken / 鶏」",
      detail: "命中 2 处",
    });

    expect(
      describeToolCall({
        toolType: "function_result",
        name: "baka_tsuki",
        arguments: {
          action: "read",
          pages: ["White Album 2:Concluding Chapter:Script/2012"],
          start_line: 420,
          end_line: 460,
        },
        phase: "done",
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
    ).toBe("翻阅了 2 处文本 · 经过 1 步思考 · 1 处受阻");

    expect(
      describeToolCall({
        toolType: "function_result",
        name: "baka_tsuki",
        arguments: { action: "read", pages: ["White Album 2:Script/2012"] },
        phase: "failed",
        result: {
          ok: false,
          error: {
            code: "tool_budget_exceeded",
            message: "Local tool budget reached",
          },
        },
      }),
    ).toMatchObject({
      icon: "book",
      title: "细读《White Album 2 · Script/2012》受阻",
      detail: "已达单轮翻阅上限",
      errorText: expect.stringContaining("已触及单轮本地工具翻阅预算上限"),
    });

    expect(
      describeToolCall({
        toolType: "function_result",
        name: "read_document",
        arguments: { document_ids: ["abc"], start_line: 1, end_line: 200 },
        phase: "failed",
        result: {
          ok: false,
          error: { code: "arguments", message: "Read 1 to 120 lines" },
        },
      }),
    ).toMatchObject({
      icon: "book",
      title: "细读已缓存篇章受阻",
      detail: "参数或行号越界",
      errorText: expect.stringContaining("Read 1 to 120 lines"),
    });

    expect(sanitizeGeneratedTitle('标题：「冬马曜子与三年流放。」\n多余解释')).toBe(
      "冬马曜子与三年流放",
    );
  });
});
