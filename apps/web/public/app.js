import { createWorkbenchApiClient } from "../dist/workbench-client.js";
import {
  createInitialWorkbenchState,
  createWorkbenchStore,
} from "../dist/workbench-store.js";
import { createCenterPaneController } from "./center-pane.js";
import { createLeftRailController } from "./left-rail.js";
import { createRecallDrawerController } from "./recall-drawer.js";
import { createRightWorkbenchController } from "./right-workbench.js";
import { createTooltipController } from "./tooltip.js";

const SELECTED_BOT_KEY = "mas-chat.v4.selected-bot";
const RIGHT_COLLAPSED_KEY = "mas-chat.v4.right-collapsed";

function readStoredBool(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {}
  return fallback;
}

function readStoredString(key) {
  try {
    return localStorage.getItem(key) || null;
  } catch {
    return null;
  }
}

const elements = {
  appFrame: document.querySelector("#app-frame"),
  connDot: document.querySelector("#wb-conn-dot"),
  themeToggle: document.querySelector("#theme-toggle"),
  sidebarToggle: document.querySelector("#sidebar-toggle"),
  sidebarOpen: document.querySelector("#sidebar-open"),
  sidebarBackdrop: document.querySelector("#sidebar-backdrop"),
  newBotBtn: document.querySelector("#new-bot-btn"),
  botList: document.querySelector("#bot-list"),
  selectedBotTools: document.querySelector("#selected-bot-tools"),
  signalTrayWrap: document.querySelector("#signal-tray-wrap"),
  signalTrayTitle: document.querySelector("#signal-tray-title"),
  signalTray: document.querySelector("#signal-tray"),
  rolloverBtn: document.querySelector("#rollover-btn"),
  inspectBotBtn: document.querySelector("#inspect-bot-btn"),

  topBotTitle: document.querySelector("#top-bot-title"),
  topBotMeta: document.querySelector("#top-bot-meta"),
  topReviewBtn: document.querySelector("#top-review-btn"),
  topWaterLevelBtn: document.querySelector("#top-waterlevel-btn"),
  rightToggleBtn: document.querySelector("#right-toggle-btn"),

  bannerError: document.querySelector("#wb-banner-error"),
  bannerErrorText: document.querySelector("#wb-banner-error-text"),
  bannerErrorClose: document.querySelector("#wb-banner-error-close"),

  messages: document.querySelector("#messages"),
  scrollBottom: document.querySelector("#scroll-bottom"),
  duplexBar: document.querySelector("#duplex-bar"),
  gearCoalesceBtn: document.querySelector("#gear-coalesce-btn"),
  gearSteerBtn: document.querySelector("#gear-steer-btn"),
  gearPreemptBtn: document.querySelector("#gear-preempt-btn"),
  composer: document.querySelector("#composer"),
  prompt: document.querySelector("#prompt"),
  send: document.querySelector("#send"),
  stop: document.querySelector("#stop"),

  rightCloseBtn: document.querySelector("#right-close-btn"),
  tabButtons: [...document.querySelectorAll(".wb-tab-btn[data-tab]")],
  boardPane: document.querySelector("#wb-pane-board"),
  jobsPane: document.querySelector("#wb-pane-jobs"),
  memoryPane: document.querySelector("#wb-pane-memory"),
  billingPane: document.querySelector("#wb-pane-billing"),

  modalBackdrop: document.querySelector("#wb-modal-backdrop"),
  modalHost: document.querySelector("#wb-modal-host"),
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

let bannerTimer = null;
function reportError(message) {
  if (!message) return;
  clearTimeout(bannerTimer);
  store.dispatch({ type: "SET_BANNER_ERROR", message: String(message) });
  bannerTimer = setTimeout(() => {
    store.dispatch({ type: "SET_BANNER_ERROR", message: null });
  }, 7_000);
}

elements.bannerErrorClose.addEventListener("click", () => {
  clearTimeout(bannerTimer);
  store.dispatch({ type: "SET_BANNER_ERROR", message: null });
});

const recallDrawer = createRecallDrawerController({ store, api, tooltip });

async function refreshStatus() {
  if (store.getState().connection === "migration_required") return;
  const status = await api.requestJson("/api/status");
  store.dispatch({ type: "STATUS_REFRESHED", payload: status });
}

async function loadBotTimeline(botId) {
  if (!botId || store.getState().connection === "migration_required") return;
  try {
    const res = await api.requestJson(
      `/api/bots/${encodeURIComponent(botId)}/timeline`,
    );
    if (res.bot) {
      store.dispatch({
        type: "BOT_TIMELINE_LOADED",
        timeline: {
          bot: res.bot,
          isRunning: res.isRunning === true,
          ...(res.liveState ? { liveState: res.liveState } : {}),
          totalEpochCount: Number(res.totalEpochCount ?? 0),
          epochs: Array.isArray(res.epochs) ? res.epochs : [],
          signals: Array.isArray(res.signals) ? res.signals : [],
          loadedAt: Date.now(),
        },
      });
    }
  } catch (error) {
    if (error?.status === 404) {
      store.dispatch({ type: "SELECT_BOT", botId: null });
      return;
    }
    reportError(error instanceof Error ? error.message : String(error));
  }
}

async function selectBot(botId) {
  store.dispatch({ type: "SELECT_BOT", botId });
  try {
    if (botId) localStorage.setItem(SELECTED_BOT_KEY, botId);
    else localStorage.removeItem(SELECTED_BOT_KEY);
  } catch {}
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
  onInspectBotContext: (botId) => void rightWorkbench.inspectContextTarget(botId),
  reportError,
});

let stopMultiplexedSse = null;

async function handleRunMigration() {
  const res = await api.requestJson("/api/workbench/migrate", {
    method: "POST",
    body: {},
  });
  store.dispatch({
    type: "BOOTSTRAP_LOADED",
    payload: {
      migrationRequired: false,
      daemon: res.daemon,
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
      await Promise.all([
        rightWorkbench.loadJobs(),
        store.getState().selectedBotId
          ? loadBotTimeline(store.getState().selectedBotId)
          : Promise.resolve(),
      ]);
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  },
  onInspectBotContext: (botId) => void rightWorkbench.inspectContextTarget(botId),
  onRunMigration: handleRunMigration,
  reportError,
});

let lastModal = null;
store.subscribe((state) => {
  try {
    localStorage.setItem(RIGHT_COLLAPSED_KEY, String(state.rightCollapsed));
  } catch {}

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

async function activateLiveWorkbench() {
  stopMultiplexedSse?.();
  stopMultiplexedSse = api.connectMultiplexedEvents({
    getLastSeq: () => store.getState().lastEventSeq,
    onConnectionState: (connState) => {
      store.dispatch({ type: "CONNECTION_CHANGED", status: connState });
    },
    onEvent: (ev) => {
      store.dispatch({ type: "KERNEL_EVENT_RECEIVED", event: ev });
      if (
        (ev.kind === "signal_enqueued" || ev.kind === "epoch_rolled_over") &&
        ev.botId === store.getState().selectedBotId
      ) {
        void loadBotTimeline(ev.botId);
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

async function bootWorkbench() {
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
