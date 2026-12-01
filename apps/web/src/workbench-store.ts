import { Match } from "effect";
import {
  CellState,
  isJsonObject,
  omitUndefined,
  type BackendProvider,
  type BoardSnapshotDto,
  type JsonObject,
  type ProjectedTurn,
  type SessionContextInspection,
  type ThreadSummarySnapshot,
  type TurnStreamDeltaPayload,
  type UsageSummaryDto,
  type WorkspaceEvent,
} from "@mas-chat/protocol";

export type RightWorkbenchTab = "board" | "memory" | "billing";

export type WorkbenchConnectionStatus =
  | "connecting"
  | "live"
  | "reconnecting"
  | "error";

export interface ProviderSummaryView {
  readonly apiKeyConfigured: boolean;
  readonly model: string;
  readonly provider: BackendProvider;
}

export interface LiveToolDeltaView {
  readonly callId: string;
  readonly phase: "started" | "subcall" | "completed";
  readonly summary?: string;
  readonly toolName: string;
}

export interface LiveStreamingTurn {
  readonly commentaryText: string;
  readonly finalText: string;
  readonly reasoningText: string;
  readonly tools: readonly LiveToolDeltaView[];
  readonly turnId: string;
}

export interface ThreadDetailView {
  readonly activeTurnId?: string;
  readonly liveTurn?: LiveStreamingTurn;
  readonly loadedAt: number;
  readonly turns: readonly ProjectedTurn[];
}

export interface BoardConflictView {
  readonly conflicts: readonly JsonObject[];
  readonly headContent: string;
  readonly headRevision: number;
  readonly message: string;
}

export interface BoardWorkbenchView extends BoardSnapshotDto {
  readonly conflict?: BoardConflictView;
  readonly dirtyDraft?: string;
  /** Frozen CAS base revision captured when editing started, immune to remote updates. */
  readonly draftBaseRevision?: number;
  readonly remoteRevision?: number;
}

export interface RecallDrawerState {
  readonly chunks: readonly JsonObject[];
  readonly error?: string;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly nextOffset?: number;
  readonly ref: string;
}

export interface WorkbenchState {
  readonly activeModal: null | { readonly kind: "create_thread" };
  readonly bannerError: string | null;
  readonly board: BoardWorkbenchView | null;
  readonly bootId: string | null;
  readonly coalesceArmed: boolean;
  readonly connection: WorkbenchConnectionStatus;
  readonly contextReport: SessionContextInspection | null;
  readonly contextTargetId: string | null;
  readonly dailySubagentBudgetUsd: number | null;
  readonly dataDirectory: string;
  readonly detailsByThread: Readonly<Record<string, ThreadDetailView>>;
  readonly foldTriggerChars: number | null;
  readonly frameCeilingChars: number;
  readonly lastEventSeq: number;
  readonly leftCollapsed: boolean;
  readonly memoryActiveFile: {
    readonly content: string;
    readonly path: string;
    readonly totalLines: number;
  } | null;
  readonly memoryIndex: JsonObject | null;
  readonly memorySearchHits: readonly JsonObject[] | null;
  readonly preferredBackend: BackendProvider | null;
  readonly providers: Readonly<Record<BackendProvider, ProviderSummaryView>>;
  readonly recallDrawer: RecallDrawerState | null;
  readonly rightCollapsed: boolean;
  readonly rightTab: RightWorkbenchTab;
  readonly rolloverNextSubmit: boolean;
  readonly selectedThreadId: string | null;
  readonly threads: readonly ThreadSummarySnapshot[];
  readonly unconsumedFrictionCount: number;
  readonly usage: UsageSummaryDto | null;
}

export type WorkbenchAction =
  | { readonly payload: JsonObject; readonly type: "BOOTSTRAP_LOADED" }
  | {
      readonly bootId: string;
      readonly latestSeq: number;
      readonly resetSeq: boolean;
      readonly type: "STREAM_HANDSHAKE_RECEIVED";
    }
  | { readonly status: WorkbenchConnectionStatus; readonly type: "CONNECTION_CHANGED" }
  | { readonly message: string | null; readonly type: "SET_BANNER_ERROR" }
  | { readonly payload: JsonObject; readonly type: "STATUS_REFRESHED" }
  | { readonly threadId: string | null; readonly type: "SELECT_THREAD" }
  | { readonly backend: BackendProvider | null; readonly type: "SET_PREFERRED_BACKEND" }
  | {
      readonly activeTurnId?: string;
      readonly thread: ThreadSummarySnapshot;
      readonly turns: readonly ProjectedTurn[];
      readonly type: "THREAD_DETAIL_LOADED";
    }
  | { readonly armed: boolean; readonly type: "SET_COALESCE_ARMED" }
  | { readonly armed: boolean; readonly type: "SET_ROLLOVER_NEXT" }
  | { readonly board: BoardSnapshotDto; readonly type: "BOARD_LOADED" }
  | { readonly draft: string | undefined; readonly type: "BOARD_DRAFT_CHANGED" }
  | { readonly conflict: BoardConflictView | undefined; readonly type: "BOARD_CONFLICT_CHANGED" }
  | { readonly index: JsonObject; readonly type: "MEMORY_INDEX_LOADED" }
  | { readonly file: WorkbenchState["memoryActiveFile"]; readonly type: "MEMORY_FILE_LOADED" }
  | { readonly hits: readonly JsonObject[] | null; readonly type: "MEMORY_SEARCH_LOADED" }
  | {
      readonly report: SessionContextInspection | null;
      readonly targetId: string | null;
      readonly type: "CONTEXT_REPORT_LOADED";
    }
  | { readonly drawer: RecallDrawerState | null; readonly type: "SET_RECALL_DRAWER" }
  | { readonly tab: RightWorkbenchTab; readonly type: "SET_RIGHT_TAB" }
  | { readonly collapsed: boolean; readonly type: "SET_LEFT_COLLAPSED" }
  | { readonly collapsed: boolean; readonly type: "SET_RIGHT_COLLAPSED" }
  | { readonly modal: WorkbenchState["activeModal"]; readonly type: "SET_MODAL" }
  | { readonly event: WorkspaceEvent; readonly type: "WORKSPACE_EVENT_RECEIVED" };

function defaultProviders(): Readonly<Record<BackendProvider, ProviderSummaryView>> {
  return {
    openai: { provider: "openai", model: "gpt-5.4", apiKeyConfigured: false },
    gemini: {
      provider: "gemini",
      model: "gemini-3.1-pro-preview",
      apiKeyConfigured: false,
    },
  };
}

export function createInitialWorkbenchState(
  overrides: Partial<WorkbenchState> = {},
): WorkbenchState {
  return {
    connection: "connecting",
    bootId: null,
    lastEventSeq: 0,
    bannerError: null,
    dataDirectory: "",
    providers: defaultProviders(),
    preferredBackend: null,
    dailySubagentBudgetUsd: null,
    foldTriggerChars: 180_000,
    frameCeilingChars: 240_000,
    unconsumedFrictionCount: 0,
    threads: [],
    selectedThreadId: null,
    detailsByThread: {},
    coalesceArmed: false,
    rolloverNextSubmit: false,
    board: null,
    memoryIndex: null,
    memoryActiveFile: null,
    memorySearchHits: null,
    usage: null,
    contextReport: null,
    contextTargetId: null,
    recallDrawer: null,
    rightTab: "board",
    leftCollapsed: false,
    rightCollapsed: false,
    activeModal: null,
    ...overrides,
  };
}

function parseProvidersFromPayload(
  raw: unknown,
  fallback: Readonly<Record<BackendProvider, ProviderSummaryView>>,
): Readonly<Record<BackendProvider, ProviderSummaryView>> {
  if (!isJsonObject(raw)) return fallback;
  const parseOne = (provider: BackendProvider): ProviderSummaryView => {
    const entry = raw[provider];
    if (!isJsonObject(entry)) return fallback[provider];
    return {
      provider,
      model:
        typeof entry.model === "string" ? entry.model : fallback[provider].model,
      apiKeyConfigured: Boolean(entry.apiKeyConfigured),
    };
  };
  return { openai: parseOne("openai"), gemini: parseOne("gemini") };
}

function upsertThread(
  threads: readonly ThreadSummarySnapshot[],
  next: ThreadSummarySnapshot,
): ThreadSummarySnapshot[] {
  const idx = threads.findIndex((t) => t.threadId === next.threadId);
  if (idx < 0) return [next, ...threads];
  const copy = [...threads];
  copy[idx] = next;
  return copy;
}

function applyDeltaToLiveTurn(
  existing: LiveStreamingTurn | undefined,
  turnId: string,
  delta: TurnStreamDeltaPayload,
): LiveStreamingTurn {
  const base: LiveStreamingTurn =
    existing && existing.turnId === turnId
      ? existing
      : {
          turnId,
          reasoningText: "",
          commentaryText: "",
          finalText: "",
          tools: [],
        };
  return Match.value(delta).pipe(
    Match.tagsExhaustive({
      Reasoning: ({ text }) => ({
        ...base,
        reasoningText: `${base.reasoningText}${text}`,
      }),
      AssistantText: ({ phase, text }) =>
        phase === "commentary"
          ? { ...base, commentaryText: `${base.commentaryText}${text}` }
          : { ...base, finalText: `${base.finalText}${text}` },
      ToolActivity: ({ callId, phase, summary, toolName }) => {
        const entry: LiveToolDeltaView = omitUndefined({
          callId,
          toolName,
          phase,
          summary,
        });
        const idx = base.tools.findIndex((t) => t.callId === callId);
        const tools =
          idx < 0
            ? [...base.tools, entry]
            : base.tools.map((t, i) => (i === idx ? entry : t));
        return { ...base, tools };
      },
    }),
  );
}

function applyDaemonStatus(
  state: WorkbenchState,
  daemon: JsonObject,
): WorkbenchState {
  const threads = Array.isArray(daemon.threads)
    ? (daemon.threads as unknown as ThreadSummarySnapshot[])
    : state.threads;
  const cursor = isJsonObject(daemon.cursor) ? daemon.cursor : undefined;
  const latestSeq =
    typeof cursor?.latestSeq === "number" ? cursor.latestSeq : state.lastEventSeq;
  const bootId =
    typeof cursor?.bootId === "string" ? cursor.bootId : state.bootId;
  const usage = isJsonObject(daemon.usage)
    ? (daemon.usage as unknown as UsageSummaryDto)
    : state.usage;

  const selectedExists =
    state.selectedThreadId !== null &&
    threads.some((t) => t.threadId === state.selectedThreadId);
  const selectedThreadId = selectedExists
    ? state.selectedThreadId
    : (threads.find((t) => t.parentThreadId === null && !CellState.$is("Archived")(t.state))
        ?.threadId ??
      threads[0]?.threadId ??
      null);

  return {
    ...state,
    bootId,
    lastEventSeq: Math.max(state.lastEventSeq, latestSeq),
    dataDirectory:
      typeof daemon.dataDirectory === "string"
        ? daemon.dataDirectory
        : state.dataDirectory,
    dailySubagentBudgetUsd:
      typeof daemon.dailySubagentBudgetUsd === "number" ||
      daemon.dailySubagentBudgetUsd === null
        ? daemon.dailySubagentBudgetUsd
        : state.dailySubagentBudgetUsd,
    foldTriggerChars:
      typeof daemon.foldTriggerChars === "number" ||
      daemon.foldTriggerChars === null
        ? daemon.foldTriggerChars
        : state.foldTriggerChars,
    frameCeilingChars:
      typeof daemon.frameCeilingChars === "number"
        ? daemon.frameCeilingChars
        : state.frameCeilingChars,
    unconsumedFrictionCount:
      typeof daemon.unconsumedFrictionCount === "number"
        ? daemon.unconsumedFrictionCount
        : state.unconsumedFrictionCount,
    threads,
    selectedThreadId,
    usage,
  };
}

function applyWorkspaceEvent(
  state: WorkbenchState,
  ev: WorkspaceEvent,
): WorkbenchState {
  return Match.value(ev).pipe(
    Match.tagsExhaustive({
      ThreadStateChanged: ({ seq, thread }) => {
        if (seq <= state.lastEventSeq) return state;
        const threads = upsertThread(state.threads, thread);
        const existing = state.detailsByThread[thread.threadId];
        const clearLive =
          existing?.liveTurn !== undefined &&
          !CellState.$is("Running")(thread.state);
        const nextDetail: ThreadDetailView | undefined =
          existing && clearLive
            ? omitUndefined({
                turns: existing.turns,
                loadedAt: existing.loadedAt,
                activeTurnId: undefined,
                liveTurn: undefined,
              })
            : existing;
        return {
          ...state,
          lastEventSeq: seq,
          threads,
          selectedThreadId: state.selectedThreadId ?? thread.threadId,
          ...(nextDetail
            ? {
                detailsByThread: {
                  ...state.detailsByThread,
                  [thread.threadId]: nextDetail,
                },
              }
            : {}),
        };
      },

      TurnStreamDelta: ({ delta, threadId, turnId }) => {
        const existing = state.detailsByThread[threadId] ?? {
          turns: [],
          loadedAt: Date.now(),
        };
        const nextLive = applyDeltaToLiveTurn(existing.liveTurn, turnId, delta);
        return {
          ...state,
          detailsByThread: {
            ...state.detailsByThread,
            [threadId]: {
              ...existing,
              activeTurnId: turnId,
              liveTurn: nextLive,
            },
          },
        };
      },

      TurnCommitted: ({ seq, threadId, turn }) => {
        if (seq <= state.lastEventSeq) return state;
        const existing = state.detailsByThread[threadId] ?? {
          turns: [],
          loadedAt: Date.now(),
        };
        const idx = existing.turns.findIndex((t) => t.turnId === turn.turnId);
        const turns =
          idx < 0
            ? [...existing.turns, turn]
            : existing.turns.map((t, i) => (i === idx ? turn : t));
        return {
          ...state,
          lastEventSeq: seq,
          detailsByThread: {
            ...state.detailsByThread,
            [threadId]: {
              turns,
              loadedAt: Date.now(),
            },
          },
        };
      },

      WorkspaceResourceChanged: ({ resource, revisionOrId, seq }) => {
        if (seq <= state.lastEventSeq) return state;
        if (resource === "board" && state.board && typeof revisionOrId === "number") {
          return {
            ...state,
            lastEventSeq: seq,
            board: { ...state.board, remoteRevision: revisionOrId },
          };
        }
        return { ...state, lastEventSeq: seq };
      },
    }),
  );
}

export function workbenchReducer(
  state: WorkbenchState,
  action: WorkbenchAction,
): WorkbenchState {
  switch (action.type) {
    case "BOOTSTRAP_LOADED": {
      const p = action.payload;
      const providers = parseProvidersFromPayload(p.providers, state.providers);
      const preferredBackend =
        p.selectedBackend === "openai" || p.selectedBackend === "gemini"
          ? p.selectedBackend
          : state.preferredBackend;
      const base: WorkbenchState = {
        ...state,
        providers,
        preferredBackend,
        connection: "live",
        bannerError: null,
      };
      return isJsonObject(p.daemon) ? applyDaemonStatus(base, p.daemon) : base;
    }

    case "STREAM_HANDSHAKE_RECEIVED":
      return {
        ...state,
        bootId: action.bootId || state.bootId,
        lastEventSeq: action.resetSeq
          ? action.latestSeq
          : Math.max(state.lastEventSeq, action.latestSeq),
      };

    case "CONNECTION_CHANGED":
      return { ...state, connection: action.status };

    case "SET_BANNER_ERROR":
      return { ...state, bannerError: action.message };

    case "STATUS_REFRESHED":
      return applyDaemonStatus(state, action.payload);

    case "SELECT_THREAD":
      return {
        ...state,
        selectedThreadId: action.threadId,
        coalesceArmed: false,
        rolloverNextSubmit: false,
      };

    case "SET_PREFERRED_BACKEND":
      return { ...state, preferredBackend: action.backend };

    case "THREAD_DETAIL_LOADED": {
      const existing = state.detailsByThread[action.thread.threadId];
      const keepLive =
        existing?.liveTurn &&
        CellState.$is("Running")(action.thread.state) &&
        !action.turns.some((t) => t.turnId === existing.liveTurn!.turnId)
          ? existing.liveTurn
          : undefined;
      return {
        ...state,
        threads: upsertThread(state.threads, action.thread),
        detailsByThread: {
          ...state.detailsByThread,
          [action.thread.threadId]: omitUndefined({
            turns: action.turns,
            activeTurnId: action.activeTurnId,
            liveTurn: keepLive,
            loadedAt: Date.now(),
          }),
        },
      };
    }

    case "SET_COALESCE_ARMED":
      return { ...state, coalesceArmed: action.armed };

    case "SET_ROLLOVER_NEXT":
      return { ...state, rolloverNextSubmit: action.armed };

    case "BOARD_LOADED": {
      const prev = state.board;
      const preserveDraft = prev?.dirtyDraft !== undefined;
      return {
        ...state,
        board: omitUndefined({
          ...action.board,
          remoteRevision: action.board.revision,
          dirtyDraft: preserveDraft ? prev.dirtyDraft : undefined,
          draftBaseRevision: preserveDraft ? prev.draftBaseRevision : undefined,
          conflict: preserveDraft ? prev.conflict : undefined,
        }),
      };
    }

    case "BOARD_DRAFT_CHANGED": {
      if (!state.board) return state;
      const isClearing = action.draft === undefined;
      return {
        ...state,
        board: omitUndefined({
          revision: state.board.revision,
          updatedAt: state.board.updatedAt,
          lineCount: state.board.lineCount,
          byteLength: state.board.byteLength,
          content: state.board.content,
          sections: state.board.sections,
          remoteRevision: state.board.remoteRevision,
          dirtyDraft: action.draft,
          draftBaseRevision: isClearing
            ? undefined
            : (state.board.draftBaseRevision ?? state.board.revision),
          conflict: isClearing ? undefined : state.board.conflict,
        }),
      };
    }

    case "BOARD_CONFLICT_CHANGED": {
      if (!state.board) return state;
      return {
        ...state,
        board: omitUndefined({
          ...state.board,
          conflict: action.conflict,
        }),
      };
    }

    case "MEMORY_INDEX_LOADED":
      return { ...state, memoryIndex: action.index };

    case "MEMORY_FILE_LOADED":
      return { ...state, memoryActiveFile: action.file };

    case "MEMORY_SEARCH_LOADED":
      return { ...state, memorySearchHits: action.hits };

    case "CONTEXT_REPORT_LOADED":
      return {
        ...state,
        contextReport: action.report,
        contextTargetId: action.targetId,
      };

    case "SET_RECALL_DRAWER":
      return { ...state, recallDrawer: action.drawer };

    case "SET_RIGHT_TAB":
      return { ...state, rightTab: action.tab };

    case "SET_LEFT_COLLAPSED":
      return { ...state, leftCollapsed: action.collapsed };

    case "SET_RIGHT_COLLAPSED":
      return { ...state, rightCollapsed: action.collapsed };

    case "SET_MODAL":
      return { ...state, activeModal: action.modal };

    case "WORKSPACE_EVENT_RECEIVED":
      return applyWorkspaceEvent(state, action.event);
  }
}

export interface WorkbenchStore {
  dispatch(action: WorkbenchAction): void;
  getState(): WorkbenchState;
  subscribe(listener: (state: WorkbenchState, prev: WorkbenchState) => void): () => void;
}

export function createWorkbenchStore(
  initialState: WorkbenchState = createInitialWorkbenchState(),
): WorkbenchStore {
  let state = initialState;
  const listeners = new Set<
    (next: WorkbenchState, prev: WorkbenchState) => void
  >();
  return {
    getState: () => state,
    dispatch(action) {
      const prev = state;
      const next = workbenchReducer(prev, action);
      if (next === prev) return;
      state = next;
      for (const listener of listeners) {
        listener(next, prev);
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
