import * as Optic from "effect/Optic";
import {
  isJsonObject,
  type BackendProvider,
  type JsonObject,
  type LiveTurnState,
  type NormalizedEvent,
  type RunStatus,
  type SessionContextInspection,
  type TurnUsage,
} from "@mas-chat/protocol";
import type {
  BotRecord,
  EpochRecord,
  SignalRecord,
  UsageRoleRollup,
  WorkerJobRecord,
} from "@mas-chat/storage";
import type { SanitizedClientTurnPart } from "./process-format.js";

export type RightWorkbenchTab = "board" | "jobs" | "memory" | "billing";

export type WorkbenchConnectionStatus =
  | "connecting"
  | "live"
  | "reconnecting"
  | "migration_required"
  | "error";

export interface ProviderSummaryView {
  readonly apiKeyConfigured: boolean;
  readonly model: string;
  readonly provider: BackendProvider;
  readonly titleModel?: string | null;
}

export interface ProjectedTurnView {
  readonly at: string;
  readonly digest?: string;
  readonly epochOrRunId: string;
  readonly error?: JsonObject;
  readonly localTermination?: string;
  readonly parts: readonly SanitizedClientTurnPart[];
  readonly provider: BackendProvider;
  readonly startedAt: string;
  readonly status: RunStatus;
  readonly turnId: string;
  readonly usage?: TurnUsage;
  readonly userText: string;
}

export interface EpochTimelineBlock {
  readonly epoch: EpochRecord;
  readonly turns: readonly ProjectedTurnView[];
}

export interface BotTimelineView {
  readonly bot: BotRecord;
  readonly epochs: readonly EpochTimelineBlock[];
  readonly isRunning: boolean;
  readonly liveState?: LiveTurnState;
  readonly loadedAt: number;
  readonly signals: readonly SignalRecord[];
  readonly totalEpochCount: number;
}

export interface BoardSectionSummary {
  readonly heading: string;
  readonly lineCount: number;
  readonly slug: string;
}

export interface BoardConflictView {
  readonly conflicts: readonly JsonObject[];
  readonly headContent: string;
  readonly headRevision: number;
  readonly message: string;
}

export interface BoardWorkbenchView {
  readonly conflict?: BoardConflictView;
  readonly content: string;
  readonly dirtyDraft?: string;
  /**
   * Frozen CAS base revision captured at the moment the user began editing `dirtyDraft`.
   * Never overwritten by remote `board_updated` or `BOARD_LOADED` events while `dirtyDraft`
   * is active, ensuring concurrent edits always go through server 3-way merge (`P0-3`).
   */
  readonly draftBaseRevision?: number;
  readonly liveStateXml: string;
  /**
   * Latest known remote head revision observed via SSE (`board_updated`) before `BOARD_LOADED`
   * refreshes `content` + `revision` atomically, preserving the invariant that `revision`
   * always matches `content`.
   */
  readonly remoteRevision?: number;
  readonly revision: number;
  readonly sections: readonly BoardSectionSummary[];
  readonly updatedAt: string;
}

export interface WorkerLiveStep {
  readonly detail?: string;
  readonly errorText?: string;
  readonly id: string;
  readonly kind: "reasoning" | "tool";
  readonly status?: string;
  readonly text?: string;
  readonly title: string;
}

export interface JobDetailView {
  readonly deliverable?: JsonObject;
  readonly isRunning: boolean;
  readonly job: WorkerJobRecord;
  readonly liveAnswerText: string;
  readonly liveSteps: readonly WorkerLiveStep[];
  readonly relatedRefs: readonly string[];
  readonly turns?: readonly ProjectedTurnView[];
}

export interface RecallDrawerState {
  readonly chunks: readonly JsonObject[];
  readonly error?: string;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly nextOffset?: number;
  readonly ref: string;
}

export type ComposerGearKind =
  | "say"
  | "coalesce"
  | "steer"
  | "preempt_step"
  | "abort_turn";

export interface WorkbenchState {
  readonly activeModal:
    | null
    | { readonly kind: "create_bot" }
    | {
        readonly defaultRefs: readonly string[];
        readonly kind: "neutral_review";
        readonly sourceBotId: string;
      };
  readonly bannerError: string | null;
  readonly board: BoardWorkbenchView | null;
  readonly bootId: string | null;
  readonly botSignalCounts: Readonly<
    Record<string, { readonly pending: number; readonly staged: number }>
  >;
  readonly bots: readonly BotRecord[];
  readonly coalesceArmed: boolean;
  readonly connection: WorkbenchConnectionStatus;
  readonly contextReport: SessionContextInspection | null;
  readonly contextTargetId: string | null;
  readonly dailyBackgroundCostUsd: number;
  readonly dailyWorkerBudgetUsd: number | null;
  readonly dataDirectory: string;
  readonly dreamRunning: boolean;
  readonly epochCeilingChars: number;
  readonly foldTriggerChars: number | null;
  readonly jobDetailsById: Readonly<Record<string, JobDetailView>>;
  readonly jobFilter: "all" | "active" | "pending_disposition" | "terminal";
  readonly jobs: readonly WorkerJobRecord[];
  readonly lastDreamOutcome: JsonObject | null;
  readonly lastEventSeq: number;
  readonly leftCollapsed: boolean;
  readonly memoryActiveFile: {
    readonly content: string;
    readonly path: string;
    readonly totalLines: number;
  } | null;
  readonly memoryIndex: JsonObject | null;
  readonly memorySearchHits: readonly JsonObject[] | null;
  readonly migrationSummary: JsonObject | null;
  readonly preferredBackend: BackendProvider | null;
  readonly providers: Readonly<Record<BackendProvider, ProviderSummaryView>>;
  readonly recallDrawer: RecallDrawerState | null;
  readonly rightCollapsed: boolean;
  readonly rightTab: RightWorkbenchTab;
  readonly selectedBotId: string | null;
  readonly selectedJobId: string | null;
  readonly timelinesByBot: Readonly<Record<string, BotTimelineView>>;
  readonly unconsumedFrictionCount: number;
  readonly usageByRole: readonly UsageRoleRollup[];
}

export interface KernelSseEnvelope {
  readonly at: string;
  readonly bootId?: string;
  readonly botId?: string;
  readonly epochId?: string;
  readonly jobId?: string;
  readonly kind: string;
  readonly payload: JsonObject | NormalizedEvent;
  readonly seq: number;
}

export type WorkbenchAction =
  | {
      readonly payload: JsonObject;
      readonly type: "BOOTSTRAP_LOADED";
    }
  | {
      readonly bootId: string;
      readonly latestSeq: number;
      readonly resetSeq: boolean;
      readonly type: "STREAM_HANDSHAKE_RECEIVED";
    }
  | {
      readonly status: WorkbenchConnectionStatus;
      readonly type: "CONNECTION_CHANGED";
    }
  | {
      readonly message: string | null;
      readonly type: "SET_BANNER_ERROR";
    }
  | {
      readonly payload: JsonObject;
      readonly type: "STATUS_REFRESHED";
    }
  | {
      readonly botId: string | null;
      readonly type: "SELECT_BOT";
    }
  | {
      readonly backend: BackendProvider | null;
      readonly type: "SET_PREFERRED_BACKEND";
    }
  | {
      readonly timeline: BotTimelineView;
      readonly type: "BOT_TIMELINE_LOADED";
    }
  | {
      readonly botId: string;
      readonly isRunning: boolean;
      readonly turnId?: string;
      readonly type: "BOT_LIVE_RUNNING_CHANGED";
      readonly visibleCharsDelta?: number;
    }
  | {
      readonly botId: string;
      readonly event: NormalizedEvent;
      readonly turnId?: string;
      readonly type: "BOT_DIRECT_TURN_EVENT";
    }
  | {
      readonly armed: boolean;
      readonly type: "SET_COALESCE_ARMED";
    }
  | {
      readonly board: BoardWorkbenchView;
      readonly type: "BOARD_LOADED";
    }
  | {
      readonly draft: string | undefined;
      readonly type: "BOARD_DRAFT_CHANGED";
    }
  | {
      readonly conflict: BoardConflictView | undefined;
      readonly type: "BOARD_CONFLICT_CHANGED";
    }
  | {
      readonly jobs: readonly WorkerJobRecord[];
      readonly type: "JOBS_LOADED";
    }
  | {
      readonly jobId: string | null;
      readonly type: "SELECT_JOB";
    }
  | {
      readonly filter: WorkbenchState["jobFilter"];
      readonly type: "SET_JOB_FILTER";
    }
  | {
      readonly detail: JobDetailView;
      readonly type: "JOB_DETAIL_LOADED";
    }
  | {
      readonly index: JsonObject;
      readonly type: "MEMORY_INDEX_LOADED";
    }
  | {
      readonly file: WorkbenchState["memoryActiveFile"];
      readonly type: "MEMORY_FILE_LOADED";
    }
  | {
      readonly hits: readonly JsonObject[] | null;
      readonly type: "MEMORY_SEARCH_LOADED";
    }
  | {
      readonly outcome?: JsonObject;
      readonly running: boolean;
      readonly type: "DREAM_STATE_CHANGED";
    }
  | {
      readonly report: SessionContextInspection | null;
      readonly targetId: string | null;
      readonly type: "CONTEXT_REPORT_LOADED";
    }
  | {
      readonly collapsed?: boolean;
      readonly pane: "left" | "right";
      readonly type: "TOGGLE_PANE";
    }
  | {
      readonly tab: RightWorkbenchTab;
      readonly type: "SET_RIGHT_TAB";
    }
  | {
      readonly modal: WorkbenchState["activeModal"];
      readonly type: "SET_MODAL";
    }
  | {
      readonly drawer: RecallDrawerState | null;
      readonly type: "SET_RECALL_DRAWER";
    }
  | {
      readonly event: KernelSseEnvelope;
      readonly type: "KERNEL_EVENT_RECEIVED";
    };

export function createInitialWorkbenchState(options?: {
  readonly leftCollapsed?: boolean;
  readonly preferredBackend?: BackendProvider | null;
  readonly rightCollapsed?: boolean;
  readonly rightTab?: RightWorkbenchTab;
  readonly selectedBotId?: string | null;
}): WorkbenchState {
  return {
    connection: "connecting",
    bootId: null,
    lastEventSeq: 0,
    bannerError: null,
    dataDirectory: "",
    preferredBackend: options?.preferredBackend ?? null,
    providers: {
      openai: {
        provider: "openai",
        model: "gpt-6-astra",
        apiKeyConfigured: false,
      },
      gemini: {
        provider: "gemini",
        model: "gemini-4-argon",
        apiKeyConfigured: false,
      },
    },
    dailyWorkerBudgetUsd: 2,
    dailyBackgroundCostUsd: 0,
    foldTriggerChars: 180_000,
    epochCeilingChars: 240_000,
    unconsumedFrictionCount: 0,
    bots: [],
    botSignalCounts: {},
    selectedBotId: options?.selectedBotId ?? null,
    timelinesByBot: {},
    coalesceArmed: false,
    board: null,
    jobs: [],
    selectedJobId: null,
    jobFilter: "all",
    jobDetailsById: {},
    memoryIndex: null,
    memoryActiveFile: null,
    memorySearchHits: null,
    dreamRunning: false,
    lastDreamOutcome: null,
    usageByRole: [],
    contextReport: null,
    contextTargetId: null,
    leftCollapsed: options?.leftCollapsed ?? false,
    rightCollapsed: options?.rightCollapsed ?? false,
    rightTab: options?.rightTab ?? "board",
    activeModal: null,
    recallDrawer: null,
    migrationSummary: null,
  };
}

function extractProvidersMap(
  rawProviders: unknown,
  fallback: WorkbenchState["providers"],
): WorkbenchState["providers"] {
  if (!isJsonObject(rawProviders)) return fallback;
  const parseOne = (
    key: BackendProvider,
    prev: ProviderSummaryView,
  ): ProviderSummaryView => {
    const item = rawProviders[key];
    if (!isJsonObject(item)) return prev;
    return {
      provider: key,
      model: typeof item.model === "string" ? item.model : prev.model,
      apiKeyConfigured: item.apiKeyConfigured === true,
      ...(typeof item.titleModel === "string" || item.titleModel === null
        ? { titleModel: item.titleModel }
        : {}),
    };
  };
  return {
    openai: parseOne("openai", fallback.openai),
    gemini: parseOne("gemini", fallback.gemini),
  };
}

function applyDaemonStatusPayload(
  state: WorkbenchState,
  daemon: JsonObject,
): WorkbenchState {
  const incomingBootId =
    typeof daemon.bootId === "string" && daemon.bootId
      ? daemon.bootId
      : state.bootId;
  const bootReset =
    Boolean(state.bootId) &&
    Boolean(incomingBootId) &&
    state.bootId !== incomingBootId;

  const bots = Array.isArray(daemon.bots)
    ? (daemon.bots as unknown as BotRecord[])
    : state.bots;
  const jobs = Array.isArray(daemon.jobs)
    ? (daemon.jobs as unknown as WorkerJobRecord[])
    : state.jobs;
  const usageByRole = Array.isArray(daemon.usageByRole)
    ? (daemon.usageByRole as unknown as UsageRoleRollup[])
    : state.usageByRole;
  const latestSeq =
    typeof daemon.latestEventSeq === "number"
      ? bootReset
        ? daemon.latestEventSeq
        : Math.max(state.lastEventSeq, daemon.latestEventSeq)
      : state.lastEventSeq;

  const rawCounts = isJsonObject(daemon.botSignalCounts)
    ? daemon.botSignalCounts
    : undefined;
  const botSignalCounts: Record<string, { pending: number; staged: number }> = {
    ...(bootReset ? {} : state.botSignalCounts),
  };
  if (rawCounts) {
    for (const [botId, entry] of Object.entries(rawCounts)) {
      if (isJsonObject(entry)) {
        botSignalCounts[botId] = {
          pending: typeof entry.pending === "number" ? entry.pending : 0,
          staged: typeof entry.staged === "number" ? entry.staged : 0,
        };
      }
    }
  }

  let selectedBotId = state.selectedBotId;
  if (selectedBotId && !bots.some((b) => b.botId === selectedBotId)) {
    selectedBotId = bots[0]?.botId ?? null;
  } else if (!selectedBotId && bots.length > 0) {
    selectedBotId = bots[0]!.botId;
  }

  const configObj = isJsonObject(daemon.config) ? daemon.config : daemon;
  const providers = extractProvidersMap(configObj.providers, state.providers);

  return {
    ...state,
    bootId: incomingBootId,
    lastEventSeq: latestSeq,
    dataDirectory:
      typeof daemon.dataDirectory === "string"
        ? daemon.dataDirectory
        : state.dataDirectory,
    providers,
    bots,
    botSignalCounts,
    selectedBotId,
    jobs,
    usageByRole,
    dailyBackgroundCostUsd:
      typeof daemon.dailyBackgroundCostUsd === "number"
        ? daemon.dailyBackgroundCostUsd
        : state.dailyBackgroundCostUsd,
    dailyWorkerBudgetUsd:
      daemon.dailyWorkerBudgetUsd === null ||
      typeof daemon.dailyWorkerBudgetUsd === "number"
        ? daemon.dailyWorkerBudgetUsd
        : state.dailyWorkerBudgetUsd,
    foldTriggerChars:
      daemon.foldTriggerChars === null ||
      typeof daemon.foldTriggerChars === "number"
        ? daemon.foldTriggerChars
        : state.foldTriggerChars,
    epochCeilingChars:
      typeof daemon.epochCeilingChars === "number"
        ? daemon.epochCeilingChars
        : state.epochCeilingChars,
    unconsumedFrictionCount:
      typeof daemon.unconsumedFrictionCount === "number"
        ? daemon.unconsumedFrictionCount
        : state.unconsumedFrictionCount,
  };
}

function stepLiveTurnState(
  prevLive: LiveTurnState | undefined,
  payload: NormalizedEvent,
): LiveTurnState | undefined {
  if (payload.kind === "terminal" || payload.kind === "error") {
    return undefined;
  }
  const prevInteraction = prevLive?.interactionIndex ?? 0;
  const prevVisible = prevLive?.visibleChars ?? 0;
  const prevResponseId = prevLive?.responseId;
  const eventRespId = payload.responseId;

  let nextInteraction = prevInteraction;
  if (
    eventRespId &&
    prevResponseId &&
    eventRespId !== prevResponseId &&
    payload.kind === "lifecycle"
  ) {
    nextInteraction = prevInteraction + 1;
  }

  let nextVisible = prevVisible;
  let nextPhase: LiveTurnState["phase"] =
    prevLive?.phase ?? "STEP_QUEUED_OR_THINKING";

  if (payload.kind === "tool") {
    nextPhase =
      payload.status === "in_progress" || payload.status === "searching"
        ? "EXECUTING_LOCAL_TOOLS"
        : nextPhase;
    if (payload.status === "completed") {
      nextInteraction = Math.max(nextInteraction, 1);
    }
  } else if (
    payload.kind === "assistant_text" &&
    payload.phase !== "commentary" &&
    typeof payload.delta === "string" &&
    payload.delta.length > 0
  ) {
    nextVisible += payload.delta.length;
    nextPhase = "STEP_STREAMING_TEXT";
  }

  const resolvedResponseId = eventRespId ?? prevResponseId;
  return {
    phase: nextPhase,
    interactionIndex: nextInteraction,
    visibleChars: nextVisible,
    pendingSteerCount: prevLive?.pendingSteerCount ?? 0,
    canCoalesce: nextInteraction === 0 && nextVisible === 0,
    ...(prevLive?.turnId ? { turnId: prevLive.turnId } : {}),
    ...(resolvedResponseId ? { responseId: resolvedResponseId } : {}),
  };
}

function reduceKernelEvent(
  state: WorkbenchState,
  ev: KernelSseEnvelope,
): WorkbenchState {
  // Monotonic idempotent cursor guard (reset only when `bootId` explicitly changed).
  const bootChanged =
    Boolean(state.bootId) && Boolean(ev.bootId) && state.bootId !== ev.bootId;
  if (!bootChanged && ev.seq <= state.lastEventSeq) {
    return state;
  }
  let next: WorkbenchState = {
    ...state,
    ...(ev.bootId ? { bootId: ev.bootId } : {}),
    lastEventSeq: ev.seq,
  };

  if (ev.kind === "signal_enqueued" && ev.botId) {
    const prev = next.botSignalCounts[ev.botId] ?? { pending: 0, staged: 0 };
    const countsObj =
      isJsonObject(ev.payload) && isJsonObject(ev.payload.counts)
        ? ev.payload.counts
        : undefined;
    const sigStatus = isJsonObject(ev.payload) ? ev.payload.status : undefined;
    const nextCounts = countsObj
      ? {
          pending:
            typeof countsObj.pending === "number" ? countsObj.pending : 0,
          staged: typeof countsObj.staged === "number" ? countsObj.staged : 0,
        }
      : {
          pending: prev.pending + (sigStatus === "pending" ? 1 : 0),
          staged: prev.staged + (sigStatus === "staged" ? 1 : 0),
        };
    next = Optic.id<WorkbenchState>()
      .key("botSignalCounts")
      .optionalKey(ev.botId)
      .replace(nextCounts, next);
  } else if (ev.kind === "bot_turn_event" && ev.botId) {
    const payload = ev.payload as NormalizedEvent;
    const isTerminal = payload.kind === "terminal" || payload.kind === "error";

    next = Optic.id<WorkbenchState>()
      .key("timelinesByBot")
      .at(ev.botId)
      .modify((prevTimeline) => {
        const nextLive = stepLiveTurnState(prevTimeline.liveState, payload);
        const { liveState: _prevLive, ...restTimeline } = prevTimeline;
        return {
          ...restTimeline,
          isRunning: !isTerminal,
          ...(nextLive ? { liveState: nextLive } : {}),
        };
      })(next);
    const nextStatus = isTerminal ? ("idle" as const) : ("running" as const);
    next = Optic.id<WorkbenchState>()
      .key("bots")
      .forEach((bot) => bot.refine((b): b is BotRecord => b.botId === ev.botId))
      .modifyAll((bot) =>
        bot.status === nextStatus ? bot : { ...bot, status: nextStatus },
      )(next);
    if (isTerminal && next.coalesceArmed) {
      next = { ...next, coalesceArmed: false };
    }
  } else if (ev.kind === "worker_turn_event" && ev.jobId) {
    const payload = ev.payload as NormalizedEvent;

    next = Optic.id<WorkbenchState>()
      .key("jobDetailsById")
      .at(ev.jobId)
      .modify((detail) => {
        let liveSteps = detail.liveSteps;
        let liveAnswerText = detail.liveAnswerText;
        let isRunning = detail.isRunning;

        if (payload.kind === "reasoning" && payload.delta) {
          const stepId = payload.itemId || "thought";
          const idx = liveSteps.findIndex((s) => s.id === stepId);
          if (idx >= 0) {
            const existing = liveSteps[idx]!;
            const combined = `${existing.text ?? ""}${payload.delta}`;
            liveSteps = liveSteps.map((s, i) =>
              i === idx
                ? { ...s, title: combined.slice(0, 72), text: combined }
                : s,
            );
          } else {
            liveSteps = [
              ...liveSteps,
              {
                id: stepId,
                kind: "reasoning",
                title: payload.delta.slice(0, 72),
                text: payload.delta,
              },
            ];
          }
        } else if (payload.kind === "tool") {
          const key = payload.callId ?? payload.itemId;
          const step: WorkerLiveStep = {
            id: key,
            kind: "tool",
            title: `${payload.name ?? payload.toolType} (${payload.status})`,
            status: payload.status,
          };
          const idx = liveSteps.findIndex((s) => s.id === key);
          liveSteps =
            idx >= 0
              ? liveSteps.map((s, i) => (i === idx ? step : s))
              : [...liveSteps, step];
        } else if (payload.kind === "assistant_text" && payload.delta) {
          liveAnswerText += payload.delta;
        } else if (payload.kind === "terminal" || payload.kind === "error") {
          isRunning = false;
        }

        if (
          isRunning === detail.isRunning &&
          liveSteps === detail.liveSteps &&
          liveAnswerText === detail.liveAnswerText
        ) {
          return detail;
        }
        return {
          ...detail,
          isRunning,
          liveSteps,
          liveAnswerText,
        };
      })(next);
  } else if (ev.kind === "job_lifecycle" && ev.jobId && isJsonObject(ev.payload)) {
    const nextStatus =
      typeof ev.payload.status === "string"
        ? (ev.payload.status as WorkerJobRecord["status"])
        : undefined;
    if (nextStatus) {
      next = Optic.id<WorkbenchState>()
        .key("jobs")
        .forEach((job) =>
          job.refine((j): j is WorkerJobRecord => j.jobId === ev.jobId),
        )
        .modifyAll((job) =>
          job.status === nextStatus ? job : { ...job, status: nextStatus },
        )(next);
    }
  } else if (ev.kind === "board_updated" && isJsonObject(ev.payload)) {
    const toRevision =
      typeof ev.payload.toRevision === "number"
        ? ev.payload.toRevision
        : undefined;
    if (toRevision !== undefined) {
      next = Optic.id<WorkbenchState>()
        .key("board")
        .refine((b): b is BoardWorkbenchView => b !== null)
        .modify((board) => {
          const prevRemote = board.remoteRevision ?? board.revision;
          return toRevision > prevRemote
            ? { ...board, remoteRevision: toRevision }
            : board;
        })(next);
    }
  } else if (ev.kind === "dream_completed" && isJsonObject(ev.payload)) {
    next = {
      ...next,
      dreamRunning: false,
      lastDreamOutcome: ev.payload,
      unconsumedFrictionCount: 0,
    };
  }

  return next;
}

export function reduceWorkbenchAction(
  state: WorkbenchState,
  action: WorkbenchAction,
): WorkbenchState {
  switch (action.type) {
    case "BOOTSTRAP_LOADED": {
      const payload = action.payload;
      const providers = extractProvidersMap(payload.providers, state.providers);
      const selectedBackend =
        payload.selectedBackend === "openai" ||
        payload.selectedBackend === "gemini"
          ? payload.selectedBackend
          : null;
      const preferredBackend = selectedBackend ?? state.preferredBackend;

      if (payload.migrationRequired === true) {
        return {
          ...state,
          connection: "migration_required",
          providers,
          preferredBackend,
          dataDirectory:
            typeof payload.dataDirectory === "string"
              ? payload.dataDirectory
              : state.dataDirectory,
        };
      }

      const nextBase: WorkbenchState = {
        ...state,
        connection: "live",
        providers,
        preferredBackend,
        dailyWorkerBudgetUsd:
          payload.dailyWorkerBudgetUsd === null ||
          typeof payload.dailyWorkerBudgetUsd === "number"
            ? payload.dailyWorkerBudgetUsd
            : state.dailyWorkerBudgetUsd,
      };
      return isJsonObject(payload.daemon)
        ? applyDaemonStatusPayload(nextBase, payload.daemon)
        : nextBase;
    }

    case "STREAM_HANDSHAKE_RECEIVED":
      return {
        ...state,
        bootId: action.bootId || state.bootId,
        ...(action.resetSeq ? { lastEventSeq: action.latestSeq } : {}),
      };

    case "CONNECTION_CHANGED":
      return { ...state, connection: action.status };

    case "SET_BANNER_ERROR":
      return { ...state, bannerError: action.message };

    case "STATUS_REFRESHED":
      return applyDaemonStatusPayload(state, action.payload);

    case "SELECT_BOT":
      return {
        ...state,
        selectedBotId: action.botId,
        coalesceArmed: false,
      };

    case "SET_PREFERRED_BACKEND":
      return { ...state, preferredBackend: action.backend };

    case "BOT_TIMELINE_LOADED": {
      const { timeline } = action;
      const botId = timeline.bot.botId;
      let pending = 0;
      let staged = 0;
      for (const sig of timeline.signals) {
        if (sig.status === "pending") pending += 1;
        else if (sig.status === "staged") staged += 1;
      }
      const existingIdx = state.bots.findIndex((b) => b.botId === botId);
      const bots =
        existingIdx >= 0
          ? state.bots.map((b, i) => (i === existingIdx ? timeline.bot : b))
          : [...state.bots, timeline.bot];

      return {
        ...state,
        bots,
        botSignalCounts: {
          ...state.botSignalCounts,
          [botId]: { pending, staged },
        },
        timelinesByBot: {
          ...state.timelinesByBot,
          [botId]: timeline,
        },
      };
    }

    case "BOT_LIVE_RUNNING_CHANGED": {
      const prevTimeline = state.timelinesByBot[action.botId];
      const prevLive = prevTimeline?.liveState;
      const isNewTurn =
        Boolean(action.turnId) &&
        Boolean(prevLive?.turnId) &&
        action.turnId !== prevLive?.turnId;
      const baseLive = isNewTurn ? undefined : prevLive;
      const nextInteraction = baseLive?.interactionIndex ?? 0;
      const nextVisibleChars =
        (baseLive?.visibleChars ?? 0) + (action.visibleCharsDelta ?? 0);
      const resolvedTurnId = action.turnId ?? baseLive?.turnId;
      let updatedTimeline: BotTimelineView | undefined;
      if (prevTimeline) {
        const { liveState: _old, ...rest } = prevTimeline;
        updatedTimeline = {
          ...rest,
          isRunning: action.isRunning,
          ...(action.isRunning
            ? {
                liveState: {
                  phase:
                    nextVisibleChars > 0
                      ? "STEP_STREAMING_TEXT"
                      : (baseLive?.phase ?? "STEP_QUEUED_OR_THINKING"),
                  interactionIndex: nextInteraction,
                  visibleChars: nextVisibleChars,
                  pendingSteerCount: baseLive?.pendingSteerCount ?? 0,
                  canCoalesce: nextInteraction === 0 && nextVisibleChars === 0,
                  ...(resolvedTurnId ? { turnId: resolvedTurnId } : {}),
                  ...(baseLive?.responseId
                    ? { responseId: baseLive.responseId }
                    : {}),
                },
              }
            : {}),
        };
      }
      return {
        ...state,
        bots: state.bots.map((b) =>
          b.botId === action.botId
            ? { ...b, status: action.isRunning ? "running" : "idle" }
            : b,
        ),
        ...(action.isRunning ? {} : { coalesceArmed: false }),
        ...(updatedTimeline
          ? {
              timelinesByBot: {
                ...state.timelinesByBot,
                [action.botId]: updatedTimeline,
              },
            }
          : {}),
      };
    }

    case "BOT_DIRECT_TURN_EVENT": {
      const prevTimeline = state.timelinesByBot[action.botId];
      if (!prevTimeline) return state;
      const prevLive = prevTimeline.liveState;
      if (state.connection === "live" && prevLive?.canCoalesce === false) {
        return state;
      }
      const nextLive = stepLiveTurnState(
        prevLive
          ? prevLive
          : action.turnId
            ? {
                phase: "STEP_QUEUED_OR_THINKING",
                interactionIndex: 0,
                visibleChars: 0,
                pendingSteerCount: 0,
                canCoalesce: true,
                turnId: action.turnId,
              }
            : undefined,
        action.event,
      );
      const isTerminal =
        action.event.kind === "terminal" || action.event.kind === "error";
      const { liveState: _old, ...rest } = prevTimeline;
      return {
        ...state,
        bots: state.bots.map((b) =>
          b.botId === action.botId
            ? { ...b, status: isTerminal ? "idle" : "running" }
            : b,
        ),
        ...(isTerminal ? { coalesceArmed: false } : {}),
        timelinesByBot: {
          ...state.timelinesByBot,
          [action.botId]: {
            ...rest,
            isRunning: !isTerminal,
            ...(nextLive ? { liveState: nextLive } : {}),
          },
        },
      };
    }

    case "SET_COALESCE_ARMED":
      return { ...state, coalesceArmed: action.armed };

    case "BOARD_LOADED": {
      const preserveDraft = state.board?.dirtyDraft;
      const preserveBaseRev = state.board?.draftBaseRevision;
      const maxRemote = Math.max(
        action.board.revision,
        state.board?.remoteRevision ?? 0,
      );
      return {
        ...state,
        board: {
          ...action.board,
          ...(maxRemote > action.board.revision
            ? { remoteRevision: maxRemote }
            : {}),
          ...(preserveDraft !== undefined
            ? {
                dirtyDraft: preserveDraft,
                draftBaseRevision:
                  preserveBaseRev ?? state.board?.revision ?? action.board.revision,
              }
            : {}),
        },
      };
    }

    case "BOARD_DRAFT_CHANGED": {
      if (!state.board) return state;
      const {
        dirtyDraft: _prevDraft,
        draftBaseRevision: prevBaseRev,
        ...rest
      } = state.board;
      if (action.draft === undefined) {
        return { ...state, board: rest };
      }
      return {
        ...state,
        board: {
          ...rest,
          dirtyDraft: action.draft,
          draftBaseRevision: prevBaseRev ?? state.board.revision,
        },
      };
    }

    case "BOARD_CONFLICT_CHANGED": {
      if (!state.board) return state;
      const { conflict: _prev, ...rest } = state.board;
      return {
        ...state,
        board:
          action.conflict === undefined
            ? rest
            : { ...rest, conflict: action.conflict },
      };
    }

    case "JOBS_LOADED": {
      let selectedJobId = state.selectedJobId;
      if (
        selectedJobId &&
        !action.jobs.some((j) => j.jobId === selectedJobId)
      ) {
        selectedJobId = action.jobs[0]?.jobId ?? null;
      } else if (!selectedJobId && action.jobs.length > 0) {
        selectedJobId = action.jobs[0]!.jobId;
      }
      return {
        ...state,
        jobs: action.jobs,
        selectedJobId,
      };
    }

    case "SELECT_JOB":
      return { ...state, selectedJobId: action.jobId };

    case "SET_JOB_FILTER":
      return { ...state, jobFilter: action.filter };

    case "JOB_DETAIL_LOADED": {
      const prev = state.jobDetailsById[action.detail.job.jobId];
      return {
        ...state,
        jobs: state.jobs.some((j) => j.jobId === action.detail.job.jobId)
          ? state.jobs.map((j) =>
              j.jobId === action.detail.job.jobId ? action.detail.job : j,
            )
          : [action.detail.job, ...state.jobs],
        jobDetailsById: {
          ...state.jobDetailsById,
          [action.detail.job.jobId]: {
            ...action.detail,
            liveSteps: action.detail.isRunning
              ? (prev?.liveSteps ?? [])
              : [],
            liveAnswerText: action.detail.isRunning
              ? (prev?.liveAnswerText ?? "")
              : "",
          },
        },
      };
    }

    case "MEMORY_INDEX_LOADED":
      return { ...state, memoryIndex: action.index };

    case "MEMORY_FILE_LOADED":
      return { ...state, memoryActiveFile: action.file };

    case "MEMORY_SEARCH_LOADED":
      return { ...state, memorySearchHits: action.hits };

    case "DREAM_STATE_CHANGED":
      return {
        ...state,
        dreamRunning: action.running,
        ...(action.outcome !== undefined
          ? { lastDreamOutcome: action.outcome, unconsumedFrictionCount: 0 }
          : {}),
      };

    case "CONTEXT_REPORT_LOADED":
      return {
        ...state,
        contextReport: action.report,
        contextTargetId: action.targetId,
      };

    case "TOGGLE_PANE": {
      if (action.pane === "left") {
        return {
          ...state,
          leftCollapsed: action.collapsed ?? !state.leftCollapsed,
        };
      }
      return {
        ...state,
        rightCollapsed: action.collapsed ?? !state.rightCollapsed,
      };
    }

    case "SET_RIGHT_TAB":
      return {
        ...state,
        rightCollapsed: false,
        rightTab: action.tab,
      };

    case "SET_MODAL":
      return { ...state, activeModal: action.modal };

    case "SET_RECALL_DRAWER":
      return { ...state, recallDrawer: action.drawer };

    case "KERNEL_EVENT_RECEIVED":
      return reduceKernelEvent(state, action.event);
  }
}

export function resolveComposerSubmitGear(options: {
  readonly coalesceArmed: boolean;
  readonly isBotRunning: boolean;
  readonly liveState?: LiveTurnState;
  readonly modKey: boolean;
}): Exclude<ComposerGearKind, "abort_turn"> {
  if (!options.isBotRunning) {
    return "say";
  }
  if (options.modKey) {
    return "preempt_step";
  }
  const canCoalesce =
    options.liveState?.canCoalesce ??
    ((options.liveState?.interactionIndex ?? 0) === 0 &&
      (options.liveState?.visibleChars ?? 0) === 0);
  if (options.coalesceArmed && canCoalesce) {
    return "coalesce";
  }
  return "steer";
}

export interface WorkbenchStore {
  dispatch(action: WorkbenchAction): WorkbenchState;
  getState(): WorkbenchState;
  subscribe(
    listener: (state: WorkbenchState, action: WorkbenchAction) => void,
  ): () => void;
}

export function createWorkbenchStore(
  initialState: WorkbenchState = createInitialWorkbenchState(),
): WorkbenchStore {
  let current = initialState;
  const listeners = new Set<
    (state: WorkbenchState, action: WorkbenchAction) => void
  >();

  return {
    getState: () => current,
    dispatch(action) {
      const next = reduceWorkbenchAction(current, action);
      if (next !== current) {
        current = next;
        for (const listener of [...listeners]) {
          listener(current, action);
        }
      }
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
