import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  acquireDataDirectoryLease,
  SessionService,
} from "@mas-chat/application";
import { createBackendRegistry } from "@mas-chat/backends";
import {
  sessionBinding,
  loadConfig,
  conversationPolicy,
} from "@mas-chat/config";
import {
  extractPlainTurnText,
  isJsonObject,
  resolveTurns,
  type JsonObject,
} from "@mas-chat/protocol";
import { SessionStore } from "@mas-chat/storage";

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
  const store = new SessionStore(dataDirectory);
  const release = await acquireDataDirectoryLease(
    dataDirectory,
    () => store.ensureFormat(),
  );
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
  const registry = createBackendRegistry(
    store,
    effectiveApp,
    undefined,
    {
      onGeminiRequest(request) {
        requests.push(request);
      },
    },
  );
  const service = new SessionService(
    store,
    (binding) => registry.get(binding),
    () => conversationPolicy(effectiveApp),
    undefined,
    undefined,
    useFoldingTools
      ? {
          generateTitle({ provider, userText, assistantText }, signal) {
            return registry.generateTitle(
              provider,
              { userText, assistantText },
              signal,
            );
          },
          generateTurnDigest({ provider, ...slice }, signal) {
            return registry.generateTurnDigest(provider, slice, signal);
          },
        }
      : undefined,
  );
  try {
    const session = await service.createSession(
      sessionBinding(effectiveApp, "gemini"),
    );

    if (testLongContextBilling) {
      const longPrompts = [
        '请并行或依次调用 4 次 baka_tsuki 工具（action="read"，不要用 queries 搜索模式）：1) 读取 "White Album 2/Script/2031" 第 1 到 1200 行；2) 读取 "White Album 2/Script/2031 2" 第 1 到 1200 行；3) 读取 "White Album 2/Script/2031 3" 第 1 到 1200 行；4) 读取 "White Album 2/Script/2030" 第 1 到 1200 行。全部读完后用不超过 60 字简述终盘主要登场人物，绝对不要在回答正文中写出任何页面的总行数（line_count）。',
        '请再调用 1 次 baka_tsuki 工具（action="read"，不要用 queries）读取 "White Album 2/Script/2009" 第 1 到 1200 行。读完后只用一句话（不超过 40 字）说明该章的主要对话人物，不要写出总行数。',
        "不要调用任何工具。请记下核对暗号「雪夜409」，只回复「已核对雪夜409」七个字。",
        '不要调用任何工具。请直接根据已有上下文简短回答两点：1) 第一轮核查归档记录中 "White Album 2/Script/2031" 一共有多少行（line_count，写阿拉伯数字）？2) 第三轮记下的核对暗号是什么？',
        "不要调用任何工具。确认以上核对完成，只回复「全部确认完成」六个字。",
      ];

      for (const prompt of longPrompts) {
        const stream = await service.continueSession(session, prompt);
        for await (const _event of stream) {
          /* Consume stream */
        }
        await service.flushSidecars();
        if ((await store.getMetadata(session)).status !== "completed") {
          throw new Error("Long-context billing turn did not complete");
        }
      }

      const records = await store.readJournal(session);
      const committed = records.filter(
        (r): r is Extract<typeof r, { kind: "turn.committed" }> =>
          r.kind === "turn.committed",
      );
      if (committed.length !== 5) {
        throw new Error(`Expected 5 committed turns, got ${committed.length}`);
      }

      const resolved = resolveTurns(records);
      const t1 = resolved[0]!;
      const t4 = resolved[3]!;
      const step2031 = t1.outputItems.find(
        (step) =>
          step.type === "function_result" &&
          isJsonObject(step.result) &&
          isJsonObject(step.result.document) &&
          step.result.document.page === "White Album 2/Script/2031",
      );
      const expectedLines2031 =
        step2031 &&
        isJsonObject(step2031.result) &&
        isJsonObject(step2031.result.document) &&
        typeof step2031.result.document.line_count === "number"
          ? step2031.result.document.line_count
          : undefined;
      if (!expectedLines2031) {
        throw new Error("Turn 1 did not record White Album 2/Script/2031 read result");
      }

      const t4Answer = extractPlainTurnText(t4, "gemini").assistantText;
      if (!t4Answer.includes(String(expectedLines2031))) {
        throw new Error(
          `Turn 4 failed to recall 2031 line_count (${expectedLines2031}) from folded cold archive: ${t4Answer}`,
        );
      }
      if (!t4Answer.includes("409")) {
        throw new Error(`Turn 4 failed to recall hot passphrase 409: ${t4Answer}`);
      }

      const inspection = await service.inspectContext(session);
      const peakInputTokens = Math.max(
        ...committed.flatMap((t) =>
          (t.usage?.interactions ?? []).map((i) => i.inputTokens),
        ),
      );
      if (peakInputTokens < 80_000) {
        throw new Error(
          `Expected 80k+ long-context peak input tokens, got ${peakInputTokens}`,
        );
      }
      if (inspection.totals.coldTurnCount !== 1) {
        throw new Error(
          `Expected Turn 1 to fold into cold zone (coldTurnCount=1), got ${inspection.totals.coldTurnCount}`,
        );
      }

      const turnLedger = committed.map((t, idx) => ({
        turn: idx + 1,
        foldedThrough: t.configuration.foldedThroughTurnId ?? null,
        interactions: t.usage?.interactions ?? [],
        totals: t.usage?.totals ?? null,
      }));

      process.stdout.write(
        JSON.stringify({
          status: "completed",
          scenario: "long-context-billing",
          model: config.model,
          sidecarModel: config.titleModel ?? null,
          peakInputTokens,
          turn4PostFoldInputTokens:
            committed[3]?.usage?.interactions.at(-1)?.inputTokens ?? null,
          turn5PostFoldInputTokens:
            committed[4]?.usage?.interactions.at(-1)?.inputTokens ?? null,
          turn5PostFoldCachedTokens:
            committed[4]?.usage?.interactions.at(-1)?.cachedInputTokens ?? null,
          expectedLines2031,
          savedChars: inspection.totals.savedChars,
          billing: inspection.billing,
          turnLedger,
          dataDirectory,
        }) + "\n",
      );
      return;
    }

    if (testContextFolding) {
      const foldingPrompts = [
        '请依次调用三次 baka_tsuki 工具（不要使用 queries 搜索模式）：1) action="index" 查看页面 "White Album 2"；2) action="read" 读取 "White Album 2/ScriptChart" 的第 1 到 20 行；3) action="read" 读取 "White Album 2/Script/2003" 的第 1 到 20 行。完成后最终回答只输出「核查完毕」四个字，不要在最终回答正文中写出子页面数量、总行数或任何脚本内容。',
        "请记下校验口令：北极星739。只回复「已记下」三个字，不要调用任何工具。",
        "确认继续，只回复「继续」两个字，不要调用任何工具。",
        "不要调用任何工具。请直接根据已有上下文简短回答两点：1) 第一轮核查归档中 White Album 2 一共有多少个 subpages（写出阿拉伯数字）？2) 第二轮记下的校验口令是什么？",
      ];
      let resumed = false;
      for (const prompt of foldingPrompts) {
        let stream = await service.continueSession(session, prompt);
        if (testDisconnect && !resumed) {
          const iterator = stream[Symbol.asyncIterator]();
          await iterator.next();
          await iterator.return?.();
          const pending = await store.getMetadata(session);
          if (!pending.responseId || !pending.activeTurnId) {
            throw new Error(
              "No persisted background task available after disconnect",
            );
          }
          stream = await service.attach(session);
          resumed = true;
        }
        for await (const _event of stream) {
          /* Consume without printing native payloads. */
        }
        await service.flushSidecars();
        if ((await store.getMetadata(session)).status !== "completed") {
          throw new Error("Gemini context-folding smoke turn did not complete");
        }
      }

      const inflightPath = path.join(
        dataDirectory,
        "sessions",
        session,
        "inflight.json",
      );
      if (existsSync(inflightPath)) {
        throw new Error("Ephemeral inflight.json was not unlinked after commit");
      }

      const records = await store.readJournal(session);
      const committed = records.filter((r) => r.kind === "turn.committed");
      if (committed.length !== 4) {
        throw new Error(`Expected 4 committed turns, got ${committed.length}`);
      }
      const resolved = resolveTurns(records);
      const turn1 = resolved[0]!;
      const turn4 = resolved[3]!;

      // Extract true subpage count from Turn 1's committed function_result
      const indexResultStep = turn1.outputItems.find(
        (step) =>
          step.type === "function_result" &&
          isJsonObject(step.result) &&
          Array.isArray(step.result.subpages),
      );
      const expectedSubpageCount =
        indexResultStep &&
        isJsonObject(indexResultStep.result) &&
        Array.isArray(indexResultStep.result.subpages)
          ? indexResultStep.result.subpages.length
          : undefined;
      if (expectedSubpageCount === undefined || expectedSubpageCount <= 0) {
        throw new Error("Turn 1 did not record a valid baka_tsuki index result");
      }

      const titleRecord = records.find(
        (r): r is Extract<typeof r, { kind: "session.titled" }> =>
          r.kind === "session.titled" && r.source === "auto",
      );
      const digestRecord = records.find(
        (r): r is Extract<typeof r, { kind: "turn.digest" }> =>
          r.kind === "turn.digest" && r.turnId === turn1.turnId,
      );
      if (!titleRecord) {
        throw new Error("Sidecar session.titled record was not generated");
      }
      if (!digestRecord) {
        throw new Error("Sidecar turn.digest record was not prewarmed on Turn 1");
      }

      // Verify outbound Turn 4 request mixed Cold Turn 1 (thought/tools stripped) + Hot Turns 2-3 (signed)
      const turn4Request = requests.at(-1);
      const turn4Input = Array.isArray(turn4Request?.input)
        ? turn4Request.input
        : [];
      const turn4InputJson = JSON.stringify(turn4Input);
      if (!turn4InputJson.includes("<folded_tool_trace>")) {
        throw new Error("Turn 4 request did not contain folded cold-zone stub");
      }
      if (!turn4InputJson.includes("Notes:")) {
        throw new Error("Turn 4 request did not inject prewarmed turn.digest");
      }
      const replayedFunctionCalls = turn4Input.filter(
        (item) => isJsonObject(item) && item.type === "function_call",
      );
      if (replayedFunctionCalls.length !== 0) {
        throw new Error(
          "Cold Turn 1 function_call steps were not stripped in Turn 4 request",
        );
      }
      const replayedSignedSteps = turn4Input.filter(
        (item) =>
          isJsonObject(item) &&
          typeof item.signature === "string" &&
          item.signature.length > 0,
      );
      if (replayedSignedSteps.length === 0) {
        throw new Error(
          "Hot turns did not preserve signed Gemini steps alongside folded cold prefix",
        );
      }

      // Verify Turn 4 recalled both Cold Turn 1's subpage count AND Hot Turn 2's passphrase
      const turn4Answer = extractPlainTurnText(turn4, "gemini").assistantText;
      if (!turn4Answer.includes(String(expectedSubpageCount))) {
        throw new Error(
          `Turn 4 did not recall folded subpage count (${expectedSubpageCount}): ${turn4Answer}`,
        );
      }
      if (!turn4Answer.includes("739")) {
        throw new Error(
          `Turn 4 did not recall Hot Turn 2 passphrase (739): ${turn4Answer}`,
        );
      }

      // Verify cold-watermark persistence and immutability lock
      if (committed[3]!.configuration.foldedThroughTurnId !== turn1.turnId) {
        throw new Error("Turn 4 did not persist foldedThroughTurnId watermark");
      }
      const overwriteAllowed = await store.setTurnDigest(
        session,
        turn1.turnId,
        "mutated after cold lock",
      );
      if (overwriteAllowed !== false) {
        throw new Error(
          "SessionStore.setTurnDigest failed to reject mutation of already-cold Turn 1",
        );
      }

      // Verify inspection & SQLite FTS5 trigram index
      const inspection = await service.inspectContext(session);
      const sessionsList = await service.querySessions({ provider: "gemini" });
      const searchHits = await service.searchTurns("北极星739");
      if (
        inspection.totals.coldTurnCount !== 1 ||
        inspection.totals.hotTurnCount !== 3 ||
        inspection.totals.savedChars <= 0
      ) {
        throw new Error("inspectContext cold/hot accounting mismatch");
      }
      if (!sessionsList.some((s) => s.sessionId === session && Boolean(s.title))) {
        throw new Error("SQLite sessions projection missing auto-titled session");
      }
      if (!searchHits.some((h) => h.sessionId === session)) {
        throw new Error("SQLite FTS5 trigram search did not match committed turn");
      }

      const allSteps = committed.flatMap((t) => t.outputItems);
      const signedStepCount = allSteps.filter(
        (s) => typeof s.signature === "string" && s.signature.length > 0,
      ).length;

      process.stdout.write(
        JSON.stringify({
          status: "completed",
          scenario: "context-folding",
          model: config.model,
          sidecarModel: config.titleModel ?? null,
          turns: committed.length,
          InteractionRequests: requests.length,
          signedStepCount,
          replayedSignedStepsOnTurn4: replayedSignedSteps.length,
          expectedSubpageCount,
          autoTitle: titleRecord.title,
          digestChars: digestRecord.digest.length,
          coldTurnCount: inspection.totals.coldTurnCount,
          hotTurnCount: inspection.totals.hotTurnCount,
          savedChars: inspection.totals.savedChars,
          coldWatermarkLockVerified: true,
          sqliteFtsVerified: true,
          mixedColdHotPrefixReplayVerified: true,
          executionMode: "background",
          ...(testDisconnect ? { disconnectResumeVerified: resumed } : {}),
          dataDirectory,
        }) + "\n",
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
      let stream = await service.continueSession(session, prompt);
      if (testDisconnect && !resumed) {
        const iterator = stream[Symbol.asyncIterator]();
        await iterator.next();
        await iterator.return?.();
        const pending = await store.getMetadata(session);
        if (!pending.responseId || !pending.activeTurnId)
          throw new Error("No persisted background task available after disconnect");
        stream = await service.attach(session);
        resumed = true;
      }
      for await (const _event of stream) {
        /* Consume without printing native payloads. */
      }
      if ((await store.getMetadata(session)).status !== "completed")
        throw new Error("Gemini smoke did not complete");
    }
    const records = await store.readJournal(session);
    const turns = records.filter((record) => record.kind === "turn.committed");
    if (turns.length !== 2)
      throw new Error("Expected two committed Gemini turns");
    if (
      !isDeepStrictEqual(requests[1]?.input, [
        ...turns[0]!.inputItems,
        ...turns[0]!.outputItems,
        ...turns[1]!.inputItems,
      ])
    )
      throw new Error("Native Gemini history was not replayed verbatim");
    const steps = turns.flatMap((turn) => turn.outputItems);
    const codeCalls = steps.filter((step) => step.type === "code_execution_call");
    const codeResults = steps.filter(
      (step) => step.type === "code_execution_result",
    );
    const urlCalls = steps.filter((step) => step.type === "url_context_call");
    const urlResults = steps.filter(
      (step) => step.type === "url_context_result",
    );
    if (
      testUrlContext &&
      (urlCalls.length === 0 ||
        !urlResults.some(
          (step) =>
            Array.isArray(step.result) &&
            step.result.some(
              (result) =>
                result !== null &&
                typeof result === "object" &&
                !Array.isArray(result) &&
                result.url === targetUrl &&
                result.status === "success",
            ),
        ) ||
        !turns.every((turn) =>
          turn.outputItems.some(
            (step) =>
              step.type === "model_output" &&
              JSON.stringify(step.content).includes("20"),
          ),
        ))
    )
      throw new Error("URL retrieval or its next-turn result recall was not verified");
    if (
      testCodeExecution &&
      (codeCalls.length === 0 ||
        !codeResults.some(
          (step) =>
            step.is_error !== true &&
            String(step.result).includes(expectedDigest),
        ) ||
        !JSON.stringify(turns[1]!.outputItems).includes(expectedDigest))
    )
      throw new Error("Code execution or its next-turn result recall was not verified");
    const signedStepCount = steps.filter(
      (step) => typeof step.signature === "string" && step.signature.length > 0,
    ).length;
    if (!signedStepCount)
      throw new Error(
        "No Gemini signatures received; signature compatibility remains unverified",
      );
    const result: JsonObject = {
      status: "completed",
      model: config.model,
      turns: turns.length,
      signedStepCount,
      searchCalls: steps.filter((step) => step.type === "google_search_call")
        .length,
      codeExecutionCalls: codeCalls.length,
      codeExecutionResults: codeResults.length,
      urlContextCalls: urlCalls.length,
      urlContextResults: urlResults.length,
      ...(testCodeExecution ? { codeExecutionVerified: true } : {}),
      ...(testUrlContext ? { urlContextVerified: true } : {}),
      nativeHistoryReplayVerified: true,
      executionMode: "background",
      ...(testDisconnect ? { disconnectResumeVerified: resumed } : {}),
      dataDirectory,
    };
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    store.close();
    await release();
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
    JSON.stringify({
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
    }) + "\n",
  );
  process.exitCode = 1;
});
