import { describe, expect, it } from "vitest";
import { analyzeTurn } from "./anatomy.js";
import { inspectSessionContext } from "./session-inspector.js";
import { extractToolActivityDescriptor, resolveCanonicalToolName } from "./tool-descriptor.js";
import {
  describeToolErrorOutcome,
  formatToolMechanicalStub,
  parseToolResultObject,
  PROTOCOL_TOOL_SPECS,
  stringListFromJson,
  summarizeReadSpanOutcome,
  summarizeSearchResultStub,
  type ProtocolToolSpec,
} from "./tool-specs.js";
import {
  JOURNAL_SCHEMA_VERSION,
  type JournalRecord,
  type ResolvedTurn,
  type RunConfigurationSnapshot,
} from "./types.js";

const openaiConfig: RunConfigurationSnapshot = {
  model: "gpt-6-astra",
  background: true,
  stream: true,
  store: false,
  tools: [],
};

const defaultFrame = (
  startTurnId: string,
  frozenInstructions = "Single-body system prompt",
) => ({
  startTurnId,
  frozenInstructions,
  foldedThroughTurnId: null,
  seenBoardRev: 0,
});

describe("Canonical TurnAnatomy and SessionContextInspection", () => {
  it("parses OpenAI and Gemini native items into strongly-typed UI-free TurnPart unions", () => {
    const openaiTurn: ResolvedTurn = {
      turnId: "oa-1",
      parentTurnId: null,
      lineage: { parentTurnId: null },
      frame: defaultFrame("oa-1"),
      startedAt: "2026-11-26T00:00:00.000Z",
      at: "2026-11-26T00:00:05.000Z",
      status: "completed",
      configuration: openaiConfig,
      inputItems: [{ role: "user", content: "核对 3907" }],
      outputItems: [
        {
          id: "rs_1",
          type: "reasoning",
          encrypted_content: "E".repeat(50_000),
          summary: [{ type: "summary_text", text: "先定位场次" }],
        },
        {
          id: "msg_c",
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "正在读取台本" }],
        },
        {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "baka_tsuki",
          arguments: JSON.stringify({
            action: "read",
            pages: ["White_Album_2:Script/3907"],
          }),
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: JSON.stringify({
            ok: true,
            start_line: 1,
            end_line: 792,
            document: { title: "White_Album_2:Script/3907", line_count: 792 },
            content: "正文内容",
          }),
        },
        {
          id: "msg_f",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "终章收束在雪夜机场。" }],
        },
      ],
    };

    const oa = analyzeTurn(openaiTurn, "openai");
    expect(oa.userInput).toEqual({ text: "核对 3907", chars: 7 });
    expect("digest" in oa).toBe(false);
    expect(oa.parts.map((p) => p.kind)).toEqual([
      "reasoning",
      "commentary",
      "tool_exchange",
      "final_answer",
    ]);
    expect(oa.metrics.opaqueSignatureChars).toBe(50_000);
    expect(oa.metrics.reasoningSummaryChars).toBe("先定位场次".length);
    expect(oa.metrics.toolCallCount).toBe(1);
    expect(oa.parts[2]).toMatchObject({
      kind: "tool_exchange",
      origin: "local",
      toolName: "baka_tsuki",
      status: "completed",
      isError: false,
      descriptor: {
        action: "read",
        startLine: 1,
        endLine: 792,
        lineCount: 792,
        documentTitle: "White_Album_2:Script/3907",
      },
    });
    expect(oa.finalAnswers[0]?.text).toBe("终章收束在雪夜机场。");
  });

  it("inspects full thread context breakdown from self-contained frame.frozenInstructions and stepUsages", () => {
    const binding = {
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-argon",
    } as const;
    const gemCfg: RunConfigurationSnapshot = {
      model: "gemini-4-argon",
      background: true,
      stream: true,
      store: true,
      tools: [],
    };
    const records: JournalRecord[] = [
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "session.created",
        sessionId: "s-inspect",
        at: "2026-11-26T00:00:00.000Z",
        binding,
      },
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-inspect",
        turnId: "t1",
        startedAt: "2026-11-26T00:00:01.000Z",
        at: "2026-11-26T00:00:02.000Z",
        lineage: { parentTurnId: null },
        frame: defaultFrame("t1"),
        configuration: gemCfg,
        status: "completed",
        inputItems: [{ type: "user_input", content: [{ type: "text", text: "Q1" }] }],
        outputItems: [
          {
            type: "thought",
            signature: "S".repeat(30_000),
            summary: [{ type: "text", text: "T1 thought" }],
          },
          {
            type: "function_call",
            id: "c1",
            name: "baka_tsuki",
            arguments: { action: "read", pages: ["P1"] },
          },
          {
            type: "function_result",
            call_id: "c1",
            name: "baka_tsuki",
            result: { ok: true, start_line: 1, end_line: 100, content: "x".repeat(5_000) },
          },
          { type: "model_output", content: [{ type: "text", text: "A1" }] },
        ],
      },
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-inspect",
        turnId: "t2",
        startedAt: "2026-11-26T00:00:04.000Z",
        at: "2026-11-26T00:00:05.000Z",
        lineage: { parentTurnId: "t1" },
        frame: defaultFrame("t1"),
        configuration: gemCfg,
        status: "completed",
        inputItems: [{ type: "user_input", content: [{ type: "text", text: "Q2" }] }],
        outputItems: [
          {
            type: "function_call",
            id: "c2",
            name: "baka_tsuki",
            arguments: { action: "read", pages: ["P2"] },
          },
          {
            type: "function_result",
            call_id: "c2",
            name: "baka_tsuki",
            result: { ok: true, start_line: 1, end_line: 800, content: "y".repeat(25_000) },
          },
          { type: "model_output", content: [{ type: "text", text: "A2" }] },
        ],
      },
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-inspect",
        turnId: "t3",
        startedAt: "2026-11-26T00:00:06.000Z",
        at: "2026-11-26T00:00:07.000Z",
        lineage: { parentTurnId: "t2" },
        frame: defaultFrame("t3", "Rolled frame v2 instructions"),
        configuration: gemCfg,
        status: "completed",
        inputItems: [{ type: "user_input", content: [{ type: "text", text: "Q3" }] }],
        outputItems: [{ type: "model_output", content: [{ type: "text", text: "A3" }] }],
      },
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-inspect",
        turnId: "t4",
        startedAt: "2026-11-26T00:00:08.000Z",
        at: "2026-11-26T00:00:09.000Z",
        lineage: { parentTurnId: "t3" },
        frame: defaultFrame("t3", "Rolled frame v2 instructions"),
        configuration: gemCfg,
        status: "completed",
        inputItems: [{ type: "user_input", content: [{ type: "text", text: "Q4" }] }],
        outputItems: [{ type: "model_output", content: [{ type: "text", text: "A4" }] }],
      },
    ];

    const report = inspectSessionContext(records, binding, {
      contextStartTurnId: null,
      headTurnId: "t4",
      foldTriggerChars: 4_000,
    });

    expect(report.headTurnId).toBe("t4");
    expect(report.systemInstructionChars).toBe("Rolled frame v2 instructions".length);
    expect("sidecars" in report.billing).toBe(false);
    expect(report.watermark.nextFoldedThroughTurnId).toBe("t1");
    expect(report.totals.coldTurnCount).toBe(1);
    expect(report.totals.hotTurnCount).toBe(3);
    expect(report.totals.opaqueSignatureChars).toBe(30_000);
    expect(report.totals.savedChars).toBeGreaterThan(4_000);
    expect(report.turns.map((t) => [t.turnId, t.zone, t.retentionReason])).toEqual([
      ["t1", "cold", "folded"],
      ["t2", "hot", "heavy_working_set_anchor"],
      ["t3", "hot", "hot_tail"],
      ["t4", "hot", "hot_tail"],
    ]);

    // Context Frame Rollover slices active frame from contextStartTurnId cleanly
    const rolledReport = inspectSessionContext(records, binding, {
      contextStartTurnId: "t3",
      headTurnId: "t4",
      foldTriggerChars: 4_000,
    });
    expect(rolledReport.contextStartTurnId).toBe("t3");
    expect(rolledReport.turns.map((t) => t.turnId)).toEqual(["t3", "t4"]);

    // Genesis (headTurnId: null) MUST NOT fall through to abandoned cancelled/failed audit leaves,
    // while abandoned stepUsages are still accounted in billing.abandoned!
    const genesisWithCancelledLeaf: JournalRecord[] = [
      records[0]!,
      {
        schemaVersion: JOURNAL_SCHEMA_VERSION,
        kind: "turn.committed",
        sessionId: "s-inspect",
        turnId: "t-aborted",
        startedAt: "2026-11-26T00:00:01.000Z",
        at: "2026-11-26T00:00:02.000Z",
        lineage: { parentTurnId: null },
        frame: defaultFrame("t-aborted"),
        configuration: gemCfg,
        status: "cancelled",
        aborted: true,
        inputItems: [{ type: "user_input", content: [{ type: "text", text: "Aborted Q" }] }],
        outputItems: [],
        stepUsages: [
          {
            stepEpoch: 1,
            usage: {
              inputTokens: 120,
              cachedInputTokens: 0,
              reasoningTokens: 0,
              toolUseTokens: 0,
              visibleOutputTokens: 0,
              totalTokens: 120,
            },
          },
        ],
      },
    ];
    const genesisReport = inspectSessionContext(genesisWithCancelledLeaf, binding, {
      contextStartTurnId: null,
      headTurnId: null,
      foldTriggerChars: 4_000,
    });
    expect(genesisReport.headTurnId).toBeNull();
    expect(genesisReport.systemInstructionChars).toBe(0);
    expect(genesisReport.turns).toEqual([]);
    expect(genesisReport.billing.branch.totalTokens).toBe(0);
    expect(genesisReport.billing.abandoned.totalTokens).toBe(120);
    expect(genesisReport.billing.abandoned.callCount).toBe(1);
  });

  it("keeps PROTOCOL_TOOL_SPECS pure (hosted tools only) and formats IoC customSpecs + generic fallback stubs", () => {
    expect(Object.keys(PROTOCOL_TOOL_SPECS).sort()).toEqual([
      "code_execution",
      "code_interpreter",
      "google_search",
      "url_context",
      "web_search",
    ]);
    expect(resolveCanonicalToolName("google_search_call")).toBe("google_search");
    expect(resolveCanonicalToolName("function_call", "memory")).toBe("memory");

    const customSpecs: Record<string, ProtocolToolSpec> = {
      baka_tsuki: {
        name: "baka_tsuki",
        kind: "local",
        foldHint: "re-read cached Baka-Tsuki lines via baka_tsuki",
        formatMechanicalStub(part) {
          const args = part.arguments;
          const res = parseToolResultObject(part.result);
          const rawAction =
            typeof args?.action === "string" ? args.action.trim() : "";
          if (!rawAction && (part.isError || res?.ok === false)) {
            return `baka_tsuki() -> ${describeToolErrorOutcome(res)}`;
          }
          const pages = stringListFromJson(args?.pages);
          const queries = stringListFromJson(args?.queries);
          return summarizeSearchResultStub(
            `baka_tsuki.read(pages=${pages.length}`,
            queries,
            res,
          );
        },
      },
      memory: {
        name: "memory",
        kind: "local",
        formatMechanicalStub(part) {
          const res = parseToolResultObject(part.result);
          return `memory.read(path=${JSON.stringify(part.arguments?.path)}) -> ${summarizeReadSpanOutcome(part.arguments, res)}`;
        },
      },
    };

    const searchStub = formatToolMechanicalStub(
      {
        origin: "local",
        toolName: "baka_tsuki",
        isError: false,
        arguments: {
          action: "read",
          pages: ["White_Album_2:Script/3001", "White_Album_2:Script/3002"],
          queries: ["曜子"],
        },
        descriptor: { action: "read", queries: ["曜子"] },
        result: {
          ok: true,
          results: [
            {
              target: "White_Album_2:Script/3002",
              matches: [{ match_lines: [118, 124] }],
            },
          ],
        },
      },
      customSpecs,
    );
    expect(searchStub).toBe(
      'baka_tsuki.read(pages=2, queries=["曜子"]) -> hits in White_Album_2:Script/3002 lines 118,124',
    );

    const memStub = formatToolMechanicalStub(
      {
        origin: "local",
        toolName: "memory",
        isError: false,
        arguments: { action: "read", path: "topics/reading-craft.md" },
        descriptor: { action: "read", path: "topics/reading-craft.md" },
        result: { ok: true, start_line: 1, end_line: 42, line_count: 42 },
      },
      customSpecs,
    );
    expect(memStub).toBe(
      'memory.read(path="topics/reading-craft.md") -> lines 1-42 of 42, complete',
    );

    const recallFallbackStub = formatToolMechanicalStub({
      origin: "local",
      toolName: "recall",
      isError: false,
      arguments: { ref: "thread:sub_7f2", offset: 0 },
      descriptor: { ref: "thread:sub_7f2", spilledChars: 1400 },
      result: { ok: true, spilled_chars: 1400 },
    });
    expect(recallFallbackStub).toBe(
      'recall(ref="thread:sub_7f2", offset=0) -> ok (+1400 chars spilled)',
    );

    const futurePackStub = formatToolMechanicalStub({
      origin: "local",
      toolName: "vault",
      isError: false,
      arguments: { action: "open", ref: "vault:lit/stale.pdf" },
      descriptor: { action: "open", ref: "vault:lit/stale.pdf" },
      result: { ok: true, spilled_chars: 800 },
    });
    expect(futurePackStub).toBe(
      'vault.open(ref="vault:lit/stale.pdf") -> ok (+800 chars spilled)',
    );

    const malformedBakaStub = formatToolMechanicalStub(
      {
        origin: "local",
        toolName: "baka_tsuki",
        isError: true,
        arguments: {},
        descriptor: { ok: false, errorCode: "arguments" },
        result: {
          ok: false,
          error: {
            code: "arguments",
            message: "action must be 'search', 'index', or 'read'",
          },
        },
      },
      customSpecs,
    );
    expect(malformedBakaStub).toBe(
      "baka_tsuki() -> FAILED (arguments: action must be 'search', 'index', or 'read')",
    );

    expect(
      extractToolActivityDescriptor({
        toolType: "code_execution_result",
        result: { ok: true, result: "secret stdout", line_count: 99 },
      }),
    ).toEqual({});
  });
});
