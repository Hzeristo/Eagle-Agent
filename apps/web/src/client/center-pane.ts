import {
  CellState,
  extractInlineEntityRefs,
  SuspendReason,
  ThreadCommand,
  type ProjectedTurn,
  type ThreadSummarySnapshot,
} from "@mas-chat/protocol";
import { describeToolActivity } from "../process-format.js";
import type { WorkbenchApiClient } from "../workbench-client.js";
import type {
  LiveStreamingTurn,
  WorkbenchState,
  WorkbenchStore,
} from "../workbench-store.js";
import type { WorkbenchElements } from "./dom-types.js";
import {
  createMarkdownEditor,
  type PromptMarkdownEditor,
} from "./editor.js";
import { renderRichText } from "./markdown.js";
import { createProcessTimeline } from "./process.js";

export interface CenterPaneController {
  render(state: WorkbenchState): void;
}

function makeCommandId(): string {
  return `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function appendEntityRefChips(
  container: HTMLElement,
  text: string,
  onRecallRef: (ref: string) => void,
): void {
  const refs = extractInlineEntityRefs(text);
  if (refs.length === 0) return;
  const bar = document.createElement("div");
  bar.className = "wb-ref-chips";
  for (const ref of refs.slice(0, 8)) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "wb-ref-chip";
    chip.textContent = ref;
    chip.addEventListener("click", () => onRecallRef(ref));
    bar.append(chip);
  }
  container.append(bar);
}

function renderCommittedTurn(
  turn: ProjectedTurn,
  onRecallRef: (ref: string) => void,
  onRewindToTurn: (turnId: string) => void,
): HTMLElement {
  const wrap = document.createElement("article");
  wrap.className = "turn-block";
  wrap.dataset.turnId = turn.turnId;

  // User bubble
  const userRow = document.createElement("div");
  userRow.className = "message user";
  const userBubble = document.createElement("div");
  userBubble.className = "message-bubble";
  renderRichText(userBubble, turn.userText);
  userRow.append(userBubble);
  wrap.append(userRow);

  // Assistant process + answer
  const assistantRow = document.createElement("div");
  assistantRow.className = "message assistant";

  const timeline = createProcessTimeline({ doc: document });
  const answers: string[] = [];
  for (const part of turn.parts) {
    if (part.kind === "reasoning") {
      timeline.upsertReasoning({
        key: part.id,
        text: part.summaryText,
        expandable: part.expandable,
      });
    } else if (part.kind === "tool_exchange") {
      const desc = describeToolActivity({
        toolType: part.toolType,
        name: part.toolName,
        descriptor: part.descriptor,
        phase: part.isError
          ? "failed"
          : part.status === "completed"
            ? "done"
            : "active",
      });
      timeline.upsertTool({
        key: part.id,
        toolType: part.toolType,
        status: part.status,
        title: desc.title,
        detail: desc.detail,
        errorText: desc.errorText,
        icon: desc.icon,
      });
    } else if (part.kind === "steer") {
      const steerBanner = document.createElement("div");
      steerBanner.className = "wb-steer-inline";
      steerBanner.textContent = `↪ 步间引导：${part.text}`;
      assistantRow.append(steerBanner);
    } else if (part.kind === "final_answer" || part.kind === "commentary") {
      answers.push(part.text);
    }
  }

  if (timeline.hasSteps()) {
    timeline.finalize(turn.status);
    timeline.collapseAfterAnswer();
    assistantRow.append(timeline.element);
  }

  const combinedAnswer = answers.join("\n\n").trim();
  if (combinedAnswer) {
    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    renderRichText(bubble, combinedAnswer);
    assistantRow.append(bubble);
    appendEntityRefChips(assistantRow, combinedAnswer, onRecallRef);
  } else if (turn.status !== "completed") {
    const statusNote = document.createElement("div");
    statusNote.className = "wb-turn-status-note";
    statusNote.textContent = `状态：${turn.status}${turn.error?.message ? ` — ${String(turn.error.message)}` : ""}`;
    assistantRow.append(statusNote);
  }

  const footer = document.createElement("div");
  footer.className = "wb-turn-footer";
  const rewindBtn = document.createElement("button");
  rewindBtn.type = "button";
  rewindBtn.className = "wb-mini-btn";
  rewindBtn.textContent = "回溯至此轮";
  rewindBtn.addEventListener("click", () => onRewindToTurn(turn.turnId));
  footer.append(rewindBtn);
  assistantRow.append(footer);

  wrap.append(assistantRow);
  return wrap;
}

function renderLiveStreamingTurn(live: LiveStreamingTurn): HTMLElement {
  const wrap = document.createElement("article");
  wrap.className = "turn-block live-streaming";

  const assistantRow = document.createElement("div");
  assistantRow.className = "message assistant";

  const timeline = createProcessTimeline({ doc: document });
  if (live.reasoningText) {
    timeline.upsertReasoning({
      key: `${live.turnId}:reasoning`,
      text: live.reasoningText,
      expandable: true,
      streaming: true,
    });
  }
  for (const tool of live.tools) {
    timeline.upsertTool({
      key: tool.callId,
      toolType: tool.toolName,
      status: tool.phase === "completed" ? "completed" : "in_progress",
      title: tool.toolName,
      detail: tool.summary,
    });
  }
  if (timeline.hasSteps()) {
    assistantRow.append(timeline.element);
  }

  const text = [live.commentaryText, live.finalText].filter(Boolean).join("\n\n");
  if (text) {
    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    renderRichText(bubble, text);
    assistantRow.append(bubble);
  }

  wrap.append(assistantRow);
  return wrap;
}

function renderSuspendedBanner(
  thread: ThreadSummarySnapshot,
  onQuickAnswer: (answer: string) => void,
): HTMLElement | null {
  if (!CellState.$is("Suspended")(thread.state)) return null;
  const { reason, pendingCallId } = thread.state;
  const card = document.createElement("div");
  card.className = "wb-suspended-card";

  const title = document.createElement("strong");
  if (
    SuspendReason.$is("AskingUser")(reason) ||
    SuspendReason.$is("AskingParent")(reason)
  ) {
    title.textContent = `执行串已冷挂起等待答复 (${pendingCallId})`;
    const q = document.createElement("p");
    q.textContent = reason.question;
    card.append(title, q);
    if (reason.options && reason.options.length > 0) {
      const optRow = document.createElement("div");
      optRow.className = "wb-ref-chips";
      for (const opt of reason.options) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "wb-mini-btn";
        btn.textContent = opt;
        btn.addEventListener("click", () => onQuickAnswer(opt));
        optRow.append(btn);
      }
      card.append(optRow);
    }
  } else if (SuspendReason.$is("AwaitingThreads")(reason)) {
    title.textContent = `执行串已冷挂起等待子执行串汇合 (${reason.gate._tag})`;
    const p = document.createElement("p");
    p.textContent = `目标：${reason.gate.threadIds.join(", ")}`;
    card.append(title, p);
  } else {
    title.textContent = `执行串等待审批 (${pendingCallId})`;
    card.append(title);
  }
  return card;
}

export function createCenterPaneController(options: {
  readonly api: WorkbenchApiClient;
  readonly elements: WorkbenchElements;
  readonly onInspectThread: (threadId: string) => Promise<void>;
  readonly onRecallRef: (ref: string) => void;
  readonly onReportError: (message: string) => void;
  readonly store: WorkbenchStore;
}): CenterPaneController {
  const {
    api,
    elements,
    onInspectThread,
    onRecallRef,
    onReportError,
    store,
  } = options;

  let editor: PromptMarkdownEditor | undefined;

  async function dispatchSubmit(
    prompt: string,
    busyPolicy: "coalesce_or_steer" | "steer" | "preempt" | "queue",
  ): Promise<void> {
    const state = store.getState();
    const threadId = state.selectedThreadId;
    if (!threadId) {
      onReportError("请先新建或选择一个执行串");
      return;
    }
    const rollover = state.rolloverNextSubmit ? true : undefined;
    if (rollover) store.dispatch({ type: "SET_ROLLOVER_NEXT", armed: false });
    if (state.coalesceArmed) store.dispatch({ type: "SET_COALESCE_ARMED", armed: false });

    try {
      await api.dispatchThreadCommand(
        threadId,
        ThreadCommand.Submit({
          commandId: makeCommandId(),
          prompt,
          source: "user",
          busyPolicy,
          ...(rollover ? { rollover: true } : {}),
        }),
      );
    } catch (error) {
      onReportError(error instanceof Error ? error.message : String(error));
    }
  }

  async function dispatchInterrupt(
    mode: "coalesce" | "preempt_step" | "abort_turn",
    text?: string,
  ): Promise<void> {
    const threadId = store.getState().selectedThreadId;
    if (!threadId) return;
    try {
      await api.dispatchThreadCommand(
        threadId,
        ThreadCommand.Interrupt({
          commandId: makeCommandId(),
          mode,
          actorId: "user",
          ...(text ? { text } : {}),
        }),
      );
    } catch (error) {
      onReportError(error instanceof Error ? error.message : String(error));
    }
  }

  function readPromptAndClear(): string {
    const raw = editor ? editor.getMarkdown().trim() : "";
    if (raw && editor) {
      editor.commands.clearContent(true);
    }
    return raw;
  }

  function handlePrimarySubmit(preempt = false): void {
    const text = readPromptAndClear();
    if (!text) return;
    const state = store.getState();
    const thread = state.threads.find(
      (t) => t.threadId === state.selectedThreadId,
    );
    const isRunning = thread !== undefined && CellState.$is("Running")(thread.state);
    const policy = !isRunning
      ? "queue"
      : preempt
        ? "preempt"
        : state.coalesceArmed
          ? "coalesce_or_steer"
          : "steer";
    void dispatchSubmit(text, policy);
  }

  editor = createMarkdownEditor(elements.prompt, {
    placeholder: "输入消息… (Enter 发送，Shift+Enter 换行)",
    onSubmit: () => handlePrimarySubmit(false),
    onModSubmit: () => handlePrimarySubmit(true),
    onEscape: () => {
      const state = store.getState();
      const thread = state.threads.find(
        (t) => t.threadId === state.selectedThreadId,
      );
      if (thread && CellState.$is("Running")(thread.state)) {
        void dispatchInterrupt("abort_turn");
        return true;
      }
      return false;
    },
  });

  elements.composer.addEventListener("submit", (e) => {
    e.preventDefault();
    handlePrimarySubmit(false);
  });

  elements.stop.addEventListener("click", () => {
    void dispatchInterrupt("abort_turn");
  });

  elements.gearCoalesceBtn.addEventListener("click", () => {
    store.dispatch({
      type: "SET_COALESCE_ARMED",
      armed: !store.getState().coalesceArmed,
    });
  });

  elements.gearSteerBtn.addEventListener("click", () => {
    handlePrimarySubmit(false);
  });

  elements.gearPreemptBtn.addEventListener("click", () => {
    handlePrimarySubmit(true);
  });

  elements.topWaterLevelBtn.addEventListener("click", () => {
    const id = store.getState().selectedThreadId;
    if (id) void onInspectThread(id);
  });

  elements.scrollBottom.addEventListener("click", () => {
    elements.messages.scrollTo({
      top: elements.messages.scrollHeight,
      behavior: "smooth",
    });
  });

  function render(state: WorkbenchState): void {
    const thread = state.threads.find(
      (t) => t.threadId === state.selectedThreadId,
    );
    elements.topWaterLevelBtn.hidden = !thread;

    if (!thread) {
      elements.topThreadTitle.textContent = "常驻书斋";
      elements.topThreadMeta.textContent =
        state.connection === "live" ? "请选择或新建一个执行串" : "连接初始化中…";
      elements.duplexBar.hidden = true;
      elements.stop.dataset.active = "false";
      elements.send.dataset.active = "true";
      const empty = document.createElement("section");
      empty.className = "empty-state";
      empty.innerHTML =
        "<h2>展卷共读</h2><p>点击左侧「新建执行串」开始一段持久化会话。</p>";
      elements.messages.replaceChildren(empty);
      return;
    }

    const isRunning = CellState.$is("Running")(thread.state);
    const isArchived = CellState.$is("Archived")(thread.state);
    elements.topThreadTitle.textContent =
      thread.title ?? thread.objective ?? thread.threadId;
    elements.topThreadMeta.textContent = `${thread.binding.provider}/${thread.binding.model} · ${thread.state._tag}${thread.parentThreadId ? ` · 子串(${thread.parentThreadId})` : ""}`;

    elements.duplexBar.hidden = !isRunning;
    elements.gearCoalesceBtn.dataset.armed = String(state.coalesceArmed);
    elements.stop.dataset.active = String(isRunning);
    elements.send.dataset.active = String(!isRunning);
    elements.send.disabled = isArchived;

    const detail = state.detailsByThread[thread.threadId];
    const nodes: HTMLElement[] = [];

    for (const turn of detail?.turns ?? []) {
      nodes.push(
        renderCommittedTurn(turn, onRecallRef, (toTurnId) => {
          void api
            .dispatchThreadCommand(
              thread.threadId,
              ThreadCommand.Rewind({
                commandId: makeCommandId(),
                toTurnId,
              }),
            )
            .catch((err) =>
              onReportError(err instanceof Error ? err.message : String(err)),
            );
        }),
      );
    }

    if (detail?.liveTurn) {
      nodes.push(renderLiveStreamingTurn(detail.liveTurn));
    }

    const suspendedCard = renderSuspendedBanner(thread, (answer) => {
      void dispatchSubmit(answer, "queue");
    });
    if (suspendedCard) nodes.push(suspendedCard);

    if (nodes.length === 0) {
      const empty = document.createElement("section");
      empty.className = "empty-state";
      const h2 = document.createElement("h2");
      h2.textContent = thread.title ?? "新执行串";
      const p = document.createElement("p");
      p.textContent = `${thread.binding.provider}/${thread.binding.model} 已就绪，请在下方输入内容。`;
      empty.append(h2, p);
      nodes.push(empty);
    }

    elements.messages.replaceChildren(...nodes);
  }

  return { render };
}
