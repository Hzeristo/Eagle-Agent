import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isCodedDomainError } from "@mas-chat/protocol";
import {
  ConfigError,
  DEFAULT_BOT_MAX_TOOL_ROUNDS,
  DEFAULT_WORKER_MAX_TOOL_ROUNDS,
  SEED_READING_CRAFT_TOPIC_PATH,
  loadConfig,
  requireApiKey,
  sessionBinding,
  conversationPolicy,
  publicConfig,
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

describe("peer backend configuration", () => {
  it("enables local web and Baka-Tsuki tools by default for both peers and allows explicit overrides", async () => {
    const dir = await cwd();
    const defaults = loadConfig({ cwd: dir, env: {} }).providers;
    expect(defaults.gemini.localWebTools).toEqual({
      directory: path.join(dir, ".chat-runtime-v2", "web-documents"),
      generalWeb: true,
      bakaTsuki: true,
    });
    expect(defaults.openai.localWebTools).toEqual({
      directory: path.join(dir, ".chat-runtime-v2", "web-documents"),
      generalWeb: true,
      bakaTsuki: true,
    });
    expect(
      loadConfig({
        cwd: dir,
        env: { GEMINI_LOCAL_WEB_TOOLS: "false", OPENAI_LOCAL_WEB_TOOLS: "false" },
      }).providers.openai.localWebTools,
    ).toBeUndefined();
    expect(
      loadConfig({
        cwd: dir,
        env: {
          OPENAI_LOCAL_WEB_TOOLS: "false",
          OPENAI_BAKA_TSUKI_TOOLS: "true",
          MAS_CHAT_DATA_DIR: "state",
        },
      }).providers.openai.localWebTools,
    ).toEqual({
      directory: path.join(dir, "state", "web-documents"),
      generalWeb: false,
      bakaTsuki: true,
    });
    expect(
      loadConfig({
        cwd: dir,
        env: { GEMINI_LOCAL_WEB_TOOLS: "false" },
      }).providers.gemini.localWebTools,
    ).toBeUndefined();
    expect(
      loadConfig({
        cwd: dir,
        env: {
          GEMINI_BAKA_TSUKI_TOOLS: "false",
          MAS_CHAT_DATA_DIR: "state",
        },
      }).providers.gemini.localWebTools,
    ).toEqual({
      directory: path.join(dir, "state", "web-documents"),
      generalWeb: true,
      bakaTsuki: false,
    });
    expect(
      loadConfig({
        cwd: dir,
        env: {
          GEMINI_LOCAL_WEB_TOOLS: "false",
          GEMINI_BAKA_TSUKI_TOOLS: "true",
          MAS_CHAT_DATA_DIR: "state",
        },
      }).providers.gemini.localWebTools,
    ).toEqual({
      directory: path.join(dir, "state", "web-documents"),
      generalWeb: false,
      bakaTsuki: true,
    });
      expect(() => loadConfig({ cwd: dir, env: { GEMINI_LOCAL_WEB_TOOLS: "sometimes" } })).toThrow(ConfigError);
    expect(() => loadConfig({ cwd: dir, env: { GEMINI_BAKA_TSUKI_TOOLS: "sometimes" } })).toThrow(ConfigError);
    expect(() => loadConfig({ cwd: dir, env: { OPENAI_LOCAL_WEB_TOOLS: "sometimes" } })).toThrow(ConfigError);
    expect(() => loadConfig({ cwd: dir, env: { OPENAI_BAKA_TSUKI_TOOLS: "sometimes" } })).toThrow(ConfigError);
  });
  it("loads both providers without choosing a default or requiring credentials", async () => {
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
      titleModel: "gemini-4-hydrogen",
      thinkingLevel: "medium",
      maxToolRounds: 24,
      codeExecution: false,
      urlContext: false,
      idleTimeoutMs: 1_800_000,
    });
    expect(config.providers.openai.titleModel).toBeUndefined();
    expect(config.providers.openai.maxOutputTokens).toBeUndefined();
    expect(config.providers.gemini.maxOutputTokens).toBeUndefined();
    const overridden = loadConfig({
      cwd: await cwd(),
      env: {
        GEMINI_TITLE_MODEL: "off",
        OPENAI_TITLE_MODEL: "gpt-title-mini",
        GEMINI_MAX_OUTPUT_TOKENS: "131072",
        OPENAI_MAX_OUTPUT_TOKENS: "128000",
        GEMINI_MAX_TOOL_ROUNDS: "32",
      },
    }).providers;
    expect(overridden.gemini.titleModel).toBeUndefined();
    expect(overridden.openai.titleModel).toBe("gpt-title-mini");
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
  it("honors .env precedence and explicit empty credentials independently for each peer", async () => {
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
  it("prints both providers without credentials", async () => {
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
    expect(prompt.version).toBe("2026-11-27.2");
    const workerPrompt = config.readWorkerPrompt();
    expect(workerPrompt.version).toBe("2026-11-27.2");
    expect(workerPrompt.developerPrompt).toContain("JobBrief");
    expect(DEFAULT_BOT_MAX_TOOL_ROUNDS).toBe(6);
    expect(DEFAULT_WORKER_MAX_TOOL_ROUNDS).toBe(24);
    expect(existsSync(SEED_READING_CRAFT_TOPIC_PATH)).toBe(true);
    expect(readFileSync(SEED_READING_CRAFT_TOPIC_PATH, "utf8")).toContain(
      'kind: "rubric"',
    );
    expect(config.foldTriggerChars).toBe(180_000);
    expect(conversationPolicy(config)).toEqual({
      developerPrompt: prompt.developerPrompt,
      sessionFollowingInstruction: prompt.sessionFollowingInstruction,
      foldTriggerChars: 180_000,
    });
  });

  it("loads versioned prompt markdown, ignores legacy env prompt vars, and hot-reloads on file edits", async () => {
    const dir = await cwd();
    const promptPath = path.join(dir, "reader.md");
    await writeFile(
      promptPath,
      [
        "---",
        'version: "v1"',
        "---",
        "",
        "# System",
        "Initial literary critic prompt.",
        "",
        "# Following",
        "Initial following cue.",
      ].join("\n"),
      "utf8",
    );

    const config = loadConfig({
      cwd: dir,
      promptFilePath: promptPath,
      env: {
        MAS_CHAT_DEVELOPER_PROMPT: "ignored-env-prompt",
        MAS_CHAT_SESSION_FOLLOWING_INSTRUCTION: "ignored-env-following",
      },
    });
    expect(config.readPrompt()).toMatchObject({
      version: "v1",
      developerPrompt: "Initial literary critic prompt.",
      sessionFollowingInstruction: "Initial following cue.",
    });

    // Update prompt file on disk: picked up live without calling loadConfig again.
    await writeFile(
      promptPath,
      [
        "---",
        "version: v2",
        "---",
        "# System",
        "Updated literary critic prompt with sharper focus.",
        "# Following",
        "",
      ].join("\n"),
      "utf8",
    );
    expect(config.readPrompt()).toMatchObject({
      version: "v2",
      developerPrompt: "Updated literary critic prompt with sharper focus.",
      sessionFollowingInstruction: null,
    });
    expect(conversationPolicy(config)).toEqual({
      developerPrompt: "Updated literary critic prompt with sharper focus.",
      sessionFollowingInstruction: null,
      foldTriggerChars: 180_000,
    });

    const disabledFolding = loadConfig({
      cwd: dir,
      promptFilePath: promptPath,
      env: { MAS_CHAT_FOLD_TRIGGER_CHARS: "off" },
    });
    expect(disabledFolding.foldTriggerChars).toBeNull();
    expect(conversationPolicy(disabledFolding).foldTriggerChars).toBeNull();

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

    // Non-transient parse errors (missing # System or broken header format) rethrow ConfigError on hot-reload!
    await writeFile(
      promptPath,
      ["---", "version: v3", "---", "# System", "   ", "# Following", "Only following"].join(
        "\n",
      ),
      "utf8",
    );
    expect(() => config.readPrompt()).toThrow(ConfigError);

    await writeFile(
      promptPath,
      ["---", "version: v3", "# System", "Unclosed frontmatter header."].join("\n"),
      "utf8",
    );
    expect(() => config.readPrompt()).toThrow(ConfigError);

    await writeFile(
      promptPath,
      ["---", "version: v3", "---", "# BrokenHeading", "Typo in # System heading."].join(
        "\n",
      ),
      "utf8",
    );
    expect(() => config.readPrompt()).toThrow(ConfigError);

    // Fixing the file on disk recovers cleanly on the next readPrompt() call.
    await writeFile(
      promptPath,
      ["---", "version: v4", "---", "# System", "Recovered system prompt."].join("\n"),
      "utf8",
    );
    expect(config.readPrompt()).toMatchObject({
      version: "v4",
      developerPrompt: "Recovered system prompt.",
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

  it("loads daemon, worker, rollover, and dream runtime guardrails with strict validation", async () => {
    const dir = await cwd();
    const defaults = loadConfig({ cwd: dir, env: {} });
    expect(defaults.daemon).toEqual({
      host: "127.0.0.1",
      port: 4319,
      autoDream: "manual",
      botMaxToolRounds: DEFAULT_BOT_MAX_TOOL_ROUNDS,
      workerMaxToolRounds: DEFAULT_WORKER_MAX_TOOL_ROUNDS,
      maxConcurrentWorkers: 2,
      dailyWorkerBudgetUsd: 2.0,
      epochIdleRolloverMs: 7_200_000,
      epochCeilingChars: 240_000,
      workerUncachedTokenLimit: 400_000,
    });

    const custom = loadConfig({
      cwd: dir,
      env: {
        MAS_CHAT_DAEMON_HOST: "localhost",
        MAS_CHAT_DAEMON_PORT: "0",
        MAS_CHAT_AUTO_DREAM: "auto",
        MAS_CHAT_BOT_MAX_TOOL_ROUNDS: "8",
        MAS_CHAT_WORKER_MAX_TOOL_ROUNDS: "30",
        MAS_CHAT_MAX_CONCURRENT_WORKERS: "4",
        MAS_CHAT_DAILY_WORKER_BUDGET_USD: "off",
        MAS_CHAT_EPOCH_IDLE_ROLLOVER_MS: "3600000",
        MAS_CHAT_EPOCH_CEILING_CHARS: "200000",
        MAS_CHAT_WORKER_UNCACHED_TOKEN_LIMIT: "250000",
      },
    });
    expect(custom.daemon).toEqual({
      host: "localhost",
      port: 0,
      autoDream: "auto",
      botMaxToolRounds: 8,
      workerMaxToolRounds: 30,
      maxConcurrentWorkers: 4,
      dailyWorkerBudgetUsd: null,
      epochIdleRolloverMs: 3_600_000,
      epochCeilingChars: 200_000,
      workerUncachedTokenLimit: 250_000,
    });
    expect(publicConfig(custom).daemon).toEqual(custom.daemon);
    expect(() =>
      loadConfig({ cwd: dir, env: { MAS_CHAT_DAILY_WORKER_BUDGET_USD: "-1" } }),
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
    expect(cliOverridden.providers.openai.localWebTools?.directory).toBe(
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
