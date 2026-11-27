import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as configBoundary from "@mas-chat/config";
import { loadConfig, sessionBinding } from "@mas-chat/config";
import {
  createTurnExecutionHandle,
  TurnEventChannel,
  TurnStateMachine,
  type RunBackend,
  type ToolPack,
} from "@mas-chat/protocol";
import { SessionStore } from "@mas-chat/storage";
import { createBackendRegistry, type BackendFactories } from "./index.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  SessionStore.closeAll();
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

function stub(): RunBackend {
  const emptyExec = () => {
    const fsm = new TurnStateMachine();
    const channel = new TurnEventChannel(async () => {});
    return createTurnExecutionHandle({
      channel,
      inspectState: () => fsm.inspect(),
      steer: (items) => fsm.steer(items),
      interrupt: async () => ({ kind: "aborted_turn", status: "cancelled" }),
    });
  };
  return {
    promptInput: () => [],
    start: () => emptyExec(),
    cancel: async () => ({
      kind: "terminal" as const,
      sourceType: "local.abort",
      eventIndex: 0,
      status: "cancelled" as const,
    }),
  };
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
    const openai = vi.fn<BackendFactories["openai"]>(() => stub());
    const gemini = vi.fn<BackendFactories["gemini"]>(() => stub());
    const registry = createBackendRegistry(new SessionStore(cwd), config, {
      openai,
      gemini,
    });
    expect(openai).not.toHaveBeenCalled();
    expect(gemini).not.toHaveBeenCalled();
    const a = sessionBinding(config, "openai");
    const b = sessionBinding(config, "gemini");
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
    expect(credentials.mock.calls.map(([profile]) => profile.provider)).toEqual(
      ["openai", "gemini"],
    );
    expect(gemini.mock.calls[0]?.[0]).toMatchObject({
      model: "gemini-4-argon",
      apiKey: "fixture-b",
    });

    const workerPack: ToolPack = {
      name: "worker",
      definitions: [
        {
          name: "worker",
          capability: "worker_control",
          mutability: "state_mutating",
          description: "Dispatch worker",
          parameters: { type: "object" },
        },
      ],
      execute: async () => ({ ok: true }),
    };
    const botHost = registry.createToolHostForRole({
      provider: "openai",
      actor: "bot",
      extraPacks: [workerPack],
    });
    // Even without explicit allowedCapabilities, actor="worker" automatically strips memory & board!
    const workerHost = registry.createToolHostForRole({
      provider: "openai",
      actor: "worker",
      extraPacks: [workerPack],
    });
    expect(botHost?.definitions.map((d) => d.name)).toEqual([
      "read_web",
      "baka_tsuki",
      "memory",
      "board",
      "worker",
    ]);
    expect(workerHost?.definitions.map((d) => d.name)).toEqual([
      "read_web",
      "baka_tsuki",
    ]);

    // Verify seeded reading-craft rubric is live through built-in memory pack
    const indexRes = await botHost!.execute(
      "memory",
      { action: "index" },
      "inv-idx",
    );
    expect(indexRes).toMatchObject({
      ok: true,
      topics: [
        expect.objectContaining({
          path: "topics/reading-craft.md",
          kind: "rubric",
        }),
      ],
    });
    registry.close();
  });
});
