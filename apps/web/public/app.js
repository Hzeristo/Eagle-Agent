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
  describeToolActivity,
  visualToolPhase,
} from "../dist/process-format.js";
import { createSidebarController } from "./sidebar.js";
import {
  bootApp,
  createStreamController,
  headStorageKey,
  requestJson,
  SESSION_STORAGE_KEY,
} from "./stream.js";
import { createTooltipController } from "./tooltip.js";

const elements = {
  appFrame: document.querySelector("#app-frame"),
  backendMenu: document.querySelector("#backend-menu"),
  backendPicker: document.querySelector("#backend-picker"),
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

const tooltip = createTooltipController(document);

const promptEditor = createMarkdownEditor(elements.prompt, {
  onSubmit: () => elements.composer.requestSubmit(),
});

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

function resetLiveProcess() {
  state.liveProcess = null;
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

function reportError(text) {
  if (!text) return;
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

function clearConversation() {
  closeEditTurn();
  flushAssistantRenders(true);
  elements.messages.replaceChildren();
  state.assistantNodes.clear();
  state.liveProcess = null;
  state.userMessages.clear();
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

function renderEmptyState() {
  const empty = document.createElement("section");
  empty.className = "empty-state";
  const heading = document.createElement("h2");
  heading.textContent = "展卷共读";
  const desc = document.createElement("p");
  desc.textContent = "择定篇章、人物或一处台词细节，随时开始文本细读与批评。";
  empty.append(heading, desc);
  elements.messages.append(empty);
}

let sidebar;

function renderSession(view) {
  state.forkSourceTurnId = null;
  state.headTurnId = view.headTurnId;
  state.canContinue = view.canContinue;
  state.currentSessionTitled = Boolean(view.title);
  state.canStop =
    view.recovery === "attachable" || view.recovery === "running";
  if (!state.newSessionBackend && view.provider) {
    state.newSessionBackend = view.provider;
    sidebar?.syncSelectedBackend(view.provider);
  }
  if (state.sessionId && state.headTurnId) {
    localStorage.setItem(headStorageKey(state.sessionId), state.headTurnId);
  }
  clearConversation();
  if (view.messages.length === 0) {
    renderEmptyState();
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
    const desc =
      event.title !== undefined
        ? event
        : describeToolActivity({
            toolType: event.toolType,
            name: event.name,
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
  } else if (event.kind === "terminal") {
    flushAssistantRenders(true);
    setStatus(event.status);
    state.liveProcess?.finalize(event.status);
  } else if (event.kind === "error") {
    const message = event.error?.message || "stream error";
    ensureLiveProcess().addError(message);
  }
}

let controller;

sidebar = createSidebarController({
  elements,
  state,
  tooltip,
  reportError,
  onBackendChange: () => updateComposerState(),
  onStopIfActive: async (sessionId) => {
    if (sessionId === state.sessionId && state.running) {
      await controller.stopGeneration();
    }
  },
  onActiveSessionArchived: async () => {
    state.sessionId = null;
    localStorage.removeItem(SESSION_STORAGE_KEY);
    if (state.newSessionBackend) {
      await controller.createSession();
    } else {
      clearConversation();
      renderEmptyState();
      updateComposerState();
    }
  },
  onSelectSession: async (sessionId, afterLoad) => {
    controller.detachStream();
    state.sessionId = sessionId;
    state.headTurnId = localStorage.getItem(headStorageKey(sessionId));
    localStorage.setItem(SESSION_STORAGE_KEY, sessionId);
    resetLiveProcess();
    try {
      await controller.loadSession();
      afterLoad?.();
      promptEditor.commands.focus();
    } catch (error) {
      reportError(error.message);
    }
  },
});

controller = createStreamController({
  state,
  setStatus,
  updateComposerState,
  resetLiveProcess,
  reportError,
  addMessage,
  renderSession,
  refreshSessionList: (current) => sidebar.refreshSessionList(current),
  prepareForkDisplay,
  handleEvent,
  getPromptMarkdown: () => promptEditor.getMarkdown(),
  clearPrompt: () => promptEditor.commands.clearContent(false),
  focusPrompt: () => promptEditor.commands.focus(),
  onStreamStart: () => {
    ensureLiveProcess();
  },
  onTurnCompleted: () => {
    sidebar.scheduleAsyncTitleRefresh();
  },
});

/* Reading Column Event Listeners */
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
    resetLiveProcess();
    await controller.createSession();
    promptEditor.commands.focus();
  } catch (error) {
    reportError(error.message);
  }
});
elements.cancelFork.addEventListener("click", async () => {
  state.forkSourceTurnId = null;
  await controller.loadSession(null);
  promptEditor.commands.focus();
});

elements.messages.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;

  if (button.dataset.action === "copy-code") {
    const pre = button.closest(".code-block-wrap")?.querySelector("pre");
    if (pre) await tooltip.copyWithFeedback(button, pre.textContent ?? "");
    return;
  }
  if (button.dataset.action === "copy-assistant") {
    const node = state.assistantNodes.get(button.dataset.messageId);
    if (node) await tooltip.copyWithFeedback(button, node.raw);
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
    await tooltip.copyWithFeedback(button, text);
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
  const prompt = input ? getMarkdownEditor(input)?.getMarkdown().trim() : "";
  if (!prompt || !form.dataset.turnId) return;
  await controller.editTurn(form.dataset.turnId, prompt);
});

bootApp({
  state,
  syncSelectedBackend: (id) => sidebar.syncSelectedBackend(id),
  fetchHealth: async () => {
    const health = await requestJson("/api/health");
    const providers = Object.keys(health.providers ?? {});
    if (providers.length > 0) {
      sidebar.setProviders(providers);
    }
    return health;
  },
  refreshSessionList: () => sidebar.refreshSessionList(),
  loadSession: () => controller.loadSession(),
  createSession: () => controller.createSession(),
  updateComposerState,
  focusPrompt: () => promptEditor.commands.focus(),
  reportError,
});
