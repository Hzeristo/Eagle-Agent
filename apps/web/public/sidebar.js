import { createIcon } from "./icons.js";
import { BACKEND_STORAGE_KEY, requestJson } from "./stream.js";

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

function sessionStatusLabel(status) {
  if (status === "failed") {
    return { text: "失败", cls: "failed" };
  }
  if (status === "incomplete") {
    return { text: "未完成", cls: "failed" };
  }
  return null;
}

export function createSidebarController({
  elements,
  state,
  tooltip,
  onBackendChange,
  onSelectSession,
  onStopIfActive,
  onActiveSessionArchived,
  reportError,
}) {
  /* 1. Sidebar Collapse & Mobile Backdrop */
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

  /* 2. Warm Paper / Dark Graphite Theme Toggle */
  function applyTheme(theme, { persist = false } = {}) {
    const next = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute(
        "content",
        next === "light" ? "#f6f4ef" : "#121315",
      );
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
    tooltip.refreshIfActive(elements.themeToggle);
  });

  /* 3. Extensible Custom Backend Picker */
  function setBackendMenuOpen(open) {
    const next = Boolean(open);
    if (elements.backendMenu) {
      elements.backendMenu.dataset.open = String(next);
    }
    elements.backendTrigger?.setAttribute("aria-expanded", String(next));
  }

  function syncSelectedBackend(backendId) {
    const clean = backendId || "";
    if (elements.backendTriggerLabel) {
      elements.backendTriggerLabel.textContent = formatProviderLabel(clean);
    }
    for (const btn of elements.backendMenu?.querySelectorAll(
      ".backend-option",
    ) ?? []) {
      btn.setAttribute(
        "aria-selected",
        String(btn.dataset.backend === clean),
      );
    }
  }

  function setProviders(providerIds = state.availableBackends) {
    state.availableBackends = providerIds;
    elements.backendMenu?.replaceChildren();
    for (const id of providerIds) {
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
    syncSelectedBackend(state.newSessionBackend);
  }

  setProviders(state.availableBackends);

  /* 4. Session List Incremental Diffing, Inline Rename & Two-Step Archive */
  function renderDefaultRowActions(row) {
    tooltip.hide();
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
    await onStopIfActive(sessionId);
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
        await onActiveSessionArchived();
      }
    } catch (error) {
      row.option.classList.remove("is-archiving");
      renderDefaultRowActions(row);
      reportError(error.message);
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
        reportError(error.message);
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

  /* 5. Sidebar DOM Event Listeners */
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
    syncSelectedBackend(chosen);
    if (chosen) {
      localStorage.setItem(BACKEND_STORAGE_KEY, chosen);
    } else {
      localStorage.removeItem(BACKEND_STORAGE_KEY);
    }
    setBackendMenuOpen(false);
    onBackendChange();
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

  elements.sessionList.addEventListener("click", async (event) => {
    if (event.target.closest(".session-rename-input")) return;
    if (event.target.closest(".session-item-actions")) return;
    const target = event.target.closest("[data-session-id]");
    const sessionId = target?.dataset.sessionId;
    if (!sessionId || state.stopRequested) return;
    if (sessionId === state.sessionId && state.running) return;
    await onSelectSession(sessionId, () => {
      if (window.matchMedia?.("(max-width: 760px)")?.matches) {
        setSidebarCollapsed(true);
      }
    });
  });

  return {
    refreshSessionList,
    scheduleAsyncTitleRefresh,
    setProviders,
    syncSelectedBackend,
  };
}
