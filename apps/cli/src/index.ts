#!/usr/bin/env node

import { createBackendRegistry } from "@mas-chat/backends";

import {
  acquireDataDirectoryLease,
  SessionService,
} from "@mas-chat/application";
import {
  loadConfig,
  sessionBinding,
  conversationPolicy,
  publicConfig,
  parseBackend,
  type AppConfig,
} from "@mas-chat/config";

import { SessionStore } from "@mas-chat/storage";

import { consoleWriter, renderEvent } from "./render.js";

const USAGE = `MAS Chat

Usage:
  mas-chat new [--backend openai|gemini] <prompt>
  mas-chat continue <session-id> <prompt>
  mas-chat retry <session-id> <turn-id>
  mas-chat edit <session-id> <turn-id> <prompt>
  mas-chat fork <session-id> <turn-id> <prompt>
  mas-chat attach <session-id>
  mas-chat cancel <session-id>
  mas-chat config

Configuration:
  Loads .env from the current directory.
  Precedence: .env > process/system environment > defaults.
  See .env.example for every supported setting.
`;

function requireText(parts: string[], label: string): string {
  const text = parts.join(" ").trim();
  if (text === "") {
    throw new Error(`${label} is required`);
  }
  return text;
}

function sessionService(
  store: SessionStore,
  config: AppConfig,
): SessionService {
  const backends = createBackendRegistry(store, config);
  return new SessionService(
    store,
    (binding) => backends.get(binding),
    () => conversationPolicy(config),
    undefined,
    undefined,
  );
}

function printableConfig(config: AppConfig) {
  const prompt = config.readPrompt();
  return {
    ...publicConfig(config),
    envFile: config.envFilePath,
    envFileLoaded: config.envFileLoaded,
    precedence: [".env", "process/system environment", "defaults"],
    dataDirectory: config.dataDirectory,
    promptFile: config.promptFilePath,
    promptVersion: prompt.version,
    developerPrompt: prompt.developerPrompt,
    sessionFollowingInstruction: prompt.sessionFollowingInstruction,
    locked: {
      stream: true,
      openai: { store: false },
      gemini: { store: true, background: true },
    },
  };
}

async function render(
  stream: AsyncIterable<Parameters<typeof renderEvent>[0]>,
) {
  for await (const event of stream) {
    renderEvent(event, consoleWriter);
  }
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (command === undefined || command === "help" || command === "--help") {
    process.stdout.write(USAGE);
    return;
  }

  const config = loadConfig();
  if (command === "config") {
    process.stdout.write(
      `${JSON.stringify(printableConfig(config), null, 2)}\n`,
    );
    return;
  }

  const store = new SessionStore(config.dataDirectory);
  const releaseLease = await acquireDataDirectoryLease(
    config.dataDirectory,
    () => store.ensureFormat(),
  );
  const service = sessionService(store, config);
  let activeSessionId: string | undefined;
  const stop = () => {
    if (activeSessionId)
      void service.cancel(activeSessionId).catch(() => {
        process.stderr.write("Could not stop the current turn cleanly.\n");
      });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    await service.reconcileInterruptedSessions();
    if (command === "new") {
      let provider;
      if (args[0] === "--backend") {
        if (!args[1]) throw new Error("--backend requires openai or gemini");
        provider = parseBackend(args.splice(0, 2)[1]!);
      }
      const prompt = requireText(args, "prompt");
      const sessionId = await service.createSession(
        sessionBinding(config, provider),
      );
      activeSessionId = sessionId;
      process.stderr.write(`[session ${sessionId}]\n`);
      await render(await service.continueSession(sessionId, prompt));
      return;
    }

    if (command === "continue") {
      const [sessionId, ...promptParts] = args;
      if (sessionId === undefined) {
        throw new Error("session-id is required");
      }
      const prompt = requireText(promptParts, "prompt");
      activeSessionId = sessionId;
      await render(await service.continueSession(sessionId, prompt));
      return;
    }

    if (["retry", "edit", "fork"].includes(command)) {
      const [sessionId, turnId, ...parts] = args;
      if (!sessionId || !turnId)
        throw new Error("session-id and turn-id are required");
      activeSessionId = sessionId;
      if (command === "retry")
        await render(await service.retryTurn(sessionId, turnId));
      else if (command === "edit")
        await render(
          await service.editTurn(
            sessionId,
            turnId,
            requireText(parts, "prompt"),
          ),
        );
      else {
        const fork = await service.forkTurn(
          sessionId,
          turnId,
          requireText(parts, "prompt"),
        );
        activeSessionId = fork.sessionId;
        process.stderr.write(`[session ${fork.sessionId}]\n`);
        await render(fork.events);
      }
      return;
    }

    if (command === "attach") {
      const sessionId = requireText(args.slice(0, 1), "session-id");
      activeSessionId = sessionId;
      await render(await service.attach(sessionId));
      return;
    }

    if (command === "cancel") {
      const sessionId = requireText(args.slice(0, 1), "session-id");
      renderEvent(await service.cancel(sessionId), consoleWriter);
      return;
    }

    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    store.close();
    await releaseLease();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `Error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
