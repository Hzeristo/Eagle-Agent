import {
  isJsonObject,
  UserThreadCommand,
  WorkspaceEvent,
  type ProjectedTurn,
  type SessionContextInspection,
  type ThreadSummarySnapshot,
} from "@mas-chat/protocol";
import { createWorkbenchApiClient } from "../workbench-client.js";
import {
  createInitialWorkbenchState,
  createWorkbenchStore,
  type WorkbenchState,
} from "../workbench-store.js";
import { createCenterPaneController } from "./center-pane.js";
import type { WorkbenchElements } from "./dom-types.js";
import { createLeftRailController } from "./left-rail.js";
import { createRecallDrawerController } from "./recall-drawer.js";
import { createRightWorkbenchController } from "./right-workbench.js";
import { createTooltipController } from "./tooltip.js";

const SELECTED_THREAD_KEY = "mas-chat.v5.selected-thread";
const RIGHT_COLLAPSED_KEY = "mas-chat.v5.right-collapsed";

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
  newThreadBtn: reqEl<HTMLButtonElement>("#new-thread-btn"),
  threadList: reqEl("#thread-list"),
  selectedThreadTools: reqEl("#selected-thread-tools"),
  rolloverBtn: reqEl<HTMLButtonElement>("#rollover-btn"),
  inspectThreadBtn: reqEl<HTMLButtonElement>("#inspect-thread-btn"),
  archiveThreadBtn: reqEl<HTMLButtonElement>("#archive-thread-btn"),

  topThreadTitle: reqEl("#top-thread-title"),
  topThreadMeta: reqEl("#top-thread-meta"),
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
  memoryPane: reqEl("#wb-pane-memory"),
  billingPane: reqEl("#wb-pane-billing"),

  modalBackdrop: reqEl("#wb-modal-backdrop"),
  modalHost: reqEl("#wb-modal-host"),
};

const tooltip = createTooltipController(document);
const api = createWorkbenchApiClient();
const store = createWorkbenchStore(
  createInitialWorkbenchState({
    selectedThreadId: readStoredString(SELECTED_THREAD_KEY),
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

const recallDrawer = createRecallDrawerController({ api, store, tooltip });

async function loadThreadDetail(threadId: string): Promise<void> {
  try {
    const res = await api.requestJson(
      `/api/threads/${encodeURIComponent(threadId)}`,
    );
    if (!isJsonObject(res.thread)) return;
    store.dispatch({
      type: "THREAD_DETAIL_LOADED",
      thread: res.thread as unknown as ThreadSummarySnapshot,
      turns: Array.isArray(res.turns) ? (res.turns as unknown as ProjectedTurn[]) : [],
      ...(typeof res.activeTurnId === "string"
        ? { activeTurnId: res.activeTurnId }
        : {}),
    });
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error));
  }
}

async function selectThread(threadId: string): Promise<void> {
  store.dispatch({ type: "SELECT_THREAD", threadId });
  try {
    localStorage.setItem(SELECTED_THREAD_KEY, threadId);
  } catch {
    /* ignore */
  }
  await loadThreadDetail(threadId);
}

async function inspectThread(threadId: string): Promise<void> {
  try {
    const res = await api.requestJson(
      `/api/inspect/${encodeURIComponent(threadId)}`,
    );
    store.dispatch({
      type: "CONTEXT_REPORT_LOADED",
      targetId: threadId,
      report: (res.report as unknown as SessionContextInspection) ?? null,
    });
    store.dispatch({ type: "SET_RIGHT_TAB", tab: "billing" });
    store.dispatch({ type: "SET_RIGHT_COLLAPSED", collapsed: false });
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error));
  }
}

async function archiveThread(threadId: string): Promise<void> {
  try {
    await api.dispatchThreadCommand(
      threadId,
      UserThreadCommand.Archive({
        commandId: `cmd_arch_${Date.now().toString(36)}`,
        exitKind: "completed",
      }),
    );
  } catch (error) {
    reportError(error instanceof Error ? error.message : String(error));
  }
}

const leftRail = createLeftRailController({
  api,
  elements,
  store,
  onSelectThread: selectThread,
  onInspectThread: inspectThread,
  onArchiveThread: archiveThread,
  onReportError: reportError,
});

const centerPane = createCenterPaneController({
  api,
  elements,
  store,
  onInspectThread: inspectThread,
  onRecallRef: (ref) => void recallDrawer.openRef(ref),
  onReportError: reportError,
});

const rightWorkbench = createRightWorkbenchController({
  api,
  elements,
  store,
  onReportError: reportError,
});

function syncChrome(state: WorkbenchState): void {
  elements.appFrame.dataset.leftCollapsed = String(state.leftCollapsed);
  elements.appFrame.dataset.rightCollapsed = String(state.rightCollapsed);
  elements.sidebarOpen.dataset.visible = String(state.leftCollapsed);
  elements.bannerError.hidden = !state.bannerError;
  elements.bannerErrorText.textContent = state.bannerError ?? "";
}

store.subscribe((next) => {
  syncChrome(next);
  leftRail.render(next);
  centerPane.render(next);
  rightWorkbench.render(next);
});

elements.bannerErrorClose.addEventListener("click", () => {
  store.dispatch({ type: "SET_BANNER_ERROR", message: null });
});
elements.sidebarToggle.addEventListener("click", () => {
  store.dispatch({ type: "SET_LEFT_COLLAPSED", collapsed: true });
});
elements.sidebarOpen.addEventListener("click", () => {
  store.dispatch({ type: "SET_LEFT_COLLAPSED", collapsed: false });
});
elements.rightToggleBtn.addEventListener("click", () => {
  const next = !store.getState().rightCollapsed;
  store.dispatch({ type: "SET_RIGHT_COLLAPSED", collapsed: next });
  try {
    localStorage.setItem(RIGHT_COLLAPSED_KEY, String(next));
  } catch {
    /* ignore */
  }
});
elements.rightCloseBtn.addEventListener("click", () => {
  store.dispatch({ type: "SET_RIGHT_COLLAPSED", collapsed: true });
});

elements.themeToggle.addEventListener("click", () => {
  const cur = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = cur;
  try {
    localStorage.setItem("mas-chat-theme", cur);
  } catch {
    /* ignore */
  }
});

async function refreshAll(): Promise<void> {
  const status = await api.requestJson("/api/status");
  store.dispatch({ type: "STATUS_REFRESHED", payload: status });
  const selected = store.getState().selectedThreadId;
  if (selected) await loadThreadDetail(selected);
  await rightWorkbench.loadBoard();
}

async function boot(): Promise<void> {
  try {
    const payload = await api.requestJson("/api/workbench/bootstrap");
    store.dispatch({ type: "BOOTSTRAP_LOADED", payload });
    const selected = store.getState().selectedThreadId;
    if (selected) await loadThreadDetail(selected);
    await rightWorkbench.loadBoard();

    api.connectWorkspaceEvents({
      getKnownBootId: () => store.getState().bootId,
      getLastSeq: () => store.getState().lastEventSeq,
      onConnectionState: (status) => {
        store.dispatch({ type: "CONNECTION_CHANGED", status });
      },
      onHandshake: (hs) => {
        store.dispatch({
          type: "STREAM_HANDSHAKE_RECEIVED",
          bootId: hs.bootId,
          latestSeq: hs.latestSeq,
          resetSeq: hs.resetRequired,
        });
      },
      onResyncRequired: () => {
        void refreshAll();
      },
      onEvent: (event) => {
        store.dispatch({ type: "WORKSPACE_EVENT_RECEIVED", event });
        if (WorkspaceEvent.$is("WorkspaceResourceChanged")(event)) {
          if (event.resource === "board") void rightWorkbench.loadBoard();
          if (event.resource === "memory") void rightWorkbench.loadMemoryIndex();
        }
      },
    });
  } catch (error) {
    store.dispatch({ type: "CONNECTION_CHANGED", status: "error" });
    reportError(error instanceof Error ? error.message : String(error));
  }
}

syncChrome(store.getState());
void boot();
