import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isCodedDomainError } from "@mas-chat/protocol";
import {
  ConfigError,
  DEFAULT_ROOT_MAX_TOOL_ROUNDS,
  DEFAULT_SUBAGENT_MAX_TOOL_ROUNDS,
  SEED_READING_CRAFT_TOPIC_PATH,
  loadConfig,
  publicConfig,
  requireApiKey,
  resolveAmbientProvider,
  sessionBinding,
} from "./index.js";

const directories: string[] = [];
async function cwd() {
  const dir = await mkdtemp(path.join(tmpdir(), "chatter-config-"));
  directories.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("peer backend & workspace configuration", () => {
  it("enables workspace-level local web and Baka-Tsuki tools by default and allows explicit overrides", async () => {
    const dir = await cwd();
    const defaults = loadConfig({ cwd: dir, env: {} });
    expect(defaults.localWebTools).toEqual({
      directory: path.join(dir, ".chat-runtime-v2", "web-documents"),
      generalWeb: true,
      bakaTsuki: true,
    });
    expect(
      loadConfig({
        cwd: dir,
        env: { MAS_CHAT_LOCAL_WEB_TOOLS: "false" },
      }).localWebTools,
    ).toBeUndefined();
    expect(
      loadConfig({
        cwd: dir,
        env: {
          MAS_CHAT_BAKA_TSUKI_TOOLS: "false",
          MAS_CHAT_DATA_DIR: "state",
        },
      }).localWebTools,
    ).toEqual({
      directory: path.join(dir, "state", "web-documents"),
      generalWeb: true,
      bakaTsuki: false,
    });
    expect(
      loadConfig({
        cwd: dir,
        env: {
          MAS_CHAT_LOCAL_WEB_TOOLS: "false",
          MAS_CHAT_BAKA_TSUKI_TOOLS: "true",
          MAS_CHAT_DATA_DIR: "state",
        },
      }).localWebTools,
    ).toEqual({
      directory: path.join(dir, "state", "web-documents"),
      generalWeb: false,
      bakaTsuki: true,
    });
    expect(() =>
      loadConfig({ cwd: dir, env: { MAS_CHAT_LOCAL_WEB_TOOLS: "sometimes" } }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: dir, env: { MAS_CHAT_BAKA_TSUKI_TOOLS: "sometimes" } }),
    ).toThrow(ConfigError);
  });

  it("loads both providers without choosing a default, requiring credentials, or configuring sidecar title models", async () => {
    const config = loadConfig({ cwd: await cwd(), env: {} });
    expect(config.selectedBackend).toBeUndefined();
    expect(config.providers.openai).toMatchObject({
      provider: "openai",
      api: "responses",
      model: "gpt-6-astra",
      reasoningEffort: "max",
    });
    expect(config.providers.gemini).toMatchObject({
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-argon",
      thinkingLevel: "medium",
      maxToolRounds: 24,
      codeExecution: false,
      urlContext: false,
      idleTimeoutMs: 1_800_000,
    });
    expect("titleModel" in config.providers.openai).toBe(false);
    expect("titleModel" in config.providers.gemini).toBe(false);
    expect(config.providers.openai.maxOutputTokens).toBeUndefined();
    expect(config.providers.gemini.maxOutputTokens).toBeUndefined();

    const overridden = loadConfig({
      cwd: await cwd(),
      env: {
        GEMINI_MAX_OUTPUT_TOKENS: "131072",
        OPENAI_MAX_OUTPUT_TOKENS: "128000",
        GEMINI_MAX_TOOL_ROUNDS: "32",
      },
    }).providers;
    expect(overridden.gemini.maxOutputTokens).toBe(131_072);
    expect(overridden.openai.maxOutputTokens).toBe(128_000);
    expect(overridden.gemini.maxToolRounds).toBe(32);
    expect(config.providers.openai.apiKeySource).toBe("missing");
    expect(config.providers.gemini.apiKeySource).toBe("missing");
    expect(() => sessionBinding(config)).toThrow("explicitly");
    expect(sessionBinding(config, "gemini")).toEqual({
      provider: "gemini",
      api: "interactions",
      model: "gemini-4-argon",
    });
  });

  it.each(["openai", "gemini"] as const)(
    "records an explicit %s selection without changing the other profile",
    async (provider) => {
      const config = loadConfig({
        cwd: await cwd(),
        env: {
          MAS_CHAT_BACKEND: provider,
          OPENAI_MODEL: "openai-model",
          GEMINI_MODEL: "gemini-model",
          OPENAI_WEB_SEARCH: "false",
          GEMINI_WEB_SEARCH: "true",
          GEMINI_CODE_EXECUTION: "true",
          GEMINI_URL_CONTEXT: "true",
        },
      });
      expect(config.selectedBackend).toBe(provider);
      expect(sessionBinding(config).model).toBe(`${provider}-model`);
      expect(config.providers.openai.webSearch).toBe(false);
      expect(config.providers.gemini.webSearch).toBe(true);
      expect(config.providers.gemini.codeExecution).toBe(true);
      expect(config.providers.gemini.urlContext).toBe(true);
      expect(config.providers.openai.codeInterpreter).toBe(false);
    },
  );

  it("honors .env precedence, activeThreads ambient resolution, and explicit empty credentials independently", async () => {
    const dir = await cwd();
    await writeFile(
      path.join(dir, ".env"),
      "OPENAI_API_KEY=\nGEMINI_API_KEY=file-gemini-key\nOPENAI_MODEL=file-model\nMAS_CHAT_DATA_DIR=state\n",
    );
    const config = loadConfig({
      cwd: dir,
      env: {
        OPENAI_API_KEY: "environment-openai",
        GEMINI_API_KEY: "environment-gemini",
        OPENAI_MODEL: "environment-model",
      },
    });
    expect(config.providers.openai.apiKey).toBeUndefined();
    expect(config.providers.openai.apiKeySource).toBe("missing");
    expect(config.providers.gemini.apiKey).toBe("file-gemini-key");
    expect(config.providers.gemini.apiKeySource).toBe(".env");
    expect(config.providers.openai.model).toBe("file-model");
    expect(config.dataDirectory).toBe(path.join(dir, "state"));
    expect(() => requireApiKey(config.providers.openai)).toThrow(
      "OPENAI_API_KEY",
    );
    expect(requireApiKey(config.providers.gemini)).toBe("file-gemini-key");
    expect(
      resolveAmbientProvider(config, {
        activeThreads: [
          {
            binding: { provider: "openai", api: "responses", model: "gpt-6-astra" },
            updatedAt: "2026-12-01T01:00:00.000Z",
          },
          {
            binding: { provider: "gemini", api: "interactions", model: "gemini-4-argon" },
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      }),
    ).toBe("gemini");
  });

  it("validates both peers even if only one is selected", async () => {
    const dir = await cwd();
    for (const env of [
      { MAS_CHAT_BACKEND: "openai", GEMINI_THINKING_LEVEL: "max" },
      { MAS_CHAT_BACKEND: "gemini", OPENAI_REASONING_EFFORT: "infinite" },
      { MAS_CHAT_BACKEND: "gemini", OPENAI_BASE_URL: "not-a-url" },
      { GEMINI_MAX_OUTPUT_TOKENS: "0" },
      { GEMINI_MAX_OUTPUT_TOKENS: "1048577" },
      { OPENAI_MAX_OUTPUT_TOKENS: "0" },
      { GEMINI_MAX_TOOL_ROUNDS: "0" },
      { GEMINI_MAX_TOOL_ROUNDS: "101" },
      { GEMINI_IDLE_TIMEOUT_MS: "0" },
      { GEMINI_THINKING_SUMMARIES: "detailed" },
      { GEMINI_CODE_EXECUTION: "sometimes" },
      { GEMINI_URL_CONTEXT: "sometimes" },
      { GEMINI_BASE_URL: "https://example.com?key=secret" },
      { OPENAI_WEB_SEARCH: "sometimes" },
      { MAS_CHAT_BACKEND: "automatic" },
    ])
      expect(() => loadConfig({ cwd: dir, env })).toThrow(ConfigError);
  });

  it("prints both providers without credentials and loads single-body personal & subagent prompts", async () => {
    const config = loadConfig({
      cwd: await cwd(),
      env: {
        OPENAI_API_KEY: "private-openai",
        GEMINI_API_KEY: "private-gemini",
      },
    });
    const safe = publicConfig(config);
    expect(safe.selectedBackend).toBeNull();
    expect(safe.providers.openai.apiKeyConfigured).toBe(true);
    expect(safe.providers.gemini.apiKeyConfigured).toBe(true);
    expect(JSON.stringify(safe)).not.toMatch(/private-openai|private-gemini/);
    const prompt = config.readPrompt();
    expect(prompt.version).toBe("2026-12-01.1");
    expect("sessionFollowingInstruction" in prompt).toBe(false);
    const subagentPrompt = config.readSubagentPrompt();
    expect(subagentPrompt.version).toBe("2026-12-01.1");
    expect(subagentPrompt.developerPrompt).toContain("Subagent");
    expect(subagentPrompt.developerPrompt).toContain("ask_parent");
    expect(DEFAULT_ROOT_MAX_TOOL_ROUNDS).toBe(6);
    expect(DEFAULT_SUBAGENT_MAX_TOOL_ROUNDS).toBe(24);
    expect(existsSync(SEED_READING_CRAFT_TOPIC_PATH)).toBe(true);
    expect(readFileSync(SEED_READING_CRAFT_TOPIC_PATH, "utf8")).toContain(
      'kind: "rubric"',
    );
    expect(config.foldTriggerChars).toBe(180_000);
  });

  it("loads single-body versioned prompt markdown, rejects removed # System/# Following splits, and hot-reloads on file edits", async () => {
    const dir = await cwd();
    const promptPath = path.join(dir, "reader.md");
    await writeFile(
      promptPath,
      [
        "---",
        'version: "v1"',
        "---",
        "",
        "Initial literary critic prompt.",
        "",
        "## Craft",
        "Stay grounded in primary text.",
      ].join("\n"),
      "utf8",
    );

    const config = loadConfig({
      cwd: dir,
      promptFilePath: promptPath,
      env: {
        MAS_CHAT_DEVELOPER_PROMPT: "ignored-env-prompt",
      },
    });
    expect(config.readPrompt()).toEqual({
      filePath: promptPath,
      version: "v1",
      developerPrompt: "Initial literary critic prompt.\n\n## Craft\nStay grounded in primary text.",
    });

    // Update prompt file on disk: picked up live without calling loadConfig again.
    await writeFile(
      promptPath,
      [
        "---",
        "version: v2",
        "---",
        "Updated literary critic prompt with sharper focus.",
      ].join("\n"),
      "utf8",
    );
    expect(config.readPrompt()).toEqual({
      filePath: promptPath,
      version: "v2",
      developerPrompt: "Updated literary critic prompt with sharper focus.",
    });

    const disabledFolding = loadConfig({
      cwd: dir,
      promptFilePath: promptPath,
      env: { MAS_CHAT_FOLD_TRIGGER_CHARS: "off" },
    });
    expect(disabledFolding.foldTriggerChars).toBeNull();

    const customFolding = loadConfig({
      cwd: dir,
      promptFilePath: promptPath,
      env: { MAS_CHAT_FOLD_TRIGGER_CHARS: "240000" },
    });
    expect(customFolding.foldTriggerChars).toBe(240_000);

    expect(() =>
      loadConfig({
        cwd: dir,
        promptFilePath: promptPath,
        env: { MAS_CHAT_FOLD_TRIGGER_CHARS: "-5" },
      }),
    ).toThrow(ConfigError);

    // Transient empty file or ENOENT during an editor atomic save retains the last valid cached prompt.
    await writeFile(promptPath, "", "utf8");
    expect(config.readPrompt().version).toBe("v2");
    await unlink(promptPath);
    expect(config.readPrompt().version).toBe("v2");

    // Non-transient parse errors (whitespace-only body, unclosed frontmatter, or removed # System/# Following split) rethrow ConfigError on hot-reload!
    await writeFile(
      promptPath,
      ["---", "version: v3", "---", "   "].join("\n"),
      "utf8",
    );
    expect(() => config.readPrompt()).toThrow(ConfigError);

    await writeFile(
      promptPath,
      ["---", "version: v3", "Unclosed frontmatter header."].join("\n"),
      "utf8",
    );
    expect(() => config.readPrompt()).toThrow(ConfigError);

    await writeFile(
      promptPath,
      ["---", "version: v3", "---", "# Following", "Removed split section."].join(
        "\n",
      ),
      "utf8",
    );
    expect(() => config.readPrompt()).toThrow(ConfigError);

    // Fixing the file on disk recovers cleanly on the next readPrompt() call.
    await writeFile(
      promptPath,
      ["---", "version: v4", "---", "Recovered single-body prompt."].join("\n"),
      "utf8",
    );
    expect(config.readPrompt()).toEqual({
      filePath: promptPath,
      version: "v4",
      developerPrompt: "Recovered single-body prompt.",
    });

    // ConfigError carries CodedDomainError taxonomy (invalid_config -> bad_request).
    const cfgErr = new ConfigError("bad config");
    expect(isCodedDomainError(cfgErr)).toBe(true);
    expect(cfgErr.code).toBe("invalid_config");
    expect(cfgErr.domainCategory).toBe("bad_request");

    // Startup validation rejects a missing or empty prompt file.
    await expect(async () =>
      loadConfig({ cwd: dir, promptFilePath: path.join(dir, "missing.md") }),
    ).rejects.toThrow(ConfigError);
  });

  it("loads daemon, subagent, frame rollover, and dream runtime guardrails with strict validation", async () => {
    const dir = await cwd();
    const defaults = loadConfig({ cwd: dir, env: {} });
    expect(defaults.daemon).toEqual({
      host: "127.0.0.1",
      port: 4319,
      autoDream: "manual",
      rootMaxToolRounds: DEFAULT_ROOT_MAX_TOOL_ROUNDS,
      subagentMaxToolRounds: DEFAULT_SUBAGENT_MAX_TOOL_ROUNDS,
      maxConcurrentSubagents: 2,
      dailySubagentBudgetUsd: 2.0,
      frameIdleRolloverMs: 7_200_000,
      frameCeilingChars: 240_000,
      subagentUncachedTokenLimit: 400_000,
    });

    const custom = loadConfig({
      cwd: dir,
      env: {
        MAS_CHAT_DAEMON_HOST: "localhost",
        MAS_CHAT_DAEMON_PORT: "0",
        MAS_CHAT_AUTO_DREAM: "auto",
        MAS_CHAT_ROOT_MAX_TOOL_ROUNDS: "8",
        MAS_CHAT_SUBAGENT_MAX_TOOL_ROUNDS: "30",
        MAS_CHAT_MAX_CONCURRENT_SUBAGENTS: "4",
        MAS_CHAT_DAILY_SUBAGENT_BUDGET_USD: "off",
        MAS_CHAT_FRAME_IDLE_ROLLOVER_MS: "3600000",
        MAS_CHAT_FRAME_CEILING_CHARS: "200000",
        MAS_CHAT_SUBAGENT_UNCACHED_TOKEN_LIMIT: "250000",
      },
    });
    expect(custom.daemon).toEqual({
      host: "localhost",
      port: 0,
      autoDream: "auto",
      rootMaxToolRounds: 8,
      subagentMaxToolRounds: 30,
      maxConcurrentSubagents: 4,
      dailySubagentBudgetUsd: null,
      frameIdleRolloverMs: 3_600_000,
      frameCeilingChars: 200_000,
      subagentUncachedTokenLimit: 250_000,
    });
    expect(publicConfig(custom).daemon).toEqual(custom.daemon);
    expect(() =>
      loadConfig({ cwd: dir, env: { MAS_CHAT_DAILY_SUBAGENT_BUDGET_USD: "-1" } }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: dir, env: { MAS_CHAT_DAEMON_HOST: "0.0.0.0" } }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: dir, env: { MAS_CHAT_DAEMON_PORT: "abc" } }),
    ).toThrow(ConfigError);

    await writeFile(
      path.join(dir, ".env"),
      "MAS_CHAT_DATA_DIR=dotenv-dir\nMAS_CHAT_DAEMON_PORT=4399\nMAS_CHAT_DAEMON_HOST=127.0.0.1\nMAS_CHAT_WEB_PORT=8899\nMAS_CHAT_WEB_HOST=localhost\n",
      "utf8",
    );
    const cliOverridden = loadConfig({
      cwd: dir,
      env: {
        MAS_CHAT_DATA_DIR: "env-dir",
        MAS_CHAT_DAEMON_PORT: "4400",
        MAS_CHAT_WEB_PORT: "8900",
      },
      overrides: { dataDir: "cli-dir", daemonHost: "localhost", daemonPort: 0 },
    });
    expect(cliOverridden.dataDirectory).toBe(path.join(dir, "cli-dir"));
    expect(cliOverridden.localWebTools?.directory).toBe(
      path.join(dir, "cli-dir", "web-documents"),
    );
    expect(cliOverridden.daemon.host).toBe("localhost");
    expect(cliOverridden.daemon.port).toBe(0);
    expect(cliOverridden.web).toEqual({ host: "localhost", port: 8899 });
    expect(() =>
      loadConfig({ cwd: dir, envFileName: ".none", env: { MAS_CHAT_WEB_PORT: "abc" } }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({
        cwd: dir,
        envFileName: ".none",
        env: { MAS_CHAT_WEB_HOST: "0.0.0.0" },
      }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: dir, overrides: { daemonPort: "not-a-port" } }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: dir, overrides: { daemonHost: "0.0.0.0" } }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ cwd: dir, overrides: { dataDir: "   " } }),
    ).toThrow(ConfigError);
  });
});
