import { resolveAmbientProvider } from "@mas-chat/config";
import { DaemonKernelError } from "@mas-chat/daemon-core";
import { assertSafeId, SIGNAL_STATUSES } from "@mas-chat/storage";
import {
  BadRequestError,
  NotFoundError,
  readJsonBody,
  safeDecodePathParam,
  sendJson,
  wantsEventStream,
} from "../http-utils.js";
import {
  bodyDecoders,
  BOT_INTERRUPT_KINDS,
  parseSafeIntText,
  queryOptEnum,
  queryOptSafeInt,
  resolveBindingInput,
  resolveOptionalBindingInput,
  type SubRouteHandler,
} from "../route-decoders.js";
import { loadProjectedTurnsForRun } from "../turn-projection.js";
import { driveBotTurnStream } from "../turn-stream.js";

export const handleBotRoutes: SubRouteHandler = async (
  deps,
  req,
  res,
  method,
  pathname,
  url,
) => {
  const { activeTurnDrains, config, kernel, sseCleanups } = deps;

  if (method === "GET" && pathname === "/api/bots") {
    sendJson(res, 200, { ok: true, bots: kernel.stateStore.listBots() });
    return true;
  }

  if (method === "POST" && pathname === "/api/bots") {
    const body = await readJsonBody(req);
    const botId = bodyDecoders.reqNonEmptyString(body.botId, "botId");
    if (
      body.backend !== undefined &&
      body.provider !== undefined &&
      body.backend !== body.provider
    ) {
      throw new BadRequestError("Conflicting backend and provider fields");
    }
    const rawBackend =
      body.backend !== undefined ? body.backend : body.provider;
    const binding = resolveBindingInput(config, rawBackend, body.model);
    const workerBinding = resolveOptionalBindingInput(
      config,
      body.workerBackend,
      body.workerModel,
      binding.provider,
      "worker",
    );
    const displayName = bodyDecoders.optNonEmptyString(
      body.displayName,
      "displayName",
    );
    const maxToolRounds = bodyDecoders.optSafeInt(
      body.maxToolRounds,
      "maxToolRounds",
      { min: 1 },
    );

    const bot = await kernel.botSupervisor.ensureBot({
      botId,
      binding,
      ...(displayName !== undefined ? { displayName } : {}),
      ...(maxToolRounds !== undefined ? { maxToolRounds } : {}),
      ...(workerBinding ? { workerBinding } : {}),
    });
    sendJson(res, 200, { ok: true, bot });
    return true;
  }

  const botRouteMatch = /^\/api\/bots\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  if (botRouteMatch) {
    const botId = safeDecodePathParam(botRouteMatch[1]!, "botId");
    const subAction = botRouteMatch[2];

    if (method === "GET" && !subAction) {
      const bot = kernel.stateStore.getBot(botId);
      if (!bot) throw new NotFoundError(`Unknown bot '${botId}'`);
      const epochs = kernel.stateStore.listEpochs(botId);
      const signals = kernel.stateStore.listSignals({
        targetKind: "bot",
        targetId: botId,
      });
      const isRunning = kernel.botSupervisor.isBotRunning(botId);
      const liveState = kernel.botSupervisor.inspectLiveBotState(botId);
      sendJson(res, 200, {
        ok: true,
        bot,
        isRunning,
        ...(liveState ? { liveState } : {}),
        epochs,
        signals,
      });
      return true;
    }

    if (method === "GET" && subAction === "timeline") {
      const bot = kernel.stateStore.getBot(botId);
      if (!bot) throw new NotFoundError(`Unknown bot '${botId}'`);
      const limitEpochs =
        queryOptSafeInt(url, "limitEpochs", { min: 1, max: 100 }) ?? 20;
      const allEpochs = kernel.stateStore.listEpochs(botId);
      const selectedEpochs = allEpochs.slice(-limitEpochs);
      const projectedEpochs = await Promise.all(
        selectedEpochs.map(async (epoch) => ({
          epoch,
          turns: await loadProjectedTurnsForRun(
            kernel.journalStore,
            epoch.epochId,
          ),
        })),
      );
      const signals = kernel.stateStore.listSignals({
        targetKind: "bot",
        targetId: botId,
      });
      const isRunning = kernel.botSupervisor.isBotRunning(botId);
      const liveState = kernel.botSupervisor.inspectLiveBotState(botId);
      sendJson(res, 200, {
        ok: true,
        bot,
        isRunning,
        ...(liveState ? { liveState } : {}),
        totalEpochCount: allEpochs.length,
        epochs: projectedEpochs,
        signals,
      });
      return true;
    }

    if (method === "GET" && subAction === "signals") {
      const status = queryOptEnum(url, "status", SIGNAL_STATUSES);
      const signals = kernel.stateStore.listSignals({
        targetKind: "bot",
        targetId: botId,
        ...(status ? { status } : {}),
      });
      sendJson(res, 200, { ok: true, botId, signals });
      return true;
    }

    if (method === "POST" && subAction === "rollover") {
      const epoch = await kernel.botSupervisor.rolloverEpoch(botId, "manual");
      sendJson(res, 200, { ok: true, epoch });
      return true;
    }

    if (method === "POST" && subAction === "say") {
      assertSafeId(botId);
      wantsEventStream(req, url);
      const body = await readJsonBody(req);
      const prompt = bodyDecoders.reqNonEmptyString(body.prompt, "prompt", {
        trim: false,
      });

      const existingBot = kernel.stateStore.getBot(botId);
      if (existingBot) {
        if (body.backend !== undefined || body.model !== undefined) {
          if (kernel.botSupervisor.isBotRunning(botId)) {
            throw new DaemonKernelError(
              "bot_busy",
              `Bot '${botId}' already has an active turn`,
            );
          }
          const binding = resolveBindingInput(
            config,
            body.backend,
            body.model,
            existingBot.binding.provider,
          );
          kernel.backends.get(binding);
          await kernel.botSupervisor.ensureBot({ botId, binding });
        }
      } else if (
        body.backend !== undefined ||
        body.model !== undefined ||
        config.selectedBackend !== undefined
      ) {
        const fallbackProvider =
          body.backend === undefined
            ? resolveAmbientProvider(config, {
                activeBots: kernel.stateStore.listBots(),
              })
            : undefined;
        const binding = resolveBindingInput(
          config,
          body.backend,
          body.model,
          fallbackProvider,
        );
        kernel.backends.get(binding);
        await kernel.botSupervisor.ensureBot({ botId, binding });
      }

      const started = await kernel.botSupervisor.say(botId, prompt);
      await driveBotTurnStream(
        req,
        res,
        url,
        activeTurnDrains,
        { botId, ...started },
        sseCleanups,
      );
      return true;
    }

    if (method === "POST" && subAction === "steer") {
      const body = await readJsonBody(req);
      const rawText = body.text !== undefined ? body.text : body.prompt;
      const text = bodyDecoders.reqNonEmptyString(rawText, "text", {
        trim: false,
      });
      const receipt = kernel.botSupervisor.steer(botId, text);
      sendJson(res, 200, { ok: true, ...receipt });
      return true;
    }

    if (method === "POST" && subAction === "interrupt") {
      const body = await readJsonBody(req);
      const kind = bodyDecoders.reqEnum(body.kind, "kind", BOT_INTERRUPT_KINDS);
      if (kind === "coalesce") {
        const mergedPrompt = bodyDecoders.reqNonEmptyString(
          body.mergedPrompt,
          "mergedPrompt",
          { trim: false },
        );
        const outcome = await kernel.botSupervisor.interrupt(botId, {
          kind: "coalesce",
          mergedPrompt,
        });
        sendJson(res, 200, { ok: true, outcome });
        return true;
      }
      if (kind === "preempt_step") {
        const steerPrompt = bodyDecoders.reqNonEmptyString(
          body.steerPrompt,
          "steerPrompt",
          { trim: false },
        );
        const outcome = await kernel.botSupervisor.interrupt(botId, {
          kind: "preempt_step",
          steerPrompt,
        });
        sendJson(res, 200, { ok: true, outcome });
        return true;
      }
      const reason = bodyDecoders.optString(body.reason, "reason");
      const outcome = await kernel.botSupervisor.interrupt(botId, {
        kind: "abort_turn",
        ...(reason !== undefined ? { reason } : {}),
      });
      sendJson(res, 200, { ok: true, outcome });
      return true;
    }

    if (method === "POST" && subAction === "review") {
      wantsEventStream(req, url);
      const body = await readJsonBody(req);
      const question = bodyDecoders.reqNonEmptyString(
        body.question,
        "question",
        { trim: false },
      );
      const refs =
        bodyDecoders.optStringArray(body.refs, "refs", {
          nonEmptyItems: true,
        }) ?? [];
      const groupId = bodyDecoders.optNonEmptyString(body.groupId, "groupId");
      const started = await kernel.botSupervisor.sayNeutralReview({
        reviewerBotId: botId,
        question,
        refs,
        ...(groupId ? { groupId } : {}),
      });
      await driveBotTurnStream(
        req,
        res,
        url,
        activeTurnDrains,
        { botId, ...started },
        sseCleanups,
      );
      return true;
    }
  }

  const promoteMatch = /^\/api\/signals\/([^/]+)\/promote$/.exec(pathname);
  if (method === "POST" && promoteMatch) {
    const signalId = parseSafeIntText(
      safeDecodePathParam(promoteMatch[1]!, "signalId"),
      "signalId",
      { min: 1 },
    );
    const promoted = kernel.triggerBatcher.promoteSignal(signalId);
    sendJson(res, 200, { ok: true, signal: promoted });
    return true;
  }

  return false;
};
