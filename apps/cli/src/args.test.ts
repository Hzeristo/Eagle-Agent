import http from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mas-chat/config";
import { runWithCliArgs } from "./args.js";
import { probeDaemonPing } from "./daemon-client.js";
import { runCliMain } from "./index.js";

const DUMMY_CONFIG = loadConfig({
  envFileName: ".nonexistent.env",
  env: {
    MAS_CHAT_BACKEND: "openai",
    OPENAI_API_KEY: "test-key",
    GEMINI_API_KEY: "test-key",
  },
});

describe("Self-sealing CLI argument scope (`apps/cli/src/args.ts`)", () => {
  it("supports `--flag=value` inline options, values containing `=`, and strict integer/enum validation", () => {
    const parsed = runWithCliArgs(
      [
        "--offset=0",
        "--limit=25",
        "--status=staged",
        "--note=a=b=c",
        "--wait=true",
        "bot-1",
      ],
      (cli) => {
        const offset = cli.optInt("--offset", { min: 0 });
        const limit = cli.optInt("--limit", { min: 1, max: 100 });
        const status = cli.optEnum(
          "--status",
          ["pending", "staged", "consumed"] as const,
        );
        const note = cli.optString("--note");
        const wait = cli.flag("--wait");
        const botId = cli.onePositional("bot-id");
        return { offset, limit, status, note, wait, botId };
      },
    );

    expect(parsed).toEqual({
      offset: 0,
      limit: 25,
      status: "staged",
      note: "a=b=c",
      wait: true,
      botId: "bot-1",
    });

    expect(() =>
      runWithCliArgs(["--limit", "abc"], (cli) => {
        cli.optInt("--limit", { min: 1 });
        cli.noPositionals();
      }),
    ).toThrow(/positive integer/);

    expect(() =>
      runWithCliArgs(["--limit=0"], (cli) => {
        cli.optInt("--limit", { min: 1 });
        cli.noPositionals();
      }),
    ).toThrow(/positive integer/);

    expect(() =>
      runWithCliArgs(["--offset", "-1"], (cli) => {
        cli.optInt("--offset", { min: 0 });
        cli.noPositionals();
      }),
    ).toThrow(/non-negative integer/);

    expect(() =>
      runWithCliArgs(["--limit", "3.14"], (cli) => {
        cli.optInt("--limit", { min: 1 });
        cli.noPositionals();
      }),
    ).toThrow(/positive integer/);

    expect(() =>
      runWithCliArgs(["--status=delivered"], (cli) => {
        cli.optEnum("--status", ["pending", "staged", "consumed"] as const);
        cli.noPositionals();
      }),
    ).toThrow(/must be one of: pending, staged, consumed/);
  });

  it("respects `--` option terminator so literal dash-prefixed text passes while pre-`--` options do not cross `--`", () => {
    const [botId, prompt] = runWithCliArgs(
      ["--backend=openai", "astra", "--", "--literal-flag", "-x", "正文"],
      (cli) => {
        expect(cli.optString("--backend")).toBe("openai");
        return cli.leadAndRestText("bot-id", "prompt");
      },
    );
    expect(botId).toBe("astra");
    expect(prompt).toBe("--literal-flag -x 正文");

    // An option missing its value right before `--` must NOT steal the post-`--` positional!
    expect(() =>
      runWithCliArgs(["--backend", "--", "astra", "hello"], (cli) => {
        cli.optString("--backend");
        return cli.leadAndRestText("bot-id", "prompt");
      }),
    ).toThrow(/--backend requires a value/);
  });

  it("rejects duplicate single-value options (`takeOption` / `optString` / `optInt` / `optEnum` / `flag`)", () => {
    expect(() =>
      runWithCliArgs(["--model", "m1", "--model", "m2"], (cli) => {
        cli.optString("--model");
        cli.noPositionals();
      }),
    ).toThrow(/Duplicate option '--model'/);

    expect(() =>
      runWithCliArgs(["--model=m1", "--model=m2"], (cli) => {
        cli.takeOption("--model");
        cli.noPositionals();
      }),
    ).toThrow(/Duplicate option '--model'/);

    expect(() =>
      runWithCliArgs(["--limit=5", "--limit", "10"], (cli) => {
        cli.optInt("--limit", { min: 1 });
        cli.noPositionals();
      }),
    ).toThrow(/Duplicate option '--limit'/);

    expect(() =>
      runWithCliArgs(["--status=pending", "--status=staged"], (cli) => {
        cli.optEnum("--status", ["pending", "staged"] as const);
        cli.noPositionals();
      }),
    ).toThrow(/Duplicate option '--status'/);

    // Repeatable `allOptions` still collects multiple `--ref` flags cleanly
    const refs = runWithCliArgs(
      ["--ref=board#focus", "--ref", "doc:123"],
      (cli) => {
        const list = cli.allOptions("--ref");
        cli.noPositionals();
        return list;
      },
    );
    expect(refs).toEqual(["board#focus", "doc:123"]);
  });

  it("rejects unknown `--typo` and `-x` flags across every terminal positional extractor and free-text CLI command", async () => {
    expect(() =>
      runWithCliArgs(["--statu", "staged"], (cli) => cli.noPositionals()),
    ).toThrow(/Unknown option '--statu'/);

    expect(() =>
      runWithCliArgs(["astra", "-x"], (cli) => cli.onePositional("bot-id")),
    ).toThrow(/Unknown option '-x'/);

    expect(() =>
      runWithCliArgs(["j1", "adopted", "--typo"], (cli) =>
        cli.twoPositionals("job-id", "disposition"),
      ),
    ).toThrow(/Unknown option '--typo'/);

    expect(() =>
      runWithCliArgs(["hello", "--typo"], (cli) => cli.optionalRestText()),
    ).toThrow(/Unknown option '--typo'/);

    // Real free-text CLI commands reject unknown flags BEFORE attempting daemon connection/autostart:
    await expect(
      runCliMain(
        ["say", "astra", "--typo", "你好世界", "--no-autostart"],
        DUMMY_CONFIG,
      ),
    ).rejects.toThrow(/Unknown option '--typo'/);

    await expect(
      runCliMain(
        ["say", "astra", "-x", "你好世界", "--no-autostart"],
        DUMMY_CONFIG,
      ),
    ).rejects.toThrow(/Unknown option '-x'/);

    await expect(
      runCliMain(
        ["thread", "submit", "thr-1", "对比 Q4 报表", "--typo", "--no-autostart"],
        DUMMY_CONFIG,
      ),
    ).rejects.toThrow(/Unknown option '--typo'/);

    await expect(
      runCliMain(["bot", "list"], DUMMY_CONFIG),
    ).rejects.toThrow(/Unknown command 'bot'/);

    await expect(
      runCliMain(["job", "list"], DUMMY_CONFIG),
    ).rejects.toThrow(/Unknown command 'job'/);

    await expect(
      runCliMain(["migrate"], DUMMY_CONFIG),
    ).rejects.toThrow(/Unknown command 'migrate'/);

    await expect(
      runCliMain(
        [
          "memory",
          "note",
          "--category=feedback",
          "--slug=style",
          "保持简洁",
          "--typo",
          "--no-autostart",
        ],
        DUMMY_CONFIG,
      ),
    ).rejects.toThrow(/Unknown option '--typo'/);

    await expect(
      runCliMain(
        ["search", "空中纠偏", "--typo", "--no-autostart"],
        DUMMY_CONFIG,
      ),
    ).rejects.toThrow(/Unknown option '--typo'/);
  });

  it("sends Bearer token on `probeDaemonPing` and verifies `dataDirectory` match", async () => {
    const dirA = path.resolve("/tmp/mas-chat-ping-dir-a");
    const dirB = path.resolve("/tmp/mas-chat-ping-dir-b");

    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== "Bearer secret-ping-token") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          dataDirectory: dirA,
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      expect(await probeDaemonPing(baseUrl, "")).toBe(false);
      expect(await probeDaemonPing(baseUrl, "wrong-token", dirA)).toBe(false);
      expect(await probeDaemonPing(baseUrl, "secret-ping-token", dirB)).toBe(
        false,
      );
      expect(await probeDaemonPing(baseUrl, "secret-ping-token", dirA)).toBe(
        true,
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
