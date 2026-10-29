import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  acquireDataDirectoryLease,
  SessionService,
} from "@mas-chat/application";
import {
  sessionBinding,
  loadConfig,
  conversationPolicy,
} from "@mas-chat/config";
import type { JsonObject } from "@mas-chat/protocol";
import {
  createGeminiBackend,
  type buildGeminiRequest,
  GeminiRunError,
} from "@mas-chat/runtime-gemini";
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
  if (!config.apiKey) {
    process.stdout.write(
      "Gemini live smoke skipped: GEMINI_API_KEY is not configured.\n",
    );
    return;
  }
  const dataDirectory = await mkdtemp(
    path.join(tmpdir(), "chatter-gemini-live-"),
  );
  evidenceDirectory = dataDirectory;
  const release = await acquireDataDirectoryLease(dataDirectory);
  const store = new SessionStore(dataDirectory);
  const requests: ReturnType<typeof buildGeminiRequest>[] = [];
  const backend = createGeminiBackend(
    { ...config, apiKey: config.apiKey },
    {
      store,
      onRequest(request) {
        requests.push(request);
      },
    },
  );
  const service = new SessionService(
    store,
    () => backend,
    conversationPolicy(app),
  );
  try {
    const session = await service.createSession(sessionBinding(app, "gemini"));
    const prompts = [
      "Search official Google Gemini API documentation and answer in one sentence: which parameter disables server-side interaction storage? Cite the official source.",
      "Restate the parameter you just identified in one short sentence. Do not search again.",
    ];
    for (const prompt of prompts) {
      for await (const _event of await service.continueSession(
        session,
        prompt,
      )) {
        /* Consume without printing native payloads. */
      }
      if ((await store.loadMetadata(session)).status !== "completed")
        throw new Error("Gemini smoke did not complete");
    }
    const records = await store.readJournal(session);
    const inputs = records.filter((record) => record.kind === "turn.input");
    const outputs = records.filter((record) => record.kind === "turn.output");
    if (outputs.length !== 2 || inputs.length !== 2)
      throw new Error("Expected two committed Gemini turns");
    if (
      !isDeepStrictEqual(requests[1]?.input, [
        ...inputs[0]!.items,
        ...outputs[0]!.items,
        ...inputs[1]!.items,
      ])
    )
      throw new Error("Native Gemini history was not replayed verbatim");
    const steps = outputs.flatMap((output) => output.items);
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
      turns: outputs.length,
      signedStepCount,
      searchCalls: steps.filter((step) => step.type === "google_search_call")
        .length,
      nativeHistoryReplayVerified: true,
      executionMode: "foreground",
      dataDirectory,
    };
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await release();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    JSON.stringify({
      event: "gemini.smoke.failed",
      ...(evidenceDirectory ? { dataDirectory: evidenceDirectory } : {}),
      ...(error instanceof GeminiRunError
        ? error.diagnostic
        : {
            name: "GeminiSmokeError",
            stage: "validation",
            message: "Gemini smoke validation failed",
          }),
    }) + "\n",
  );
  process.exitCode = 1;
});
