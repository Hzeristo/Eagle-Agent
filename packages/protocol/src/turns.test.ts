import { describe, expect, it } from "vitest";

import {
  buildNativeHistory,
  buildSessionInstructions,
  buildTurnPath,
  classifyActiveTurn,
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnId,
  resolveTurns,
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
    expect(classifyActiveTurn({ ...metaBase, interactionIndex: 1 }, bgTurn)).toBe("unknown_continuation");
    expect(classifyActiveTurn(metaBase, bgTurn)).toBe("unrecoverable");
    expect(classifyActiveTurn({ ...metaBase, responseId: "resp-1" }, fgTurn)).toBe("unrecoverable");
    const { activeTurnId: _none, ...idle } = metaBase;
    expect(classifyActiveTurn(idle, bgTurn)).toBeUndefined();
  });

  it("builds first-turn and continuation instructions consistently", () => {
    const policy = {
      developerPrompt: "Base behavior",
      sessionFollowingInstruction: "Continue this session",
    };
    expect(buildSessionInstructions(false, policy)).toBe("Base behavior\n\nContinue this session");
    expect(buildSessionInstructions(true, policy)).toBe("Continue this session");
    expect(buildSessionInstructions(false, { developerPrompt: null })).toBeUndefined();
    expect(buildSessionInstructions(true, { developerPrompt: "Base", sessionFollowingInstruction: null })).toBeUndefined();
    expect(buildSessionInstructions(false, { developerPrompt: "Base", sessionFollowingInstruction: null })).toBe("Base");
  });
});
