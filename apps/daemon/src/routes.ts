import { readFile } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import {
  parseBackend,
  publicConfig,
  sessionBinding,
  type AppConfig,
} from "@mas-chat/config";
import type { DaemonKernel, KernelStreamEvent } from "@mas-chat/daemon-core";
import type { InboxCategory } from "@mas-chat/memory";
import {
  inspectSessionContext,
  isErrnoCode,
  type SessionBinding,
  type ToolActorKind,
  type ToolCapabilityScope,
} from "@mas-chat/protocol";
import {
  assertSafeId,
  type DeliverableDisposition,
  type SignalStatus,
  type TriggerDeliveryPolicy,
  type WorkerJobStatus,
  type WorkerVisibility,
} from "@mas-chat/storage";
import {
  BadRequestError,
  NotFoundError,
  openSseStream,
  optionalEnum,
  optionalNonNegativeInt,
  optionalPositiveInt,
  readJsonBody,
  requireEnum,
  safeDecodePathParam,
  sendJson,
  writeSseFrame,
} from "./http-utils.js";
import { driveBotTurnStream } from "./turn-stream.js";

const SSE_KEEPALIVE_MS = 15_000;

const RECONCILE_STRATEGIES = ["attach_or_cancel", "cancel_all"] as const;
const TOOL_ACTORS = ["bot", "worker", "dream"] as const satisfies readonly ToolActorKind[];
const STUB_LANGUAGES = ["python", "typescript"] as const;
const SIGNAL_STATUSES = ["pending", "staged", "consumed"] as const satisfies readonly SignalStatus[];
const WORKER_JOB_STATUSES = [
  "queued",
  "running",
  "blocked",
  "completed",
  "failed",
  "cancelled",
] as const satisfies readonly WorkerJobStatus[];
const DELIVERY_POLICIES = [
  "notify",
  "stage_silent",
] as const satisfies readonly TriggerDeliveryPolicy[];
const WORKER_VISIBILITIES = [
  "standard",
  "isolated",
] as const satisfies readonly WorkerVisibility[];
const WORKER_STEER_MODES = ["steer", "preempt_step"] as const;
const DELIVERABLE_DISPOSITIONS = [
  "adopted",
  "dismissed",
  "archived",
] as const satisfies readonly Exclude<DeliverableDisposition, "pending">[];
const MEMORY_SEARCH_SCOPES = ["all", "memory", "transcripts"] as const;
const INBOX_CATEGORIES = [
  "user",
  "feedback",
  "project",
  "reference",
] as const satisfies readonly InboxCategory[];
const CAPABILITY_SCOPES = [
  "public_web",
  "personal_memory",
  "working_board",
  "worker_control",
  "graph_recall",
  "sandbox_artifact",
  "local_vault_ro",
  "academic_api",
  "state_kg",
  "skill_bank",
] as const satisfies readonly ToolCapabilityScope[];

export interface DaemonRouteDependencies {
  readonly activeTurnDrains: Set<Promise<void>>;
  readonly closeServer: () => Promise<void>;
  readonly config: AppConfig;
  readonly kernel: DaemonKernel;
  readonly onShutdownRequested?: () => void;
  readonly sseCleanups: Set<() => void>;
  readonly startedAt: string;
}

function resolveBindingInput(
  config: AppConfig,
  rawProvider: unknown,
  rawModel?: unknown,
): SessionBinding {
  const provider =
    typeof rawProvider === "string" && rawProvider.trim()
      ? parseBackend(rawProvider.trim())
      : config.selectedBackend;
  const base = sessionBinding(config, provider);
  if (typeof rawModel === "string" && rawModel.trim()) {
    return { ...base, model: rawModel.trim() };
  }
  return base;
}

async function handleSystemRoutes(
  deps: DaemonRouteDependencies,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const { config, kernel, sseCleanups, startedAt } = deps;

  if (method === "GET" && pathname === "/api/status") {
    const prompt = config.readPrompt();
    const workerPrompt = config.readWorkerPrompt();
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      startedAt,
      dataDirectory: config.dataDirectory,
      promptVersion: prompt.version,
      workerPromptVersion: workerPrompt.version,
      config: publicConfig(config),
      ...kernel.inspectStatus(),
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/events") {
    const lastEventIdHeader = req.headers["last-event-id"];
    const rawAfter =
      typeof lastEventIdHeader === "string" && lastEventIdHeader.trim()
        ? lastEventIdHeader.trim()
        : url.searchParams.get("afterSeq");
    const afterSeq =
      optionalNonNegativeInt(rawAfter, "afterSeq / Last-Event-ID") ?? 0;
    const filterBotId = url.searchParams.get("botId")?.trim() || undefined;
    const filterJobId = url.searchParams.get("jobId")?.trim() || undefined;
    const filterKindsRaw = url.searchParams.get("kinds")?.trim();
    const filterKinds = filterKindsRaw
      ? new Set(
          filterKindsRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        )
      : undefined;

    openSseStream(res);
    let lastSentSeq = afterSeq;

    const matchesFilter = (ev: KernelStreamEvent): boolean => {
      if (filterBotId && ev.botId !== filterBotId) return false;
      if (filterJobId && ev.jobId !== filterJobId) return false;
      if (filterKinds && !filterKinds.has(ev.kind)) return false;
      return true;
    };

    const listener = (ev: KernelStreamEvent) => {
      if (ev.seq <= lastSentSeq) return;
      lastSentSeq = ev.seq;
      if (!matchesFilter(ev)) return;
      writeSseFrame(res, {
        id: ev.seq,
        event: ev.kind,
        data: ev,
      });
    };

    const unsubscribe = kernel.subscribeEvents(listener, afterSeq);
    const keepalive = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, SSE_KEEPALIVE_MS);
    keepalive.unref();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepalive);
      unsubscribe();
      sseCleanups.delete(cleanup);
      if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    };
    sseCleanups.add(cleanup);
    req.once("close", cleanup);
    res.once("close", cleanup);
    return true;
  }

  if (method === "POST" && pathname === "/api/reconcile") {
    const body = await readJsonBody(req);
    const strategy =
      optionalEnum(body.strategy, RECONCILE_STRATEGIES, "strategy") ??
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
    const provider = parseBackend(
      url.searchParams.get("provider") ?? config.selectedBackend ?? "openai",
    );
    const actor =
      optionalEnum(url.searchParams.get("actor"), TOOL_ACTORS, "actor") ?? "bot";
    const stubsLang = optionalEnum(
      url.searchParams.get("stubs"),
      STUB_LANGUAGES,
      "stubs",
    );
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
}

async function handleBotAndSignalRoutes(
  deps: DaemonRouteDependencies,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const { activeTurnDrains, config, kernel } = deps;

  if (method === "GET" && pathname === "/api/bots") {
    sendJson(res, 200, { ok: true, bots: kernel.stateStore.listBots() });
    return true;
  }

  if (method === "POST" && pathname === "/api/bots") {
    const body = await readJsonBody(req);
    const botId = typeof body.botId === "string" ? body.botId.trim() : "";
    if (!botId) throw new BadRequestError("botId is required");
    const binding = resolveBindingInput(
      config,
      body.backend ?? body.provider,
      body.model,
    );
    const workerBinding =
      body.workerBackend || body.workerModel
        ? resolveBindingInput(
            config,
            body.workerBackend ?? binding.provider,
            body.workerModel,
          )
        : undefined;
    const maxToolRounds = optionalPositiveInt(body.maxToolRounds, "maxToolRounds");
    const bot = await kernel.botSupervisor.ensureBot({
      botId,
      binding,
      ...(typeof body.displayName === "string" && body.displayName.trim()
        ? { displayName: body.displayName.trim() }
        : {}),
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
      sendJson(res, 200, { ok: true, bot, epochs, signals });
      return true;
    }

    if (method === "GET" && subAction === "signals") {
      const status = optionalEnum(
        url.searchParams.get("status")?.trim(),
        SIGNAL_STATUSES,
        "status",
      );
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
      const body = await readJsonBody(req);
      const prompt = typeof body.prompt === "string" ? body.prompt : "";
      if (!prompt.trim()) {
        throw new BadRequestError("prompt must be a non-empty string");
      }
      if (!kernel.stateStore.getBot(botId) && (body.backend || config.selectedBackend)) {
        const binding = resolveBindingInput(config, body.backend, body.model);
        await kernel.botSupervisor.ensureBot({ botId, binding });
      }
      const started = await kernel.botSupervisor.say(botId, prompt);
      await driveBotTurnStream(req, res, url, activeTurnDrains, {
        botId,
        ...started,
      });
      return true;
    }

    if (method === "POST" && subAction === "steer") {
      const body = await readJsonBody(req);
      const text =
        typeof body.text === "string"
          ? body.text
          : typeof body.prompt === "string"
            ? body.prompt
            : "";
      const receipt = kernel.botSupervisor.steer(botId, text);
      sendJson(res, 200, { ok: true, ...receipt });
      return true;
    }

    if (method === "POST" && subAction === "interrupt") {
      const body = await readJsonBody(req);
      const kind = requireEnum(
        body.kind,
        ["coalesce", "preempt_step", "abort_turn"] as const,
        "kind",
      );
      if (kind === "coalesce") {
        const mergedPrompt =
          typeof body.mergedPrompt === "string" ? body.mergedPrompt : "";
        const outcome = await kernel.botSupervisor.interrupt(botId, {
          kind: "coalesce",
          mergedPrompt,
        });
        sendJson(res, 200, { ok: true, outcome });
        return true;
      }
      if (kind === "preempt_step") {
        const steerPrompt =
          typeof body.steerPrompt === "string" ? body.steerPrompt : "";
        const outcome = await kernel.botSupervisor.interrupt(botId, {
          kind: "preempt_step",
          steerPrompt,
        });
        sendJson(res, 200, { ok: true, outcome });
        return true;
      }
      const outcome = await kernel.botSupervisor.interrupt(botId, {
        kind: "abort_turn",
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
      });
      sendJson(res, 200, { ok: true, outcome });
      return true;
    }

    if (method === "POST" && subAction === "review") {
      const body = await readJsonBody(req);
      const question = typeof body.question === "string" ? body.question : "";
      const refs = Array.isArray(body.refs)
        ? body.refs.filter((r): r is string => typeof r === "string")
        : [];
      const groupId =
        typeof body.groupId === "string" && body.groupId.trim()
          ? body.groupId.trim()
          : undefined;
      const started = await kernel.botSupervisor.sayNeutralReview({
        reviewerBotId: botId,
        question,
        refs,
        ...(groupId ? { groupId } : {}),
      });
      await driveBotTurnStream(req, res, url, activeTurnDrains, {
        botId,
        ...started,
      });
      return true;
    }
  }

  const promoteMatch = /^\/api\/signals\/([^/]+)\/promote$/.exec(pathname);
  if (method === "POST" && promoteMatch) {
    const signalId = optionalPositiveInt(
      safeDecodePathParam(promoteMatch[1]!, "signalId"),
      "signalId",
    );
    if (signalId === undefined) {
      throw new BadRequestError("signalId must be a positive integer");
    }
    const promoted = kernel.stateStore.promoteStagedSignal(signalId);
    if (promoted.targetKind === "bot") {
      kernel.triggerBatcher.notifyBotWake(promoted.targetId);
    }
    sendJson(res, 200, { ok: true, signal: promoted });
    return true;
  }

  return false;
}

async function handleJobRoutes(
  deps: DaemonRouteDependencies,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const { config, kernel } = deps;

  if (method === "GET" && pathname === "/api/jobs") {
    const status = optionalEnum(
      url.searchParams.get("status")?.trim(),
      WORKER_JOB_STATUSES,
      "status",
    );
    const ownerBotId = url.searchParams.get("ownerBotId")?.trim() || undefined;
    const rawLimit = optionalPositiveInt(
      url.searchParams.get("limit"),
      "limit",
    );
    if (rawLimit !== undefined && rawLimit > 500) {
      throw new BadRequestError("limit must be <= 500");
    }
    const jobs = kernel.stateStore.listJobs({
      limit: rawLimit ?? 100,
      ...(status ? { status } : {}),
      ...(ownerBotId ? { ownerBotId } : {}),
    });
    sendJson(res, 200, { ok: true, jobs });
    return true;
  }

  if (method === "POST" && pathname === "/api/jobs") {
    const body = await readJsonBody(req);
    const objective = typeof body.objective === "string" ? body.objective : "";
    const refs = Array.isArray(body.refs)
      ? body.refs.filter((r): r is string => typeof r === "string")
      : [];
    const rubricRefs = Array.isArray(body.rubricRefs)
      ? body.rubricRefs.filter((r): r is string => typeof r === "string")
      : [];
    const scopeKeys = Array.isArray(body.scopeKeys)
      ? body.scopeKeys.filter((s): s is string => typeof s === "string")
      : undefined;
    const allowedCapabilities = Array.isArray(body.allowedCapabilities)
      ? body.allowedCapabilities.map((cap) =>
          requireEnum(cap, CAPABILITY_SCOPES, "allowedCapabilities[]"),
        )
      : undefined;
    const deliveryPolicy =
      optionalEnum(body.deliveryPolicy, DELIVERY_POLICIES, "deliveryPolicy") ??
      "notify";
    const visibility =
      optionalEnum(body.visibility, WORKER_VISIBILITIES, "visibility") ??
      "standard";
    const binding = body.backend
      ? resolveBindingInput(config, body.backend, body.model)
      : undefined;

    const created = await kernel.workerPool.dispatchJob({
      objective,
      refs,
      rubricRefs,
      deliveryPolicy,
      visibility,
      ...(scopeKeys ? { scopeKeys } : {}),
      ...(allowedCapabilities ? { allowedCapabilities } : {}),
      ...(binding ? { binding } : {}),
      ...(typeof body.ownerBotId === "string" && body.ownerBotId.trim()
        ? { ownerBotId: body.ownerBotId.trim() }
        : {}),
      ...(typeof body.groupId === "string" && body.groupId.trim()
        ? { groupId: body.groupId.trim() }
        : {}),
      ...(typeof body.jobId === "string" && body.jobId.trim()
        ? { jobId: body.jobId.trim() }
        : {}),
    });

    const wait = body.wait === true || url.searchParams.get("wait") === "1";
    const job = wait
      ? await kernel.workerPool.waitForJob(created.jobId)
      : created;
    sendJson(res, 200, { ok: true, job });
    return true;
  }

  const jobRouteMatch = /^\/api\/jobs\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  if (jobRouteMatch) {
    const jobId = safeDecodePathParam(jobRouteMatch[1]!, "jobId");
    const subAction = jobRouteMatch[2];

    if (method === "GET" && !subAction) {
      assertSafeId(jobId);
      const wait = url.searchParams.get("wait") === "1";
      const job = wait
        ? await kernel.workerPool.waitForJob(jobId)
        : kernel.stateStore.getJob(jobId);
      if (!job) throw new NotFoundError(`Unknown job '${jobId}'`);

      let deliverable: unknown;
      const delivPath = path.join(
        kernel.journalStore.jobDirectory(jobId),
        "deliverable.json",
      );
      try {
        deliverable = JSON.parse(await readFile(delivPath, "utf8"));
      } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      }
      const relatedRefs = kernel.stateStore.getOneHopRelatedRefs(`job:${jobId}`);
      sendJson(res, 200, {
        ok: true,
        job,
        ...(deliverable === undefined ? {} : { deliverable }),
        relatedRefs,
      });
      return true;
    }

    if (method === "POST" && subAction === "steer") {
      const body = await readJsonBody(req);
      const message = typeof body.message === "string" ? body.message : "";
      const mode =
        optionalEnum(body.mode, WORKER_STEER_MODES, "mode") ?? "steer";
      const outcome = await kernel.workerPool.steerJob(jobId, message, mode);
      sendJson(res, 200, { ok: true, jobId, ...outcome });
      return true;
    }

    if (method === "POST" && subAction === "cancel") {
      const job = await kernel.workerPool.cancelJob(jobId);
      sendJson(res, 200, { ok: true, job });
      return true;
    }

    if (method === "POST" && subAction === "disposition") {
      const body = await readJsonBody(req);
      const disposition = requireEnum(
        body.disposition,
        DELIVERABLE_DISPOSITIONS,
        "disposition",
      );
      const job = kernel.workerPool.recordDeliverableDisposition(
        jobId,
        disposition,
      );
      sendJson(res, 200, { ok: true, job });
      return true;
    }
  }

  return false;
}

async function handleBoardAndMemoryRoutes(
  deps: DaemonRouteDependencies,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const { config, kernel } = deps;

  if (method === "GET" && pathname === "/api/board") {
    const board = await kernel.boardStore.read();
    sendJson(res, 200, { ok: true, board });
    return true;
  }

  if (method === "POST" && pathname === "/api/board/patch") {
    const body = await readJsonBody(req);
    const baseRevision = optionalNonNegativeInt(body.baseRevision, "baseRevision");
    const outcome = await kernel.boardStore.patch({
      ...(baseRevision === undefined ? {} : { baseRevision }),
      ...(typeof body.content === "string" ? { content: body.content } : {}),
      ...(typeof body.section === "string" ? { section: body.section } : {}),
      ...(typeof body.sectionContent === "string"
        ? { sectionContent: body.sectionContent }
        : {}),
      ...(typeof body.deleteSection === "string"
        ? { deleteSection: body.deleteSection }
        : {}),
      author:
        typeof body.author === "string" && body.author.trim()
          ? body.author.trim()
          : "user",
    });
    if (!outcome.ok) {
      sendJson(res, 409, {
        ...outcome,
        error: {
          code: "board_conflict",
          message: `Semantic conflict on BOARD.md at revision ${outcome.headRevision}`,
        },
      });
      return true;
    }
    sendJson(res, 200, outcome);
    return true;
  }

  if (method === "POST" && pathname === "/api/board/archive") {
    const body = await readJsonBody(req);
    const section = typeof body.section === "string" ? body.section : "";
    const baseRevision = optionalNonNegativeInt(body.baseRevision, "baseRevision");
    const archived = await kernel.boardStore.archiveSection({
      section,
      ...(baseRevision === undefined ? {} : { baseRevision }),
      ...(typeof body.summaryNote === "string"
        ? { summaryNote: body.summaryNote }
        : {}),
      author:
        typeof body.author === "string" && body.author.trim()
          ? body.author.trim()
          : "user",
    });
    sendJson(res, 200, archived);
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/index") {
    const index = await kernel.memoryStore.inspectIndex();
    sendJson(res, 200, { ok: true, ...index });
    return true;
  }

  if (method === "GET" && pathname === "/api/memory/read") {
    const relPath = url.searchParams.get("path") ?? "";
    const startLine = optionalPositiveInt(
      url.searchParams.get("startLine"),
      "startLine",
    );
    const endLine = optionalPositiveInt(
      url.searchParams.get("endLine"),
      "endLine",
    );
    const span = await kernel.memoryStore.readSpan(relPath, {
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    });
    sendJson(res, 200, span);
    return true;
  }

  if (method === "POST" && pathname === "/api/memory/search") {
    const body = await readJsonBody(req);
    const queries = Array.isArray(body.queries)
      ? body.queries.filter((q): q is string => typeof q === "string")
      : [];
    const scope =
      optionalEnum(body.scope, MEMORY_SEARCH_SCOPES, "scope") ?? "all";
    const result = await kernel.memoryStore.search(queries, { scope });
    sendJson(res, 200, { ok: true, scope, ...result });
    return true;
  }

  if (method === "POST" && pathname === "/api/memory/note") {
    const body = await readJsonBody(req);
    const category = requireEnum(body.category, INBOX_CATEGORIES, "category");
    const slug = typeof body.slug === "string" ? body.slug : "";
    const content = typeof body.content === "string" ? body.content : "";
    const note = await kernel.memoryStore.appendInboxNote({
      category,
      slug,
      content,
    });
    sendJson(res, 200, { ok: true, ...note });
    return true;
  }

  if (method === "POST" && pathname === "/api/memory/write") {
    const body = await readJsonBody(req);
    const relPath = typeof body.path === "string" ? body.path : "";
    const content = typeof body.content === "string" ? body.content : "";
    const written = await kernel.memoryStore.writeManagedFile(relPath, content);
    sendJson(res, 200, { ok: true, ...written });
    return true;
  }

  if (method === "POST" && pathname === "/api/dream") {
    const body = await readJsonBody(req);
    const binding = body.backend
      ? resolveBindingInput(config, body.backend, body.model)
      : undefined;
    const outcome = await kernel.dreamRunner.runDream({
      ...(binding ? { binding } : {}),
      ...(body.force === true ? { force: true } : {}),
    });
    sendJson(res, 200, { ok: true, ...outcome });
    return true;
  }

  return false;
}

async function handleRecallAndInspectRoutes(
  deps: DaemonRouteDependencies,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const { config, kernel } = deps;

  if (method === "POST" && pathname === "/api/recall") {
    const body = await readJsonBody(req);
    const ref = typeof body.ref === "string" ? body.ref : "";
    const offset = optionalNonNegativeInt(body.offset, "offset");
    const limit = optionalPositiveInt(body.limit, "limit");
    const result = await kernel.recall({
      ref,
      ...(offset === undefined ? {} : { offset }),
      ...(limit === undefined ? {} : { limit }),
    });
    sendJson(res, result.ok === false ? 400 : 200, result);
    return true;
  }

  const inspectMatch = /^\/api\/inspect\/([^/]+)$/.exec(pathname);
  if (method === "GET" && inspectMatch) {
    const rawTarget = safeDecodePathParam(inspectMatch[1]!, "target");
    const bot = kernel.stateStore.getBot(rawTarget);
    if (bot && !bot.activeEpochId) {
      throw new BadRequestError(`Bot '${rawTarget}' has no active epoch to inspect`);
    }
    const runId = bot ? bot.activeEpochId! : rawTarget;
    const headTurnId = url.searchParams.get("head")?.trim() || undefined;
    const rawFold = url.searchParams.get("foldTrigger")?.trim();
    let foldTriggerChars: number | null | undefined = config.foldTriggerChars;
    if (rawFold !== undefined && rawFold !== "") {
      if (["off", "none", "0", "false"].includes(rawFold.toLowerCase())) {
        foldTriggerChars = null;
      } else {
        const parsed = Number(rawFold);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new BadRequestError(
            "foldTrigger must be a positive integer or 'off'",
          );
        }
        foldTriggerChars = parsed;
      }
    }

    let snapshot;
    try {
      snapshot = await kernel.journalStore.inspectRun(runId);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        throw new NotFoundError(`Unknown bot, epoch, or job '${rawTarget}'`);
      }
      throw error;
    }

    const epoch = kernel.stateStore.getEpoch(runId);
    const systemInstructions =
      epoch?.frozenInstructions ?? config.readPrompt().developerPrompt;
    const report = inspectSessionContext(
      snapshot.records,
      snapshot.metadata.binding,
      {
        ...(headTurnId ? { headTurnId } : {}),
        foldTriggerChars,
        developerPrompt: systemInstructions,
      },
    );
    sendJson(res, 200, { ok: true, report });
    return true;
  }

  if (method === "GET" && pathname === "/api/search") {
    const q = url.searchParams.get("q") ?? "";
    const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
    const hits = await kernel.journalStore.searchTurns(q, {
      ...(sessionId ? { sessionId } : {}),
    });
    sendJson(res, 200, { ok: true, hits });
    return true;
  }

  return false;
}

export function createDaemonRouteHandler(
  deps: DaemonRouteDependencies,
): (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
) => Promise<void> {
  return async (req, res, url) => {
    const method = req.method ?? "GET";
    const pathname = url.pathname;

    if (
      (await handleSystemRoutes(deps, req, res, method, pathname, url)) ||
      (await handleBotAndSignalRoutes(deps, req, res, method, pathname, url)) ||
      (await handleJobRoutes(deps, req, res, method, pathname, url)) ||
      (await handleBoardAndMemoryRoutes(deps, req, res, method, pathname, url)) ||
      (await handleRecallAndInspectRoutes(deps, req, res, method, pathname, url))
    ) {
      return;
    }

    throw new NotFoundError(`Route not found: ${method} ${pathname}`);
  };
}
