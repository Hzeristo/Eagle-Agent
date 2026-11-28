import type { SignalRecord } from "@mas-chat/storage";
import type { WorkbenchApiClient } from "../workbench-client.js";
import type { WorkbenchState, WorkbenchStore } from "../workbench-store.js";
import type { WorkbenchElements } from "./dom-types.js";
import { createIcon } from "./icons.js";

const THEME_STORAGE_KEY = "mas-chat.theme";

function applyTheme(theme: "light" | "dark"): void {
  const root = document.documentElement;
  root.dataset.themeSwitching = "true";
  root.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    /* ignore storage restrictions */
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", theme === "light" ? "#f6f4ef" : "#121315");
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      delete root.dataset.themeSwitching;
    });
  });
}

export interface LeftRailController {
  renderCreateBotModal(modalHost: HTMLElement): void;
}

export function createLeftRailController(options: {
  readonly api: WorkbenchApiClient;
  readonly elements: WorkbenchElements;
  readonly onInspectBotContext: (botId: string) => void;
  readonly onOpenRef: (ref: string) => void;
  readonly onSelectBot: (botId: string | null) => Promise<void>;
  readonly reportError: (message: string) => void;
  readonly store: WorkbenchStore;
}): LeftRailController {
  const {
    elements,
    store,
    api,
    onSelectBot,
    onOpenRef,
    onInspectBotContext,
    reportError,
  } = options;

  function syncThemeButton(): void {
    const isLight = document.documentElement.dataset.theme === "light";
    const label = isLight ? "切换至夜间墨色" : "切换至日间暖纸";
    elements.themeToggle.setAttribute("aria-label", label);
    elements.themeToggle.dataset.tooltip = label;
  }
  syncThemeButton();

  elements.themeToggle.addEventListener("click", () => {
    const next =
      document.documentElement.dataset.theme === "light" ? "dark" : "light";
    applyTheme(next);
    syncThemeButton();
  });

  elements.sidebarToggle.addEventListener("click", () => {
    store.dispatch({ type: "TOGGLE_PANE", pane: "left", collapsed: true });
  });
  elements.sidebarOpen.addEventListener("click", () => {
    store.dispatch({ type: "TOGGLE_PANE", pane: "left", collapsed: false });
  });
  elements.sidebarBackdrop.addEventListener("click", () => {
    store.dispatch({ type: "TOGGLE_PANE", pane: "left", collapsed: true });
  });

  elements.newBotBtn.addEventListener("click", () => {
    store.dispatch({ type: "SET_MODAL", modal: { kind: "create_bot" } });
  });

  elements.rolloverBtn.addEventListener("click", async () => {
    const botId = store.getState().selectedBotId;
    if (!botId) return;
    elements.rolloverBtn.disabled = true;
    try {
      await api.requestJson(`/api/bots/${encodeURIComponent(botId)}/rollover`, {
        method: "POST",
        body: {},
      });
      await onSelectBot(botId);
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    } finally {
      elements.rolloverBtn.disabled = false;
    }
  });

  elements.inspectBotBtn.addEventListener("click", () => {
    const botId = store.getState().selectedBotId;
    if (botId) {
      onInspectBotContext(botId);
    }
  });

  function renderSignalsTray(signals: readonly SignalRecord[]): void {
    const actionable = signals.filter(
      (s) => s.status === "pending" || s.status === "staged",
    );
    elements.signalTray.replaceChildren();
    elements.signalTrayWrap.hidden = actionable.length === 0;
    if (actionable.length === 0) return;

    elements.signalTrayTitle.textContent = `未决信号 (${actionable.length})`;

    for (const sig of actionable) {
      const row = document.createElement("div");
      row.className = "wb-signal-row";

      const top = document.createElement("div");
      top.className = "wb-signal-row-top";

      const kindBadge = document.createElement("span");
      kindBadge.className = `session-tag ${sig.status === "staged" ? "warn" : ""}`;
      kindBadge.textContent =
        sig.status === "staged" ? `静默 · ${sig.kind}` : `待读 · ${sig.kind}`;
      top.append(kindBadge);

      if (sig.ref) {
        const refVal = sig.ref;
        const refBtn = document.createElement("button");
        refBtn.type = "button";
        refBtn.className = "wb-entity-chip";
        refBtn.textContent = refVal;
        refBtn.addEventListener("click", () => onOpenRef(refVal));
        top.append(refBtn);
      }

      if (sig.status === "staged") {
        const promoteBtn = document.createElement("button");
        promoteBtn.type = "button";
        promoteBtn.className = "wb-mini-btn primary";
        promoteBtn.textContent = "晋升唤醒";
        promoteBtn.addEventListener("click", async () => {
          promoteBtn.disabled = true;
          try {
            await api.requestJson(
              `/api/signals/${encodeURIComponent(String(sig.signalId))}/promote`,
              { method: "POST", body: {} },
            );
            const botId = store.getState().selectedBotId;
            if (botId) await onSelectBot(botId);
          } catch (error) {
            reportError(error instanceof Error ? error.message : String(error));
          } finally {
            promoteBtn.disabled = false;
          }
        });
        top.append(promoteBtn);
      }

      row.append(top);
      elements.signalTray.append(row);
    }
  }

  function renderBotSeats(state: WorkbenchState): void {
    elements.botList.replaceChildren();

    if (state.bots.length === 0) {
      const hint = document.createElement("div");
      hint.className = "wb-rail-empty";
      hint.textContent = "尚无常驻 Bot 席位，点击上方「新建席位」启用。";
      elements.botList.append(hint);
      elements.selectedBotTools.hidden = true;
      return;
    }

    for (const bot of state.bots) {
      const isSelected = bot.botId === state.selectedBotId;
      const isRunning =
        bot.status === "running" ||
        state.timelinesByBot[bot.botId]?.isRunning === true;
      const counts = state.botSignalCounts[bot.botId] ?? {
        pending: 0,
        staged: 0,
      };

      const item = document.createElement("div");
      item.className = `session-option wb-bot-seat${isSelected ? " selected" : ""}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(isSelected));

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "session-open";
      openBtn.addEventListener("click", () => {
        void onSelectBot(bot.botId);
      });

      const titleRow = document.createElement("div");
      titleRow.className = "session-title-row";

      if (isRunning) {
        const dot = document.createElement("span");
        dot.className = "session-live-dot";
        dot.title = "运行中";
        titleRow.append(dot);
      } else {
        const icon = createIcon("bot", "ui-icon wb-seat-icon");
        titleRow.append(icon);
      }

      const nameEl = document.createElement("span");
      nameEl.className = "session-option-preview";
      nameEl.textContent = bot.displayName || bot.botId;
      titleRow.append(nameEl);

      if (counts.pending > 0) {
        const badge = document.createElement("span");
        badge.className = "wb-signal-badge pending";
        badge.textContent = String(counts.pending);
        badge.title = `${counts.pending} 条待注入通知信号`;
        titleRow.append(badge);
      }
      if (counts.staged > 0) {
        const badge = document.createElement("span");
        badge.className = "wb-signal-badge staged";
        badge.textContent = `${counts.staged} 静默`;
        badge.title = `${counts.staged} 条静默暂存信号可晋升`;
        titleRow.append(badge);
      }

      const metaRow = document.createElement("div");
      metaRow.className = "session-option-meta";
      const providerTag = document.createElement("span");
      providerTag.className = "session-tag";
      providerTag.textContent = `${bot.binding.provider} · ${bot.binding.model}`;
      metaRow.append(providerTag);

      if (bot.displayName && bot.displayName !== bot.botId) {
        const idTag = document.createElement("span");
        idTag.className = "wb-subtle-id";
        idTag.textContent = `@${bot.botId}`;
        metaRow.append(idTag);
      }

      openBtn.append(titleRow, metaRow);
      item.append(openBtn);
      elements.botList.append(item);
    }

    const activeTimeline = state.selectedBotId
      ? state.timelinesByBot[state.selectedBotId]
      : undefined;
    const activeBot = state.bots.find((b) => b.botId === state.selectedBotId);
    elements.selectedBotTools.hidden = !activeBot;

    if (activeBot) {
      const botBusy =
        activeBot.status === "running" || activeTimeline?.isRunning === true;
      elements.rolloverBtn.disabled = botBusy;
      renderSignalsTray(activeTimeline?.signals ?? []);
    }
  }

  let prevBots: WorkbenchState["bots"] | null = null;
  let prevSelected: string | null | undefined = undefined;
  let prevCounts: WorkbenchState["botSignalCounts"] | null = null;
  let prevTimelines: WorkbenchState["timelinesByBot"] | null = null;
  let prevConnection: WorkbenchState["connection"] | null = null;

  store.subscribe((state) => {
    elements.appFrame.classList.toggle("sidebar-collapsed", state.leftCollapsed);
    elements.sidebarOpen.dataset.visible = String(state.leftCollapsed);
    elements.sidebarBackdrop.dataset.open = String(!state.leftCollapsed);

    if (state.connection !== prevConnection) {
      prevConnection = state.connection;
      elements.connDot.dataset.status = state.connection;
      elements.connDot.dataset.tooltip =
        state.connection === "live"
          ? "守护进程 SSE 实时连通"
          : state.connection === "reconnecting"
            ? "正在重连守护进程事件流…"
            : state.connection === "migration_required"
              ? "等待 Schema v3 -> v4 显式迁移"
              : "连接初始化中…";
    }

    if (
      state.bots !== prevBots ||
      state.selectedBotId !== prevSelected ||
      state.botSignalCounts !== prevCounts ||
      state.timelinesByBot !== prevTimelines
    ) {
      prevBots = state.bots;
      prevSelected = state.selectedBotId;
      prevCounts = state.botSignalCounts;
      prevTimelines = state.timelinesByBot;
      renderBotSeats(state);
    }
  });

  function renderCreateBotModal(modalHost: HTMLElement): void {
    const state = store.getState();
    const defaultBackend =
      state.preferredBackend ??
      (state.providers.openai.apiKeyConfigured
        ? "openai"
        : state.providers.gemini.apiKeyConfigured
          ? "gemini"
          : "openai");

    const card = document.createElement("form");
    card.className = "wb-modal-card";

    const header = document.createElement("div");
    header.className = "wb-modal-header";
    const h3 = document.createElement("h3");
    h3.textContent = "新建常驻 Bot 席位";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-ghost-button";
    closeBtn.append(createIcon("x", "ui-icon"));
    closeBtn.addEventListener("click", () =>
      store.dispatch({ type: "SET_MODAL", modal: null }),
    );
    header.append(h3, closeBtn);

    const body = document.createElement("div");
    body.className = "wb-modal-body";

    body.innerHTML = `
      <label class="wb-field">
        <span>席位 ID（字母/数字/连字符，如 <code>astra</code>、<code>argon</code>、<code>critic</code>）</span>
        <input name="botId" class="wb-input" required pattern="[A-Za-z0-9_-]{1,64}" placeholder="astra" />
      </label>
      <label class="wb-field">
        <span>显示名称（可选）</span>
        <input name="displayName" class="wb-input" placeholder="例如：主读席 / 独立审校席" />
      </label>
      <div class="wb-field-grid">
        <label class="wb-field">
          <span>原生协议后端</span>
          <select name="backend" class="wb-select">
            <option value="openai">OpenAI Responses</option>
            <option value="gemini">Gemini Interactions</option>
          </select>
        </label>
        <label class="wb-field">
          <span>绑定主模型</span>
          <input name="model" class="wb-input" />
        </label>
      </div>
      <label class="wb-field">
        <span>专属后台 Worker 模型（可选，留空沿用主模型）</span>
        <input name="workerModel" class="wb-input" placeholder="留空默认与主席位同模型" />
      </label>
    `;

    const backendSelect = body.querySelector(
      'select[name="backend"]',
    ) as HTMLSelectElement;
    const modelInput = body.querySelector(
      'input[name="model"]',
    ) as HTMLInputElement;
    const botIdInput = body.querySelector(
      'input[name="botId"]',
    ) as HTMLInputElement | null;
    const optOpenAI = backendSelect.querySelector(
      'option[value="openai"]',
    ) as HTMLOptionElement;
    const optGemini = backendSelect.querySelector(
      'option[value="gemini"]',
    ) as HTMLOptionElement;
    optOpenAI.textContent = `OpenAI Responses ${state.providers.openai.apiKeyConfigured ? "✓" : "(未配 Key)"}`;
    optGemini.textContent = `Gemini Interactions ${state.providers.gemini.apiKeyConfigured ? "✓" : "(未配 Key)"}`;
    backendSelect.value = defaultBackend;
    modelInput.value = state.providers[defaultBackend].model;

    backendSelect.addEventListener("change", () => {
      const chosen = backendSelect.value === "gemini" ? "gemini" : "openai";
      modelInput.value = store.getState().providers[chosen].model;
    });

    const footer = document.createElement("div");
    footer.className = "wb-modal-footer";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "button secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () =>
      store.dispatch({ type: "SET_MODAL", modal: null }),
    );
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "button primary";
    submitBtn.textContent = "创建并入席";
    footer.append(cancelBtn, submitBtn);

    card.append(header, body, footer);
    card.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(card);
      const botId = String(fd.get("botId") ?? "").trim();
      const displayName = String(fd.get("displayName") ?? "").trim();
      const backend = String(fd.get("backend") ?? "openai");
      const model = String(fd.get("model") ?? "").trim();
      const workerModel = String(fd.get("workerModel") ?? "").trim();
      if (!botId) return;

      submitBtn.disabled = true;
      try {
        await api.requestJson("/api/bots", {
          method: "POST",
          body: {
            botId,
            backend,
            ...(model ? { model } : {}),
            ...(displayName ? { displayName } : {}),
            ...(workerModel ? { workerModel } : {}),
          },
        });
        store.dispatch({
          type: "SET_PREFERRED_BACKEND",
          backend: backend === "gemini" ? "gemini" : "openai",
        });
        store.dispatch({ type: "SET_MODAL", modal: null });
        await onSelectBot(botId);
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      } finally {
        submitBtn.disabled = false;
      }
    });

    modalHost.replaceChildren(card);
    requestAnimationFrame(() => botIdInput?.focus());
  }

  return {
    renderCreateBotModal,
  };
}
