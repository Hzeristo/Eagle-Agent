import type { JsonObject } from "@mas-chat/protocol";
import type { WorkbenchApiClient } from "../workbench-client.js";
import type { RecallDrawerState, WorkbenchStore } from "../workbench-store.js";
import { createIcon } from "./icons.js";
import { renderRichText } from "./markdown.js";
import type { TooltipController } from "./tooltip.js";

function extractSliceText(chunk: JsonObject): string {
  // Prefer pure `inline_text` over LLM-scaffolded `<recalled_entity>` `content` (`P0-2`).
  if (typeof chunk.inline_text === "string") return chunk.inline_text;
  if (typeof chunk.inlineText === "string") return chunk.inlineText;
  if (typeof chunk.content === "string") return chunk.content;
  if (typeof chunk.slice === "string") return chunk.slice;
  if (typeof chunk.summary === "string") return chunk.summary;
  return JSON.stringify(chunk, null, 2);
}

export interface RecallDrawerController {
  closeDrawer(): void;
  openRef(ref: string): Promise<void>;
}

/**
 * Slide-over Chain-of-Recall Drawer (`POST /api/recall`) for paginating spilled `EntityRef`s
 * (`job:*`, `doc:*`, `mem:*`, `board#*`, `archive:*`, `turn:*`, `epoch:*`, `artifact:*`).
 */
export function createRecallDrawerController(options: {
  readonly api: WorkbenchApiClient;
  readonly store: WorkbenchStore;
  readonly tooltip: TooltipController;
}): RecallDrawerController {
  const { store, api, tooltip } = options;

  const backdrop = document.createElement("div");
  backdrop.className = "wb-drawer-backdrop";
  backdrop.dataset.open = "false";

  const panel = document.createElement("aside");
  panel.className = "wb-recall-drawer";
  panel.dataset.open = "false";
  panel.setAttribute("aria-label", "链式原文召回抽屉");

  const header = document.createElement("div");
  header.className = "wb-drawer-header";

  const titleWrap = document.createElement("div");
  titleWrap.className = "wb-drawer-title-wrap";
  const refBadge = document.createElement("code");
  refBadge.className = "wb-ref-code";
  const metaSpan = document.createElement("span");
  metaSpan.className = "wb-drawer-meta";
  titleWrap.append(refBadge, metaSpan);

  const headerActions = document.createElement("div");
  headerActions.className = "wb-drawer-actions";

  const copyRefBtn = document.createElement("button");
  copyRefBtn.type = "button";
  copyRefBtn.className = "icon-ghost-button copy-morph-btn";
  copyRefBtn.dataset.tooltip = "复制引用指针";
  copyRefBtn.append(
    createIcon("copy", "ui-icon icon-copy"),
    createIcon("check", "ui-icon icon-check"),
  );

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-ghost-button";
  closeBtn.dataset.tooltip = "关闭召回视图 (Esc)";
  closeBtn.setAttribute("aria-label", "关闭召回视图");
  closeBtn.append(createIcon("x", "ui-icon"));

  headerActions.append(copyRefBtn, closeBtn);
  header.append(titleWrap, headerActions);

  const body = document.createElement("div");
  body.className = "wb-drawer-body";

  const footer = document.createElement("div");
  footer.className = "wb-drawer-footer";
  footer.hidden = true;
  const loadMoreBtn = document.createElement("button");
  loadMoreBtn.type = "button";
  loadMoreBtn.className = "button secondary compact";
  loadMoreBtn.textContent = "继续展开后续切片";
  footer.append(loadMoreBtn);

  panel.append(header, body, footer);
  document.body.append(backdrop, panel);

  function closeDrawer(): void {
    store.dispatch({ type: "SET_RECALL_DRAWER", drawer: null });
  }

  backdrop.addEventListener("click", closeDrawer);
  closeBtn.addEventListener("click", closeDrawer);
  copyRefBtn.addEventListener("click", () => {
    const current = store.getState().recallDrawer;
    if (current?.ref) {
      void tooltip.copyWithFeedback(copyRefBtn, current.ref);
    }
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && store.getState().recallDrawer !== null) {
      closeDrawer();
    }
  });

  async function openRef(ref: string): Promise<void> {
    if (!ref) return;
    store.dispatch({
      type: "SET_RECALL_DRAWER",
      drawer: {
        ref,
        chunks: [],
        loading: true,
        hasMore: false,
      },
    });
    await fetchRecallSlice(ref, 0, []);
  }

  async function fetchRecallSlice(
    ref: string,
    offset: number,
    existingChunks: readonly JsonObject[],
  ): Promise<void> {
    try {
      const result = await api.requestJson("/api/recall", {
        method: "POST",
        body: { ref, offset, limit: 3600 },
      });
      const latest = store.getState().recallDrawer;
      if (!latest || latest.ref !== ref) return;
      const hasMore = result.has_more === true || result.hasMore === true;
      const nextOffset =
        typeof result.next_offset === "number"
          ? result.next_offset
          : typeof result.nextOffset === "number"
            ? result.nextOffset
            : undefined;
      store.dispatch({
        type: "SET_RECALL_DRAWER",
        drawer: {
          ref,
          chunks: [...existingChunks, result],
          loading: false,
          hasMore,
          ...(nextOffset !== undefined ? { nextOffset } : {}),
        },
      });
    } catch (error) {
      const latest = store.getState().recallDrawer;
      if (!latest || latest.ref !== ref) return;
      store.dispatch({
        type: "SET_RECALL_DRAWER",
        drawer: {
          ...latest,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  loadMoreBtn.addEventListener("click", () => {
    const current = store.getState().recallDrawer;
    if (!current || current.loading || !current.hasMore) return;
    store.dispatch({
      type: "SET_RECALL_DRAWER",
      drawer: { ...current, loading: true },
    });
    void fetchRecallSlice(
      current.ref,
      current.nextOffset ?? 0,
      current.chunks,
    );
  });

  let lastDrawerRef: RecallDrawerState | null = null;
  store.subscribe((state) => {
    const drawer = state.recallDrawer;
    if (drawer === lastDrawerRef) return;
    lastDrawerRef = drawer;

    const isOpen = drawer !== null;
    backdrop.dataset.open = String(isOpen);
    panel.dataset.open = String(isOpen);
    if (!drawer) return;

    refBadge.textContent = drawer.ref;
    body.replaceChildren();

    if (drawer.chunks.length === 0 && drawer.loading) {
      metaSpan.textContent = "正在召回原文切片…";
      const loadingRow = document.createElement("div");
      loadingRow.className = "wb-empty-hint";
      loadingRow.textContent = "正在从本地快照 / 记忆 / 轨迹仓读取…";
      body.append(loadingRow);
      footer.hidden = true;
      return;
    }

    if (drawer.error) {
      metaSpan.textContent = "召回受阻";
      const errBox = document.createElement("div");
      errBox.className = "wb-inline-alert danger";
      errBox.textContent = drawer.error;
      body.append(errBox);
    }

    let combinedText = "";
    let totalChars: number | null = null;
    const relatedRefs = new Set<string>();

    for (const chunk of drawer.chunks) {
      combinedText += (combinedText ? "\n" : "") + extractSliceText(chunk);
      if (typeof chunk.total_chars === "number") totalChars = chunk.total_chars;
      if (typeof chunk.totalChars === "number") totalChars = chunk.totalChars;
      const refs = chunk.related_refs ?? chunk.relatedRefs;
      if (Array.isArray(refs)) {
        for (const r of refs) {
          if (typeof r === "string") relatedRefs.add(r);
        }
      }
    }

    metaSpan.textContent =
      totalChars !== null
        ? `已载入 ${combinedText.length} / ${totalChars} 字`
        : `已载入 ${combinedText.length} 字`;

    if (combinedText) {
      const contentCard = document.createElement("div");
      contentCard.className = "wb-recall-markdown message-bubble";
      renderRichText(contentCard, combinedText);
      body.append(contentCard);
    }

    if (relatedRefs.size > 0) {
      const relSection = document.createElement("div");
      relSection.className = "wb-related-refs";
      const relLabel = document.createElement("span");
      relLabel.className = "wb-mini-label";
      relLabel.textContent = "关联引用：";
      relSection.append(relLabel);
      for (const rel of relatedRefs) {
        if (rel === drawer.ref) continue;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "wb-entity-chip";
        chip.textContent = rel;
        chip.addEventListener("click", () => void openRef(rel));
        relSection.append(chip);
      }
      body.append(relSection);
    }

    footer.hidden = !drawer.hasMore;
    loadMoreBtn.disabled = drawer.loading;
    loadMoreBtn.textContent = drawer.loading
      ? "正在续读…"
      : "继续展开后续切片";
  });

  return { openRef, closeDrawer };
}
