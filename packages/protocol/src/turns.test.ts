import { describe, expect, it } from "vitest";
import { emptyRetiredWork, SuspendReason, WaitChannel } from "./agent-events.js";
import { buildFoldedHistoryFromTurns } from "./folding.js";
import { emptyIdenticalCallLoopState } from "./tool-batch-driver.js";
import {
  composeTurnInputEnvelope,
  encodeBoardDeltaXml,
  parseComposedUserEnvelope,
} from "./turn-envelope.js";
import { projectSanitizedTurns } from "./turn-projection.js";
import {
  classifyInflightTurn,
  extractPlainTurnText,
  resolveTurns,
  turnPathFromTurns,
} from "./turns.js";
import {
  JOURNAL_SCHEMA_VERSION,
  type InflightTurnSnapshot,
  type JournalRecord,
  type RunConfigurationSnapshot,
} from "./types.js";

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

const defaultFrame = (startTurnId: string) => ({
  startTurnId,
  frozenInstructions: "system prompt",
  foldedThroughTurnId: null,
  seenBoardRev: 0,
});

const defaultFramePlan = (startTurnId: string) => ({
  kind: "open_fresh" as const,
  startTurnId,
  frozenInstructions: "system prompt",
  seenBoardRev: 0,
});

function makeTestInflight(
  turnId: string,
  overrides: Partial<InflightTurnSnapshot> = {},
): InflightTurnSnapshot {
  return {
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: "session-1",
    turnId,
    stepEpoch: 1,
    startedAt: base.at,
    updatedAt: base.at,
    authorizedRefs: null,
    lineage: { parentTurnId: null },
    framePlan: defaultFramePlan(turnId),
    draftPhase: {
      kind: "awaiting_model",
      responseId: null,
      visibleTextEmitted: false,
    },
    configuration,
    inputItems: [],
    interactionIndex: 0,
    lastSequenceNumber: -1,
    prefix: [],
    stepUsages: [],
    retired: emptyRetiredWork(),
    seenDocRefs: [],
    loopState: emptyIdenticalCallLoopState(),
    pendingSteers: [],
    pendingFollowUps: [],
    wchan: WaitChannel.ProviderTtft(),
    ...overrides,
  };
}

describe("stateless history replay, envelope hygiene, and single-source inflight classification", () => {
  it("replays every native output item in order on explicit CommittedBase cursors without flattening", () => {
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
        frame: defaultFrame("turn-1"),
        inputItems: [{ type: "message", role: "user", content: "Question" }],
        configuration,
        responseId: "resp_1",
        status: "completed",
        outputItems: [reasoning, search, assistant],
      },
    ];

    expect(
      buildFoldedHistoryFromTurns(
        resolveTurns(records),
        "openai",
        "turn-1",
        null,
        null,
        undefined,
      ).history,
    ).toEqual([
      { type: "message", role: "user", content: "Question" },
      reasoning,
      search,
      assistant,
    ]);

    // Genesis (headTurnId === null) with an aborted audit leaf replays strictly []
    const genesisWithAborted: JournalRecord[] = [
      records[0]!,
      {
        ...base,
        kind: "turn.committed",
        turnId: "turn-aborted",
        startedAt: base.at,
        lineage: { parentTurnId: null },
        frame: defaultFrame("turn-aborted"),
        inputItems: [{ type: "message", role: "user", content: "Not delivered" }],
        configuration,
        status: "cancelled",
        outputItems: [],
        aborted: true,
      },
    ];
    expect(
      buildFoldedHistoryFromTurns(
        resolveTurns(genesisWithAborted),
        "openai",
        null,
        null,
        null,
        undefined,
      ).history,
    ).toEqual([]);
  });

  it("replays only the active Rewind / Coalesce completed branch via explicit headTurnId", () => {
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
        frame: defaultFrame("root"),
        inputItems: [{ type: "message", role: "user", content: "Root" }],
        configuration,
        responseId: "resp-root",
        status: "completed",
        outputItems: [{ type: "message", role: "assistant", content: "Root answer" }],
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "branch-a",
        startedAt: base.at,
        lineage: { parentTurnId: "root" },
        frame: defaultFrame("root"),
        inputItems: [{ type: "message", role: "user", content: "Old branch" }],
        configuration,
        responseId: "resp-a",
        status: "completed",
        outputItems: [{ type: "message", role: "assistant", content: "Old answer" }],
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "coalesced-draft",
        startedAt: base.at,
        lineage: { parentTurnId: "root" },
        frame: defaultFrame("root"),
        inputItems: [{ type: "message", role: "user", content: "Half typed" }],
        configuration,
        status: "cancelled",
        aborted: true,
        outputItems: [],
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "branch-b",
        startedAt: base.at,
        lineage: {
          parentTurnId: "root",
          fork: { kind: "coalesce", sourceTurnId: "coalesced-draft" },
        },
        frame: defaultFrame("root"),
        inputItems: [{ type: "message", role: "user", content: "Rewound & merged" }],
        configuration,
        responseId: "resp-b",
        status: "completed",
        outputItems: [{ type: "message", role: "assistant", content: "New answer" }],
      },
    ];

    const turns = resolveTurns(records);
    expect(
      buildFoldedHistoryFromTurns(turns, "openai", "branch-a", null, null, undefined).history,
    ).toEqual([
      { type: "message", role: "user", content: "Root" },
      { type: "message", role: "assistant", content: "Root answer" },
      { type: "message", role: "user", content: "Old branch" },
      { type: "message", role: "assistant", content: "Old answer" },
    ]);
    expect(
      buildFoldedHistoryFromTurns(turns, "openai", "branch-b", null, null, undefined).history,
    ).toEqual([
      { type: "message", role: "user", content: "Root" },
      { type: "message", role: "assistant", content: "Root answer" },
      { type: "message", role: "user", content: "Rewound & merged" },
      { type: "message", role: "assistant", content: "New answer" },
    ]);
  });

  it("classifies attachable, suspended, and unrecoverable inflight turns strictly from single-source draftPhase", () => {
    const baseInflight = makeTestInflight("t1", {
      configuration: { ...configuration, store: true },
    });

    expect(classifyInflightTurn(undefined)).toBeUndefined();
    expect(classifyInflightTurn(baseInflight)).toBe("unrecoverable");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        draftPhase: {
          kind: "awaiting_model",
          responseId: "task-1",
          visibleTextEmitted: false,
        },
      }),
    ).toBe("attachable");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        draftPhase: {
          kind: "awaiting_tools",
          responseId: "task-1",
          pendingCalls: [],
          stepItems: [],
          toolResults: [],
        },
      }),
    ).toBe("attachable");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        draftPhase: {
          kind: "awaiting_tools",
          responseId: "task-1",
          pendingCalls: [],
          stepItems: [],
          toolResults: [],
        },
        pendingDeferredCall: {
          callId: "call-ask-1",
          reason: SuspendReason.AskingParent({ question: "Need scope?" }),
          parkedFollowUps: [],
        },
      }),
    ).toBe("suspended");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        interactionIndex: 1,
        draftPhase: {
          kind: "awaiting_model",
          responseId: null,
          visibleTextEmitted: false,
        },
      }),
    ).toBe("unrecoverable");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        interactionIndex: 1,
        draftPhase: {
          kind: "awaiting_model",
          responseId: "task-cont-1",
          visibleTextEmitted: false,
        },
      }),
    ).toBe("attachable");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        draftPhase: {
          kind: "awaiting_model",
          responseId: "resp-fg",
          visibleTextEmitted: false,
        },
        configuration: { ...configuration, background: false },
      }),
    ).toBe("unrecoverable");
  });

  it("composes and strips <board_delta> and <live_state> envelopes in both parseComposedUserEnvelope AND turn projections/FTS text", () => {
    const boardDelta = encodeBoardDeltaXml(2, 3, "## Hypothesis\nUpdated.");
    const composed = composeTurnInputEnvelope({
      userPrompt: "User mentions <board_delta> literally -> a & b",
      boardDelta,
      liveState: '<live_state active_subagents="1"><subagent id="sub-1" state="Running" /></live_state>',
    });

    const parsed = parseComposedUserEnvelope(composed);
    expect(parsed.cleanUserText).toBe(
      "User mentions <board_delta> literally -> a & b",
    );
    expect(parsed.hasLiveState).toBe(true);
    expect(parsed.boardDeltaXml).toBe(
      '<board_delta rev="2->3">\n## Hypothesis\nUpdated.\n</board_delta>',
    );

    const records: JournalRecord[] = [
      {
        ...base,
        binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
        kind: "session.created",
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "t-env",
        startedAt: base.at,
        lineage: { parentTurnId: null },
        frame: defaultFrame("t-env"),
        inputItems: [{ role: "user", content: composed }],
        configuration,
        status: "completed",
        outputItems: [{ type: "message", role: "assistant", content: "Clean reply" }],
      },
    ];
    const resolved = resolveTurns(records);
    expect(extractPlainTurnText(resolved[0]!, "openai")).toEqual({
      userText: "User mentions <board_delta> literally -> a & b",
      assistantText: "Clean reply",
    });
    const projected = projectSanitizedTurns(base.sessionId, "openai", records, null, "t-env");
    expect(projected[0]?.userText).toBe("User mentions <board_delta> literally -> a & b");
  });

  it("detects broken parent references and cycles in turnPathFromTurns with coded TurnHistoryError", () => {
    const turns = resolveTurns([
      {
        ...base,
        kind: "turn.committed",
        turnId: "t1",
        startedAt: base.at,
        lineage: { parentTurnId: "missing-parent" },
        frame: defaultFrame("t1"),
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
        frame: defaultFrame("a"),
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
        frame: defaultFrame("a"),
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

  it("projects active inflight turns and orthogonal trailing audit leaves cleanly", () => {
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
        frame: defaultFrame("t1"),
        inputItems: [
          { type: "user_input", content: [{ type: "text", text: "Hi" }] },
        ],
        configuration: { ...configuration, store: true },
        status: "completed",
        outputItems: [
          { type: "model_output", content: [{ type: "text", text: "Hello" }] },
        ],
      },
    ];

    const genesisInflight = makeTestInflight("t-live-0", {
      configuration: { ...configuration, store: true },
      inputItems: [{ type: "user_input", content: [{ type: "text", text: "Live genesis" }] }],
    });
    expect(
      projectSanitizedTurns(base.sessionId, "gemini", [records[0]!], genesisInflight, null).map((t) => t.turnId),
    ).toEqual(["t-live-0"]);

    const recordsWithFailedLeaf: JournalRecord[] = [
      ...records,
      {
        ...base,
        kind: "turn.committed",
        turnId: "t2-coalesced",
        startedAt: base.at,
        lineage: { parentTurnId: "t1" },
        frame: defaultFrame("t1"),
        inputItems: [{ type: "user_input", content: [{ type: "text", text: "Draft" }] }],
        configuration: { ...configuration, store: true },
        status: "cancelled",
        aborted: true,
        outputItems: [],
      },
      {
        ...base,
        kind: "turn.committed",
        turnId: "t2-failed",
        startedAt: base.at,
        lineage: { parentTurnId: "t1", fork: { kind: "coalesce", sourceTurnId: "t2-coalesced" } },
        frame: defaultFrame("t1"),
        inputItems: [{ type: "user_input", content: [{ type: "text", text: "Merged prompt" }] }],
        configuration: { ...configuration, store: true },
        status: "failed",
        error: { code: "upstream_500" },
        outputItems: [],
      },
    ];
    expect(
      projectSanitizedTurns(base.sessionId, "gemini", recordsWithFailedLeaf, null, "t1").map((t) => t.turnId),
    ).toEqual(["t1"]);
    expect(
      projectSanitizedTurns(base.sessionId, "gemini", recordsWithFailedLeaf, null, "t1", {
        includeTrailingAuditLeaf: true,
      }).map((t) => t.turnId),
    ).toEqual(["t1", "t2-failed"]);

    const genesisAbandonedLeaf: JournalRecord = {
      ...base,
      kind: "turn.committed",
      turnId: "t0-cancelled",
      startedAt: base.at,
      lineage: { parentTurnId: null },
      frame: defaultFrame("t0-cancelled"),
      inputItems: [{ type: "user_input", content: [{ type: "text", text: "Aborted" }] }],
      configuration: { ...configuration, store: true },
      status: "cancelled",
      aborted: true,
      outputItems: [],
    };
    expect(
      projectSanitizedTurns(base.sessionId, "gemini", [records[0]!, genesisAbandonedLeaf], null, null),
    ).toEqual([]);
    expect(
      projectSanitizedTurns(base.sessionId, "gemini", [records[0]!, genesisAbandonedLeaf], null, null, {
        includeTrailingAuditLeaf: true,
      }).map((t) => t.turnId),
    ).toEqual(["t0-cancelled"]);
  });
});
