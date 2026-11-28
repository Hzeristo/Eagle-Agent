import {
  isJsonObject,
  type LiveTurnState,
  type NormalizedEvent,
} from "@mas-chat/protocol";
import type { BotRecord, SignalRecord } from "@mas-chat/storage";
import { createWorkbenchApiClient } from "../workbench-client.js";
import {
  createInitialWorkbenchState,
  createWorkbenchStore,
  type EpochTimelineBlock,
  type WorkbenchState,
} from "../workbench-store.js";
import { createCenterPaneController } from "./center-pane.js";
import type { WorkbenchElements } from "./dom-types.js";
import { createLeftRailController } from "./left-rail.js";
import { createRecallDrawerController } from "./recall-drawer.js";
import { createRightWorkbenchController } from "./right-workbench.js";
import { createTooltipController } from "./tooltip.js";

const SELECTED_BOT_KEY = "mas-chat.v4.selected-bot";
const RIGHT_COLLAPSED_KEY = "mas-chat.v4.right-collapsed";

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    /* ignore storage restrictions */
  }
  return fallback;
}

function readStoredString(key: string): string | null {
  try {
    return localStorage.getItem(key) || null;
  } catch {
    return null;
  }
}

function reqEl<T extends HTMLElement = HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) {
    throw new Error(`Required Workbench DOM node '${selector}' is missing`);
  }
  return el;
}

const elements: WorkbenchElements = {
  appFrame: reqEl("#app-frame"),
  connDot: reqEl("#wb-conn-dot"),
  themeToggle: reqEl<HTMLButtonElement>("#theme-toggle"),
  sidebarToggle: reqEl<HTMLButtonElement>("#sidebar-toggle"),
  sidebarOpen: reqEl<HTMLButtonElement>("#sidebar-open"),
  sidebarBackdrop: reqEl("#sidebar-backdrop"),
  newBotBtn: reqEl<HTMLButtonElement>("#new-bot-btn"),
  botList: reqEl("#bot-list"),
  selectedBotTools: reqEl("#selected-bot-tools"),
  signalTrayWrap: reqEl("#signal-tray-wrap"),
  signalTrayTitle: reqEl("#signal-tray-title"),
  signalTray: reqEl("#signal-tray"),
  rolloverBtn: reqEl<HTMLButtonElement>("#rollover-btn"),
  inspectBotBtn: reqEl<HTMLButtonElement>("#inspect-bot-btn"),

  topBotTitle: reqEl("#top-bot-title"),
  topBotMeta: reqEl("#top-bot-meta"),
  topReviewBtn: reqEl<HTMLButtonElement>("#top-review-btn"),
  topWaterLevelBtn: reqEl<HTMLButtonElement>("#top-waterlevel-btn"),
  rightToggleBtn: reqEl<HTMLButtonElement>("#right-toggle-btn"),

  bannerError: reqEl("#wb-banner-error"),
  bannerErrorText: reqEl("#wb-banner-error-text"),
  bannerErrorClose: reqEl<HTMLButtonElement>("#wb-banner-error-close"),

  messages: reqEl("#messages"),
  scrollBottom: reqEl<HTMLButtonElement>("#scroll-bottom"),
  duplexBar: reqEl("#duplex-bar"),
  gearCoalesceBtn: reqEl<HTMLButtonElement>("#gear-coalesce-btn"),
  gearSteerBtn: reqEl<HTMLButtonElement>("#gear-steer-btn"),
  gearPreemptBtn: reqEl<HTMLButtonElement>("#gear-preempt-btn"),
  composer: reqEl<HTMLFormElement>("#composer"),
  prompt: reqEl("#prompt"),
  send: reqEl<HTMLButtonElement>("#send"),
  stop: reqEl<HTMLButtonElement>("#stop"),

  rightCloseBtn: reqEl<HTMLButtonElement>("#right-close-btn"),
  tabButtons: [
    ...document.querySelectorAll<HTMLButtonElement>(".wb-tab-btn[data-tab]"),
  ],
  boardPane: reqEl("#wb-pane-board"),
  jobsPane: reqEl("#wb-pane-jobs"),
  memoryPane: reqEl("#wb-pane-memory"),
  billingPane: reqEl("#wb-pane-billing"),

  modalBackdrop: reqEl("#wb-modal-backdrop"),
  modalHost: reqEl("#wb-modal-host"),
};

const tooltip = createTooltipController(document);
const api = createWorkbenchApiClient();
const store = createWorkbenchStore(
  createInitialWorkbenchState({
    selectedBotId: readStoredString(SELECTED_BOT_KEY),
    rightCollapsed: readStoredBool(
      RIGHT_COLLAPSED_KEY,
      window.innerWidth < 1180,
    ),
  }),
);

let bannerTimer: ReturnType<typeof setTimeout> | null = null;
function reportError(message: string): void {
  if (!message) return;
  if (bannerTimer !== null) clearTimeout(bannerTimer);
  store.dispatch({ type: "SET_BANNER_ERROR", message: String(message) });
  bannerTimer = setTimeout(() => {
    store.dispatch({ type: "SET_BANNER_ERROR", message: null });
  }, 7_000);
}

elements.bannerErrorClose.addEventListener("click", () => {
  if (bannerTimer !== null) clearTimeout(bannerTimer);
  store.dispatch({ type: "SET_BANNER_ERROR", message: null });
});

const recallDrawer = createRecallDrawerController({ store, api, tooltip });

async function refreshStatus(): Promise<void> {
  if (store.getState().connection === "migration_required") return;
  const status = await api.requestJson("/api/status");
  store.dispatch({ type: "STATUS_REFRESHED", payload: status });
}

async function loadBotTimeline(botId: string): Promise<void> {
  if (!botId || store.getState().connection === "migration_required") return;
  try {
    const res = await api.requestJson(
      `/api/bots/${encodeURIComponent(botId)}/timeline`,
    );
    if (isJsonObject(res.bot)) {
      store.dispatch({
        type: "BOT_TIMELINE_LOADED",
        timeline: {
          bot: res.bot as unknown as BotRecord,
          isRunning: res.isRunning === true,
          ...(isJsonObject(res.liveState)
            ? { liveState: res.liveState as unknown as LiveTurnState }
            : {}),
          totalEpochCount: Number(res.totalEpochCount ?? 0),
          epochs: Array.isArray(res.epochs)
            ? (res.epochs as unknown as EpochTimelineBlock[])
            : [],
          signals: Array.isArray(res.signals)
            ? (res.signals as unknown as SignalRecord[])
            : [],
          loadedAt: Date.now(),
        },
      });
    }
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) {
      store.dispatch({ type: "SELECT_BOT", botId: null });
      return;
    }
    reportError(error instanceof Error ? error.message : String(error));
  }
}

async function selectBot(botId: string | null): Promise<void> {
  store.dispatch({ type: "SELECT_BOT", botId });
  try {
    if (botId) localStorage.setItem(SELECTED_BOT_KEY, botId);
    else localStorage.removeItem(SELECTED_BOT_KEY);
  } catch {
    /* ignore storage restrictions */
  }
  if (botId) {
    await loadBotTimeline(botId);
  }
}

const rightWorkbench = createRightWorkbenchController({
  elements,
  store,
  api,
  onOpenRef: (ref) => void recallDrawer.openRef(ref),
  onRefreshStatus: refreshStatus,
  reportError,
});

const leftRail = createLeftRailController({
  elements,
  store,
  api,
  onSelectBot: selectBot,
  onOpenRef: (ref) => void recallDrawer.openRef(ref),
  onInspectBotContext: (botId) =>
    void rightWorkbench.inspectContextTarget(botId),
  reportError,
});

let stopMultiplexedSse: (() => void) | null = null;

async function handleRunMigration(): Promise<void> {
  const res = await api.requestJson("/api/workbench/migrate", {
    method: "POST",
    body: {},
  });
  store.dispatch({
    type: "BOOTSTRAP_LOADED",
    payload: {
      migrationRequired: false,
      ...(isJsonObject(res.daemon) ? { daemon: res.daemon } : {}),
    },
  });
  await activateLiveWorkbench();
}

const centerPane = createCenterPaneController({
  elements,
  store,
  api,
  tooltip,
  onSelectBot: selectBot,
  onReloadBotTimeline: async (botId) => {
    await Promise.all([loadBotTimeline(botId), refreshStatus()]);
  },
  onOpenRef: (ref) => void recallDrawer.openRef(ref),
  onDispositionJob: async (jobId, disposition) => {
    try {
      await api.requestJson(
        `/api/jobs/${encodeURIComponent(jobId)}/disposition`,
        { method: "POST", body: { disposition } },
      );
      const selectedBotId = store.getState().selectedBotId;
      await Promise.all([
        rightWorkbench.loadJobs(),
        selectedBotId ? loadBotTimeline(selectedBotId) : Promise.resolve(),
      ]);
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  },
  onInspectBotContext: (botId) =>
    void rightWorkbench.inspectContextTarget(botId),
  onRunMigration: handleRunMigration,
  reportError,
});

let lastModal: WorkbenchState["activeModal"] = null;
store.subscribe((state) => {
  try {
    localStorage.setItem(RIGHT_COLLAPSED_KEY, String(state.rightCollapsed));
  } catch {
    /* ignore storage restrictions */
  }

  elements.bannerError.hidden = !state.bannerError;
  if (state.bannerError) {
    elements.bannerErrorText.textContent = state.bannerError;
  }

  if (state.activeModal !== lastModal) {
    lastModal = state.activeModal;
    const isOpen = state.activeModal !== null;
    elements.modalBackdrop.dataset.open = String(isOpen);
    if (!state.activeModal) {
      elements.modalHost.replaceChildren();
    } else if (state.activeModal.kind === "create_bot") {
      leftRail.renderCreateBotModal(elements.modalHost);
    } else if (state.activeModal.kind === "neutral_review") {
      centerPane.renderNeutralReviewModal(
        elements.modalHost,
        state.activeModal,
      );
    }
  }
});

elements.modalBackdrop.addEventListener("click", (ev) => {
  if (ev.target === elements.modalBackdrop) {
    store.dispatch({ type: "SET_MODAL", modal: null });
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape" && store.getState().activeModal !== null) {
    store.dispatch({ type: "SET_MODAL", modal: null });
  }
});

async function resyncAllSnapshots(): Promise<void> {
  try {
    await refreshStatus();
    const selectedBotId = store.getState().selectedBotId;
    await Promise.all([
      selectedBotId ? loadBotTimeline(selectedBotId) : Promise.resolve(),
      rightWorkbench.loadBoard(),
      rightWorkbench.loadJobs(),
      store.getState().rightTab === "memory"
        ? rightWorkbench.loadMemoryIndex()
        : Promise.resolve(),
    ]);
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error));
  }
}

async function activateLiveWorkbench(): Promise<void> {
  stopMultiplexedSse?.();
  stopMultiplexedSse = api.connectMultiplexedEvents({
    getKnownBootId: () => store.getState().bootId,
    getLastSeq: () => store.getState().lastEventSeq,
    onConnectionState: (connState) => {
      store.dispatch({ type: "CONNECTION_CHANGED", status: connState });
    },
    onHandshake: (hs) => {
      const knownBootId = store.getState().bootId;
      const bootChanged =
        Boolean(knownBootId) && Boolean(hs.bootId) && knownBootId !== hs.bootId;
      store.dispatch({
        type: "STREAM_HANDSHAKE_RECEIVED",
        bootId: hs.bootId,
        latestSeq: hs.latestSeq,
        resetSeq: bootChanged || hs.resetRequired,
      });
    },
    onResyncRequired: () => {
      void resyncAllSnapshots();
    },
    onEvent: (ev) => {
      store.dispatch({ type: "KERNEL_EVENT_RECEIVED", event: ev });

      if (ev.kind === "epoch_rolled_over" && ev.botId) {
        if (ev.botId === store.getState().selectedBotId) {
          void loadBotTimeline(ev.botId);
        }
        return;
      }

      if (ev.kind === "signal_enqueued" && ev.botId) {
        const sigStatus = isJsonObject(ev.payload)
          ? ev.payload.status
          : undefined;
        if (
          sigStatus !== "consumed" &&
          ev.botId === store.getState().selectedBotId
        ) {
          void loadBotTimeline(ev.botId);
        }
        return;
      }

      // Refresh background non-selected Bot timeline & ledger when its turn finishes (`P1-3`)!
      if (ev.kind === "bot_turn_event" && ev.botId) {
        const payload = ev.payload as NormalizedEvent;
        if (payload.kind === "terminal" || payload.kind === "error") {
          const isSelected = ev.botId === store.getState().selectedBotId;
          if (!isSelected && !centerPane.hasActiveDirectStream(ev.botId)) {
            void Promise.all([loadBotTimeline(ev.botId), refreshStatus()]);
          }
        }
      }
    },
  });

  const currentBotId = store.getState().selectedBotId;
  await Promise.all([
    currentBotId ? loadBotTimeline(currentBotId) : Promise.resolve(),
    rightWorkbench.loadBoard(),
    rightWorkbench.loadJobs(),
  ]);
  centerPane.focusPrompt();
}

async function bootWorkbench(): Promise<void> {
  try {
    const bootstrap = await api.requestJson("/api/workbench/bootstrap");
    store.dispatch({ type: "BOOTSTRAP_LOADED", payload: bootstrap });
    if (bootstrap.migrationRequired === true) {
      return;
    }
    await activateLiveWorkbench();
  } catch (error) {
    store.dispatch({ type: "CONNECTION_CHANGED", status: "error" });
    reportError(error instanceof Error ? error.message : String(error));
  }
}

void bootWorkbench();
