import { renderSources, updateCitations } from "./citations.js";
import { createMarkdownEditor } from "./editor.js";
import { createIcon } from "./icons.js";
import { renderRichText } from "./markdown.js";
import { createProcessTimeline } from "./process.js";
import {
  describeToolActivity,
  projectSanitizedPartsForWeb,
  visualToolPhase,
} from "../dist/process-format.js";
import {
  extractInlineEntityRefs,
  parseComposedUserEnvelope,
} from "../dist/turn-envelope.js";
import { resolveComposerSubmitGear } from "../dist/workbench-store.js";

function createActionIconBtn({ action, icon, label, disabled = false }) {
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

function createCopyMorphBtn({ action, label }) {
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

function statusNoticeForTurn(status) {
  switch (status) {
    case "queued":
    case "in_progress":
      return "响应生成中…";
    case "failed":
      return "响应生成失败";
    case "incomplete":
      return "响应未完成";
    case "cancelled":
      return "响应已急停";
    default:
      return null;
  }
}

function statusDetailForTurn(turn) {
  if (turn.status === "failed" && turn.error?.message) {
    const clean = String(turn.error.message).replace(/\s+/g, " ").trim();
    return clean.length <= 96 ? clean : `${clean.slice(0, 95)}…`;
  }
  if (
    turn.status === "incomplete" &&
    turn.localTermination === "tool_round_limit"
  ) {
    return "已达单轮本地工具翻阅预算上限";
  }
  return null;
}

function epochReasonLabel(reason) {
  switch (reason) {
    case "manual":
      return "手动换帧";
    case "idle_stale":
      return "静默换帧";
    case "ceiling":
      return "触顶换帧";
    case "migrated_v3":
      return "自 v3 迁移";
    default:
      return "初始帧";
  }
}

/**
 * Center Pane Controller:
 * - Continuous Cross-Epoch Literary Stream (`projectSanitizedPartsForWeb` + `parseComposedUserEnvelope`);
 * - Embedded `Inline & Spill` Deliverable & Signal Cards (`Adopt / Archive / Dismiss` + `Recall` Drawer);
 * - Selection-Safe rAF Streaming (`flushAssistantRenders`);
 * - 4-Gear Full-Duplex Composer (`Enter` Say / Gear 2 Soft Steer, `Ctrl/Cmd+Enter` Gear 3 Surgical Preempt,
 *   Gear 1 Coalesce toggle, `Esc` / Stop Gear 4 Abort);
 * - Neutral Cross-Bot Second Opinion (`独立二审`) Modal & Schema v3 Migration Card.
 */
export function createCenterPaneController({
  elements,
  store,
  api,
  tooltip,
  onSelectBot,
  onReloadBotTimeline,
  onOpenRef,
  onDispositionJob,
  onInspectBotContext,
  onRunMigration,
  reportError,
}) {
  const runtime = {
    assistantNodes: new Map(),
    liveProcess: null,
    activeStreamBotId: null,
    streamController: null,
    streamGeneration: 0,
    rafId: null,
    renderedBotKey: "",
  };

  const promptEditor = createMarkdownEditor(elements.prompt, {
    placeholder: "输入消息…… (Enter 发送，Shift+Enter 换行)",
    onSubmit: () => void handleComposerSubmit(false),
    onModSubmit: () => void handleComposerSubmit(true),
    onEscape: () => {
      if (isSelectedBotRunning()) {
        void triggerAbortTurn();
        return true;
      }
      return false;
    },
    onChange: () => syncComposerChrome(),
  });

  function isSelectedBotRunning() {
    const state = store.getState();
    const botId = state.selectedBotId;
    if (!botId) return false;
    const bot = state.bots.find((b) => b.botId === botId);
    const tl = state.timelinesByBot[botId];
    return (
      runtime.activeStreamBotId === botId ||
      bot?.status === "running" ||
      tl?.isRunning === true
    );
  }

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
    if (runtime.rafId !== null) {
      cancelAnimationFrame(runtime.rafId);
      runtime.rafId = null;
    }
    let shouldScroll = false;
    const streaming = isSelectedBotRunning();
    for (const node of runtime.assistantNodes.values()) {
      if (!node.dirty) continue;
      if (!force && streaming && hasActiveSelectionInside(node.bubble)) {
        continue;
      }
      renderRichText(node.bubble, node.raw);
      renderEntityRefChips(node.refsRow, extractInlineEntityRefs(node.raw));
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
    if (runtime.rafId === null) {
      runtime.rafId = requestAnimationFrame(() => flushAssistantRenders(false));
    }
  }

  document.addEventListener("selectionchange", () => {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) {
      const anyDirty = [...runtime.assistantNodes.values()].some((n) => n.dirty);
      if (anyDirty) flushAssistantRenders(false);
    }
  });

  elements.messages.addEventListener("scroll", updateScrollPill, {
    passive: true,
  });
  elements.scrollBottom.addEventListener("click", () =>
    scrollMessagesToBottom(true),
  );

  elements.rightToggleBtn.addEventListener("click", () => {
    store.dispatch({ type: "TOGGLE_PANE", pane: "right" });
  });

  elements.topReviewBtn.addEventListener("click", () => {
    const state = store.getState();
    if (!state.selectedBotId) return;
    store.dispatch({
      type: "SET_MODAL",
      modal: {
        kind: "neutral_review",
        sourceBotId: state.selectedBotId,
        defaultRefs: [],
      },
    });
  });

  elements.topWaterLevelBtn.addEventListener("click", () => {
    const botId = store.getState().selectedBotId;
    if (botId) onInspectBotContext(botId);
  });

  elements.gearCoalesceBtn.addEventListener("click", () => {
    const current = store.getState().coalesceArmed;
    store.dispatch({ type: "SET_COALESCE_ARMED", armed: !current });
  });

  elements.gearSteerBtn.addEventListener("click", () => {
    void handleComposerSubmit(false);
  });

  elements.gearPreemptBtn.addEventListener("click", () => {
    void handleComposerSubmit(true);
  });

  elements.stop.addEventListener("click", () => {
    void triggerAbortTurn();
  });

  elements.composer.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void handleComposerSubmit(false);
  });

  function renderEntityRefChips(container, refs) {
    container.replaceChildren();
    container.hidden = !refs || refs.length === 0;
    if (!refs || refs.length === 0) return;
    for (const ref of refs) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "wb-entity-chip";
      chip.dataset.ref = ref;
      chip.append(createIcon("file-text", "ui-icon"));
      const txt = document.createElement("span");
      txt.textContent = ref;
      chip.append(txt);
      container.append(chip);
    }
  }

  function renderTriggerDeliveryCard(trigger) {
    const card = document.createElement("section");
    card.className = "wb-deliverable-card";

    const header = document.createElement("div");
    header.className = "wb-deliverable-header";

    const badge = document.createElement("span");
    badge.className = "session-tag";
    badge.append(createIcon("cpu", "ui-icon"));
    const badgeLabel = document.createElement("span");
    badgeLabel.textContent =
      trigger.source === "worker"
        ? `后台任务交付 · ${trigger.kind}`
        : `${trigger.source} · ${trigger.kind}`;
    badge.append(badgeLabel);
    header.append(badge);

    if (trigger.ref) {
      const refChip = document.createElement("button");
      refChip.type = "button";
      refChip.className = "wb-entity-chip";
      refChip.dataset.ref = trigger.ref;
      refChip.textContent = trigger.ref;
      header.append(refChip);
    }

    const body = document.createElement("div");
    body.className = "wb-deliverable-body message-bubble";
    renderRichText(body, trigger.body);

    const inlineRefs = extractInlineEntityRefs(trigger.body).filter(
      (r) => r !== trigger.ref,
    );
    const refsRow = document.createElement("div");
    refsRow.className = "wb-inline-refs-row";
    renderEntityRefChips(refsRow, inlineRefs);

    card.append(header, body, refsRow);

    if (trigger.jobId) {
      const job = store
        .getState()
        .jobs.find((candidate) => candidate.jobId === trigger.jobId);
      const dispRow = document.createElement("div");
      dispRow.className = "wb-disposition-row";

      const currentDisp = job?.disposition ?? "pending";
      const label = document.createElement("span");
      label.className = "wb-mini-label";
      label.textContent =
        currentDisp === "pending"
          ? "交付处置："
          : `已标记为：${currentDisp}`;
      dispRow.append(label);

      for (const [dispKey, dispText] of [
        ["adopted", "采纳"],
        ["archived", "归档"],
        ["dismissed", "忽略"],
      ]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `wb-mini-btn${currentDisp === dispKey ? " active" : ""}`;
        btn.dataset.action = "job-disposition";
        btn.dataset.jobId = trigger.jobId;
        btn.dataset.disposition = dispKey;
        btn.textContent = dispText;
        dispRow.append(btn);
      }
      card.append(dispRow);
    }

    return card;
  }

  function renderNeutralReviewCard(neutralReview) {
    const card = document.createElement("div");
    card.className = "wb-review-packet-card";
    const head = document.createElement("div");
    head.className = "wb-review-packet-head";
    head.append(createIcon("scale", "ui-icon"));
    const title = document.createElement("span");
    title.textContent = neutralReview.groupId
      ? `独立无偏二审委托 · 组 ${neutralReview.groupId}`
      : "独立无偏二审委托（零倾向原始证据重审）";
    head.append(title);
    card.append(head);

    if (neutralReview.refs.length > 0) {
      const refsRow = document.createElement("div");
      refsRow.className = "wb-inline-refs-row";
      renderEntityRefChips(refsRow, neutralReview.refs);
      card.append(refsRow);
    }
    return card;
  }

  function appendUserBubble({ text, turnId, botId, boardSynced }) {
    const wrapper = document.createElement("article");
    wrapper.className = "message user";
    if (turnId) wrapper.dataset.turnId = turnId;

    if (boardSynced) {
      const pill = document.createElement("span");
      pill.className = "wb-board-sync-pill";
      pill.textContent = "附带白板差量同步";
      wrapper.append(pill);
    }

    if (text) {
      const bubble = document.createElement("div");
      bubble.className = "message-bubble";
      renderRichText(bubble, text);
      wrapper.append(bubble);
    }

    const actions = document.createElement("div");
    actions.className = "message-actions";
    const copyBtn = createCopyMorphBtn({
      action: "copy-user",
      label: "复制消息",
    });
    copyBtn.dataset.copyText = text;
    actions.append(copyBtn);

    if (turnId && botId) {
      const reviewBtn = createActionIconBtn({
        action: "open-review",
        icon: "scale",
        label: "交另一常驻 Bot 独立二审",
      });
      reviewBtn.dataset.turnRef = `turn:${botId}/${turnId}`;
      actions.append(reviewBtn);
    }

    wrapper.append(actions);
    elements.messages.append(wrapper);
  }

  function appendAssistantBubble({
    id,
    phase,
    text,
    citations,
    turnId,
    botId,
  }) {
    const wrapper = document.createElement("article");
    wrapper.className = `message assistant${phase === "commentary" ? " commentary" : ""}`;
    wrapper.dataset.messageId = id;

    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    renderRichText(bubble, text);

    const sources = document.createElement("div");
    sources.className = "message-sources";
    sources.setAttribute("aria-label", "来源");
    sources.hidden = true;

    const refsRow = document.createElement("div");
    refsRow.className = "wb-inline-refs-row";
    const extractedRefs = extractInlineEntityRefs(text);
    renderEntityRefChips(refsRow, extractedRefs);

    const node = {
      id,
      wrapper,
      bubble,
      sources,
      refsRow,
      raw: text,
      dirty: false,
      followAfterRender: false,
      citations: new Map(),
    };
    for (const citation of citations ?? []) {
      node.citations.set(citation.url, citation);
    }
    renderSources(node);
    wrapper.append(bubble, refsRow, sources);

    if (phase !== "commentary") {
      runtime.assistantNodes.set(id, node);
      const actions = document.createElement("div");
      actions.className = "message-actions";

      const copyBtn = createCopyMorphBtn({
        action: "copy-assistant",
        label: "复制回答",
      });
      copyBtn.dataset.messageId = id;
      actions.append(copyBtn);

      if (turnId && botId) {
        const reviewBtn = createActionIconBtn({
          action: "open-review",
          icon: "scale",
          label: "打包本轮证据交另一 Bot 独立二审",
        });
        reviewBtn.dataset.turnRef = `turn:${botId}/${turnId}`;
        reviewBtn.dataset.extraRefs = extractedRefs.join(",");
        actions.append(reviewBtn);
      }

      wrapper.append(actions);
    }

    elements.messages.append(wrapper);
    return node;
  }

  function appendTurnStatusRow(status, text, detail) {
    const row = document.createElement("div");
    row.className = "response-status";
    row.dataset.status = status;
    row.setAttribute("role", "status");
    const iconName =
      status === "failed" || status === "incomplete"
        ? "alert-circle"
        : status === "cancelled"
          ? "square-stop"
          : "sparkles";
    row.append(createIcon(iconName, "ui-icon"));
    const label = document.createElement("span");
    label.textContent = text;
    row.append(label);
    if (detail) {
      const detailEl = document.createElement("span");
      detailEl.className = "response-status-detail";
      detailEl.textContent = `· ${detail}`;
      row.append(detailEl);
    }
    elements.messages.append(row);
  }

  function ensureLiveProcess() {
    if (runtime.liveProcess) return runtime.liveProcess;
    elements.messages.querySelector(".empty-state")?.remove();
    const follow = isNearBottom();
    const timeline = createProcessTimeline({
      renderRichText,
      active: true,
      onMutate: maybeFollowBottom,
    });
    elements.messages.append(timeline.element);
    runtime.liveProcess = timeline;
    if (follow) scrollMessagesToBottom();
    return timeline;
  }

  function renderMigrationCard() {
    elements.messages.replaceChildren();
    const card = document.createElement("section");
    card.className = "empty-state wb-migration-card";
    const h2 = document.createElement("h2");
    h2.textContent = "升级至 Schema v4 常驻工作台";
    const p = document.createElement("p");
    p.textContent =
      "检测到当前数据目录为旧版 Schema v3 单会话索引。按架构安全准则，系统绝不静默改写旧目录；点击下方按钮即可执行事务级无损迁移并唤醒守护进程。";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "button primary wb-migrate-cta";
    btn.textContent = "一键无损迁移至 Schema v4";
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = "正在执行事务迁移并启动守护进程…";
      try {
        await onRunMigration();
      } catch (error) {
        btn.disabled = false;
        btn.textContent = "一键无损迁移至 Schema v4";
        reportError(error instanceof Error ? error.message : String(error));
      }
    });
    card.append(h2, p, btn);
    elements.messages.append(card);
  }

  function renderZeroBotsOnboarding(state) {
    elements.messages.replaceChildren();
    const wrap = document.createElement("section");
    wrap.className = "empty-state";
    const h2 = document.createElement("h2");
    h2.textContent = "展卷设席 · 常驻书斋";
    const p = document.createElement("p");
    p.textContent =
      "每位常驻 Bot 绑定独立原生引擎（OpenAI Responses / Gemini Interactions），共享同一块 BOARD.md 白板与四层长期记忆。";

    const row = document.createElement("div");
    row.className = "wb-quick-seat-row";

    const quickCreate = async (botId, displayName, backend) => {
      try {
        await api.requestJson("/api/bots", {
          method: "POST",
          body: { botId, displayName, backend },
        });
        await onSelectBot(botId);
        promptEditor.commands.focus();
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      }
    };

    const btnOpenAI = document.createElement("button");
    btnOpenAI.type = "button";
    btnOpenAI.className = "button secondary";
    btnOpenAI.textContent = `启用 OpenAI 席位 (astra · ${state.providers.openai.model})`;
    btnOpenAI.addEventListener("click", () =>
      void quickCreate("astra", "Astra · 主读席", "openai"),
    );

    const btnGemini = document.createElement("button");
    btnGemini.type = "button";
    btnGemini.className = "button secondary";
    btnGemini.textContent = `启用 Gemini 席位 (argon · ${state.providers.gemini.model})`;
    btnGemini.addEventListener("click", () =>
      void quickCreate("argon", "Argon · 考据席", "gemini"),
    );

    const btnCustom = document.createElement("button");
    btnCustom.type = "button";
    btnCustom.className = "button primary";
    btnCustom.textContent = "+ 自定义席位…";
    btnCustom.addEventListener("click", () =>
      store.dispatch({ type: "SET_MODAL", modal: { kind: "create_bot" } }),
    );

    row.append(btnOpenAI, btnGemini, btnCustom);
    wrap.append(h2, p, row);
    elements.messages.append(wrap);
  }

  function renderBotTimeline(timeline) {
    flushAssistantRenders(true);
    elements.messages.replaceChildren();
    runtime.assistantNodes.clear();
    runtime.liveProcess = null;

    const botId = timeline.bot.botId;
    let totalTurnsRendered = 0;

    for (const [idx, block] of timeline.epochs.entries()) {
      if (timeline.epochs.length > 1 || idx > 0 || block.epoch.seq > 1) {
        const divider = document.createElement("div");
        divider.className = "wb-epoch-divider";
        const span = document.createElement("span");
        span.textContent = `第 ${block.epoch.seq} 帧 · ${epochReasonLabel(block.epoch.rolloverReason)} · ${block.epoch.binding.model}`;
        divider.append(span);
        elements.messages.append(divider);
      }

      for (const turn of block.turns) {
        totalTurnsRendered += 1;
        const envelope = parseComposedUserEnvelope(turn.userText);

        for (const trig of envelope.triggers) {
          elements.messages.append(renderTriggerDeliveryCard(trig));
        }
        if (envelope.neutralReview) {
          elements.messages.append(
            renderNeutralReviewCard(envelope.neutralReview),
          );
        }

        appendUserBubble({
          text: envelope.cleanUserText,
          turnId: turn.turnId,
          botId,
          boardSynced: Boolean(envelope.boardDeltaXml),
        });

        const projected = projectSanitizedPartsForWeb(
          turn.parts,
          turn.provider,
          envelope.cleanUserText,
        );
        const turnActive =
          turn.status === "in_progress" || turn.status === "queued";

        if (
          (projected.processSteps && projected.processSteps.length > 0) ||
          turnActive
        ) {
          const proc = createProcessTimeline({
            renderRichText,
            initialSteps: projected.processSteps ?? [],
            active: turnActive,
            onMutate: maybeFollowBottom,
          });
          elements.messages.append(proc.element);
          if (turnActive) {
            runtime.liveProcess = proc;
          }
        }

        for (const assistant of projected.assistantMessages) {
          appendAssistantBubble({
            id: assistant.id,
            phase: assistant.phase,
            text: assistant.text,
            citations: assistant.citations,
            turnId: turn.turnId,
            botId,
          });
        }

        const notice = statusNoticeForTurn(turn.status);
        if (notice && !turnActive) {
          appendTurnStatusRow(turn.status, notice, statusDetailForTurn(turn));
        }
      }
    }

    if (totalTurnsRendered === 0) {
      const empty = document.createElement("section");
      empty.className = "empty-state";
      const h2 = document.createElement("h2");
      h2.textContent = timeline.bot.displayName || timeline.bot.botId;
      const p = document.createElement("p");
      p.textContent = `已绑定 ${timeline.bot.binding.provider} · ${timeline.bot.binding.model}。随时发送首条指令，或在运行中全双工实时引导、抢占与协同派单。`;
      empty.append(h2, p);
      elements.messages.append(empty);
    }

    requestAnimationFrame(() => scrollMessagesToBottom(false));
  }

  function handleLiveNormalizedEvent(event, botId, activeTurnId = "") {
    if (store.getState().selectedBotId !== botId) return;

    if (event.kind === "lifecycle") {
      ensureLiveProcess();
    } else if (event.kind === "reasoning") {
      if (event.delta) {
        ensureLiveProcess().upsertReasoning({
          key: JSON.stringify([event.responseId ?? "", event.itemId]),
          delta: event.delta,
          expandable: event.expandable === true,
          streaming: true,
        });
      }
    } else if (event.kind === "tool") {
      const desc = describeToolActivity({
        toolType: event.toolType,
        ...(event.name ? { name: event.name } : {}),
        phase: visualToolPhase(event.toolType, event.status),
        descriptor: event.descriptor,
      });
      ensureLiveProcess().upsertTool({
        key: event.callId || event.itemId,
        toolType: event.toolType,
        status: event.status,
        icon: desc.icon,
        title: desc.title,
        detail: desc.detail,
        errorText: desc.errorText,
      });
    } else if (event.kind === "assistant_text") {
      let node = runtime.assistantNodes.get(event.itemId);
      if (!node) {
        elements.messages.querySelector(".empty-state")?.remove();
        node = appendAssistantBubble({
          id: event.itemId,
          phase: event.phase,
          text: "",
          citations: [],
          turnId: activeTurnId,
          botId,
        });
      }
      if (event.phase === "commentary") {
        node.wrapper.classList.add("commentary");
      }
      if (typeof event.delta === "string" && event.delta.length > 0) {
        if (event.phase !== "commentary") {
          runtime.liveProcess?.collapseAfterAnswer();
          store.dispatch({
            type: "BOT_LIVE_RUNNING_CHANGED",
            botId,
            isRunning: true,
            visibleCharsDelta: event.delta.length,
          });
        }
        const follow = isNearBottom();
        node.raw += event.delta;
        scheduleAssistantRender(node, follow);
      }
    } else if (event.kind === "annotation" || event.kind === "citations") {
      updateCitations(event, {
        getAssistantNode: (itemId) => runtime.assistantNodes.get(itemId),
        ensureAssistantNode: (itemId) =>
          appendAssistantBubble({
            id: itemId,
            phase: "unknown",
            text: "",
            citations: [],
            turnId: "",
            botId,
          }),
      });
    } else if (event.kind === "terminal") {
      flushAssistantRenders(true);
      runtime.liveProcess?.finalize(event.status);
    } else if (event.kind === "error") {
      ensureLiveProcess().addError(event.error?.message || "stream error");
    }
  }

  async function driveBotSayOrReviewStream(botId, endpointUrl, body, displayUserText) {
    runtime.streamController?.abort();
    const controller = new AbortController();
    runtime.streamController = controller;
    runtime.activeStreamBotId = botId;
    const myGen = ++runtime.streamGeneration;

    store.dispatch({
      type: "BOT_LIVE_RUNNING_CHANGED",
      botId,
      isRunning: true,
    });

    if (store.getState().selectedBotId === botId) {
      elements.messages.querySelector(".empty-state")?.remove();
      runtime.liveProcess = null;
      if (displayUserText) {
        appendUserBubble({
          text: displayUserText,
          turnId: "",
          botId,
          boardSynced: false,
        });
      }
      ensureLiveProcess();
      scrollMessagesToBottom(false);
    }
    syncComposerChrome();

    let startedTurnId = "";
    try {
      await api.streamBotTurn(endpointUrl, body, {
        signal: controller.signal,
        onStarted: ({ turnId }) => {
          startedTurnId = turnId;
        },
        onEvent: (ev) => {
          if (runtime.streamGeneration !== myGen) return;
          handleLiveNormalizedEvent(ev, botId, startedTurnId);
        },
      });
    } catch (error) {
      if (controller.signal.aborted || runtime.streamGeneration !== myGen) {
        return;
      }
      reportError(error instanceof Error ? error.message : String(error));
    } finally {
      if (runtime.streamGeneration === myGen) {
        runtime.streamController = null;
        runtime.activeStreamBotId = null;
        store.dispatch({
          type: "BOT_LIVE_RUNNING_CHANGED",
          botId,
          isRunning: false,
        });
        await onReloadBotTimeline(botId);
        syncComposerChrome();
        promptEditor.commands.focus();
      }
    }
  }

  async function handleComposerSubmit(modKey) {
    const state = store.getState();
    if (state.connection === "migration_required") return;

    const text = promptEditor.getMarkdown().trim();
    if (!text) return;

    let botId = state.selectedBotId;
    if (!botId) {
      const chosenBackend =
        state.preferredBackend ??
        (state.providers.openai.apiKeyConfigured
          ? "openai"
          : state.providers.gemini.apiKeyConfigured
            ? "gemini"
            : null);
      if (!chosenBackend) {
        store.dispatch({ type: "SET_MODAL", modal: { kind: "create_bot" } });
        return;
      }
      const defaultSeat = chosenBackend === "gemini" ? "argon" : "astra";
      try {
        await api.requestJson("/api/bots", {
          method: "POST",
          body: { botId: defaultSeat, backend: chosenBackend },
        });
        botId = defaultSeat;
        store.dispatch({ type: "SELECT_BOT", botId });
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
        return;
      }
    }

    const running = isSelectedBotRunning();
    const liveState = state.timelinesByBot[botId]?.liveState;
    const gear = resolveComposerSubmitGear({
      isBotRunning: running,
      modKey,
      coalesceArmed: state.coalesceArmed,
      ...(liveState ? { liveState } : {}),
    });

    promptEditor.commands.clearContent(false);
    syncComposerChrome();

    if (gear === "say") {
      await driveBotSayOrReviewStream(
        botId,
        `/api/bots/${encodeURIComponent(botId)}/say`,
        { prompt: text },
        text,
      );
      return;
    }

    try {
      if (gear === "steer") {
        const receipt = await api.requestJson(
          `/api/bots/${encodeURIComponent(botId)}/steer`,
          { method: "POST", body: { text } },
        );
        ensureLiveProcess().upsertReasoning({
          key: `local-steer-${Date.now()}`,
          title: receipt.accepted
            ? `已排入步间引导：${text.slice(0, 60)}`
            : `步间引导未接纳（轮次收尾中）：${text.slice(0, 48)}`,
          text: text.length > 60 ? text : "",
          expandable: text.length > 60,
          streaming: false,
        });
      } else if (gear === "preempt_step") {
        ensureLiveProcess().upsertReasoning({
          key: `local-preempt-${Date.now()}`,
          title: `触发保前缀抢占 (Gear 3)：${text.slice(0, 56)}`,
          text: text.length > 56 ? text : "",
          expandable: text.length > 56,
          streaming: false,
        });
        await api.requestJson(
          `/api/bots/${encodeURIComponent(botId)}/interrupt`,
          {
            method: "POST",
            body: { kind: "preempt_step", steerPrompt: text },
          },
        );
      } else if (gear === "coalesce") {
        store.dispatch({ type: "SET_COALESCE_ARMED", armed: false });
        ensureLiveProcess().upsertReasoning({
          key: `local-coalesce-${Date.now()}`,
          title: `触发首字前无感合流重发 (Gear 1)：${text.slice(0, 52)}`,
          text: "",
          expandable: false,
          streaming: false,
        });
        await api.requestJson(
          `/api/bots/${encodeURIComponent(botId)}/interrupt`,
          {
            method: "POST",
            body: { kind: "coalesce", mergedPrompt: text },
          },
        );
      }
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function triggerAbortTurn() {
    const botId = store.getState().selectedBotId;
    if (!botId || !isSelectedBotRunning()) return;
    elements.stop.disabled = true;
    try {
      await api.requestJson(`/api/bots/${encodeURIComponent(botId)}/interrupt`, {
        method: "POST",
        body: { kind: "abort_turn", reason: "user_web_stop" },
      });
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
    } finally {
      elements.stop.disabled = false;
    }
  }

  function syncComposerChrome() {
    const state = store.getState();
    const migrationBlocked = state.connection === "migration_required";
    const running = isSelectedBotRunning();
    const hasText = promptEditor.getMarkdown().trim().length > 0;
    const activeBot = state.bots.find((b) => b.botId === state.selectedBotId);
    const liveState = state.selectedBotId
      ? state.timelinesByBot[state.selectedBotId]?.liveState
      : undefined;

    promptEditor.setEditable(!migrationBlocked);
    elements.prompt.toggleAttribute("inert", migrationBlocked);
    promptEditor.setPlaceholder(
      running
        ? "全双工运行中：Enter 步间顺滑引导 · Ctrl+Enter 保前缀抢占 · Esc 急停"
        : activeBot
          ? `向 ${activeBot.displayName || activeBot.botId} 发送指令…… (Enter 发送，Shift+Enter 换行)`
          : "输入消息…… (Enter 发送，Shift+Enter 换行)",
    );

    elements.duplexBar.hidden = !running;
    if (running) {
      const canCoalesce =
        (liveState?.interactionIndex ?? 0) === 0 &&
        (liveState?.visibleChars ?? 0) === 0;
      elements.gearCoalesceBtn.disabled = !canCoalesce;
      elements.gearCoalesceBtn.dataset.armed = String(
        state.coalesceArmed && canCoalesce,
      );
      elements.gearSteerBtn.disabled = !hasText;
      elements.gearPreemptBtn.disabled = !hasText;
    }

    elements.send.dataset.active = String(!running);
    elements.send.disabled = migrationBlocked || !hasText;
    elements.stop.dataset.active = String(running);
    elements.stop.disabled = !running;
  }

  function syncTopHeader(state) {
    const activeBot = state.bots.find((b) => b.botId === state.selectedBotId);
    const timeline = state.selectedBotId
      ? state.timelinesByBot[state.selectedBotId]
      : undefined;

    if (!activeBot) {
      elements.topBotTitle.textContent = "常驻书斋";
      elements.topBotMeta.textContent =
        state.connection === "migration_required"
          ? "待迁移 Schema v3 数据目录"
          : "创建或选择左侧常驻席位";
      elements.topReviewBtn.hidden = true;
      elements.topWaterLevelBtn.hidden = true;
    } else {
      const running = isSelectedBotRunning();
      const latestEpoch = timeline?.epochs.at(-1)?.epoch;
      elements.topBotTitle.textContent =
        activeBot.displayName || activeBot.botId;
      elements.topBotMeta.textContent = `${activeBot.binding.provider} · ${activeBot.binding.model}${latestEpoch ? ` · 第 ${latestEpoch.seq} 帧` : ""}${running ? " · 运行中" : ""}`;
      elements.topReviewBtn.hidden = false;
      elements.topWaterLevelBtn.hidden = false;
    }

    elements.rightToggleBtn.setAttribute(
      "aria-expanded",
      String(!state.rightCollapsed),
    );
    elements.rightToggleBtn.dataset.tooltip = state.rightCollapsed
      ? "展开右侧工作台"
      : "收起右侧工作台";
  }

  elements.messages.addEventListener("click", async (event) => {
    const refChip = event.target.closest?.(".wb-entity-chip[data-ref]");
    if (refChip) {
      onOpenRef(refChip.dataset.ref);
      return;
    }

    const button = event.target.closest?.("button[data-action]");
    if (!button) return;

    if (button.dataset.action === "copy-code") {
      const pre = button.closest(".code-block-wrap")?.querySelector("pre");
      if (pre) await tooltip.copyWithFeedback(button, pre.textContent ?? "");
      return;
    }
    if (button.dataset.action === "copy-assistant") {
      const node = runtime.assistantNodes.get(button.dataset.messageId);
      if (node) await tooltip.copyWithFeedback(button, node.raw);
      return;
    }
    if (button.dataset.action === "copy-user") {
      await tooltip.copyWithFeedback(button, button.dataset.copyText ?? "");
      return;
    }
    if (button.dataset.action === "open-review") {
      const state = store.getState();
      const turnRef = button.dataset.turnRef ?? "";
      const extra = (button.dataset.extraRefs ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const refs = [turnRef, ...extra].filter(Boolean);
      store.dispatch({
        type: "SET_MODAL",
        modal: {
          kind: "neutral_review",
          sourceBotId: state.selectedBotId ?? "",
          defaultRefs: [...new Set(refs)],
        },
      });
      return;
    }
    if (button.dataset.action === "job-disposition") {
      const jobId = button.dataset.jobId;
      const disposition = button.dataset.disposition;
      if (jobId && disposition) {
        await onDispositionJob(jobId, disposition);
      }
    }
  });

  store.subscribe((state, action) => {
    syncTopHeader(state);
    syncComposerChrome();

    if (state.connection === "migration_required") {
      if (runtime.renderedBotKey !== "__migration__") {
        runtime.renderedBotKey = "__migration__";
        renderMigrationCard();
      }
      return;
    }

    if (state.bots.length === 0 && state.connection === "live") {
      if (runtime.renderedBotKey !== "__empty_bots__") {
        runtime.renderedBotKey = "__empty_bots__";
        renderZeroBotsOnboarding(state);
      }
      return;
    }

    const botId = state.selectedBotId;
    const timeline = botId ? state.timelinesByBot[botId] : undefined;

    // Forward background / CLI-triggered live SSE events when we don't own a direct POST stream
    if (
      action.type === "KERNEL_EVENT_RECEIVED" &&
      action.event.kind === "bot_turn_event" &&
      action.event.botId === botId &&
      runtime.activeStreamBotId !== botId
    ) {
      handleLiveNormalizedEvent(action.event.payload, botId);
      if (
        action.event.payload.kind === "terminal" ||
        action.event.payload.kind === "error"
      ) {
        void onReloadBotTimeline(botId);
      }
      return;
    }

    if (timeline && runtime.activeStreamBotId !== botId) {
      const renderKey = `${botId}:${timeline.loadedAt}`;
      if (runtime.renderedBotKey !== renderKey) {
        runtime.renderedBotKey = renderKey;
        renderBotTimeline(timeline);
      }
    }
  });

  function renderNeutralReviewModal(modalHost, modalSpec) {
    const state = store.getState();
    const otherBots = state.bots.filter(
      (b) => b.botId !== modalSpec.sourceBotId,
    );
    const suggestedReviewer =
      otherBots[0]?.botId ??
      (modalSpec.sourceBotId === "astra" ? "argon" : "critic");

    const card = document.createElement("form");
    card.className = "wb-modal-card";

    const header = document.createElement("div");
    header.className = "wb-modal-header";
    const h3 = document.createElement("h3");
    h3.textContent = "一键中性二审（跨常驻席位独立复核）";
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
      <p class="wb-modal-note">
        以无倾向 <code>&lt;neutral_review_packet&gt;</code> 封装原始证据引用（<code>EntityRef</code>），交另一席位通过 <code>recall</code> 从头独立核验，剥离前序推论锚定偏差。
      </p>
      <div class="wb-field-grid">
        <label class="wb-field">
          <span>审阅席位 ID（可填已有或新建席位）</span>
          <input name="reviewerBotId" class="wb-input" required pattern="[A-Za-z0-9_-]{1,64}" />
        </label>
        <label class="wb-field">
          <span>若审阅席尚未创建，绑定后端</span>
          <select name="fallbackBackend" class="wb-select">
            <option value="gemini">Gemini Interactions</option>
            <option value="openai">OpenAI Responses</option>
          </select>
        </label>
      </div>
      <label class="wb-field">
        <span>中性核验问题（避免暗示既有结论）</span>
        <textarea name="question" class="wb-textarea" rows="3" required placeholder="例如：请仅依据所附原始段落与证据引用，独立核查该人物在此场戏中的真实动机与叙述破绽。"></textarea>
      </label>
      <label class="wb-field">
        <span>原始证据引用 Refs（逗号或换行分隔）</span>
        <textarea name="refs" class="wb-textarea mono" rows="2" placeholder="turn:astra/..., doc:..., mem:topics/reading-craft.md"></textarea>
      </label>
    `;

    const reviewerInput = body.querySelector('input[name="reviewerBotId"]');
    const refsTextarea = body.querySelector('textarea[name="refs"]');
    const questionTextarea = body.querySelector('textarea[name="question"]');
    reviewerInput.value = suggestedReviewer;
    refsTextarea.value = modalSpec.defaultRefs.join(", ");

    if (otherBots.length > 0) {
      const quickRow = document.createElement("div");
      quickRow.className = "wb-chip-row";
      for (const candidate of otherBots) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "wb-entity-chip";
        chip.textContent = `选 @${candidate.botId} (${candidate.binding.provider})`;
        chip.addEventListener("click", () => {
          reviewerInput.value = candidate.botId;
        });
        quickRow.append(chip);
      }
      body.prepend(quickRow);
    }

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
    submitBtn.textContent = "派发独立二审";
    footer.append(cancelBtn, submitBtn);

    card.append(header, body, footer);
    card.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(card);
      const reviewerBotId = String(fd.get("reviewerBotId") ?? "").trim();
      const fallbackBackend = String(fd.get("fallbackBackend") ?? "gemini");
      const question = String(fd.get("question") ?? "").trim();
      const refs = String(fd.get("refs") ?? "")
        .split(/[\s,]+/)
        .map((r) => r.trim())
        .filter(Boolean);
      if (!reviewerBotId || !question) return;

      submitBtn.disabled = true;
      try {
        const exists = store
          .getState()
          .bots.some((b) => b.botId === reviewerBotId);
        if (!exists) {
          await api.requestJson("/api/bots", {
            method: "POST",
            body: {
              botId: reviewerBotId,
              backend: fallbackBackend,
              displayName: `${reviewerBotId} · 审阅席`,
            },
          });
        }
        store.dispatch({ type: "SET_MODAL", modal: null });
        await onSelectBot(reviewerBotId);
        await driveBotSayOrReviewStream(
          reviewerBotId,
          `/api/bots/${encodeURIComponent(reviewerBotId)}/review`,
          { question, refs },
          `[独立二审] ${question}`,
        );
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
      } finally {
        submitBtn.disabled = false;
      }
    });

    modalHost.replaceChildren(card);
    requestAnimationFrame(() => questionTextarea?.focus());
  }

  return {
    focusPrompt: () => promptEditor.commands.focus(),
    renderNeutralReviewModal,
  };
}
