import { describe, expect, it } from "vitest";

import { SessionCommandConflictError, SessionRunOwnedError } from "@mas-chat/application";
import { projectTurn } from "@mas-chat/backends";
import { ConfigError } from "@mas-chat/config";
import {
  JOURNAL_SCHEMA_VERSION,
  type JournalRecord,
  type RunConfigurationSnapshot,
  type SessionMetadata,
} from "@mas-chat/protocol";
import { InvalidSessionIdError } from "@mas-chat/storage";

import { BadRequestError, NotFoundError, statusForError } from "./http.js";
import { createSessionView, summarizeSession } from "./session-view.js";

const at = "2026-09-21T00:00:00.000Z";
const base = {
  schemaVersion: JOURNAL_SCHEMA_VERSION,
  sessionId: "session-1",
  at,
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

function metadata(status: SessionMetadata["status"]): SessionMetadata {
  return {
    binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
    lastEventIndex: 2,
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    sessionId: "session-1",
    status,
    lastSequenceNumber: 2,
    createdAt: at,
    updatedAt: at,
    ...(status === "in_progress"
      ? { activeTurnId: "failed", responseId: "resp-failed" }
      : {}),
  };
}

function records(includeRetry: boolean): JournalRecord[] {
  const values: JournalRecord[] = [
    { ...base, binding: { provider: "openai", api: "responses", model: "gpt-6-astra" }, kind: "session.created" },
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
      items: [
        {
          id: "msg-root",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Root answer" }],
        },
      ],
    },
    {
      ...base,
      kind: "turn.input",
      turnId: "failed",
      lineage: { parentTurnId: "root" },
      items: [{ type: "message", role: "user", content: "Question" }],
      configuration,
    },
    {
      ...base,
      kind: "response.event",
      eventIndex: 0, status: "in_progress",
      turnId: "failed",
      responseId: "resp-failed",
      sequenceNumber: 0,
      event: {
        type: "response.created",
        sequence_number: 0,
        response: { id: "resp-failed" },
      },
    },
    {
      ...base,
      kind: "response.event",
      eventIndex: 0, status: "in_progress",
      turnId: "failed",
      responseId: "resp-failed",
      sequenceNumber: 1,
      event: {
        type: "response.output_item.added",
        sequence_number: 1,
        response_id: "resp-failed",
        output_index: 0,
        item: {
          id: "msg-partial",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          status: "in_progress",
          content: [],
        },
      },
    },
    {
      ...base,
      kind: "response.event",
      eventIndex: 0, status: "in_progress",
      turnId: "failed",
      responseId: "resp-failed",
      sequenceNumber: 2,
      event: {
        type: "response.output_text.delta",
        sequence_number: 2,
        response_id: "resp-failed",
        item_id: "msg-partial",
        output_index: 0,
        delta: "Partial answer",
      },
    },
  ];
  if (includeRetry) {
    values.push(
      {
        ...base,
        kind: "turn.failed",
        turnId: "failed",
        responseId: "resp-failed",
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
        items: [{ type: "message", role: "user", content: "Question" }],
        configuration,
      },
      {
        ...base,
        kind: "turn.output",
        turnId: "retry",
        responseId: "resp-retry",
        status: "completed",
        items: [
          {
            id: "msg-retry",
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [{ type: "output_text", text: "Complete answer" }],
          },
        ],
      },
    );
  }
  return values;
}

describe("web session projection", () => {
  it.each(["retry", "edit"] as const)(
    "shows a completed root %s as a version of the same message",
    (kind) => {
      const rootRecords = records(true).slice(0, 3);
      rootRecords.push(
        {
          ...base,
          kind: "turn.input",
          turnId: "replacement",
          lineage: { parentTurnId: null, fork: { kind, sourceTurnId: "root" } },
          items: [{ role: "user", content: kind === "edit" ? "Edited root" : "Root" }],
          configuration,
        },
        {
          ...base,
          kind: "turn.output",
          turnId: "replacement",
          responseId: "resp-replacement",
          status: "completed",
          items: [{ type: "message", role: "assistant", content: "Replacement answer" }],
        },
      );

      const latest = createSessionView(
        "session-1", metadata("completed"), rootRecords, undefined, false, projectTurn,
      );
      expect(latest.messages.map((message) => message.text)).toEqual([
        kind === "edit" ? "Edited root" : "Root",
        "Replacement answer",
      ]);
      expect(latest.messages[0]?.versions?.map((version) => version.turnId))
        .toEqual(["root", "replacement"]);
      expect(latest.messages[0]?.versionIndex).toBe(1);

      const original = createSessionView(
        "session-1", metadata("completed"), rootRecords, "root", false, projectTurn,
      );
      expect(original.messages.map((message) => message.text)).toEqual(["Root", "Root answer"]);
      expect(original.messages[0]?.versions).toHaveLength(2);
      expect(original.messages[0]?.versionIndex).toBe(0);
    },
  );

  it("rebuilds partial text for an attachable unfinished turn", () => {
    const view = createSessionView(
      "session-1",
      metadata("in_progress"),
      records(false),
      undefined,
      false,
      projectTurn,
    );

    expect(view.recovery).toBe("attachable");
    expect(view.canContinue).toBe(true);
    expect(view.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          text: "Partial answer",
          partial: true,
        }),
        expect.objectContaining({ text: "响应尚未完成" }),
      ]),
    );
  });

  it("projects retry siblings as versions without mixing the failed output", () => {
    const view = createSessionView(
      "session-1",
      metadata("completed"),
      records(true),
      "retry",
      false,
      projectTurn,
    );

    expect(view.messages.map((message) => message.text)).toEqual([
      "Root",
      "Root answer",
      "Question",
      "Complete answer",
    ]);
    const retriedUser = view.messages.find(
      (message) => message.turnId === "retry" && message.role === "user",
    );
    expect(retriedUser?.versions).toHaveLength(2);
    expect(retriedUser?.versionIndex).toBe(1);
    expect(retriedUser?.forkable).toBe(true);
  });

  it("projects an edited prompt as another sibling version", () => {
    const editedRecords = records(true);
    editedRecords.push(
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
        items: [
          {
            id: "msg-edit",
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [{ type: "output_text", text: "Edited answer" }],
          },
        ],
      },
    );

    const view = createSessionView(
      "session-1",
      metadata("completed"),
      editedRecords,
      "edit",
      false,
      projectTurn,
    );

    expect(view.messages.map((message) => message.text)).toEqual([
      "Root",
      "Root answer",
      "Edited question",
      "Edited answer",
    ]);
    const editedUser = view.messages.find(
      (message) => message.turnId === "edit" && message.role === "user",
    );
    expect(editedUser?.versions).toHaveLength(3);
    expect(editedUser?.versionIndex).toBe(2);
  });

  it("blocks all other branches while one turn is active", () => {
    const view = createSessionView(
      "session-1",
      metadata("in_progress"),
      records(false),
      "root",
      false,
      projectTurn,
    );

    expect(view.headTurnId).toBe("root");
    expect(view.canContinue).toBe(false);
    expect(
      view.messages.find(
        (message) => message.turnId === "root" && message.role === "user",
      )?.retryable,
    ).toBe(false);
  });

  it("does not advertise attach when no response ID was persisted", () => {
    const activeWithoutResponseId = metadata("in_progress");
    delete activeWithoutResponseId.responseId;

    const view = createSessionView(
      "session-1",
      activeWithoutResponseId,
      records(false),
      undefined,
      false,
      projectTurn,
    );

    expect(view.recovery).toBeUndefined();
    expect(view.canContinue).toBe(false);
  });

  it("does not expose an unowned continuation without a task ID as attachable", () => {
    const unownedContinuation: SessionMetadata = {
      ...metadata("queued"),
      activeTurnId: "failed",
      interactionIndex: 1,
    };

    const view = createSessionView(
      "session-1",
      unownedContinuation,
      records(false),
      undefined,
      false,
      projectTurn,
    );

    expect(view.recovery).toBeUndefined();
    expect(view.canContinue).toBe(false);
  });

  it("allows a new message after a terminal failed turn", () => {
    const view = createSessionView(
      "session-1",
      metadata("completed"),
      records(true),
      "failed",
      false,
      projectTurn,
    );

    expect(view.status).toBe("failed");
    expect(view.canContinue).toBe(true);
    expect(view.messages.at(-1)).toMatchObject({
      kind: "status",
      text: "响应生成失败",
      detail: "cut off",
      turnStatus: "failed",
    });
  });

  it("summarizes sessions for list display from the root user prompt and disambiguates forks by post-fork prompt", () => {
    const summary = summarizeSession(
      {
        metadata: metadata("completed"),
        records: records(true),
        archived: false,
        locallyActive: false,
      },
      projectTurn,
    );
    expect(summary).toMatchObject({
      sessionId: "session-1",
      provider: "openai",
      archived: false,
      status: "completed",
      preview: "Root",
    });

    const forkedSummary = summarizeSession(
      {
        metadata: {
          ...metadata("in_progress"),
          activeTurnId: "retry",
          fork: { sourceSessionId: "origin", sourceTurnId: "root" },
        },
        records: records(true),
        archived: false,
        locallyActive: true,
      },
      projectTurn,
    );
    expect(forkedSummary).toMatchObject({
      sessionId: "session-1",
      provider: "openai",
      status: "in_progress",
      preview: "Question",
      fork: { sourceSessionId: "origin", sourceTurnId: "root" },
    });

    const titledSummary = summarizeSession(
      {
        metadata: {
          ...metadata("completed"),
          title: "冬马曜子论",
          titleSource: "auto",
        },
        records: records(true),
        archived: false,
        locallyActive: false,
      },
      projectTurn,
    );
    expect(titledSummary).toMatchObject({
      title: "冬马曜子论",
      titleSource: "auto",
      preview: "Root",
    });
  });

  it("projects Gemini multi-paragraph thoughts as 2-level expandable and merges local tool call + result into 1 step", () => {
    const geminiBinding = {
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-argon",
    } as const;
    const geminiRecords: JournalRecord[] = [
      { ...base, kind: "session.created", binding: geminiBinding },
      {
        ...base,
        kind: "turn.input",
        turnId: "g1",
        items: [{ type: "user_input", content: [{ type: "text", text: "查一下曜子" }] }],
        configuration: { ...configuration, store: true },
      },
      {
        ...base,
        kind: "turn.output",
        turnId: "g1",
        status: "completed",
        items: [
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
            type: "model_output",
            content: [{ type: "text", text: "曜子在终章第 108 行登场。" }],
          },
        ],
      },
    ];
    const view = createSessionView(
      "session-1",
      { ...metadata("completed"), binding: geminiBinding, title: "终章曜子考据" },
      geminiRecords,
      undefined,
      false,
      projectTurn,
    );
    expect(view.title).toBe("终章曜子考据");
    expect(view.messages.map((m) => m.role)).toEqual([
      "user",
      "process",
      "assistant",
    ]);
    const processMsg = view.messages[1]!;
    expect(processMsg.processSteps).toEqual([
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
    ]);
  });

  it("maps HTTP status codes from typed errors without matching message prose", () => {
    expect(statusForError(new BadRequestError("invalid"))).toBe(400);
    expect(statusForError(new ConfigError("missing backend"))).toBe(400);
    expect(statusForError(new NotFoundError("missing"))).toBe(404);
    expect(statusForError(new InvalidSessionIdError("../bad"))).toBe(404);
    expect(statusForError(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(404);
    expect(statusForError(new SessionRunOwnedError("s1"))).toBe(409);
    expect(statusForError(new SessionCommandConflictError("conflict"))).toBe(409);
    expect(statusForError(new Error("upstream backend prompt failure"))).toBe(500);
  });
});
