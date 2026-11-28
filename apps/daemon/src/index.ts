#!/usr/bin/env node

import { loadConfig } from "@mas-chat/config";
import { isErrnoCode } from "@mas-chat/protocol";
import { parseDaemonCliArgs } from "./cli-args.js";
import { startDaemonServer } from "./server.js";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => {
    if (!isErrnoCode(error, "EPIPE")) {
      throw error;
    }
  });
}

async function main(): Promise<void> {
  const overrides = parseDaemonCliArgs(process.argv.slice(2));
  const config = loadConfig({ overrides });
  let shuttingDown = false;

  const handle = await startDaemonServer(config, {
    onShutdownRequested: () => {
      shuttingDown = true;
    },
  });

  process.stdout.write(
    `[mas-chat-daemon] listening at ${handle.endpoint.baseUrl} (pid=${handle.endpoint.pid}, data=${handle.endpoint.dataDirectory})\n`,
  );

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        process.stderr.write(
          `[mas-chat-daemon] shutdown error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exit(1);
      });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[mas-chat-daemon] fatal: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
