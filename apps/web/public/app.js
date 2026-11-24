import { renderSources, updateCitations } from "./citations.js";
import {
  createMarkdownEditor,
  destroyMarkdownEditor,
  getMarkdownEditor,
} from "./editor.js";
import { createIcon } from "./icons.js";
import { renderRichText } from "./markdown.js";
import { createProcessTimeline } from "./process.js";
import {
  BACKEND_STORAGE_KEY,
  bootApp,
  createStreamController,
  headStorageKey,
  requestJson,
  SESSION_STORAGE_KEY,
} from "./stream.js";

const SIDEBAR_STORAGE_KEY = "mas-chat.sidebar-collapsed";
const THEME_STORAGE_KEY = "mas-chat.theme";

const PROVIDER_LABELS = {
  openai: "OpenAI",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  anthropic: "Anthropic",
};

function formatProviderLabel(id) {
  if (!id) return "选择后端";
  if (PROVIDER_LABELS[id]) return PROVIDER_LABELS[id];
  return id.charAt(0).toUpperCase() + id.slice(1);
}

const elements = {
  appFrame: document.querySelector("#app-frame"),
  backendMenu: document.querySelector("#backend-menu"),
  backendPicker: document.querySelector("#backend-picker"),
  backendSelect: document.querySelector("#backend-select"),
  backendTrigger: document.querySelector("#backend-trigger"),
  backendTriggerLabel: document.querySelector("#backend-trigger-label"),
  cancelFork: document.querySelector("#cancel-fork"),
  composer: document.querySelector("#composer"),
  messages: document.querySelector("#messages"),
  newSession: document.querySelector("#new-session"),
  prompt: document.querySelector("#prompt"),
  scrollBottom: document.querySelector("#scroll-bottom"),
  send: document.querySelector("#send"),
  sessionList: document.querySelector("#session-list"),
  sidebarBackdrop: document.querySelector("#sidebar-backdrop"),
  sidebarOpen: document.querySelector("#sidebar-open"),
  sidebarToggle: document.querySelector("#sidebar-toggle"),
  stop: document.querySelector("#stop"),
  themeToggle: document.querySelector("#theme-toggle"),
};

const state = {
  availableBackends: ["openai", "gemini"],
  newSessionBackend: null,
  sessionId: null,
  headTurnId: null,
  statusText: "idle",
  currentSessionTitled: false,
  running: false,
  canContinue: true,
  canStop: false,
  assistantNodes: new Map(),
  liveProcess: null,
  userMessages: new Map(),
  sessionRows: new Map(),
  editingTurnId: null,
  forkSourceTurnId: null,
  pollTimer: null,
  titleRefreshTimers: [],
  streamAbortController: null,
  streamGeneration: 0,
  stopRequested: false,
  rafId: null,
};

const promptEditor = createMarkdownEditor(elements.prompt, {
  onSubmit: () => elements.composer.requestSubmit(),
});

/* Sidebar Push/Pull & Mobile Backdrop */
function setSidebarCollapsed(collapsed) {
  const next = Boolean(collapsed);
  elements.appFrame?.classList.toggle("sidebar-collapsed", next);
  if (elements.sidebarOpen) {
    elements.sidebarOpen.dataset.visible = String(next);
  }
  if (elements.sidebarBackdrop) {
    elements.sidebarBackdrop.dataset.open = String(!next);
  }
  localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
}

setSidebarCollapsed(
  localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1" ||
    window.matchMedia?.("(max-width: 760px)")?.matches,
);

/* Warm Paper / Dark Graphite Theme Toggle */
function applyTheme(theme, { persist = false } = {}) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", next === "light" ? "#f6f4ef" : "#121315");
  }
  if (elements.themeToggle) {
    const label = next === "light" ? "切换至夜间石墨" : "切换至日间暖纸";
    elements.themeToggle.dataset.tooltip = label;
    elements.themeToggle.setAttribute("aria-label", label);
  }
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {}
  }
}

applyTheme(
  (() => {
    try {
      return localStorage.getItem(THEME_STORAGE_KEY);
    } catch {
      return "dark";
    }
  })(),
);

elements.themeToggle?.addEventListener("click", () => {
  const current =
    document.documentElement.dataset.theme === "light" ? "light" : "dark";
  document.documentElement.dataset.themeSwitching = "true";
  applyTheme(current === "light" ? "dark" : "light", { persist: true });
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      delete document.documentElement.dataset.themeSwitching;
    });
  });
  if (
    activeTooltipTarget === elements.themeToggle &&
    floatingTooltip.dataset.open === "true"
  ) {
    positionFloatingTooltip(elements.themeToggle);
  }
});

/* Extensible Custom Backend Picker */
function setBackendMenuOpen(open) {
  const next = Boolean(open);
  if (elements.backendMenu) {
    elements.backendMenu.dataset.open = String(next);
  }
  elements.backendTrigger?.setAttribute("aria-expanded", String(next));
}

function renderBackendPickerOptions(providerIds = state.availableBackends) {
  state.availableBackends = providerIds;
  elements.backendSelect.replaceChildren();
  const placeholderOpt = document.createElement("option");
  placeholderOpt.value = "";
  placeholderOpt.textContent = "选择后端";
  elements.backendSelect.append(placeholderOpt);

  elements.backendMenu?.replaceChildren();
  for (const id of providerIds) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = formatProviderLabel(id);
    elements.backendSelect.append(opt);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "backend-option";
    btn.dataset.backend = id;
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(state.newSessionBackend === id));
    const label = document.createElement("span");
    label.textContent = formatProviderLabel(id);
    btn.append(label, createIcon("check", "ui-icon"));
    elements.backendMenu?.append(btn);
  }
  syncBackendPickerValue(state.newSessionBackend ?? "");
}

function syncBackendPickerValue(value) {
  const clean = value || "";
  elements.backendSelect.value = clean;
  if (elements.backendTriggerLabel) {
    elements.backendTriggerLabel.textContent = formatProviderLabel(clean);
  }
  for (const btn of elements.backendMenu?.querySelectorAll(".backend-option") ??
    []) {
    btn.setAttribute(
      "aria-selected",
      String(btn.dataset.backend === clean),
    );
  }
}

renderBackendPickerOptions(state.availableBackends);

const backendSelectAdapter = {
  get value() {
    return elements.backendSelect.value;
  },
  set value(next) {
    syncBackendPickerValue(next);
  },
};

/* Viewport-Clamped Global Floating Tooltip */
const floatingTooltip = document.createElement("div");
floatingTooltip.className = "ui-floating-tooltip";
floatingTooltip.setAttribute("role", "tooltip");
floatingTooltip.dataset.open = "false";
document.body.append(floatingTooltip);

let activeTooltipTarget = null;
let tooltipTimer = null;

function hideFloatingTooltip() {
  clearTimeout(tooltipTimer);
  tooltipTimer = null;
  activeTooltipTarget = null;
  floatingTooltip.dataset.open = "false";
}

function positionFloatingTooltip(target) {
  if (!target?.isConnected || target.disabled) {
    hideFloatingTooltip();
    return;
  }
  const text = target.dataset.tooltip;
  if (!text) {
    hideFloatingTooltip();
    return;
  }
  floatingTooltip.textContent = text;
  const rect = target.getBoundingClientRect();
  const tipW = floatingTooltip.offsetWidth;
  const tipH = floatingTooltip.offsetHeight;
  const preferBottom =
    target.dataset.tooltipPos === "bottom" || rect.top - tipH - 8 < 8;
  const top = preferBottom ? rect.bottom + 7 : rect.top - tipH - 7;
  const left = Math.min(
    Math.max(8, rect.left + rect.width / 2 - tipW / 2),
    Math.max(8, window.innerWidth - tipW - 8),
  );
  floatingTooltip.dataset.placement = preferBottom ? "bottom" : "top";
  floatingTooltip.style.left = `${Math.round(left)}px`;
  floatingTooltip.style.top = `${Math.round(top)}px`;
  floatingTooltip.dataset.open = "true";
}

function scheduleFloatingTooltip(target) {
  if (!target || target.disabled || !target.dataset.tooltip) {
    hideFloatingTooltip();
    return;
  }
  if (target === activeTooltipTarget && floatingTooltip.dataset.open === "true") {
    positionFloatingTooltip(target);
    return;
  }
  const warm = floatingTooltip.dataset.open === "true";
  clearTimeout(tooltipTimer);
  activeTooltipTarget = target;
  tooltipTimer = setTimeout(
    () => {
      if (activeTooltipTarget === target) positionFloatingTooltip(target);
    },
    warm ? 45 : 175,
  );
}

document.addEventListener("pointerover", (event) => {
  const target = event.target.closest?.("[data-tooltip]");
  if (!target) {
    if (activeTooltipTarget) hideFloatingTooltip();
    return;
  }
  scheduleFloatingTooltip(target);
});
document.addEventListener("pointerout", (event) => {
  if (!activeTooltipTarget) return;
  const related = event.relatedTarget;
  if (related && activeTooltipTarget.contains(related)) return;
  const nextTarget = related?.closest?.("[data-tooltip]");
  if (!nextTarget) hideFloatingTooltip();
});
document.addEventListener("focusin", (event) => {
  const target = event.target.closest?.("[data-tooltip]");
  if (target) scheduleFloatingTooltip(target);
});
document.addEventListener("focusout", () => {
  hideFloatingTooltip();
});
document.addEventListener(
  "scroll",
  () => {
    if (floatingTooltip.dataset.open === "true") hideFloatingTooltip();
  },
  { capture: true, passive: true },
);
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest?.(".copy-morph-btn")) {
    hideFloatingTooltip();
  }
});

/* Clipboard Copy with Icon Morph Feedback */
const copyTimers = new WeakMap();

async function copyWithFeedback(button, text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    return;
  }
  const originalTip =
    button.dataset.originalTooltip ?? button.dataset.tooltip ?? "复制";
  button.dataset.originalTooltip = originalTip;
  button.dataset.copied = "true";
  button.dataset.tooltip = "已复制";
  if (activeTooltipTarget === button) {
    positionFloatingTooltip(button);
  }
  clearTimeout(copyTimers.get(button));
  copyTimers.set(
    button,
    setTimeout(() => {
      delete button.dataset.copied;
      button.dataset.tooltip = originalTip;
      if (activeTooltipTarget === button && floatingTooltip.dataset.open === "true") {
        positionFloatingTooltip(button);
      }
    }, 1500),
  );
}

function createIconButton({ action, icon, label, disabled = false }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "message-icon-btn";
  btn.dataset.action = action;
  btn.setAttribute("aria-label", label);
  btn.dataset.tooltip = label;
  btn.disabled = Boolean(disabled);
  btn.append(createIcon(icon, "ui-icon"));
  return btn;
}

function createCopyIconButton({ action, label }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "message-icon-btn copy-morph-btn";
  btn.dataset.action = action;
  btn.setAttribute("aria-label", label);
  btn.dataset.tooltip = label;
  btn.append(
    createIcon("copy", "ui-icon icon-copy"),
    createIcon("check", "ui-icon icon-check"),
  );
  return btn;
}

function formatRelativeTime(iso) {
  const date = new Date(iso);
  const ms = date.valueOf();
  if (Number.isNaN(ms)) return "";
  const now = new Date();
  const diffSec = Math.floor((now.valueOf() - ms) / 1000);
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))} 分钟前`;
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

/* Scroll & Streaming rAF Coalescing */
function isNearBottom() {
  const el = elements.messages;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 96;
}

function updateScrollPill() {
  if (!elements.scrollBottom) return;
  elements.scrollBottom.dataset.visible = String(!isNearBottom());
}

function scrollMessagesToBottom(smooth = false) {
  if (smooth && typeof elements.messages.scrollTo === "function") {
    elements.messages.scrollTo({
      top: elements.messages.scrollHeight,
      behavior: "smooth",
    });
  } else {
    elements.messages.scrollTop = elements.messages.scrollHeight;
  }
  updateScrollPill();
}

function maybeFollowBottom() {
  if (isNearBottom()) {
    elements.messages.scrollTop = elements.messages.scrollHeight;
  }
  updateScrollPill();
}

function hasActiveSelectionInside(container) {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed) return false;
  return (
    Boolean(selection.anchorNode && container.contains(selection.anchorNode)) ||
    Boolean(selection.focusNode && container.contains(selection.focusNode))
  );
}

function flushAssistantRenders(force = false) {
  if (state.rafId !== null) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
  let shouldScroll = false;
  for (const node of state.assistantNodes.values()) {
    if (!node.dirty) continue;
    if (!force && state.running && hasActiveSelectionInside(node.bubble)) {
      continue;
    }
    renderRichText(node.bubble, node.raw);
    node.dirty = false;
    if (node.followAfterRender) {
      shouldScroll = true;
      node.followAfterRender = false;
    }
  }
  if (shouldScroll) {
    elements.messages.scrollTop = elements.messages.scrollHeight;
  }
  updateScrollPill();
}

function scheduleAssistantRender(node, follow) {
  node.dirty = true;
  if (follow) node.followAfterRender = true;
  if (state.rafId === null) {
    state.rafId = requestAnimationFrame(() => flushAssistantRenders(false));
  }
}

document.addEventListener("selectionchange", () => {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed) {
    const anyDirty = [...state.assistantNodes.values()].some(
      (node) => node.dirty,
    );
    if (anyDirty) flushAssistantRenders(false);
  }
});

function setStatus(status) {
  state.statusText = status;
  elements.cancelFork.hidden = state.forkSourceTurnId === null;
}

function updateComposerState() {
  const disabled =
    state.running ||
    !state.canContinue ||
    state.editingTurnId !== null ||
    (!state.sessionId && !state.newSessionBackend);
  elements.newSession.disabled = state.stopRequested || !state.newSessionBackend;
  promptEditor.setEditable(!disabled);
  elements.prompt.toggleAttribute("inert", disabled);
  elements.prompt.setAttribute("aria-disabled", String(disabled));
  const canStop = state.running || state.canStop;
  elements.send.disabled = disabled;
  elements.send.dataset.active = String(!canStop);
  elements.stop.dataset.active = String(canStop);
  elements.stop.disabled = !canStop || state.stopRequested;
}

function sessionStatusLabel(status) {
  if (status === "failed") {
    return { text: "失败", cls: "failed" };
  }
  if (status === "incomplete") {
    return { text: "未完成", cls: "failed" };
  }
  return null;
}

/* Inline Rename & Zero-Popup Inline Two-Step Archive */
function renderDefaultRowActions(row) {
  hideFloatingTooltip();
  clearTimeout(row.confirmTimer);
  row.confirmTimer = null;
  delete row.option.dataset.confirming;
  row.actions.replaceChildren();

  const rename = document.createElement("button");
  rename.type = "button";
  rename.className = "session-icon-action";
  rename.dataset.action = "rename";
  rename.dataset.sessionId = row.session.sessionId;
  rename.setAttribute("aria-label", "重命名会话");
  rename.dataset.tooltip = "重命名";
  rename.append(createIcon("pencil", "ui-icon"));
  rename.addEventListener("click", (event) => {
    event.stopPropagation();
    beginRenameSession(row);
  });

  const archive = document.createElement("button");
  archive.type = "button";
  archive.className = "session-icon-action";
  archive.dataset.action = "archive";
  archive.dataset.sessionId = row.session.sessionId;
  archive.setAttribute("aria-label", "归档会话");
  archive.dataset.tooltip = "归档";
  archive.append(createIcon("archive", "ui-icon"));
  archive.addEventListener("click", (event) => {
    event.stopPropagation();
    enterArchiveConfirm(row);
  });

  row.actions.append(rename, archive);
}

function enterArchiveConfirm(row) {
  for (const other of state.sessionRows.values()) {
    if (other !== row && other.option.dataset.confirming === "true") {
      renderDefaultRowActions(other);
    }
  }
  row.option.dataset.confirming = "true";
  row.actions.replaceChildren();

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "session-icon-action is-confirm-danger";
  confirmBtn.dataset.action = "confirm-archive";
  confirmBtn.dataset.sessionId = row.session.sessionId;
  confirmBtn.setAttribute("aria-label", "确认归档");
  confirmBtn.dataset.tooltip = "确认归档";
  confirmBtn.append(createIcon("check", "ui-icon"));
  confirmBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    void executeArchiveSession(row);
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "session-icon-action";
  cancelBtn.dataset.action = "cancel-archive";
  cancelBtn.setAttribute("aria-label", "取消归档");
  cancelBtn.dataset.tooltip = "取消";
  cancelBtn.append(createIcon("x", "ui-icon"));
  cancelBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    renderDefaultRowActions(row);
  });

  row.actions.append(confirmBtn, cancelBtn);
  clearTimeout(row.confirmTimer);
  row.confirmTimer = setTimeout(() => {
    renderDefaultRowActions(row);
  }, 3200);
}

async function executeArchiveSession(row) {
  const { sessionId } = row.session;
  clearTimeout(row.confirmTimer);
  if (sessionId === state.sessionId && state.running) {
    await controller.stopGeneration();
  }
  row.option.classList.add("is-archiving");
  try {
    await requestJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
      { method: "POST" },
    );
    await new Promise((resolve) => setTimeout(resolve, 160));
    row.option.remove();
    state.sessionRows.delete(sessionId);
    if (sessionId === state.sessionId) {
      state.sessionId = null;
      localStorage.removeItem(SESSION_STORAGE_KEY);
      if (state.newSessionBackend) {
        await controller.createSession();
      } else {
        clearConversation();
        updateComposerState();
      }
    }
  } catch (error) {
    row.option.classList.remove("is-archiving");
    renderDefaultRowActions(row);
    addActivity("归档", error.message);
  }
}

function beginRenameSession(row) {
  const { option, open, actions, session } = row;
  if (option.querySelector(".session-rename-input")) return;

  const initial = session.title || session.preview || "";
  const input = document.createElement("input");
  input.type = "text";
  input.className = "session-rename-input";
  input.maxLength = 120;
  input.value = initial;
  input.setAttribute("aria-label", "会话标题");

  open.hidden = true;
  actions.hidden = true;
  option.append(input);
  input.focus();
  input.select();

  let settled = false;
  const restore = () => {
    input.remove();
    open.hidden = false;
    actions.hidden = false;
  };

  const commit = async () => {
    if (settled) return;
    settled = true;
    const nextTitle = input.value.replace(/\s+/g, " ").trim();
    if (!nextTitle || nextTitle === initial) {
      restore();
      return;
    }
    try {
      await requestJson(
        `/api/sessions/${encodeURIComponent(session.sessionId)}/title`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: nextTitle }),
        },
      );
      restore();
      if (session.sessionId === state.sessionId) {
        state.currentSessionTitled = true;
      }
      await refreshSessionList();
    } catch (error) {
      restore();
      addActivity("错误", error.message);
    }
  };

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void commit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settled = true;
      restore();
    }
  });
  input.addEventListener("blur", () => {
    void commit();
  });
}

function createSessionRow(session) {
  const option = document.createElement("div");
  option.className = "session-option";
  option.dataset.sessionId = session.sessionId;
  option.setAttribute("role", "option");

  const open = document.createElement("button");
  open.type = "button";
  open.className = "session-open";
  open.dataset.sessionId = session.sessionId;

  const titleRow = document.createElement("span");
  titleRow.className = "session-title-row";
  const liveDot = document.createElement("span");
  liveDot.className = "session-live-dot";
  liveDot.title = "生成中";
  const preview = document.createElement("span");
  preview.className = "session-option-preview";
  titleRow.append(liveDot, preview);

  const meta = document.createElement("span");
  meta.className = "session-option-meta";
  open.append(titleRow, meta);

  const actions = document.createElement("div");
  actions.className = "session-item-actions";
  option.append(open, actions);

  const row = {
    session,
    option,
    open,
    titleRow,
    liveDot,
    preview,
    meta,
    actions,
    wasTitled: Boolean(session.title),
    confirmTimer: null,
  };

  open.addEventListener("dblclick", (event) => {
    event.preventDefault();
    event.stopPropagation();
    beginRenameSession(row);
  });

  renderDefaultRowActions(row);
  return row;
}

function updateSessionRow(row, session, isInitialMount = false) {
  const previouslyTitled = row.wasTitled;
  const nowTitled = Boolean(session.title);
  const displayTitle = session.title || session.preview || "新对话";
  const titleChanged = row.preview.textContent !== displayTitle;
  row.session = session;
  row.wasTitled = nowTitled;

  const selected = session.sessionId === state.sessionId;
  row.option.setAttribute("aria-selected", String(selected));
  row.option.classList.toggle("selected", selected);

  const updatedDate = new Date(session.updatedAt);
  row.option.title = Number.isNaN(updatedDate.valueOf())
    ? session.sessionId
    : `${displayTitle}\n#${session.sessionId.slice(0, 8)} · ${updatedDate.toLocaleString()}`;

  const isLive =
    session.status === "in_progress" || session.status === "queued";
  row.liveDot.hidden = !isLive;
  row.preview.textContent = displayTitle;

  if (!isInitialMount && !previouslyTitled && nowTitled && titleChanged) {
    row.preview.classList.remove("is-title-revealed");
    void row.preview.offsetWidth;
    row.preview.classList.add("is-title-revealed");
  }

  row.meta.replaceChildren();
  const relTime = formatRelativeTime(session.updatedAt);
  if (relTime) {
    const time = document.createElement("span");
    time.textContent = relTime;
    row.meta.append(time);
  }
  if (session.fork) {
    const forkTag = document.createElement("span");
    forkTag.className = "session-tag";
    forkTag.append(createIcon("git-branch", "ui-icon"));
    const forkText = document.createElement("span");
    forkText.textContent = "分支";
    forkTag.append(forkText);
    row.meta.append(forkTag);
  }
  const statusBadge = sessionStatusLabel(session.status);
  if (statusBadge) {
    const tag = document.createElement("span");
    tag.className = `session-tag ${statusBadge.cls}`;
    tag.textContent = statusBadge.text;
    row.meta.append(tag);
  }
}

async function refreshSessionList(current = () => true) {
  const result = await requestJson("/api/sessions");
  if (!current()) return;
  const sessions = result.sessions ?? [];
  const incomingIds = new Set(sessions.map((item) => item.sessionId));

  for (const [id, existing] of state.sessionRows) {
    if (!incomingIds.has(id)) {
      clearTimeout(existing.confirmTimer);
      existing.option.remove();
      state.sessionRows.delete(id);
    }
  }

  sessions.forEach((session, index) => {
    let row = state.sessionRows.get(session.sessionId);
    const isNew = !row;
    if (!row) {
      row = createSessionRow(session);
      state.sessionRows.set(session.sessionId, row);
    }
    updateSessionRow(row, session, isNew);
    const currentChild = elements.sessionList.children[index];
    if (currentChild !== row.option) {
      elements.sessionList.insertBefore(row.option, currentChild ?? null);
    }
  });
}

/* Conversation & Process Timeline Rendering */
function ensureLiveProcess() {
  if (state.liveProcess) return state.liveProcess;
  elements.messages.querySelector(".empty-state")?.remove();
  const follow = isNearBottom();
  const timeline = createProcessTimeline({
    renderRichText,
    active: true,
    onMutate: maybeFollowBottom,
  });
  const firstAssistant = [...state.assistantNodes.values()][0]?.wrapper;
  if (firstAssistant && firstAssistant.parentNode === elements.messages) {
    elements.messages.insertBefore(timeline.element, firstAssistant);
  } else {
    elements.messages.append(timeline.element);
  }
  state.liveProcess = timeline;
  if (follow) scrollMessagesToBottom();
  return timeline;
}

function clearActivityLog() {
  state.liveProcess = null;
}

function addActivity(label, text = "") {
  if (!text) return;
  if (label === "连接" && text === "尝试恢复运行中的响应") return;
  if (
    label === "错误" ||
    label === "连接" ||
    label === "恢复" ||
    label === "归档"
  ) {
    if (state.liveProcess) {
      state.liveProcess.addError(text);
    } else {
      addResponseStatus({
        id: `notice-${Date.now()}`,
        turnStatus: "failed",
        text,
      });
    }
  }
}

function clearConversation() {
  closeEditTurn();
  flushAssistantRenders(true);
  elements.messages.replaceChildren();
  state.assistantNodes.clear();
  state.liveProcess = null;
  state.userMessages.clear();
}

function statusIconName(status) {
  if (status === "failed" || status === "incomplete") return "alert-circle";
  if (status === "cancelled") return "square-stop";
  return "sparkles";
}

function addResponseStatus(message) {
  if (
    (message.turnStatus === "in_progress" || message.turnStatus === "queued") &&
    state.liveProcess
  ) {
    return;
  }
  const follow = isNearBottom();
  const row = document.createElement("div");
  row.className = "response-status";
  row.dataset.messageId = message.id;
  row.dataset.status = message.turnStatus;
  row.setAttribute("role", "status");
  const icon = createIcon(statusIconName(message.turnStatus), "ui-icon");
  const label = document.createElement("span");
  label.textContent = message.text;
  row.append(icon, label);
  if (message.detail) {
    const detail = document.createElement("span");
    detail.className = "response-status-detail";
    detail.textContent = `· ${message.detail}`;
    row.append(detail);
  }
  elements.messages.append(row);
  if (follow) scrollMessagesToBottom();
}

function addMessage(message) {
  elements.messages.querySelector(".empty-state")?.remove();
  if (message.kind === "status") {
    return addResponseStatus(message);
  }
  if (message.kind === "process") {
    const follow = isNearBottom();
    const isActive =
      message.turnStatus === "in_progress" || message.turnStatus === "queued";
    const timeline = createProcessTimeline({
      renderRichText,
      initialSteps: message.processSteps ?? [],
      active: isActive,
      onMutate: maybeFollowBottom,
    });
    timeline.element.dataset.messageId = message.id;
    elements.messages.append(timeline.element);
    if (isActive) {
      state.liveProcess = timeline;
    }
    if (follow) scrollMessagesToBottom();
    return timeline;
  }

  const follow = isNearBottom();
  const wrapper = document.createElement("article");
  wrapper.className = `message ${message.role}${message.phase === "commentary" ? " commentary" : ""}`;
  wrapper.dataset.messageId = message.id;
  const bubble = document.createElement("div");
  bubble.className = "message-bubble";
  const sources = document.createElement("div");
  sources.className = "message-sources";
  sources.setAttribute("aria-label", "来源");
  sources.hidden = true;
  const node = {
    id: message.id,
    wrapper,
    bubble,
    sources,
    raw: message.text,
    dirty: false,
    followAfterRender: false,
    citations: new Map(),
  };
  renderRichText(bubble, node.raw);
  wrapper.append(bubble, sources);
  for (const citation of message.citations ?? []) {
    node.citations.set(citation.url, citation);
  }
  renderSources(node);

  if (message.role === "user") {
    const actions = document.createElement("div");
    actions.className = "message-actions";

    const copyBtn = createCopyIconButton({
      action: "copy-user",
      label: "复制提问",
    });
    copyBtn.dataset.turnId = message.turnId ?? "";
    actions.append(copyBtn);

    if (message.turnId) {
      state.userMessages.set(message.turnId, {
        bubble,
        text: message.text,
        wrapper,
      });

      const edit = createIconButton({
        action: "edit",
        icon: "pencil",
        label: "编辑消息",
        disabled: message.retryable === false,
      });
      edit.dataset.turnId = message.turnId;

      const retryLabel =
        message.turnStatus === "completed" ? "重新生成" : "重试";
      const retry = createIconButton({
        action: "retry",
        icon: "rotate-cw",
        label: retryLabel,
        disabled: message.retryable === false,
      });
      retry.dataset.turnId = message.turnId;

      const fork = createIconButton({
        action: "fork",
        icon: "git-branch",
        label: "从此处分支",
        disabled: message.forkable !== true,
      });
      fork.dataset.turnId = message.turnId;

      actions.append(edit, retry, fork);

      if (Array.isArray(message.versions) && message.versions.length > 1) {
        actions.dataset.hasVersions = "true";
        const index = message.versionIndex ?? 0;
        const switcher = document.createElement("span");
        switcher.className = "version-switcher";

        const previous = createIconButton({
          action: "switch-version",
          icon: "chevron-left",
          label: "上一版本",
          disabled: index <= 0,
        });
        previous.dataset.headTurnId =
          message.versions[Math.max(0, index - 1)].headTurnId;

        const counter = document.createElement("span");
        counter.className = "version-counter";
        counter.textContent = `${index + 1} / ${message.versions.length}`;

        const next = createIconButton({
          action: "switch-version",
          icon: "chevron-right",
          label: "下一版本",
          disabled: index >= message.versions.length - 1,
        });
        next.dataset.headTurnId =
          message.versions[
            Math.min(message.versions.length - 1, index + 1)
          ].headTurnId;

        switcher.append(previous, counter, next);
        actions.append(switcher);
      }
    }
    wrapper.append(actions);
  } else if (message.role === "assistant" && message.phase !== "commentary") {
    state.assistantNodes.set(message.id, node);
    const actions = document.createElement("div");
    actions.className = "message-actions";
    const copyBtn = createCopyIconButton({
      action: "copy-assistant",
      label: "复制回答",
    });
    copyBtn.dataset.messageId = message.id;
    actions.append(copyBtn);
    wrapper.append(actions);
  }

  elements.messages.append(wrapper);
  if (follow) scrollMessagesToBottom();
  return node;
}

function closeEditTurn() {
  if (state.editingTurnId === null) return;
  const message = state.userMessages.get(state.editingTurnId);
  if (message) {
    const form = message.wrapper.querySelector(".message-edit-form");
    const input = form?.querySelector(".message-edit-input");
    if (input) destroyMarkdownEditor(input);
    form?.remove();
    message.bubble.hidden = false;
    const actions = message.wrapper.querySelector(".message-actions");
    if (actions) actions.hidden = false;
  }
  state.editingTurnId = null;
  updateComposerState();
}

function beginEditTurn(turnId) {
  if (state.running) return;
  closeEditTurn();
  const message = state.userMessages.get(turnId);
  if (!message) return;

  const form = document.createElement("form");
  form.className = "message-edit-form";
  form.dataset.turnId = turnId;
  const input = document.createElement("div");
  input.className = "message-edit-input markdown-editor-host";
  input.setAttribute("aria-label", "编辑消息");

  const footer = document.createElement("div");
  footer.className = "message-edit-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "button secondary compact";
  cancel.dataset.action = "cancel-edit";
  cancel.textContent = "取消";
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "button primary icon-button";
  submit.setAttribute("aria-label", "发送修改");
  submit.dataset.tooltip = "发送修改";
  submit.append(createIcon("arrow-up", "ui-icon"));
  footer.append(cancel, submit);
  form.append(input, footer);

  message.bubble.hidden = true;
  const actions = message.wrapper.querySelector(".message-actions");
  if (actions) actions.hidden = true;
  message.wrapper.prepend(form);
  const editor = createMarkdownEditor(input, {
    initialValue: message.text,
    minHeight: "96px",
    onSubmit: () => form.requestSubmit(),
    onCancel: () => {
      closeEditTurn();
      promptEditor.commands.focus();
    },
  });
  state.editingTurnId = turnId;
  updateComposerState();
  editor.commands.focus("end");
}

function prepareForkDisplay(turnId, prompt) {
  const message = state.userMessages.get(turnId);
  if (!message) return;
  closeEditTurn();
  flushAssistantRenders(true);
  message.text = prompt;
  renderRichText(message.bubble, prompt);
  let sibling = message.wrapper.nextElementSibling;
  while (sibling) {
    const next = sibling.nextElementSibling;
    sibling.remove();
    sibling = next;
  }
  state.assistantNodes.clear();
  state.liveProcess = null;
}

function renderSession(view) {
  state.forkSourceTurnId = null;
  state.headTurnId = view.headTurnId;
  state.canContinue = view.canContinue;
  state.currentSessionTitled = Boolean(view.title);
  state.canStop =
    view.recovery === "attachable" || view.recovery === "running";
  if (!state.newSessionBackend && view.provider) {
    state.newSessionBackend = view.provider;
    syncBackendPickerValue(view.provider);
  }
  if (state.sessionId && state.headTurnId) {
    localStorage.setItem(headStorageKey(state.sessionId), state.headTurnId);
  }
  clearConversation();
  if (view.messages.length === 0) {
    const empty = document.createElement("section");
    empty.className = "empty-state";
    empty.innerHTML =
      "<h2>展卷共读</h2><p>择定篇章、人物或一处台词细节，随时开始文本细读与批评。</p>";
    elements.messages.append(empty);
  } else {
    view.messages.forEach(addMessage);
  }
  setStatus(view.status);
  updateComposerState();
  requestAnimationFrame(() => scrollMessagesToBottom(false));
}

function updateAssistant(event) {
  let node = state.assistantNodes.get(event.itemId);
  if (!node) {
    node = addMessage({
      id: event.itemId,
      role: "assistant",
      text: "",
      phase: event.phase,
    });
    state.assistantNodes.set(event.itemId, node);
  }
  if (event.phase === "commentary") {
    node.wrapper.classList.add("commentary");
  }
  if (typeof event.delta === "string" && event.delta.length > 0) {
    if (event.phase !== "commentary") {
      state.liveProcess?.collapseAfterAnswer();
    }
    const follow = isNearBottom();
    node.raw += event.delta;
    scheduleAssistantRender(node, follow);
  }
  return node;
}

function handleEvent(event) {
  if (event.kind === "lifecycle") {
    setStatus(event.status);
    ensureLiveProcess();
  } else if (event.kind === "assistant_text") {
    updateAssistant(event);
  } else if (event.kind === "reasoning") {
    if (event.delta) {
      ensureLiveProcess().upsertReasoning({
        key: JSON.stringify([event.responseId ?? "", event.itemId]),
        delta: event.delta,
        expandable: event.expandable === true,
        streaming: true,
      });
    }
  } else if (event.kind === "annotation" || event.kind === "citations") {
    updateCitations(event, {
      getAssistantNode: (itemId) => state.assistantNodes.get(itemId),
      ensureAssistantNode: (itemId) =>
        updateAssistant({ itemId, phase: "unknown" }),
    });
  } else if (event.kind === "tool") {
    ensureLiveProcess().upsertTool({
      key: event.callId || event.itemId,
      toolType: event.toolType,
      status: event.status,
      icon: event.icon,
      title: event.title,
      detail: event.detail,
      errorText: event.errorText,
    });
  } else if (event.kind === "terminal") {
    flushAssistantRenders(true);
    setStatus(event.status);
    state.liveProcess?.finalize(event.status);
  } else if (event.kind === "error") {
    const message = event.error?.message || "stream error";
    ensureLiveProcess().addError(message);
  }
}

function scheduleAsyncTitleRefresh() {
  for (const timer of state.titleRefreshTimers.splice(0)) {
    clearTimeout(timer);
  }
  if (state.currentSessionTitled) return;
  for (const delayMs of [1800, 4200]) {
    const timer = setTimeout(() => {
      refreshSessionList().catch(() => {});
    }, delayMs);
    state.titleRefreshTimers.push(timer);
  }
}

const controller = createStreamController({
  state,
  setStatus,
  updateComposerState,
  clearActivityLog,
  addActivity,
  addMessage,
  renderSession,
  refreshSessionList,
  prepareForkDisplay,
  handleEvent,
  getPromptMarkdown: () => promptEditor.getMarkdown(),
  clearPrompt: () => promptEditor.commands.clearContent(false),
  focusPrompt: () => promptEditor.commands.focus(),
  onStreamStart: () => {
    ensureLiveProcess();
  },
  onTurnCompleted: () => {
    scheduleAsyncTitleRefresh();
  },
});

/* Event Listeners */
elements.sidebarToggle?.addEventListener("click", () => {
  setSidebarCollapsed(true);
});
elements.sidebarOpen?.addEventListener("click", () => {
  setSidebarCollapsed(false);
});
elements.sidebarBackdrop?.addEventListener("click", () => {
  setSidebarCollapsed(true);
});

elements.backendTrigger?.addEventListener("click", (event) => {
  event.stopPropagation();
  const isOpen = elements.backendMenu?.dataset.open === "true";
  setBackendMenuOpen(!isOpen);
});
elements.backendMenu?.addEventListener("click", (event) => {
  const optionBtn = event.target.closest("button.backend-option");
  if (!optionBtn) return;
  const chosen = optionBtn.dataset.backend || null;
  state.newSessionBackend = chosen;
  syncBackendPickerValue(chosen ?? "");
  if (chosen) {
    localStorage.setItem(BACKEND_STORAGE_KEY, chosen);
  } else {
    localStorage.removeItem(BACKEND_STORAGE_KEY);
  }
  setBackendMenuOpen(false);
  updateComposerState();
});
document.addEventListener("click", (event) => {
  if (
    elements.backendMenu?.dataset.open === "true" &&
    !elements.backendPicker?.contains(event.target)
  ) {
    setBackendMenuOpen(false);
  }
});
document.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    elements.backendMenu?.dataset.open === "true"
  ) {
    setBackendMenuOpen(false);
  }
});

elements.messages.addEventListener("scroll", updateScrollPill, {
  passive: true,
});
elements.scrollBottom?.addEventListener("click", () => {
  scrollMessagesToBottom(true);
});

elements.composer.addEventListener("submit", controller.sendPrompt);
elements.stop.addEventListener("click", controller.stopGeneration);
elements.newSession.addEventListener("click", async () => {
  if (state.stopRequested) return;
  try {
    clearActivityLog();
    await controller.createSession();
    promptEditor.commands.focus();
  } catch (error) {
    addActivity("错误", error.message);
  }
});
elements.cancelFork.addEventListener("click", async () => {
  state.forkSourceTurnId = null;
  await controller.loadSession(null);
  promptEditor.commands.focus();
});

elements.sessionList.addEventListener("click", async (event) => {
  if (event.target.closest(".session-rename-input")) return;
  if (event.target.closest(".session-item-actions")) return;
  const target = event.target.closest("[data-session-id]");
  const sessionId = target?.dataset.sessionId;
  if (!sessionId || state.stopRequested) return;
  if (sessionId === state.sessionId && state.running) return;
  controller.detachStream();
  state.sessionId = sessionId;
  state.headTurnId = localStorage.getItem(headStorageKey(sessionId));
  localStorage.setItem(SESSION_STORAGE_KEY, sessionId);
  clearActivityLog();
  try {
    await controller.loadSession();
    if (window.matchMedia?.("(max-width: 760px)")?.matches) {
      setSidebarCollapsed(true);
    }
    promptEditor.commands.focus();
  } catch (error) {
    addActivity("错误", error.message);
  }
});

elements.messages.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;

  // Copy actions remain available even while a turn is actively streaming.
  if (button.dataset.action === "copy-code") {
    const pre = button.closest(".code-block-wrap")?.querySelector("pre");
    if (pre) await copyWithFeedback(button, pre.textContent ?? "");
    return;
  }
  if (button.dataset.action === "copy-assistant") {
    const node = state.assistantNodes.get(button.dataset.messageId);
    if (node) await copyWithFeedback(button, node.raw);
    return;
  }
  if (button.dataset.action === "copy-user") {
    const turnMsg = button.dataset.turnId
      ? state.userMessages.get(button.dataset.turnId)
      : null;
    const text =
      turnMsg?.text ??
      button.closest("article.message")?.querySelector(".message-bubble")
        ?.textContent ??
      "";
    await copyWithFeedback(button, text);
    return;
  }

  if (state.running) return;
  if (button.dataset.action === "edit" && button.dataset.turnId) {
    beginEditTurn(button.dataset.turnId);
  } else if (button.dataset.action === "cancel-edit") {
    closeEditTurn();
    promptEditor.commands.focus();
  } else if (button.dataset.action === "retry" && button.dataset.turnId) {
    await controller.retryTurn(button.dataset.turnId);
  } else if (button.dataset.action === "fork" && button.dataset.turnId) {
    await controller.loadSession(button.dataset.turnId);
    state.forkSourceTurnId = button.dataset.turnId;
    setStatus(state.statusText);
    promptEditor.commands.focus();
  } else if (
    button.dataset.action === "switch-version" &&
    button.dataset.headTurnId
  ) {
    state.headTurnId = button.dataset.headTurnId;
    await controller.loadSession(state.headTurnId);
  }
});

elements.messages.addEventListener("submit", async (event) => {
  const form = event.target.closest("form.message-edit-form");
  if (!form || state.running) return;
  event.preventDefault();
  const input = form.querySelector(".message-edit-input");
  const prompt = input
    ? getMarkdownEditor(input)?.getMarkdown().trim()
    : "";
  if (!prompt || !form.dataset.turnId) return;
  await controller.editTurn(form.dataset.turnId, prompt);
});

bootApp({
  state,
  backendSelect: backendSelectAdapter,
  fetchHealth: async () => {
    const health = await requestJson("/api/health");
    const providers = Object.keys(health.providers ?? {});
    if (providers.length > 0) {
      renderBackendPickerOptions(providers);
    }
    return health;
  },
  refreshSessionList,
  loadSession: () => controller.loadSession(),
  createSession: () => controller.createSession(),
  updateComposerState,
  focusPrompt: () => promptEditor.commands.focus(),
  addActivity,
});
