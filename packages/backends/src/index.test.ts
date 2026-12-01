import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { loadConfig } from "@mas-chat/config";
import { omitUndefined, type JsonObject, type ProviderAdapter } from "@mas-chat/protocol";
import { createBackendRegistry } from "./index.js";

function fakeAdapter(provider: "openai" | "gemini", onReset?: () => void): ProviderAdapter {
  return omitUndefined({
    provider,
    promptInput: (p: string) => [{ role: "user", content: p }],
    countVisibleChars: () => 0,
    formatErrorDiagnostic: (e: unknown) => ({ message: String(e) }),
    isTransientContinuationCreateError: () => false,
    parseToolCallArguments: () => ({ ok: true as const, args: {} }),
    formatToolResultItem: (_c: unknown, r: JsonObject) => r,
    isToolBudgetExceededItem: () => false,
    prepareInitialStep: () => { throw new Error("unused"); },
    prepareContinuationStep: () => { throw new Error("unused"); },
    restoreStepFromInflight: () => { throw new Error("unused"); },
    openStep: () => { throw new Error("unused"); },
    resumeStep: () => { throw new Error("unused"); },
    cancelStep: () => { throw new Error("unused"); },
    resetConnections: onReset ? () => { onReset(); } : undefined,
  });
}

describe("@mas-chat/backends — stateless ProviderAdapter registry", () => {
  it("lazily checks credentials only for the provider actually requested and caches by binding", async () => {
    const config = loadConfig({
      envFileName: ".env.test-missing",
      env: {
        OPENAI_API_KEY: "sk-test-openai",
        GEMINI_API_KEY: "",
      },
    });
    const openaiFactory = vi.fn(() => fakeAdapter("openai"));
    const geminiFactory = vi.fn(() => fakeAdapter("gemini"));
    const registry = createBackendRegistry(config, {
      openai: openaiFactory,
      gemini: geminiFactory,
    });

    const a1 = registry.get({ provider: "openai", api: "responses", model: "gpt-5.4" });
    const a2 = registry.get({ provider: "openai", api: "responses", model: "gpt-5.4" });
    expect(a1).toBe(a2);
    expect(openaiFactory).toHaveBeenCalledTimes(1);
    expect(geminiFactory).not.toHaveBeenCalled();

    // Missing Gemini credential only throws when a Gemini binding is requested
    expect(() =>
      registry.get({
        provider: "gemini",
        api: "interactions",
        model: "gemini-3.1-pro-preview",
      }),
    ).toThrow(/GEMINI_API_KEY/);
  });

  it("resets pooled connections across all cached adapters via Effect or Promise", async () => {
    const config = loadConfig({
      envFileName: ".env.test-missing",
      env: {
        OPENAI_API_KEY: "sk-test-openai",
        GEMINI_API_KEY: "gem-test-key",
      },
    });
    const resets: string[] = [];
    const registry = createBackendRegistry(config, {
      openai: () => fakeAdapter("openai", () => resets.push("openai")),
      gemini: () => fakeAdapter("gemini", () => resets.push("gemini")),
    });

    registry.get({ provider: "openai", api: "responses", model: "gpt-5.4" });
    registry.get({
      provider: "gemini",
      api: "interactions",
      model: "gemini-3.1-pro-preview",
    });

    await Effect.runPromise(registry.resetConnectionsEffect());
    expect(resets).toEqual(["openai", "gemini"]);
  });
});
