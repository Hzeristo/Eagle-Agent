import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, sessionBinding } from "@mas-chat/config";
import { DaemonKernel } from "@mas-chat/daemon-core";
import {
  isJsonObject,
  toErrorRecord,
  type JsonObject,
  type NormalizedEvent,
} from "@mas-chat/protocol";

const DEFAULT_PROMPT =
  "Search the official OpenAI documentation and answer in one sentence: which parameter resumes a background Responses stream after a known sequence number? Include the official source citation.";

function writeStage(stage: string, details: JsonObject): void {
  process.stdout.write(`${JSON.stringify({ stage, ...details })}\n`);
}

function countEvent(
  counts: Record<string, number>,
  event: NormalizedEvent,
): void {
  counts[event.kind] = (counts[event.kind] ?? 0) + 1;
  if (event.kind === "tool") {
    writeStage("tool", {
      toolType: event.toolType,
      status: event.status,
      ...(event.sequenceNumber === undefined
        ? {}
        : { sequenceNumber: event.sequenceNumber }),
    });
  }
  if (
    event.kind === "assistant_text" &&
    event.phase === "final_answer" &&
    event.delta !== undefined
  ) {
    process.stdout.write(event.delta);
  }
}

async function main(): Promise<void> {
  if (process.env.OPENAI_LIVE_TEST !== "1") {
    process.stdout.write(
      "OpenAI live smoke skipped: set OPENAI_LIVE_TEST=1 to opt in.\n",
    );
    return;
  }
  const baseApp = loadConfig();
  const config = baseApp.providers.openai;
  if (config.apiKeySource === "missing") {
    process.stdout.write(
      "OpenAI live smoke skipped: OPENAI_API_KEY is not configured.\n",
    );
    return;
  }

  const dataDirectory = await mkdtemp(
    path.join(tmpdir(), "chatter-openai-live-"),
  );
  const app = { ...baseApp, dataDirectory };
  const prompt = process.argv.slice(2).join(" ").trim() || DEFAULT_PROMPT;
  writeStage("config", {
    envFileLoaded: app.envFileLoaded,
    apiKeyConfigured: true,
    apiKeySource: config.apiKeySource,
    backgroundFallback: config.backgroundFallback,
    baseURL: config.baseURL,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    webSearch: config.webSearch,
    codeInterpreter: config.codeInterpreter,
    dataDirectory,
  });

  const kernel = new DaemonKernel(app);
  await kernel.initialize();

  try {
    try {
      writeStage("models", {
        status: "ok",
        ...(await kernel.backends.inspectOpenAIModels()),
      });
    } catch (error) {
      writeStage("models", { status: "warning", error: toErrorRecord(error, 2) });
    }

    const bot = await kernel.botSupervisor.ensureBot({
      botId: "astra-smoke",
      binding: sessionBinding(app, "openai"),
    });
    const epochId = bot.activeEpochId!;
    writeStage("epoch", { botId: bot.botId, epochId });
    const counts: Record<string, number> = {};

    const started = await kernel.botSupervisor.say(bot.botId, prompt);
    for await (const event of started.events) {
      countEvent(counts, event);
    }
    process.stdout.write("\n");

    const metadata = await kernel.journalStore.getMetadata(epochId);
    const records = await kernel.journalStore.readJournal(epochId);
    const committedTurns = records.filter(
      (record) => record.kind === "turn.committed",
    );
    const executionModes = committedTurns.map((record) =>
      record.configuration.background ? "background" : "foreground",
    );
    const latestTurn = committedTurns.at(-1);
    const outputItems = latestTurn?.outputItems ?? [];
    const reasoningItems = outputItems.filter(
      (item) => item.type === "reasoning",
    );
    const searchItems = outputItems.filter(
      (item) => item.type === "web_search_call",
    );
    const messageItems = outputItems.filter((item) => item.type === "message");

    writeStage("result", {
      status: metadata.status,
      responseIdPresent: metadata.responseId !== undefined,
      lastSequenceNumber: metadata.lastSequenceNumber,
      journalRecordCount: records.length,
      executionModes,
      outputItemTypes: outputItems.map((item) => item.type ?? "unknown"),
      reasoningItemCount: reasoningItems.length,
      encryptedReasoningItemCount: reasoningItems.filter(
        (item) =>
          typeof item.encrypted_content === "string" &&
          item.encrypted_content.length > 0,
      ).length,
      searchCallCount: searchItems.length,
      searchSourceCount: searchItems.reduce((sum, item) => {
        const action = isJsonObject(item.action) ? item.action : undefined;
        return (
          sum + (Array.isArray(action?.sources) ? action.sources.length : 0)
        );
      }, 0),
      assistantPhases: messageItems.map((item) =>
        typeof item.phase === "string" ? item.phase : "unknown",
      ),
      normalizedEventCounts: counts,
    });

    if (metadata.status !== "completed") {
      throw new Error(`Smoke response ended as ${metadata.status}`);
    }
  } finally {
    await kernel.close();
  }
}

main().catch((error: unknown) => {
  writeStage("failure", { error: toErrorRecord(error, 2) });
  process.exitCode = 1;
});
