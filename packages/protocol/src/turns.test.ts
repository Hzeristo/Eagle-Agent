import { describe, expect, it } from "vitest";

import {
  buildFoldedHistoryFromTurns,
  classifyInflightTurn,
  composeTurnInputEnvelope,
  emptyIdenticalCallLoopState,
  emptyRetiredWork,
  encodeBoardDeltaXml,
  extractPlainTurnText,
  JOURNAL_SCHEMA_VERSION,
  latestCompletedTurnIdFromTurns,
  parseComposedUserEnvelope,
  resolveTurns,
  SuspendReason,
  TurnHistoryError,
  turnPathFromTurns,
  WaitChannel,
  type BackendProvider,
  type InflightTurnSnapshot,
  type JournalRecord,
  type RunConfigurationSnapshot,
} from "./index.js";
import { projectSanitizedTurns } from "./turn-projection.js";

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
    status: "in_progress",
    lastSequenceNumber: -1,
    prefix: [],
    reducedItems: [],
    toolResults: [],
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

describe("stateless history replay, envelope hygiene, and turn classification", () => {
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
          frame: defaultFrame(turnId === "old-followup" ? "root" : turnId),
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
        frame: defaultFrame("turn-1"),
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
    const inflight = makeTestInflight("turn-open", {
      inputItems: [{ type: "message", role: "user", content: "Question" }],
      lastSequenceNumber: 0,
      responseId: "resp-open",
      draftPhase: {
        kind: "awaiting_model",
        responseId: "resp-open",
        visibleTextEmitted: false,
      },
    });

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
        frame: defaultFrame("turn-aborted"),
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
        frame: defaultFrame("root"),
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
        frame: defaultFrame("root"),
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
        frame: defaultFrame("root"),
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
        frame: defaultFrame("root"),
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

  it("classifies attachable, suspended, and unrecoverable inflight turns strictly from inflight snapshot (no cross-turn responseId bleed)", () => {
    const baseInflight = makeTestInflight("t1", {
      configuration: { ...configuration, store: true },
    });

    expect(classifyInflightTurn(undefined)).toBeUndefined();
    expect(classifyInflightTurn({ ...baseInflight, responseId: "task-1" })).toBe("attachable");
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
    expect(classifyInflightTurn({ ...baseInflight, interactionIndex: 1 })).toBe("unrecoverable");
    expect(
      classifyInflightTurn({ ...baseInflight, interactionIndex: 1, responseId: "task-cont-1" }),
    ).toBe("attachable");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        interactionIndex: 1,
        draftPhase: {
          kind: "awaiting_tools",
          responseId: "task-cont-1",
          pendingCalls: [],
          stepItems: [],
          toolResults: [],
        },
        pendingDeferredCall: {
          callId: "call-ask-cont",
          reason: SuspendReason.AskingParent({ question: "Continue?" }),
          parkedFollowUps: [],
        },
      }),
    ).toBe("suspended");
    expect(classifyInflightTurn(baseInflight)).toBe("unrecoverable");
    expect(
      classifyInflightTurn({
        ...baseInflight,
        responseId: "resp-1",
        configuration: { ...configuration, background: false },
      }),
    ).toBe("unrecoverable");
  });

  it("composes and strips minimal <board_delta> and <live_state> envelopes bijectively", () => {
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

  it("resolves sealed turns from session.created + turn.committed records and extracts plain text", () => {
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
    const turns = resolveTurns(records);
    expect(turns).toHaveLength(1);
    expect(replayHistory(records, undefined, undefined, "gemini")).toHaveLength(
      2,
    );
    expect(extractPlainTurnText(turns[0]!, "gemini")).toEqual({
      userText: "Hi",
      assistantText: "Hello",
    });

    // projectSanitizedTurns: strict explicit headTurnId + active inflight + orthogonal trailing leaf control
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
    // Genesis with only abandoned leaf returns [] unless includeTrailingAuditLeaf is requested
    const genesisAbandonedLeaf = {
      ...base,
      kind: "turn.committed" as const,
      turnId: "t0-cancelled",
      startedAt: base.at,
      lineage: { parentTurnId: null },
      frame: defaultFrame("t0-cancelled"),
      inputItems: [{ type: "user_input", content: [{ type: "text", text: "Aborted" }] }],
      configuration: { ...configuration, store: true },
      status: "cancelled" as const,
      aborted: true as const,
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
