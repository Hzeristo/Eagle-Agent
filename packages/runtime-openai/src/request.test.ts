import { describe, expect, it } from "vitest";

import type { ResponseInputItem } from "openai/resources/responses/responses";

import {
  buildStatelessResponseRequest,
  snapshotRunConfiguration,
} from "./request.js";

describe("stateless Responses request", () => {
  it("hard-codes local replay semantics and never chains a stored response", () => {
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
      developerPrompt: "Base behavior",
      sessionFollowingInstruction: "Continue this session",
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
    expect(request.instructions).toBe("Base behavior\n\nContinue this session");
    expect(snapshotRunConfiguration(request)).toMatchObject({
      model: "gpt-6-astra",
      store: false,
      instructions: "Base behavior\n\nContinue this session",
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

  it("can omit both prompt layers for a native model baseline", () => {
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

  it("sends constant combined instructions from Turn 1 onward and derives a stable prompt_cache_key", () => {
    const request = buildStatelessResponseRequest(
      [],
      [{ role: "user", content: "Question" }] as ResponseInputItem[],
      {
        sessionId: "session-abc",
        foldedThroughTurnId: null,
        developerPrompt: "Base behavior",
        sessionFollowingInstruction: "Continue this session",
      },
    );

    expect(request.instructions).toBe("Base behavior\n\nContinue this session");
    expect(request.prompt_cache_key).toMatch(/^[0-9a-f]{32}$/);
    expect(snapshotRunConfiguration(request, null)).toMatchObject({
      instructions: "Base behavior\n\nContinue this session",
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
});
