import { Effect, PubSub } from "effect";
import {
  parseBackend,
  publicConfig,
  resolveAmbientProvider,
} from "@mas-chat/config";
import {
  KERNEL_EVENT_KINDS,
  type KernelEventKind,
  type KernelStreamEvent,
} from "@mas-chat/daemon-core";
import { TOOL_ACTOR_KINDS } from "@mas-chat/protocol";
import { BadRequestError, readJsonBody, sendJson } from "../http-utils.js";
import {
  bodyDecoders,
  parseSafeIntText,
  queryOptBoolean,
  queryOptEnum,
  queryOptNonEmptyString,
  queryOptSafeInt,
  RECONCILE_STRATEGIES,
  STUB_LANGUAGES,
  type SubRouteHandler,
} from "../route-decoders.js";
import { runScopedSseEffect } from "../turn-stream.js";

export const handleSystemRoutes: SubRouteHandler = async (
  deps,
  req,
  res,
  method,
  pathname,
  url,
) => {
  const { config, kernel, runtime, sseCleanups, startedAt } = deps;

  if (method === "GET" && pathname === "/api/status") {
    const prompt = config.readPrompt();
    const workerPrompt = config.readWorkerPrompt();
    const status = kernel.inspectStatus();
    const groupedSignalCounts = kernel.stateStore.getBotSignalCounts();
    const botSignalCounts: Record<string, { pending: number; staged: number }> =
      {};
    for (const bot of status.bots) {
      botSignalCounts[bot.botId] = groupedSignalCounts[bot.botId] ?? {
        pending: 0,
        staged: 0,
      };
    }

    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      startedAt,
      dataDirectory: config.dataDirectory,
      promptVersion: prompt.version,
      workerPromptVersion: workerPrompt.version,
      config: publicConfig(config),
      dailyWorkerBudgetUsd: config.daemon.dailyWorkerBudgetUsd,
      foldTriggerChars: config.foldTriggerChars,
      epochCeilingChars: config.daemon.epochCeilingChars,
      unconsumedFrictionCount:
        kernel.stateStore.countUnconsumedFrictionEvents(),
      botSignalCounts,
      ...status,
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/events") {
    const lastEventIdHeader = req.headers["last-event-id"];
    let afterSeq: number;
    if (lastEventIdHeader !== undefined) {
      if (
        typeof lastEventIdHeader !== "string" ||
        lastEventIdHeader.trim() === ""
      ) {
        throw new BadRequestError(
          "Last-Event-ID header must be a non-negative integer",
        );
      }
      afterSeq = parseSafeIntText(lastEventIdHeader, "Last-Event-ID", {
        min: 0,
      });
    } else {
      afterSeq = queryOptSafeInt(url, "afterSeq", { min: 0 }) ?? 0;
    }

    const filterBotId = queryOptNonEmptyString(url, "botId");
    const filterJobId = queryOptNonEmptyString(url, "jobId");
    const filterKindsRaw = queryOptNonEmptyString(url, "kinds");
    const filterKinds: ReadonlySet<KernelEventKind> | undefined = filterKindsRaw
      ? new Set(
          filterKindsRaw
            .split(",")
            .map((part) =>
              bodyDecoders.reqEnum(part.trim(), "kinds[]", KERNEL_EVENT_KINDS),
            ),
        )
      : undefined;

    const wantHandshake = queryOptBoolean(url, "handshake") === true;
    const handshake = kernel.eventBus.snapshotHandshake();
    const resetRequired =
      afterSeq > handshake.latestSeq ||
      (afterSeq > 0 && afterSeq + 1 < handshake.oldestBufferedSeq);

    const matchesFilter = (ev: KernelStreamEvent): boolean => {
      if (filterBotId && ev.botId !== filterBotId) return false;
      if (filterJobId && ev.jobId !== filterJobId) return false;
      if (filterKinds && !filterKinds.has(ev.kind)) return false;
      return true;
    };

    await runtime.runPromise(
      runScopedSseEffect(
        {
          req,
          res,
          sseCleanups,
          extraHeaders: {
            "X-Mas-Boot-Id": handshake.bootId,
            "X-Mas-Oldest-Seq": String(handshake.oldestBufferedSeq),
            "X-Mas-Latest-Seq": String(handshake.latestSeq),
          },
        },
        (writer) =>
          Effect.gen(function* () {
            const sub = yield* kernel.eventBus.subscribeScoped();
            if (wantHandshake && !writer.isClosed) {
              if (
                !writer.writeFrame({
                  event: "stream_handshake",
                  data: { ...handshake, afterSeq, resetRequired },
                })
              ) {
                return;
              }
            }
            let lastSentSeq = afterSeq;
            while (!writer.isClosed) {
              const ev = yield* PubSub.take(sub);
              if (ev.seq <= lastSentSeq) continue;
              lastSentSeq = ev.seq;
              if (!matchesFilter(ev)) continue;
              if (
                !writer.writeFrame({
                  id: ev.seq,
                  event: ev.kind,
                  data: ev,
                })
              ) {
                return;
              }
            }
          }),
      ),
    );
    return true;
  }

  if (method === "POST" && pathname === "/api/reconcile") {
    const body = await readJsonBody(req);
    const strategy =
      bodyDecoders.optEnum(body.strategy, "strategy", RECONCILE_STRATEGIES) ??
      "attach_or_cancel";
    const summary = await kernel.reconcileOrphans(strategy);
    sendJson(res, 200, { ok: true, ...summary });
    return true;
  }

  if (method === "POST" && pathname === "/api/shutdown") {
    sendJson(res, 200, { ok: true, shuttingDown: true });
    setImmediate(() => {
      deps.onShutdownRequested?.();
      void deps.closeServer();
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/tools/catalog") {
    const rawProvider = queryOptNonEmptyString(url, "provider");
    const provider = resolveAmbientProvider(config, {
      ...(rawProvider ? { explicitProvider: parseBackend(rawProvider) } : {}),
      activeBots: kernel.stateStore.listBots(),
      allowUnconfiguredFallback: true,
    });
    const actor = queryOptEnum(url, "actor", TOOL_ACTOR_KINDS) ?? "bot";
    const stubsLang = queryOptEnum(url, "stubs", STUB_LANGUAGES);
    const catalog = kernel.backends.describeToolCatalogForRole({
      provider,
      actor,
    });
    const stubs = stubsLang
      ? kernel.backends.compileSdkStubsForRole({ provider, actor }, stubsLang)
      : undefined;
    sendJson(res, 200, {
      ok: true,
      provider,
      actor,
      ...catalog,
      ...(stubs === undefined ? {} : { stubs }),
    });
    return true;
  }

  return false;
};
