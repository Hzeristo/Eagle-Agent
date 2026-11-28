import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, sessionBinding } from "@mas-chat/config";
import { DaemonKernel } from "@mas-chat/daemon-core";
import {
  extractPlainTurnText,
  inspectSessionContext,
  isJsonObject,
  resolveTurns,
  type JsonObject,
} from "@mas-chat/protocol";

let evidenceDirectory: string | undefined;

async function main() {
  if (process.env.GEMINI_LIVE_TEST !== "1") {
    process.stdout.write(
      "Gemini live smoke skipped: set GEMINI_LIVE_TEST=1 to opt in.\n",
    );
    return;
  }
  const app = loadConfig();
  const config = app.providers.gemini;
  const testCodeExecution = process.argv.includes("--code-execution");
  const testUrlContext = process.argv.includes("--url-context");
  const testContextFolding = process.argv.includes("--context-folding");
  const testLongContextBilling = process.argv.includes("--long-context-billing");
  const testDisconnect = process.argv.includes("--disconnect-once");
  const activeModes = [
    testCodeExecution,
    testUrlContext,
    testContextFolding,
    testLongContextBilling,
  ].filter(Boolean).length;
  if (activeModes > 1) {
    throw new Error(
      "Choose one smoke scenario: --code-execution, --url-context, --context-folding, or --long-context-billing",
    );
  }
  if (config.apiKeySource === "missing") {
    process.stdout.write(
      "Gemini live smoke skipped: GEMINI_API_KEY is not configured.\n",
    );
    return;
  }

  const dataDirectory = await mkdtemp(
    path.join(tmpdir(), "chatter-gemini-live-"),
  );
  evidenceDirectory = dataDirectory;
  const requests: JsonObject[] = [];
  const smokeWebDocsDir = path.join(dataDirectory, "web-documents");
  const useFoldingTools = testContextFolding || testLongContextBilling;

  const effectiveApp = {
    ...app,
    dataDirectory,
    ...(testContextFolding
      ? { foldTriggerChars: 500 }
      : testLongContextBilling
        ? { foldTriggerChars: 90_000 }
        : {}),
    providers: {
      ...app.providers,
      gemini: {
        ...config,
        ...(useFoldingTools
          ? {
              localWebTools: {
                directory: smokeWebDocsDir,
                generalWeb: false,
                bakaTsuki: true,
              },
              webSearch: false,
              codeExecution: false,
              urlContext: false,
            }
          : {
              ...(config.localWebTools
                ? {
                    localWebTools: {
                      ...config.localWebTools,
                      directory: smokeWebDocsDir,
                    },
                  }
                : {}),
              codeExecution: config.codeExecution || testCodeExecution,
              urlContext: config.urlContext || testUrlContext,
            }),
      },
    },
  };

  const kernel = new DaemonKernel(effectiveApp, {
    observers: {
      onGeminiRequest(request) {
        requests.push(request);
      },
    },
  });
  await kernel.initialize();

  try {
    const bot = await kernel.botSupervisor.ensureBot({
      botId: "argon-smoke",
      binding: sessionBinding(effectiveApp, "gemini"),
    });
    const epochId = bot.activeEpochId!;

    if (testLongContextBilling || testContextFolding) {
      const prompts = testLongContextBilling
        ? [
            '请并行或依次调用 4 次 baka_tsuki 工具（action="read"，不要用 queries 搜索模式）：1) 读取 "White Album 2/Script/2031" 第 1 到 1200 行；2) 读取 "White Album 2/Script/2031 2" 第 1 到 1200 行；3) 读取 "White Album 2/Script/2031 3" 第 1 到 1200 行；4) 读取 "White Album 2/Script/2030" 第 1 到 1200 行。全部读完后用不超过 60 字简述终盘主要登场人物，绝对不要在回答正文中写出任何页面的总行数（line_count）。',
            '请再调用 1 次 baka_tsuki 工具（action="read"，不要用 queries）读取 "White Album 2/Script/2009" 第 1 到 1200 行。读完后只用一句话（不超过 40 字）说明该章的主要对话人物，不要写出总行数。',
            "不要调用任何工具。请记下核对暗号「雪夜409」，只回复「已核对雪夜409」七个字。",
            '不要调用任何工具。请直接根据已有上下文简短回答两点：1) 第一轮核查归档记录中 "White Album 2/Script/2031" 一共有多少行（line_count，写阿拉伯数字）？2) 第三轮记下的核对暗号是什么？',
            "不要调用任何工具。确认以上核对完成，只回复「全部确认完成」六个字。",
          ]
        : [
            '请依次调用三次 baka_tsuki 工具（不要使用 queries 搜索模式）：1) action="index" 查看页面 "White Album 2"；2) action="read" 读取 "White Album 2/ScriptChart" 的第 1 到 20 行；3) action="read" 读取 "White Album 2/Script/2003" 的第 1 到 20 行。完成后最终回答只输出「核查完毕」四个字，不要在最终回答正文中写出子页面数量、总行数或任何脚本内容。',
            "请记下校验口令：北极星739。只回复「已记下」三个字，不要调用任何工具。",
            "确认继续，只回复「继续」两个字，不要调用任何工具。",
            "不要调用任何工具。请直接根据已有上下文简短回答两点：1) 第一轮核查归档中 White Album 2 一共有多少个 subpages（写出阿拉伯数字）？2) 第二轮记下的校验口令是什么？",
          ];

      for (const prompt of prompts) {
        const started = await kernel.botSupervisor.say(bot.botId, prompt);
        for await (const _ev of started.events) {
          /* consume */
        }
        await kernel.botSupervisor.flushSidecars();
        if ((await kernel.journalStore.getMetadata(epochId)).status !== "completed") {
          throw new Error("Gemini folding/billing smoke turn did not complete");
        }
      }

      const records = await kernel.journalStore.readJournal(epochId);
      const inspection = inspectSessionContext(
        records,
        sessionBinding(effectiveApp, "gemini"),
        { foldTriggerChars: effectiveApp.foldTriggerChars },
      );
      process.stdout.write(
        `${JSON.stringify({
          status: "completed",
          scenario: testLongContextBilling ? "long-context-billing" : "context-folding",
          model: config.model,
          turns: inspection.totals.turnCount,
          coldTurnCount: inspection.totals.coldTurnCount,
          hotTurnCount: inspection.totals.hotTurnCount,
          savedChars: inspection.totals.savedChars,
          billing: inspection.billing,
          dataDirectory,
        })}\n`,
      );
      return;
    }

    const expectedDigest = createHash("sha256")
      .update("chatter-gemini-code-smoke")
      .digest("hex");
    const targetUrl = "https://ai.google.dev/gemini-api/docs/url-context";
    const prompts = testUrlContext
      ? [
          `Use the URL Context tool to read ${targetUrl}. According to that page, what is the maximum number of URLs per request? Reply only with the number. Do not use Google Search.`,
          "Repeat the maximum URL count you just read, from our previous turn. Reply only with the number; do not use any tools.",
        ]
      : testCodeExecution
        ? [
            "Use the code execution tool to calculate the SHA-256 hex digest of the UTF-8 string chatter-gemini-code-smoke. Reply only with the digest. Do not search the web.",
            "Repeat the digest calculated in the previous turn. Do not run code or search again.",
          ]
        : [
            "Search official Google Gemini API documentation and answer in one sentence: which parameter disables server-side interaction storage? Cite the official source.",
            "Restate the parameter you just identified in one short sentence. Do not search again.",
          ];

    let resumed = false;
    for (const prompt of prompts) {
      const started = await kernel.botSupervisor.say(bot.botId, prompt);
      let stream = started.events;
      if (testDisconnect && !resumed) {
        const iterator = stream[Symbol.asyncIterator]();
        await iterator.next();
        await iterator.return?.();
        const snap = await kernel.journalStore.inspectRun(epochId);
        if (!snap.inflight?.responseId) {
          throw new Error(
            "No persisted background task available after disconnect",
          );
        }
        stream = await kernel.botSupervisor.reattachOrphanedEpoch(
          bot.botId,
          epochId,
          snap,
        );
        resumed = true;
      }
      for await (const _event of stream) {
        /* Consume without printing native payloads. */
      }
      if ((await kernel.journalStore.getMetadata(epochId)).status !== "completed") {
        throw new Error("Gemini smoke did not complete");
      }
    }

    const inflightPath = path.join(
      kernel.journalStore.epochDirectory(bot.botId, epochId),
      "inflight.json",
    );
    if (existsSync(inflightPath)) {
      throw new Error("Ephemeral inflight.json was not unlinked after commit");
    }

    const records = await kernel.journalStore.readJournal(epochId);
    const turns = resolveTurns(records).filter((t) => t.status === "completed");
    if (turns.length !== 2) {
      throw new Error("Expected two committed Gemini turns");
    }
    const steps = turns.flatMap((turn) => turn.outputItems);
    const signedStepCount = steps.filter(
      (step) => typeof step.signature === "string" && step.signature.length > 0,
    ).length;
    if (!signedStepCount) {
      throw new Error(
        "No Gemini signatures received; signature compatibility remains unverified",
      );
    }
    if (testCodeExecution) {
      const lastAnswer = extractPlainTurnText(turns[1]!, "gemini").assistantText;
      if (!lastAnswer.includes(expectedDigest)) {
        throw new Error("Code execution digest recall was not verified");
      }
    }

    process.stdout.write(
      `${JSON.stringify({
        status: "completed",
        model: config.model,
        turns: turns.length,
        signedStepCount,
        executionMode: "background",
        ...(testDisconnect ? { disconnectResumeVerified: resumed } : {}),
        dataDirectory,
      })}\n`,
    );
  } finally {
    await kernel.close();
  }
}

main().catch((error: unknown) => {
  const diagnostic =
    isJsonObject(error as unknown) &&
    isJsonObject((error as { diagnostic?: unknown }).diagnostic)
      ? ((error as { diagnostic: JsonObject }).diagnostic)
      : error instanceof Error &&
          isJsonObject((error as Error & { diagnostic?: unknown }).diagnostic)
        ? (error as Error & { diagnostic: JsonObject }).diagnostic
        : undefined;
  process.stderr.write(
    `${JSON.stringify({
      event: "gemini.smoke.failed",
      ...(evidenceDirectory ? { dataDirectory: evidenceDirectory } : {}),
      ...(diagnostic ?? {
        name: "GeminiSmokeError",
        stage: "validation",
        message: "Gemini smoke validation failed",
        ...(error instanceof Error
          ? { detail: error.message.slice(0, 240) }
          : {}),
      }),
    })}\n`,
  );
  process.exitCode = 1;
});
