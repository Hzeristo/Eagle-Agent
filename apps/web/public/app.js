import { renderSources, updateCitations } from "./citations.js";
import {
  createMarkdownEditor,
  destroyMarkdownEditor,
  getMarkdownEditor,
} from "./editor.js";
import { renderRichText } from "./markdown.js";
import {
  bootApp,
  createStreamController,
  headStorageKey,
  requestJson,
  SESSION_STORAGE_KEY,
} from "./stream.js";

const elements = {
  backendSelect: document.querySelector("#backend-select"),
  cancelFork: document.querySelector("#cancel-fork"),
  composer: document.querySelector("#composer"),
  log: document.querySelector("#activity-log"),
  messages: document.querySelector("#messages"),
  newSession: document.querySelector("#new-session"),
  prompt: document.querySelector("#prompt"),
  send: document.querySelector("#send"),
  stop: document.querySelector("#stop"),
  sessionList: document.querySelector("#session-list"),
  status: document.querySelector("#status"),
};

const state = {
  newSessionBackend: null,
  sessionId: null,
  headTurnId: null,
  running: false,
  canContinue: true,
  canStop: false,
  assistantNodes: new Map(),
  reasoningNodes: new Map(),
  userMessages: new Map(),
  editingTurnId: null,
  forkSourceTurnId: null,
  pollTimer: null,
  streamAbortController: null,
  streamGeneration: 0,
  stopRequested: false,
};

const promptEditor = createMarkdownEditor(elements.prompt, {
  onSubmit: () => elements.composer.requestSubmit(),
});

function setStatus(status) {
  elements.status.textContent = status;
  elements.cancelFork.hidden = state.forkSourceTurnId === null;
}

function updateComposerState() {
  const disabled =
    state.running ||
    !state.canContinue ||
    state.editingTurnId !== null ||
    (!state.sessionId && !state.newSessionBackend);
  elements.newSession.disabled = state.running || !state.newSessionBackend;
  promptEditor.setEditable(!disabled);
  elements.prompt.toggleAttribute("inert", disabled);
  elements.prompt.setAttribute("aria-disabled", String(disabled));
  const canStop = state.running || state.canStop;
  elements.send.disabled = disabled;
  elements.send.hidden = canStop;
  elements.stop.hidden = !canStop;
  elements.stop.disabled = !canStop || state.stopRequested;
}

async function refreshSessionList(current = () => true) {
  const result = await requestJson("/api/sessions");
  if (!current()) return;
  elements.sessionList.replaceChildren();
  for (const session of result.sessions ?? []) {
    const option = document.createElement("div");
    option.className = "session-option";
    option.dataset.sessionId = session.sessionId;
    option.setAttribute("role", "option");
    option.setAttribute(
      "aria-selected",
      String(session.sessionId === state.sessionId),
    );
    option.classList.toggle("selected", session.sessionId === state.sessionId);
    option.title = session.sessionId;

    const open = document.createElement("button");
    open.type = "button";
    open.className = "session-open";
    open.dataset.sessionId = session.sessionId;
    const preview = document.createElement("span");
    preview.className = "session-option-preview";
    preview.textContent = session.preview || "空会话";
    const meta = document.createElement("span");
    meta.className = "session-option-meta";
    const date = new Date(session.updatedAt);
    meta.textContent = Number.isNaN(date.valueOf())
      ? ""
      : date.toLocaleString();
    open.append(preview, meta);

    const archive = document.createElement("button");
    archive.type = "button";
    archive.className = "session-archive-button";
    archive.dataset.action = "archive";
    archive.dataset.sessionId = session.sessionId;
    archive.setAttribute("aria-label", "归档会话");
    archive.title = "归档会话";
    archive.textContent = "↓";

    option.append(open, archive);
    elements.sessionList.append(option);
  }
}

function addActivity(label, text = "") {
  const follow =
    elements.log.scrollHeight -
      elements.log.scrollTop -
      elements.log.clientHeight <
    36;
  const row = document.createElement("div");
  row.className = "activity-entry";
  const strong = document.createElement("strong");
  strong.textContent = label;
  row.append(strong);
  const content = document.createElement("div");
  content.className = "activity-content";
  if (text) {
    renderRichText(content, text);
    row.append(content);
  }
  elements.log.append(row);
  if (follow) elements.log.scrollTop = elements.log.scrollHeight;
  return content;
}

function updateReasoning(event) {
  if (!event.delta) return;
  const key = JSON.stringify([event.responseId, event.itemId]);
  let node = state.reasoningNodes.get(key);
  if (!node) {
    node = {
      content: addActivity("推理摘要", event.delta),
      raw: event.delta,
    };
    state.reasoningNodes.set(key, node);
    return;
  }
  const follow =
    elements.log.scrollHeight -
      elements.log.scrollTop -
      elements.log.clientHeight <
    36;
  node.raw += event.delta;
  renderRichText(node.content, node.raw);
  if (follow) elements.log.scrollTop = elements.log.scrollHeight;
}

function clearActivityLog() {
  elements.log.replaceChildren();
  state.reasoningNodes.clear();
}

function clearConversation() {
  closeEditTurn();
  elements.messages.replaceChildren();
  state.assistantNodes.clear();
  state.userMessages.clear();
}

function addResponseStatus(message) {
  const follow =
    elements.messages.scrollHeight -
      elements.messages.scrollTop -
      elements.messages.clientHeight <
    80;
  const row = document.createElement("div");
  row.className = "response-status";
  row.dataset.messageId = message.id;
  row.dataset.status = message.turnStatus;
  row.setAttribute("role", "status");
  const indicator = document.createElement("span");
  indicator.className = "response-status-indicator";
  indicator.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.textContent = message.text;
  row.append(indicator, label);
  elements.messages.append(row);
  if (follow) elements.messages.scrollTop = elements.messages.scrollHeight;
}

function addMessage(message) {
  elements.messages.querySelector(".empty-state")?.remove();
  if (message.kind === "status") {
    return addResponseStatus(message);
  }
  const follow =
    elements.messages.scrollHeight -
      elements.messages.scrollTop -
      elements.messages.clientHeight <
    80;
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
    wrapper,
    bubble,
    sources,
    raw: message.text,
    citations: new Map(),
  };
  renderRichText(bubble, node.raw);
  wrapper.append(bubble, sources);
  for (const citation of message.citations ?? []) {
    node.citations.set(citation.url, citation);
  }
  renderSources(node);

  if (message.role === "user" && message.turnId) {
    state.userMessages.set(message.turnId, {
      bubble,
      text: message.text,
      wrapper,
    });
    const actions = document.createElement("div");
    actions.className = "message-actions";

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "message-action";
    edit.dataset.action = "edit";
    edit.dataset.turnId = message.turnId;
    edit.textContent = "编辑";
    edit.disabled = message.retryable === false;
    actions.append(edit);

    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "message-action";
    retry.dataset.action = "retry";
    retry.dataset.turnId = message.turnId;
    retry.textContent = message.turnStatus === "completed" ? "重新生成" : "重试";
    retry.disabled = message.retryable === false;
    actions.append(retry);

    const fork = document.createElement("button");
    fork.type = "button";
    fork.className = "message-action";
    fork.dataset.action = "fork";
    fork.dataset.turnId = message.turnId;
    fork.textContent = "分支";
    fork.disabled = message.forkable !== true;
    actions.append(fork);

    if (Array.isArray(message.versions) && message.versions.length > 1) {
      const index = message.versionIndex ?? 0;
      const previous = document.createElement("button");
      previous.type = "button";
      previous.className = "message-action icon-action";
      previous.dataset.action = "switch-version";
      previous.dataset.headTurnId =
        message.versions[Math.max(0, index - 1)].headTurnId;
      previous.textContent = "‹";
      previous.title = "上一个版本";
      previous.disabled = index <= 0;

      const counter = document.createElement("span");
      counter.className = "version-counter";
      counter.textContent = `${index + 1} / ${message.versions.length}`;

      const next = document.createElement("button");
      next.type = "button";
      next.className = "message-action icon-action";
      next.dataset.action = "switch-version";
      next.dataset.headTurnId =
        message.versions[
          Math.min(message.versions.length - 1, index + 1)
        ].headTurnId;
      next.textContent = "›";
      next.title = "下一个版本";
      next.disabled = index >= message.versions.length - 1;
      actions.append(previous, counter, next);
    }

    if (message.turnStatus && message.turnStatus !== "completed") {
      const status = document.createElement("span");
      status.className = "turn-status";
      status.textContent = message.turnStatus;
      actions.append(status);
    }
    wrapper.append(actions);
  }
  if (message.partial) {
    wrapper.classList.add("partial");
  }
  elements.messages.append(wrapper);
  if (follow) elements.messages.scrollTop = elements.messages.scrollHeight;
  return node;
}

function scrollMessagesToBottom() {
  elements.messages.scrollTop = elements.messages.scrollHeight;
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
  submit.title = "发送修改";
  submit.append(elements.send.querySelector("svg").cloneNode(true));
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
  message.text = prompt;
  renderRichText(message.bubble, prompt);
  let sibling = message.wrapper.nextElementSibling;
  while (sibling) {
    const next = sibling.nextElementSibling;
    sibling.remove();
    sibling = next;
  }
  state.assistantNodes.clear();
}

function renderSession(view) {
  state.forkSourceTurnId = null;
  state.headTurnId = view.headTurnId;
  state.canContinue = view.canContinue;
  state.canStop =
    view.recovery === "attachable" ||
    view.recovery === "running" ||
    view.recovery === "unknown";
  if (state.sessionId && state.headTurnId) {
    localStorage.setItem(headStorageKey(state.sessionId), state.headTurnId);
  }
  clearConversation();
  if (view.messages.length === 0) {
    const empty = document.createElement("section");
    empty.className = "empty-state";
    empty.innerHTML =
      "<h2>从一个想法开始</h2><p>这里保留本地会话和 Responses 原生事件；输入一句话即可开始。</p>";
    elements.messages.append(empty);
  } else {
    view.messages.forEach(addMessage);
  }
  setStatus(view.status);
  updateComposerState();
  requestAnimationFrame(scrollMessagesToBottom);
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
  if (typeof event.delta === "string") {
    const follow =
      elements.messages.scrollHeight -
        elements.messages.scrollTop -
        elements.messages.clientHeight <
      80;
    node.raw += event.delta;
    renderRichText(node.bubble, node.raw);
    if (follow) elements.messages.scrollTop = elements.messages.scrollHeight;
  }
  return node;
}

function handleEvent(event) {
  if (event.kind === "lifecycle") {
    setStatus(event.status);
    addActivity("状态", event.status);
  } else if (event.kind === "assistant_text") {
    updateAssistant(event);
  } else if (event.kind === "reasoning") {
    updateReasoning(event);
  } else if (event.kind === "annotation" || event.kind === "citations") {
    updateCitations(event, {
      getAssistantNode: (itemId) => state.assistantNodes.get(itemId),
      ensureAssistantNode: (itemId) =>
        updateAssistant({ itemId, phase: "unknown" }),
    });
  } else if (event.kind === "tool") {
    addActivity("工具", `${event.toolType} · ${event.status}`);
  } else if (event.kind === "terminal") {
    setStatus(event.status);
    addActivity("结束", event.status);
  } else if (event.kind === "error") {
    const message = event.error?.message || "stream error";
    addActivity("错误", message);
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
});

elements.composer.addEventListener("submit", controller.sendPrompt);
elements.backendSelect.addEventListener("change", () => {
  state.newSessionBackend = elements.backendSelect.value || null;
  updateComposerState();
});
elements.stop.addEventListener("click", controller.stopGeneration);
elements.newSession.addEventListener("click", async () => {
  if (state.running) return;
  try {
    await controller.createSession();
    clearActivityLog();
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
  const archiveButton = event.target.closest("button[data-action=archive]");
  const target = event.target.closest("[data-session-id]");
  const sessionId =
    archiveButton?.dataset.sessionId ?? target?.dataset.sessionId;
  if (archiveButton) {
    if (!sessionId) return;
    const shouldArchive = window.confirm(
      state.running && sessionId === state.sessionId
        ? "当前会话正在生成，归档后将无法继续当前生成。确定归档吗？"
        : "确定归档这个会话吗？",
    );
    if (!shouldArchive) return;
    try {
      await requestJson(
        `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
        { method: "POST" },
      );
      if (sessionId === state.sessionId) {
        state.sessionId = null;
        localStorage.removeItem(SESSION_STORAGE_KEY);
        await controller.createSession();
      } else {
        await refreshSessionList();
      }
    } catch (error) {
      addActivity("归档", error.message);
    }
    return;
  }
  if (!sessionId || state.running) return;
  state.sessionId = sessionId;
  state.headTurnId = localStorage.getItem(headStorageKey(sessionId));
  localStorage.setItem(SESSION_STORAGE_KEY, sessionId);
  clearActivityLog();
  try {
    await controller.loadSession();
    promptEditor.commands.focus();
  } catch (error) {
    addActivity("错误", error.message);
  }
});
elements.messages.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button || state.running) return;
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
    setStatus(elements.status.textContent);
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
  backendSelect: elements.backendSelect,
  fetchHealth: () => requestJson("/api/health"),
  refreshSessionList,
  loadSession: () => controller.loadSession(),
  createSession: () => controller.createSession(),
  updateComposerState,
  focusPrompt: () => promptEditor.commands.focus(),
  addActivity,
});
