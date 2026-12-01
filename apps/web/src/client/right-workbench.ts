import { isJsonObject, type BoardSnapshotDto, type JsonObject } from "@mas-chat/protocol";
import type { WorkbenchApiClient } from "../workbench-client.js";
import type {
  BoardConflictView,
  RightWorkbenchTab,
  WorkbenchState,
  WorkbenchStore,
} from "../workbench-store.js";
import type { WorkbenchElements } from "./dom-types.js";

export interface RightWorkbenchController {
  loadBoard(): Promise<void>;
  loadMemoryIndex(): Promise<void>;
  render(state: WorkbenchState): void;
}

export function createRightWorkbenchController(options: {
  readonly api: WorkbenchApiClient;
  readonly elements: WorkbenchElements;
  readonly onReportError: (message: string) => void;
  readonly store: WorkbenchStore;
}): RightWorkbenchController {
  const { api, elements, onReportError, store } = options;

  for (const btn of elements.tabButtons) {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab as RightWorkbenchTab | undefined;
      if (!tab) return;
      store.dispatch({ type: "SET_RIGHT_TAB", tab });
      if (tab === "board") void loadBoard();
      if (tab === "memory") void loadMemoryIndex();
    });
  }

  async function loadBoard(): Promise<void> {
    try {
      const res = await api.requestJson("/api/board");
      if (isJsonObject(res.board)) {
        store.dispatch({
          type: "BOARD_LOADED",
          board: res.board as unknown as BoardSnapshotDto,
        });
      }
    } catch (error) {
      onReportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function saveBoardDraft(): Promise<void> {
    const board = store.getState().board;
    if (!board || board.dirtyDraft === undefined) return;
    try {
      await api.requestJson("/api/board/patch", {
        method: "POST",
        body: {
          content: board.dirtyDraft,
          baseRevision: board.draftBaseRevision ?? board.revision,
          author: "user",
        },
      });
      store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: undefined });
      await loadBoard();
    } catch (error) {
      const errObj = error as { status?: number; payload?: JsonObject; message?: string };
      if (errObj.status === 409 && isJsonObject(errObj.payload)) {
        const conflict: BoardConflictView = {
          headRevision: Number(errObj.payload.headRevision ?? board.revision),
          headContent: String(errObj.payload.headContent ?? board.content),
          conflicts: Array.isArray(errObj.payload.conflicts)
            ? (errObj.payload.conflicts as JsonObject[])
            : [],
          message: errObj.message ?? "BOARD.md 存在并发修改冲突",
        };
        store.dispatch({ type: "BOARD_CONFLICT_CHANGED", conflict });
        return;
      }
      onReportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function loadMemoryIndex(): Promise<void> {
    try {
      const res = await api.requestJson("/api/memory/index");
      store.dispatch({ type: "MEMORY_INDEX_LOADED", index: res });
    } catch (error) {
      onReportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function openMemoryFile(relPath: string): Promise<void> {
    try {
      const res = await api.requestJson(
        `/api/memory/file?path=${encodeURIComponent(relPath)}`,
      );
      store.dispatch({
        type: "MEMORY_FILE_LOADED",
        file: {
          path: String(res.path ?? relPath),
          content: String(res.content ?? ""),
          totalLines: Number(res.totalLines ?? 0),
        },
      });
    } catch (error) {
      onReportError(error instanceof Error ? error.message : String(error));
    }
  }

  function renderBoardPane(state: WorkbenchState): void {
    const board = state.board;
    if (!board) {
      elements.boardPane.textContent = "加载白板中…";
      return;
    }

    const wrap = document.createElement("div");
    wrap.className = "wb-pane-stack";

    const head = document.createElement("div");
    head.className = "wb-pane-header-row";
    const meta = document.createElement("span");
    meta.textContent = `BOARD.md · rev ${board.revision}${board.remoteRevision && board.remoteRevision > board.revision ? ` (远端 rev ${board.remoteRevision})` : ""} · ${board.lineCount} 行`;
    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "wb-mini-btn";
    refreshBtn.textContent = "刷新";
    refreshBtn.addEventListener("click", () => void loadBoard());
    head.append(meta, refreshBtn);

    const textarea = document.createElement("textarea");
    textarea.className = "wb-code-textarea";
    textarea.rows = 16;
    textarea.value = board.dirtyDraft ?? board.content;
    textarea.addEventListener("input", () => {
      store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: textarea.value });
    });

    const actions = document.createElement("div");
    actions.className = "wb-pane-actions";
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "button primary compact";
    saveBtn.textContent = "保存白板 (三路合并)";
    saveBtn.disabled = board.dirtyDraft === undefined;
    saveBtn.addEventListener("click", () => void saveBoardDraft());

    const discardBtn = document.createElement("button");
    discardBtn.type = "button";
    discardBtn.className = "button secondary compact";
    discardBtn.textContent = "放弃草稿";
    discardBtn.disabled = board.dirtyDraft === undefined;
    discardBtn.addEventListener("click", () => {
      store.dispatch({ type: "BOARD_DRAFT_CHANGED", draft: undefined });
    });
    actions.append(saveBtn, discardBtn);

    wrap.append(head, textarea, actions);

    if (board.conflict) {
      const conflictBox = document.createElement("div");
      conflictBox.className = "wb-conflict-box";
      conflictBox.textContent = `冲突：${board.conflict.message}（最新 rev ${board.conflict.headRevision}）`;
      wrap.append(conflictBox);
    }

    elements.boardPane.replaceChildren(wrap);
  }

  function renderMemoryPane(state: WorkbenchState): void {
    const wrap = document.createElement("div");
    wrap.className = "wb-pane-stack";

    const searchForm = document.createElement("form");
    searchForm.className = "wb-pane-header-row";
    const searchInput = document.createElement("input");
    searchInput.className = "wb-input";
    searchInput.placeholder = "检索长期记忆与历史对话…";
    const searchBtn = document.createElement("button");
    searchBtn.type = "submit";
    searchBtn.className = "wb-mini-btn";
    searchBtn.textContent = "检索";
    searchForm.append(searchInput, searchBtn);
    searchForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const q = searchInput.value.trim();
      if (!q) return;
      void api
        .requestJson("/api/memory/search", {
          method: "POST",
          body: { queries: [q], scope: "all" },
        })
        .then((res) => {
          store.dispatch({
            type: "MEMORY_SEARCH_LOADED",
            hits: Array.isArray(res.hits) ? (res.hits as JsonObject[]) : [],
          });
        })
        .catch((err) =>
          onReportError(err instanceof Error ? err.message : String(err)),
        );
    });
    wrap.append(searchForm);

    const files = ["MEMORY.md", "user.md"];
    const idx = state.memoryIndex;
    if (idx && Array.isArray(idx.topics)) {
      for (const t of idx.topics as Array<{ path?: string }>) {
        if (typeof t.path === "string") files.push(t.path);
      }
    }
    const list = document.createElement("div");
    list.className = "wb-memory-file-list";
    for (const rel of files) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "wb-mini-btn";
      btn.textContent = rel;
      btn.addEventListener("click", () => void openMemoryFile(rel));
      list.append(btn);
    }
    wrap.append(list);

    if (state.memoryActiveFile) {
      const pre = document.createElement("pre");
      pre.className = "wb-code-pre";
      pre.textContent = `# ${state.memoryActiveFile.path}\n\n${state.memoryActiveFile.content}`;
      wrap.append(pre);
    }

    if (state.memorySearchHits && state.memorySearchHits.length > 0) {
      const hitsEl = document.createElement("pre");
      hitsEl.className = "wb-code-pre";
      hitsEl.textContent = JSON.stringify(state.memorySearchHits.slice(0, 10), null, 2);
      wrap.append(hitsEl);
    }

    elements.memoryPane.replaceChildren(wrap);
  }

  function renderBillingPane(state: WorkbenchState): void {
    const wrap = document.createElement("div");
    wrap.className = "wb-pane-stack";

    const usage = state.usage;
    const summary = document.createElement("div");
    summary.className = "wb-stat-card";
    if (usage) {
      summary.textContent = [
        `累计调用：${usage.totalCalls} 次 · 总 Token：${usage.totals.totalTokens.toLocaleString()}`,
        `估算花费：$${usage.estimatedCostUsd.toFixed(4)}`,
        `今日 Subagent 支出：$${usage.subagentDailySpendUsd.toFixed(4)} / ${usage.subagentDailyBudgetUsd === null ? "无上限" : `$${usage.subagentDailyBudgetUsd.toFixed(2)}`}`,
      ].join("\n");
    } else {
      summary.textContent = "尚无用量统计。";
    }
    wrap.append(summary);

    if (state.contextReport) {
      const report = state.contextReport;
      const box = document.createElement("pre");
      box.className = "wb-code-pre";
      box.textContent = [
        `Thread: ${report.sessionId} (${report.binding.provider}/${report.binding.model})`,
        `Turns: ${report.totals.turnCount} (cold=${report.totals.coldTurnCount}, hot=${report.totals.hotTurnCount})`,
        `Chars: raw=${report.totals.rawPlainChars.toLocaleString()} -> outbound=${report.totals.outboundChars.toLocaleString()} (saved=${report.totals.savedChars.toLocaleString()})`,
      ].join("\n");
      wrap.append(box);
    }

    elements.billingPane.replaceChildren(wrap);
  }

  function render(state: WorkbenchState): void {
    for (const btn of elements.tabButtons) {
      const active = btn.dataset.tab === state.rightTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    elements.boardPane.hidden = state.rightTab !== "board";
    elements.memoryPane.hidden = state.rightTab !== "memory";
    elements.billingPane.hidden = state.rightTab !== "billing";

    if (state.rightTab === "board") renderBoardPane(state);
    else if (state.rightTab === "memory") renderMemoryPane(state);
    else renderBillingPane(state);
  }

  return { loadBoard, loadMemoryIndex, render };
}
