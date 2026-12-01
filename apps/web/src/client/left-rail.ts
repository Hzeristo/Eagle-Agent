import { CellState, type BackendProvider, type ThreadSummarySnapshot } from "@mas-chat/protocol";
import type { WorkbenchApiClient } from "../workbench-client.js";
import type { WorkbenchState, WorkbenchStore } from "../workbench-store.js";
import type { WorkbenchElements } from "./dom-types.js";

export interface LeftRailController {
  render(state: WorkbenchState): void;
}

const STATE_LABELS: Record<CellState["_tag"], string> = {
  Idle: "空闲",
  Queued: "排队",
  Running: "执行中",
  Suspended: "已挂起",
  Archived: "已归档",
};

function renderThreadButton(
  thread: ThreadSummarySnapshot,
  selected: boolean,
  isChild: boolean,
  onSelect: (id: string) => void,
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `session-item${selected ? " active" : ""}${isChild ? " wb-subagent-item" : ""}`;
  btn.setAttribute("role", "option");
  btn.setAttribute("aria-selected", String(selected));
  if (isChild) btn.style.paddingLeft = "24px";

  const title = document.createElement("div");
  title.className = "session-item-title";
  const prefix = isChild ? "↳ " : "";
  title.textContent = `${prefix}${thread.title ?? thread.objective ?? thread.threadId}`;

  const meta = document.createElement("div");
  meta.className = "session-item-meta";
  meta.textContent = `${thread.binding.provider}/${thread.binding.model} · ${STATE_LABELS[thread.state._tag]}`;

  btn.append(title, meta);
  btn.addEventListener("click", () => onSelect(thread.threadId));
  return btn;
}

export function createLeftRailController(options: {
  readonly api: WorkbenchApiClient;
  readonly elements: WorkbenchElements;
  readonly onArchiveThread: (threadId: string) => Promise<void>;
  readonly onInspectThread: (threadId: string) => Promise<void>;
  readonly onReportError: (message: string) => void;
  readonly onSelectThread: (threadId: string) => Promise<void>;
  readonly store: WorkbenchStore;
}): LeftRailController {
  const {
    api,
    elements,
    onArchiveThread,
    onInspectThread,
    onReportError,
    onSelectThread,
    store,
  } = options;

  elements.newThreadBtn.addEventListener("click", () => {
    store.dispatch({ type: "SET_MODAL", modal: { kind: "create_thread" } });
  });

  elements.rolloverBtn.addEventListener("click", () => {
    const armed = !store.getState().rolloverNextSubmit;
    store.dispatch({ type: "SET_ROLLOVER_NEXT", armed });
  });

  elements.inspectThreadBtn.addEventListener("click", () => {
    const id = store.getState().selectedThreadId;
    if (id) void onInspectThread(id);
  });

  elements.archiveThreadBtn.addEventListener("click", () => {
    const id = store.getState().selectedThreadId;
    if (id) void onArchiveThread(id);
  });

  function renderCreateModal(state: WorkbenchState): void {
    const open = state.activeModal?.kind === "create_thread";
    elements.modalBackdrop.dataset.open = String(open);
    if (!open) {
      elements.modalHost.replaceChildren();
      return;
    }

    const card = document.createElement("form");
    card.className = "wb-modal-card";
    const h = document.createElement("h3");
    h.textContent = "新建常驻执行串 (Thread)";

    const titleInput = document.createElement("input");
    titleInput.className = "wb-input";
    titleInput.placeholder = "标题（可选）";

    const backendSelect = document.createElement("select");
    backendSelect.className = "wb-input";
    for (const provider of ["openai", "gemini"] as const) {
      const p = state.providers[provider];
      const opt = document.createElement("option");
      opt.value = provider;
      opt.textContent = `${provider} · ${p.model}${p.apiKeyConfigured ? "" : " (未配置 Key)"}`;
      if (state.preferredBackend === provider) opt.selected = true;
      backendSelect.append(opt);
    }

    const actions = document.createElement("div");
    actions.className = "wb-modal-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "button secondary";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => {
      store.dispatch({ type: "SET_MODAL", modal: null });
    });

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "button primary";
    submitBtn.textContent = "创建";
    actions.append(cancelBtn, submitBtn);

    card.append(h, titleInput, backendSelect, actions);
    card.addEventListener("submit", (e) => {
      e.preventDefault();
      const backend = backendSelect.value as BackendProvider;
      const title = titleInput.value.trim();
      void (async () => {
        try {
          const res = await api.requestJson("/api/threads", {
            method: "POST",
            body: {
              backend,
              ...(title ? { title } : {}),
            },
          });
          store.dispatch({ type: "SET_MODAL", modal: null });
          const created = res.thread as unknown as ThreadSummarySnapshot;
          if (created?.threadId) {
            await onSelectThread(created.threadId);
          }
        } catch (error) {
          onReportError(error instanceof Error ? error.message : String(error));
        }
      })();
    });

    elements.modalHost.replaceChildren(card);
  }

  function render(state: WorkbenchState): void {
    elements.connDot.dataset.status = state.connection;
    elements.connDot.dataset.tooltip =
      state.connection === "live"
        ? "常驻守护进程实时连接"
        : state.connection === "reconnecting"
          ? "守护进程重连中…"
          : "守护进程连接中…";

    // Group children directly under their parent thread
    const childrenByParent = new Map<string, ThreadSummarySnapshot[]>();
    const roots: ThreadSummarySnapshot[] = [];
    const byId = new Set(state.threads.map((t) => t.threadId));
    for (const thread of state.threads) {
      if (thread.parentThreadId && byId.has(thread.parentThreadId)) {
        const list = childrenByParent.get(thread.parentThreadId) ?? [];
        list.push(thread);
        childrenByParent.set(thread.parentThreadId, list);
      } else {
        roots.push(thread);
      }
    }

    const nodes: HTMLElement[] = [];
    for (const root of roots) {
      nodes.push(
        renderThreadButton(
          root,
          root.threadId === state.selectedThreadId,
          false,
          (id) => void onSelectThread(id),
        ),
      );
      for (const child of childrenByParent.get(root.threadId) ?? []) {
        nodes.push(
          renderThreadButton(
            child,
            child.threadId === state.selectedThreadId,
            true,
            (id) => void onSelectThread(id),
          ),
        );
      }
    }
    if (nodes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "wb-empty-hint";
      empty.textContent = "尚无执行串，点击上方新建";
      nodes.push(empty);
    }
    elements.threadList.replaceChildren(...nodes);

    const selected = state.threads.find(
      (t) => t.threadId === state.selectedThreadId,
    );
    elements.selectedThreadTools.hidden = !selected;
    elements.rolloverBtn.dataset.armed = String(state.rolloverNextSubmit);
    elements.rolloverBtn.textContent = state.rolloverNextSubmit
      ? "换帧已武装 ✓"
      : "换帧提交";
    elements.archiveThreadBtn.disabled =
      !selected || CellState.$is("Archived")(selected.state);

    renderCreateModal(state);
  }

  return { render };
}
