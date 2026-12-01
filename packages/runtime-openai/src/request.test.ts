import { describe, expect, it } from "vitest";

import type { ResponseInputItem } from "openai/resources/responses/responses";
import type { ResolvedTurn } from "@mas-chat/protocol";

import {
  buildOpenAIInput,
  buildStatelessResponseRequest,
  snapshotRunConfiguration,
} from "./request.js";

describe("stateless Responses request", () => {
  it("hard-codes local replay semantics with single-body instructions and never chains a stored response", () => {
    const history = [
      { role: "user", content: "First question" },
      {
        id: "rs_1",
        type: "reasoning",
        encrypted_content: "opaque",
        summary: [],
      },
    ] as ResponseInputItem[];
    const next = [{ role: "user", content: "Follow-up" }] as ResponseInputItem[];

    const request = buildStatelessResponseRequest(history, next, {
      developerPrompt: "Frozen frame instructions",
    });

    expect(request.store).toBe(false);
    expect(request.background).toBe(true);
    expect(request.stream).toBe(true);
    expect(request).not.toHaveProperty("previous_response_id");
    expect(request.input).toEqual([...history, ...next]);
    expect(request.reasoning).toEqual({
      effort: "max",
      summary: "auto",
      context: "all_turns",
    });
    expect(request.text).toEqual({ verbosity: "medium" });
    expect(request.include).toContain("reasoning.encrypted_content");
    expect(request.instructions).toBe("Frozen frame instructions");
    expect(snapshotRunConfiguration(request)).toMatchObject({
      model: "gpt-6-astra",
      store: false,
      instructions: "Frozen frame instructions",
    });
  });

  it("applies configurable inference settings without unlocking stateless streaming", () => {
    const request = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "Question" }] as ResponseInputItem[],
      {
        model: "compatible-model",
        reasoningEffort: "high",
        reasoningSummary: "detailed",
        textVerbosity: "low",
        webSearch: false,
        codeInterpreter: true,
      },
    );

    expect(request).toMatchObject({
      model: "compatible-model",
      background: true,
      stream: true,
      store: false,
      reasoning: {
        effort: "high",
        summary: "detailed",
        context: "all_turns",
      },
      text: { verbosity: "low" },
      tools: [{ type: "code_interpreter" }],
    });
    expect(request.include).toEqual([
      "reasoning.encrypted_content",
      "code_interpreter_call.outputs",
    ]);
  });

  it("can build an explicit foreground fallback while keeping local state authoritative", () => {
    const request = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "Question" }] as ResponseInputItem[],
      {},
      false,
    );

    expect(request.background).toBeUndefined();
    expect(request.stream).toBe(true);
    expect(request.store).toBe(false);
    expect(snapshotRunConfiguration(request).background).toBe(false);
  });

  it("can omit developerPrompt for a native model baseline", () => {
    const request = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "Question" }] as ResponseInputItem[],
      { developerPrompt: null },
    );

    expect(request).not.toHaveProperty("instructions");
    expect(request.input).toEqual([{ role: "user", content: "Question" }]);
    expect(snapshotRunConfiguration(request)).not.toHaveProperty(
      "instructions",
    );
  });

  it("sends frozen instructions from Turn 1 onward and derives a stable thread prompt_cache_key", () => {
    const request = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "Question" }] as ResponseInputItem[],
      {
        threadId: "thread-abc",
        foldedThroughTurnId: null,
        developerPrompt: "Frozen frame instructions",
      },
    );

    expect(request.instructions).toBe("Frozen frame instructions");
    expect(request.prompt_cache_key).toMatch(/^[0-9a-f]{32}$/);
    expect(snapshotRunConfiguration(request, null)).toMatchObject({
      instructions: "Frozen frame instructions",
      foldedThroughTurnId: null,
      prompt_cache_key: request.prompt_cache_key,
    });
  });

  it("serializes local reading tools with strict: false and optional maxOutputTokens", () => {
    const request = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "Read 3907" }] as ResponseInputItem[],
      {
        localToolDefinitions: [
          {
            name: "read_web",
            description: "Read web",
            parameters: { type: "object" },
          },
          {
            name: "baka_tsuki",
            description: "Read Baka-Tsuki",
            parameters: { type: "object" },
          },
        ],
        webSearch: false,
        maxOutputTokens: 131_072,
      },
    );

    expect(request.max_output_tokens).toBe(131_072);
    expect(request.tools).toEqual([
      expect.objectContaining({
        type: "function",
        name: "read_web",
        strict: false,
      }),
      expect.objectContaining({
        type: "function",
        name: "baka_tsuki",
        strict: false,
      }),
    ]);
    expect(snapshotRunConfiguration(request)).toMatchObject({
      max_output_tokens: 131_072,
      store: false,
    });
  });

  it("threads customSpecs and contextStartTurnId into buildOpenAIInput cold-turn folding", () => {
    const makeTurn = (
      turnId: string,
      parentTurnId: string | null,
      outputItems: ResolvedTurn["outputItems"],
    ): ResolvedTurn => ({
      turnId,
      parentTurnId,
      lineage: { parentTurnId },
      startedAt: "2026-01-01T00:00:00.000Z",
      at: "2026-01-01T00:00:01.000Z",
      status: "completed",
      configuration: {
        model: "gpt-6-astra",
        background: true,
        stream: true,
        store: false,
        tools: [],
      },
      inputItems: [{ role: "user", content: `Q ${turnId}` }],
      outputItems,
    });

    const turns: ResolvedTurn[] = [
      makeTurn("t1", null, [
        {
          id: "fc_1",
          type: "function_call",
          call_id: "c1",
          name: "pack_tool",
          arguments: JSON.stringify({ target: "alpha" }),
          status: "completed",
        },
        {
          type: "function_call_output",
          call_id: "c1",
          output: JSON.stringify({ ok: true, data: "z".repeat(400) }),
        },
        {
          id: "m1",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "A1" }],
        },
      ]),
      makeTurn("t2", "t1", [
        {
          id: "m2",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "A2" }],
        },
      ]),
      makeTurn("t3", "t2", [
        {
          id: "m3",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "A3" }],
        },
      ]),
    ];

    const folded = buildOpenAIInput(turns, {
      foldTriggerChars: 100,
      customSpecs: {
        pack_tool: {
          name: "pack_tool",
          kind: "local",
          foldHint: "use pack_tool(alpha) to reload",
          formatMechanicalStub: () => "pack_tool(alpha) -> custom-stub",
        },
      },
    });

    expect(folded.foldedThroughTurnId).toBe("t1");
    const raw = JSON.stringify(folded.history);
    expect(raw).toContain("pack_tool(alpha) -> custom-stub");
    expect(raw).toContain("use pack_tool(alpha) to reload");

    const rolled = buildOpenAIInput(turns, {
      contextStartTurnId: "t2",
      foldTriggerChars: null,
    });
    expect(JSON.stringify(rolled.history)).not.toContain("Q t1");
    expect(JSON.stringify(rolled.history)).toContain("Q t2");
  });
});
