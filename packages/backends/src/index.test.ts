import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as configBoundary from "@mas-chat/config";
import { loadConfig, sessionBinding } from "@mas-chat/config";
import type { BackendProvider, RunBackend } from "@mas-chat/protocol";
import { SessionStore } from "@mas-chat/storage";
import { createBackendRegistry, type BackendFactories } from "./index.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
async function directory() {
  const root = await mkdtemp(path.join(tmpdir(), "chatter-registry-"));
  directories.push(root);
  return root;
}
function stub(provider: BackendProvider): RunBackend {
  return Object.freeze({
    provider,
    promptInput: () => [],
    start: async function* () {},
    cancel: async () => ({
      kind: "terminal" as const,
      sourceType: "local.abort",
      sequenceNumber: 0,
      status: "cancelled" as const,
    }),
    project: () => ({ userText: "", assistantMessages: [] }),
  });
}

describe("backend registry", () => {
  it("keeps separate cached instances for provider and model bindings", async () => {
    const cwd = await directory();
    const load = vi.spyOn(configBoundary, "loadConfig");
    const credentials = vi.spyOn(configBoundary, "requireApiKey");
    const config = loadConfig({
      cwd,
      env: { OPENAI_API_KEY: "fixture-a", GEMINI_API_KEY: "fixture-b" },
    });
    const openai = vi.fn<BackendFactories["openai"]>(() => stub("openai"));
    const gemini = vi.fn<BackendFactories["gemini"]>(() => stub("gemini"));
    const registry = createBackendRegistry(new SessionStore(cwd), config, {
      openai,
      gemini,
    });
    expect(openai).not.toHaveBeenCalled();
    expect(gemini).not.toHaveBeenCalled();
    const a = sessionBinding(config, "openai"),
      b = sessionBinding(config, "gemini");
    expect(registry.get(a)).toBe(registry.get(a));
    expect(registry.get(b)).toBe(registry.get(b));
    registry.get({ ...a, model: "second-openai-model" });
    expect(openai).toHaveBeenCalledTimes(2);
    expect(gemini).toHaveBeenCalledTimes(1);
    expect(openai.mock.calls[1]?.[0]).toMatchObject({
      model: "second-openai-model",
      apiKey: "fixture-a",
    });
    registry.get({ ...b, model: "second-gemini-model" });
    expect(load).toHaveBeenCalledTimes(1);
    expect(credentials.mock.calls.map(([profile]) => profile.provider)).toEqual(["openai", "gemini"]);
    expect(gemini.mock.calls[0]?.[0]).toMatchObject({
      model: "gemini-4-argon",
      apiKey: "fixture-b",
    });
  });
});
