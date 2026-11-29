import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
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
import { RunJournalStore, StateStore } from "@mas-chat/storage";
import { createBackendRegistry, type BackendFactories } from "./index.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  StateStore.closeAll();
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
    const channel = new TurnEventChannel(async () => {}, Effect.runPromise);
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
    cancelOrphaned: async () => ({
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
    const registry = createBackendRegistry(
      new RunJournalStore({ stateStore: new StateStore(cwd) }),
      config,
      {
        openai,
        gemini,
      },
    );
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
      specs: {
        worker: {
          name: "worker",
          kind: "local",
          formatMechanicalStub: () => "worker() -> ok",
        },
      },
      execute: async () => ({ ok: true }),
    };
    const attempts: Array<{ canonicalArgs: string; toolName: string }> = [];
    const botHost = registry.createToolHostForRole({
      provider: "openai",
      actor: "bot",
      extraPacks: [workerPack],
      onToolInvocationAttempt: ({ toolName, canonicalArgs }) => {
        attempts.push({ toolName, canonicalArgs });
        if (canonicalArgs.includes('"block_me":true')) {
          return { blocked: true, code: "loop_detected", message: "blocked by hook" };
        }
      },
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
    expect(botHost?.specs).toMatchObject({
      read_web: expect.objectContaining({ name: "read_web" }),
      baka_tsuki: expect.objectContaining({ name: "baka_tsuki" }),
      worker: expect.objectContaining({ name: "worker" }),
    });
    expect(workerHost?.definitions.map((d) => d.name)).toEqual([
      "read_web",
      "baka_tsuki",
    ]);
    expect(workerHost?.specs).toMatchObject({
      read_web: expect.objectContaining({ name: "read_web" }),
      baka_tsuki: expect.objectContaining({ name: "baka_tsuki" }),
      worker: expect.objectContaining({ name: "worker" }),
    });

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
    expect(attempts).toEqual([
      { toolName: "memory", canonicalArgs: '{"action":"index"}' },
    ]);

    const blockedRes = await botHost!.execute(
      "worker",
      { block_me: true },
      "inv-blocked",
    );
    expect(blockedRes).toEqual({
      ok: false,
      error: { code: "loop_detected", message: "blocked by hook" },
    });

    // Context-level onToolInvocationAttempt overrides host-level hook:
    const contextOverrideRes = await botHost!.execute(
      "worker",
      { block_me: true },
      "inv-override",
      undefined,
      {
        onToolInvocationAttempt: () => ({
          blocked: true,
          code: "ctx_blocked",
          message: "overridden by context",
        }),
      },
    );
    expect(contextOverrideRes).toEqual({
      ok: false,
      error: { code: "ctx_blocked", message: "overridden by context" },
    });
    registry.close();
  });
});
