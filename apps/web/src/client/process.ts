import {
  splitReasoningHeadline,
  summarizeProcessSteps,
  type ToolIconKind,
  type TurnProcessStep,
} from "../process-format.js";
import {
  createIcon,
  toolIconName,
  type MinimalDomDocument,
} from "./icons.js";

type VisualToolState = "active" | "done" | "failed";

export interface ProcessNodeLike {
  addEventListener(type: string, handler: () => void): void;
  append(...nodes: ProcessNodeLike[]): void;
  children: readonly ProcessNodeLike[] | HTMLCollection;
  className: string;
  dataset: Record<string, string | undefined>;
  hidden: boolean;
  inert?: boolean;
  parentNode: unknown;
  remove(): void;
  replaceChildren(...nodes: ProcessNodeLike[]): void;
  setAttribute(name: string, value: string): void;
  textContent: string | null;
  type?: string;
}

export interface ProcessDocLike {
  createElement(tag: string): ProcessNodeLike;
  createElementNS?(ns: string, tag: string): ProcessNodeLike;
}

export interface UpsertReasoningInput {
  readonly delta?: string;
  readonly expandable?: boolean;
  readonly key: string;
  readonly streaming?: boolean;
  readonly text?: string;
  readonly title?: string;
}

export interface UpsertToolInput {
  readonly detail?: string | undefined;
  readonly errorText?: string | undefined;
  readonly icon?: ToolIconKind | string | undefined;
  readonly key: string;
  readonly status?: string | undefined;
  readonly title?: string | undefined;
  readonly toolType?: string | undefined;
}

export interface ProcessTimelineHandle<TEl = HTMLElement> {
  addError(message: string): void;
  collapseAfterAnswer(): void;
  readonly collapseShell: TEl;
  readonly element: TEl;
  finalize(terminalStatus?: string): void;
  hasSteps(): boolean;
  readonly stepList: TEl;
  readonly summaryLabel: TEl;
  readonly summaryToggle: TEl;
  upsertReasoning(input: UpsertReasoningInput): void;
  upsertTool(input: UpsertToolInput): void;
}

interface ReasoningStepEntry {
  allowExpand: boolean;
  bodyEl: ProcessNodeLike | null;
  bodyOpen: boolean;
  bodyShell: ProcessNodeLike | null;
  readonly container: ProcessNodeLike;
  expandable: boolean;
  iconSlot: ProcessNodeLike | null;
  readonly key: string;
  readonly kind: "reasoning";
  raw: string;
  renderedText: string;
  streaming: boolean;
  text: string;
  title: string;
  titleEl: ProcessNodeLike | null;
  toggleBtn: ProcessNodeLike | null;
}

interface ToolStepEntry {
  bodyShell: ProcessNodeLike | null;
  readonly container: ProcessNodeLike;
  detail: string;
  detailEl: ProcessNodeLike | null;
  errorBodyEl: ProcessNodeLike | null;
  errorOpen: boolean;
  errorText: string;
  iconKind: string;
  iconSlot: ProcessNodeLike | null;
  readonly key: string;
  readonly kind: "tool";
  primaryIcon: ProcessNodeLike | null;
  state: VisualToolState;
  status: string;
  title: string;
  titleEl: ProcessNodeLike | null;
}

interface ErrorStepEntry {
  readonly container: ProcessNodeLike;
  readonly kind: "error";
}

type AnyStepEntry = ReasoningStepEntry | ToolStepEntry | ErrorStepEntry;

function visualToolState(toolType: string, status: string): VisualToolState {
  if (status === "failed") return "failed";
  if (toolType === "function_call") return "active";
  if (status === "completed") return "done";
  return "active";
}

function buildIconSlot(
  doc: ProcessDocLike,
  iconKind: string,
  state: VisualToolState,
): { primary: ProcessNodeLike; slot: ProcessNodeLike } {
  const slot = doc.createElement("span");
  slot.className = "process-icon-slot";
  slot.dataset.iconKind = iconKind;
  slot.dataset.state = state;
  slot.setAttribute("aria-hidden", "true");

  const primaryName =
    iconKind === "thought" ? "sparkles" : toolIconName(iconKind);
  const primary = createIcon(
    primaryName,
    "ui-icon icon-primary",
    doc as unknown as MinimalDomDocument,
  ) as unknown as ProcessNodeLike;
  const alert = createIcon(
    "alert-circle",
    "ui-icon icon-alert",
    doc as unknown as MinimalDomDocument,
  ) as unknown as ProcessNodeLike;
  slot.append(primary, alert);
  return { slot, primary };
}

function setShellOpen(shell: ProcessNodeLike, open: boolean): void {
  shell.dataset.open = String(Boolean(open));
  if ("inert" in shell) {
    shell.inert = !open;
  }
}

export function createProcessTimeline<TEl = HTMLElement>(options: {
  readonly active?: boolean;
  readonly doc?: Document | ProcessDocLike;
  readonly initialSteps?: readonly TurnProcessStep[];
  readonly onMutate?: () => void;
  readonly renderRichText?: (el: TEl, text: string) => void;
} = {}): ProcessTimelineHandle<TEl> {
  const doc = (options.doc ?? document) as unknown as ProcessDocLike;
  const renderRichText = options.renderRichText as
    | ((el: ProcessNodeLike, text: string) => void)
    | undefined;
  const initialSteps = options.initialSteps ?? [];
  const onMutate = options.onMutate;

  const root = doc.createElement("section");
  root.className = "process-stream";
  root.dataset.active = String(Boolean(options.active));
  root.dataset.collapsed = "false";
  root.dataset.summaryShown = "false";

  const summaryShell = doc.createElement("div");
  summaryShell.className = "process-summary-shell";
  summaryShell.dataset.visible = "false";
  const summaryInner = doc.createElement("div");
  summaryInner.className = "process-summary-inner";

  const summaryToggle = doc.createElement("button");
  summaryToggle.type = "button";
  summaryToggle.className = "process-summary-toggle";
  summaryToggle.setAttribute("aria-expanded", "true");

  const chevron = createIcon(
    "chevron-right",
    "ui-icon process-chevron",
    doc as unknown as MinimalDomDocument,
  ) as unknown as ProcessNodeLike;
  const summaryLabel = doc.createElement("span");
  summaryLabel.className = "process-summary-label";
  summaryToggle.append(chevron, summaryLabel);
  summaryInner.append(summaryToggle);
  summaryShell.append(summaryInner);

  const collapseShell = doc.createElement("div");
  collapseShell.className = "process-collapse-shell";
  const collapseInner = doc.createElement("div");
  collapseInner.className = "process-collapse-inner";

  const list = doc.createElement("div");
  list.className = "process-step-list";
  list.setAttribute("role", "list");
  collapseInner.append(list);
  collapseShell.append(collapseInner);

  const placeholder = doc.createElement("div");
  placeholder.className = "process-step-row is-placeholder";
  const { slot: placeholderIcon } = buildIconSlot(doc, "thought", "active");
  const placeholderText = doc.createElement("span");
  placeholderText.className = "process-step-title";
  placeholderText.textContent = "正在构思与检阅上下文…";
  placeholder.append(placeholderIcon, placeholderText);

  root.append(summaryShell, collapseShell);

  const entries: AnyStepEntry[] = [];
  const toolMap = new Map<string, ToolStepEntry>();
  const reasoningMap = new Map<string, ReasoningStepEntry>();
  let isActive = Boolean(options.active);
  let isCollapsed = false;
  let userToggled = false;

  function syncHeaderAndVisibility(): void {
    const countable = entries.filter(
      (entry): entry is ReasoningStepEntry | ToolStepEntry =>
        entry.kind === "tool" || entry.kind === "reasoning",
    );
    const hasSteps = entries.length > 0;

    if (!hasSteps) {
      summaryShell.dataset.visible = "false";
      root.dataset.summaryShown = "false";
      if (isActive) {
        if (!placeholder.parentNode) list.append(placeholder);
        setShellOpen(collapseShell, true);
      } else {
        placeholder.remove();
        setShellOpen(collapseShell, false);
      }
      root.dataset.collapsed = "false";
      return;
    }

    placeholder.remove();
    summaryLabel.textContent =
      countable.length > 0 ? summarizeProcessSteps(countable) : "运行提示";

    if (isActive && !isCollapsed && !userToggled) {
      summaryShell.dataset.visible = "false";
      root.dataset.summaryShown = "false";
      setShellOpen(collapseShell, true);
      root.dataset.collapsed = "false";
      return;
    }

    summaryShell.dataset.visible = "true";
    root.dataset.summaryShown = "true";
    summaryToggle.setAttribute("aria-expanded", String(!isCollapsed));
    setShellOpen(collapseShell, !isCollapsed);
    root.dataset.collapsed = String(isCollapsed);
  }

  summaryToggle.addEventListener("click", () => {
    userToggled = true;
    isCollapsed = !isCollapsed;
    syncHeaderAndVisibility();
  });

  function renderReasoningRow(entry: ReasoningStepEntry): void {
    entry.container.replaceChildren();
    entry.container.dataset.expandable = String(entry.expandable);

    const state: VisualToolState = entry.streaming ? "active" : "done";
    const { slot: iconSlot } = buildIconSlot(doc, "thought", state);

    if (!entry.expandable) {
      const row = doc.createElement("div");
      row.className = "process-step-row";
      const title = doc.createElement("span");
      title.className = "process-step-title";
      title.textContent = entry.title;
      row.append(iconSlot, title);
      entry.container.append(row);
      entry.titleEl = title;
      entry.iconSlot = iconSlot;
      entry.bodyShell = null;
      entry.bodyEl = null;
      entry.toggleBtn = null;
      return;
    }

    const button = doc.createElement("button");
    button.type = "button";
    button.className = "process-step-row process-step-toggle";
    button.setAttribute("aria-expanded", String(entry.bodyOpen));

    const title = doc.createElement("span");
    title.className = "process-step-title";
    title.textContent = entry.title;

    const subChevron = createIcon(
      "chevron-right",
      "ui-icon process-sub-chevron",
      doc as unknown as MinimalDomDocument,
    ) as unknown as ProcessNodeLike;
    button.append(iconSlot, title, subChevron);

    const bodyShell = doc.createElement("div");
    bodyShell.className = "process-body-shell";
    setShellOpen(bodyShell, entry.bodyOpen);

    const bodyInner = doc.createElement("div");
    bodyInner.className = "process-collapse-inner";
    const body = doc.createElement("div");
    body.className = "process-thought-body process-markdown";
    if (entry.bodyOpen && entry.text && renderRichText) {
      renderRichText(body, entry.text);
      entry.renderedText = entry.text;
    }
    bodyInner.append(body);
    bodyShell.append(bodyInner);

    button.addEventListener("click", () => {
      entry.bodyOpen = !entry.bodyOpen;
      button.setAttribute("aria-expanded", String(entry.bodyOpen));
      setShellOpen(bodyShell, entry.bodyOpen);
      if (
        entry.bodyOpen &&
        entry.text &&
        entry.renderedText !== entry.text &&
        renderRichText
      ) {
        renderRichText(body, entry.text);
        entry.renderedText = entry.text;
      }
    });

    entry.container.append(button, bodyShell);
    entry.titleEl = title;
    entry.iconSlot = iconSlot;
    entry.bodyShell = bodyShell;
    entry.bodyEl = body;
    entry.toggleBtn = button;
  }

  function markPreviousThoughtsIdle(exceptKey: string | null): void {
    for (const [key, candidate] of reasoningMap) {
      if (key !== exceptKey && candidate.streaming) {
        candidate.streaming = false;
        if (candidate.iconSlot) candidate.iconSlot.dataset.state = "done";
      }
    }
  }

  function upsertReasoning(input: UpsertReasoningInput): void {
    const {
      key,
      delta = "",
      title,
      text,
      expandable = false,
      streaming = false,
    } = input;
    markPreviousThoughtsIdle(key);
    let entry = reasoningMap.get(key);
    if (!entry) {
      const container = doc.createElement("div");
      container.className = "process-step";
      container.dataset.kind = "reasoning";
      container.setAttribute("role", "listitem");
      const raw = delta;
      const computed =
        title !== undefined
          ? { title, text: text ?? "", expandable: Boolean(expandable) }
          : splitReasoningHeadline(raw, Boolean(expandable));
      entry = {
        kind: "reasoning",
        key,
        raw,
        allowExpand: Boolean(expandable),
        title: computed.title,
        text: computed.text,
        expandable: computed.expandable,
        streaming: Boolean(streaming),
        bodyOpen: false,
        renderedText: "",
        container,
        titleEl: null,
        iconSlot: null,
        bodyShell: null,
        bodyEl: null,
        toggleBtn: null,
      };
      entries.push(entry);
      reasoningMap.set(key, entry);
      list.append(container);
      renderReasoningRow(entry);
      syncHeaderAndVisibility();
      onMutate?.();
      return;
    }

    if (delta) entry.raw += delta;
    if (expandable) entry.allowExpand = true;
    entry.streaming = Boolean(streaming);
    const computed =
      title !== undefined
        ? { title, text: text ?? "", expandable: Boolean(expandable) }
        : splitReasoningHeadline(entry.raw, entry.allowExpand);

    const modeChanged = computed.expandable !== entry.expandable;
    entry.title = computed.title;
    entry.text = computed.text;
    entry.expandable = computed.expandable;

    if (modeChanged) {
      renderReasoningRow(entry);
    } else {
      if (entry.titleEl) entry.titleEl.textContent = entry.title;
      if (entry.iconSlot) {
        entry.iconSlot.dataset.state = entry.streaming ? "active" : "done";
      }
      if (
        entry.expandable &&
        entry.bodyOpen &&
        entry.bodyEl &&
        entry.renderedText !== entry.text &&
        renderRichText
      ) {
        renderRichText(entry.bodyEl, entry.text);
        entry.renderedText = entry.text;
      }
    }
    syncHeaderAndVisibility();
    onMutate?.();
  }

  function renderToolRow(entry: ToolStepEntry): void {
    entry.container.replaceChildren();
    entry.container.dataset.state = entry.state;
    entry.container.dataset.expandable = String(Boolean(entry.errorText));

    const { slot: iconSlot, primary } = buildIconSlot(
      doc,
      entry.iconKind,
      entry.state,
    );
    const titleEl = doc.createElement("span");
    titleEl.className = "process-step-title";
    titleEl.textContent = entry.title;

    const detailEl = doc.createElement("span");
    detailEl.className = `process-step-detail${entry.state === "failed" ? " is-error-tag" : ""}`;
    if (entry.detail) {
      detailEl.textContent = `· ${entry.detail}`;
      detailEl.hidden = false;
    } else {
      detailEl.textContent = "";
      detailEl.hidden = true;
    }

    entry.iconSlot = iconSlot;
    entry.primaryIcon = primary;
    entry.titleEl = titleEl;
    entry.detailEl = detailEl;

    if (!entry.errorText) {
      const row = doc.createElement("div");
      row.className = "process-step-row";
      row.append(iconSlot, titleEl, detailEl);
      entry.container.append(row);
      entry.bodyShell = null;
      entry.errorBodyEl = null;
      return;
    }

    const button = doc.createElement("button");
    button.type = "button";
    button.className = "process-step-row process-step-toggle";
    button.setAttribute("aria-expanded", String(entry.errorOpen));

    const subChevron = createIcon(
      "chevron-right",
      "ui-icon process-sub-chevron",
      doc as unknown as MinimalDomDocument,
    ) as unknown as ProcessNodeLike;
    button.append(iconSlot, titleEl, detailEl, subChevron);

    const bodyShell = doc.createElement("div");
    bodyShell.className = "process-body-shell";
    setShellOpen(bodyShell, entry.errorOpen);

    const bodyInner = doc.createElement("div");
    bodyInner.className = "process-collapse-inner";
    const errorBody = doc.createElement("div");
    errorBody.className = `process-error-body${entry.state === "failed" ? " is-failed" : ""}`;
    errorBody.textContent = entry.errorText;
    bodyInner.append(errorBody);
    bodyShell.append(bodyInner);

    button.addEventListener("click", () => {
      entry.errorOpen = !entry.errorOpen;
      button.setAttribute("aria-expanded", String(entry.errorOpen));
      setShellOpen(bodyShell, entry.errorOpen);
    });

    entry.container.append(button, bodyShell);
    entry.bodyShell = bodyShell;
    entry.errorBodyEl = errorBody;
  }

  function upsertTool(input: UpsertToolInput): void {
    const {
      key,
      toolType = "tool",
      status = "completed",
      icon = "book",
      title,
      detail,
      errorText,
    } = input;
    markPreviousThoughtsIdle(null);
    const state = visualToolState(toolType, status);
    const iconKind = icon || "book";
    const displayTitle = title || `${toolType} · ${status}`;
    const nextErrorText = errorText || "";
    let entry = toolMap.get(key);
    if (!entry) {
      const container = doc.createElement("div");
      container.className = "process-step";
      container.dataset.kind = "tool";
      container.setAttribute("role", "listitem");

      entry = {
        kind: "tool",
        key,
        state,
        status: state === "failed" ? "failed" : status,
        iconKind,
        title: displayTitle,
        detail: detail || "",
        errorText: nextErrorText,
        errorOpen: false,
        container,
        iconSlot: null,
        primaryIcon: null,
        titleEl: null,
        detailEl: null,
        bodyShell: null,
        errorBodyEl: null,
      };
      entries.push(entry);
      toolMap.set(key, entry);
      list.append(container);
      renderToolRow(entry);
      syncHeaderAndVisibility();
      onMutate?.();
      return;
    }

    const expandableChanged = Boolean(nextErrorText) !== Boolean(entry.errorText);
    const iconChanged = Boolean(icon && icon !== entry.iconKind);
    entry.state = state;
    entry.status = state === "failed" ? "failed" : status;
    if (icon) entry.iconKind = icon;
    entry.title = displayTitle;
    entry.detail = detail || "";
    if (nextErrorText) entry.errorText = nextErrorText;

    if (expandableChanged) {
      renderToolRow(entry);
    } else {
      if (iconChanged && entry.iconSlot && entry.primaryIcon) {
        entry.iconSlot.dataset.iconKind = entry.iconKind;
        const nextPrimary = createIcon(
          toolIconName(entry.iconKind),
          "ui-icon icon-primary",
          doc as unknown as MinimalDomDocument,
        ) as unknown as ProcessNodeLike;
        entry.primaryIcon.remove();
        const existingAlert = (
          entry.iconSlot.children as unknown as readonly ProcessNodeLike[]
        )[0];
        entry.iconSlot.replaceChildren(
          nextPrimary,
          existingAlert ??
            (createIcon(
              "alert-circle",
              "ui-icon icon-alert",
              doc as unknown as MinimalDomDocument,
            ) as unknown as ProcessNodeLike),
        );
        entry.primaryIcon = nextPrimary;
      }
      entry.container.dataset.state = state;
      if (entry.iconSlot) entry.iconSlot.dataset.state = state;
      if (entry.titleEl) entry.titleEl.textContent = displayTitle;
      if (entry.detailEl) {
        entry.detailEl.className = `process-step-detail${state === "failed" ? " is-error-tag" : ""}`;
        if (detail) {
          entry.detailEl.textContent = `· ${detail}`;
          entry.detailEl.hidden = false;
        } else {
          entry.detailEl.textContent = "";
          entry.detailEl.hidden = true;
        }
      }
      if (entry.errorBodyEl && entry.errorText) {
        entry.errorBodyEl.className = `process-error-body${state === "failed" ? " is-failed" : ""}`;
        entry.errorBodyEl.textContent = entry.errorText;
      }
    }

    syncHeaderAndVisibility();
    onMutate?.();
  }

  function addError(message: string): void {
    markPreviousThoughtsIdle(null);
    const container = doc.createElement("div");
    container.className = "process-step";
    container.dataset.kind = "error";
    container.setAttribute("role", "listitem");

    const row = doc.createElement("div");
    row.className = "process-step-row is-error";
    const { slot: iconSlot } = buildIconSlot(doc, "book", "failed");
    const titleEl = doc.createElement("span");
    titleEl.className = "process-step-title";
    titleEl.textContent = message;
    row.append(iconSlot, titleEl);
    container.append(row);

    entries.push({ kind: "error", container });
    list.append(container);
    syncHeaderAndVisibility();
    onMutate?.();
  }

  function collapseAfterAnswer(): void {
    markPreviousThoughtsIdle(null);
    if (entries.length === 0) {
      isActive = false;
      root.dataset.active = "false";
      placeholder.remove();
      root.remove();
      return;
    }
    const hasError = entries.some((entry) => entry.kind === "error");
    if (!userToggled && !hasError) {
      isCollapsed = true;
    }
    syncHeaderAndVisibility();
  }

  function finalize(terminalStatus = "completed"): void {
    isActive = false;
    root.dataset.active = "false";
    markPreviousThoughtsIdle(null);
    for (const entry of toolMap.values()) {
      if (entry.state === "active") {
        entry.state = terminalStatus === "failed" ? "failed" : "done";
        entry.status = entry.state === "failed" ? "failed" : "completed";
        entry.container.dataset.state = entry.state;
        if (entry.iconSlot) entry.iconSlot.dataset.state = entry.state;
      }
    }
    if (entries.length === 0) {
      placeholder.remove();
      root.remove();
      return;
    }
    const hasError = entries.some((entry) => entry.kind === "error");
    if (!userToggled && !hasError) {
      isCollapsed = true;
    }
    syncHeaderAndVisibility();
  }

  for (const step of initialSteps) {
    if (step.kind === "reasoning") {
      upsertReasoning({
        key: step.id,
        title: step.title,
        text: step.text,
        expandable: step.expandable,
        streaming: false,
      });
    } else if (step.kind === "tool") {
      upsertTool({
        key: step.id,
        toolType: step.toolType,
        status: step.status,
        icon: step.icon,
        title: step.title,
        detail: step.detail,
        errorText: step.errorText,
      });
    }
  }

  if (!isActive && entries.length > 0) {
    isCollapsed = true;
  }
  syncHeaderAndVisibility();

  return {
    element: root as unknown as TEl,
    summaryToggle: summaryToggle as unknown as TEl,
    summaryLabel: summaryLabel as unknown as TEl,
    collapseShell: collapseShell as unknown as TEl,
    stepList: list as unknown as TEl,
    hasSteps: () => entries.length > 0,
    upsertReasoning,
    upsertTool,
    addError,
    collapseAfterAnswer,
    finalize,
  };
}
