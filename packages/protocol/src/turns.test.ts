import { describe, expect, it } from "vitest";

import {
  buildFoldedHistoryFromTurns,
  buildSessionInstructions,
  classifyActiveTurn,
  deriveSessionPreview,
  extractPlainTurnText,
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  normalizeSessionTitle,
  resolveTurns,
  sanitizeGeneratedTitle,
  TurnHistoryError,
  turnPathFromTurns,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
  type RunConfigurationSnapshot,
  type SessionMetadata,
} from "./index.js";

function replayHistory(
  records: readonly JournalRecord[],
  headTurnId?: string | null,
  inflight?: InflightTurnSnapshot,
  provider: BackendProvider = "openai",
) {
  return buildFoldedHistoryFromTurns(
    resolveTurns(records, inflight),
    provider,
    headTurnId,
    null,
  ).history;
}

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
          binding: {
            provider: "openai",
            api: "responses",
            model: "gpt-6-astra",
          },
          kind: "session.created",
        },
      ];
      for (const turnId of ["root", "old-followup", "replacement"]) {
        records.push({
          ...base,
          kind: "turn.committed",
          turnId,
          startedAt: base.at,
          lineage: {
            parentTurnId: turnId === "old-followup" ? "root" : null,
            ...(turnId === "replacement"
              ? { fork: { kind, sourceTurnId: "root" } }
              : {}),
          },
          inputItems: [{ role: "user", content: `${turnId} question` }],
          configuration,
          responseId: `resp-${turnId}`,
          status: "completed",
          outputItems: [
            {
              type: "message",
              role: "assistant",
              content: `${turnId} answer`,
            },
          ],
        });
      }

      expect(resolveTurns(records).at(-1)?.parentTurnId).toBeNull();
      expect(
        turnPathFromTurns(resolveTurns(records), "replacement").map(
          (turn) => turn.turnId,
        ),
      ).toEqual(["replacement"]);
      expect(replayHistory(records, "replacement")).toEqual([
        { role: "user", content: "replacement question" },
        { type: "message", role: "assistant", content: "replacement answer" },
      ]);
    },
  );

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
        kind: "turn.committed",
        turnId: "turn-1",
        startedAt: base.at,
        lineage: { parentTurnId: null },
        inputItems: [{ type: "message", role: "user", content: "Question" }],
        configuration,
        responseId: "resp_1",
        status: "completed",
        outputItems: [reasoning, search, assistant],
      },
    ];

    expect(replayHistory(records)).toEqual([
      { type: "message", role: "user", content: "Question" },
      reasoning,
      search,
      assistant,
    ]);
  });

  it("refuses to build the next turn while an inflight turn is still open", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
    ];
    const inflight: InflightTurnSnapshot = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId: "session-1",
      turnId: "turn-open",
      startedAt: base.at,
      updatedAt: base.at,
      lineage: { parentTurnId: null },
      configuration,
      inputItems: [{ type: "message", role: "user", content: "Question" }],
      interactionIndex: 0,
      status: "in_progress",
      eventIndex: 0,
      lastSequenceNumber: 0,
      responseId: "resp-open",
      prefix: [],
      reducedItems: [],
      toolResults: [],
    };

    expect(
      latestCompletedTurnIdFromTurns(resolveTurns(records, inflight)),
    ).toBeNull();
    expect(() => replayHistory(records, undefined, inflight)).toThrow(
      TurnHistoryError,
    );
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
        kind: "turn.committed",
        turnId: "turn-aborted",
        startedAt: base.at,
        lineage: { parentTurnId: null },
        inputItems: [
          { type: "message", role: "user", content: "Not delivered" },
        ],
        configuration,
        status: "failed",
        outputItems: [],
        aborted: true,
        error: { name: "NetworkError", message: "not sent" },
      },
    ];

    expect(replayHistory(records)).toEqual([]);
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
        kind: "turn.committed",
        turnId: "root",
        startedAt: base.at,
        lineage: { parentTurnId: null },
        inputItems: [{ type: "message", role: "user", content: "Root" }],
        configuration,
        responseId: "resp-root",
        status: "completed",
        outputItems: [
          { type: "message", role: "assistant", content: "Root answer" },
        ],
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "failed",
        startedAt: base.at,
        lineage: { parentTurnId: "root" },
        inputItems: [{ type: "message", role: "user", content: "Try this" }],
        configuration,
        status: "failed",
        outputItems: [],
        error: { name: "NetworkError", message: "cut off" },
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "retry",
        startedAt: base.at,
        lineage: {
          parentTurnId: "root",
          fork: { kind: "retry", sourceTurnId: "failed" },
        },
        inputItems: [{ type: "message", role: "user", content: "Try this" }],
        configuration,
        responseId: "resp-retry",
        status: "completed",
        outputItems: [
          { type: "message", role: "assistant", content: "Retry answer" },
        ],
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "edit",
        startedAt: base.at,
        lineage: {
          parentTurnId: "root",
          fork: { kind: "edit", sourceTurnId: "retry" },
        },
        inputItems: [
          { type: "message", role: "user", content: "Edited question" },
        ],
        configuration,
        responseId: "resp-edit",
        status: "completed",
        outputItems: [
          { type: "message", role: "assistant", content: "Edited answer" },
        ],
      },
    ];

    expect(replayHistory(records, "retry")).toEqual([
      { type: "message", role: "user", content: "Root" },
      { type: "message", role: "assistant", content: "Root answer" },
      { type: "message", role: "user", content: "Try this" },
      { type: "message", role: "assistant", content: "Retry answer" },
    ]);
    expect(replayHistory(records, "failed")).toEqual([
      { type: "message", role: "user", content: "Root" },
      { type: "message", role: "assistant", content: "Root answer" },
      { type: "message", role: "user", content: "Try this" },
    ]);
    expect(replayHistory(records, "edit")).toEqual([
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
      binding: {
        provider: "gemini",
        api: "interactions",
        model: "gemini-4-argon",
      },
      status: "queued",
      lastEventIndex: 0,
      lastSequenceNumber: -1,
      createdAt: base.at,
      updatedAt: base.at,
      activeTurnId: "t1",
    };
    const baseInflight: InflightTurnSnapshot = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      sessionId: "session-1",
      turnId: "t1",
      startedAt: base.at,
      updatedAt: base.at,
      lineage: { parentTurnId: null },
      configuration: { ...configuration, store: true },
      inputItems: [],
      interactionIndex: 0,
      status: "queued",
      eventIndex: 0,
      lastSequenceNumber: -1,
      prefix: [],
      reducedItems: [],
      toolResults: [],
    };
    const bgTurn = resolveTurns(
      [{ ...base, kind: "session.created", binding: metaBase.binding }],
      baseInflight,
    );
    const fgTurn = resolveTurns(
      [{ ...base, kind: "session.created", binding: metaBase.binding }],
      {
        ...baseInflight,
        configuration: { ...configuration, background: false },
      },
    );

    expect(
      classifyActiveTurn({ ...metaBase, responseId: "task-1" }, bgTurn),
    ).toBe("attachable");
    expect(
      classifyActiveTurn({ ...metaBase, interactionIndex: 1 }, bgTurn),
    ).toBe("unrecoverable");
    expect(classifyActiveTurn(metaBase, bgTurn)).toBe("unrecoverable");
    expect(
      classifyActiveTurn({ ...metaBase, responseId: "resp-1" }, fgTurn),
    ).toBe("unrecoverable");
    const { activeTurnId: _none, ...idle } = metaBase;
    expect(classifyActiveTurn(idle, bgTurn)).toBeUndefined();
  });

  it("builds byte-identical session instructions across Turn 1 and Turn 2+ for prefix caching", () => {
    const policy = {
      developerPrompt: "Base behavior",
      sessionFollowingInstruction: "Continue this session",
    };
    expect(buildSessionInstructions(policy)).toBe(
      "Base behavior\n\nContinue this session",
    );
    expect(buildSessionInstructions(false, policy)).toBe(
      "Base behavior\n\nContinue this session",
    );
    expect(buildSessionInstructions(true, policy)).toBe(
      "Base behavior\n\nContinue this session",
    );
    expect(buildSessionInstructions()).toBeUndefined();
    expect(buildSessionInstructions({})).toBeUndefined();
    expect(buildSessionInstructions({ developerPrompt: null })).toBeUndefined();
    expect(
      buildSessionInstructions({
        developerPrompt: "Base",
        sessionFollowingInstruction: null,
      }),
    ).toBe("Base");
  });

  it("detects broken parent references and cycles in turnPathFromTurns with coded TurnHistoryError", () => {
    const turns = resolveTurns([
      {
        ...base,
        kind: "turn.committed",
        turnId: "t1",
        startedAt: base.at,
        lineage: { parentTurnId: "missing-parent" },
        inputItems: [{ role: "user", content: "Q" }],
        configuration,
        status: "completed",
        outputItems: [],
      },
    ]);
    expect(() => turnPathFromTurns(turns, "unknown-head")).toThrowError(
      expect.objectContaining({
        name: "TurnHistoryError",
        code: "missing_turn_lineage",
        domainCategory: "bad_request",
      }),
    );
    expect(() => turnPathFromTurns(turns, "t1")).toThrowError(
      expect.objectContaining({
        name: "TurnHistoryError",
        code: "missing_turn_lineage",
        domainCategory: "bad_request",
      }),
    );

    const cyclic = resolveTurns([
      {
        ...base,
        kind: "turn.committed",
        turnId: "a",
        startedAt: base.at,
        lineage: { parentTurnId: "b" },
        inputItems: [],
        configuration,
        status: "completed",
        outputItems: [],
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "b",
        startedAt: base.at,
        lineage: { parentTurnId: "a" },
        inputItems: [],
        configuration,
        status: "completed",
        outputItems: [],
      },
    ]);
    expect(() => turnPathFromTurns(cyclic, "b")).toThrowError(
      expect.objectContaining({
        name: "TurnHistoryError",
        code: "turn_lineage_cycle",
        domainCategory: "bad_request",
      }),
    );
  });

  it("ignores session.titled records when resolving turns and native history, and extracts plain text", () => {
    const records: JournalRecord[] = [
      {
        ...base,
        binding: {
          provider: "gemini",
          api: "interactions",
          model: "gemini-4-argon",
        },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "t1",
        startedAt: base.at,
        lineage: { parentTurnId: null },
        inputItems: [
          { type: "user_input", content: [{ type: "text", text: "Hi" }] },
        ],
        configuration: { ...configuration, store: true },
        status: "completed",
        outputItems: [
          { type: "model_output", content: [{ type: "text", text: "Hello" }] },
        ],
      },
      {
        ...base,
        kind: "session.titled",
        title: "初识寒暄",
        source: "auto",
      },
    ];
    const turns = resolveTurns(records);
    expect(turns).toHaveLength(1);
    expect(replayHistory(records, undefined, undefined, "gemini")).toHaveLength(
      2,
    );
    expect(extractPlainTurnText(turns[0]!, "gemini")).toEqual({
      userText: "Hi",
      assistantText: "Hello",
    });
    expect(deriveSessionPreview(turns, "gemini")).toBe("Hi");
  });

  it("sanitizes sidecar titles and normalizes session title bounds once", () => {
    expect(
      sanitizeGeneratedTitle('标题：「冬马曜子与三年流放。」\n多余解释'),
    ).toBe("冬马曜子与三年流放");
    expect(normalizeSessionTitle("  冬马   曜子  ")).toBe("冬马 曜子");
    expect(normalizeSessionTitle("   ")).toBeUndefined();
    expect(normalizeSessionTitle("x".repeat(121))).toBeUndefined();
  });
});
