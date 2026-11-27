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
import { isJsonObject, type JsonObject } from "@mas-chat/protocol";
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
  const testDisconnect = process.argv.includes("--disconnect-once");
  if (testCodeExecution && testUrlContext)
    throw new Error("Choose one smoke scenario: --code-execution or --url-context");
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
  const registry = createBackendRegistry(
    store,
    {
      ...app,
      providers: {
        ...app.providers,
        gemini: {
          ...config,
          codeExecution: config.codeExecution || testCodeExecution,
          urlContext: config.urlContext || testUrlContext,
        },
      },
    },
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
    conversationPolicy(app),
  );
  try {
    const session = await service.createSession(sessionBinding(app, "gemini"));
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
      }),
    }) + "\n",
  );
  process.exitCode = 1;
});
