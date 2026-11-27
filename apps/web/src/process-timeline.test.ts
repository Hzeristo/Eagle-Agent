import { describe, expect, it, vi } from "vitest";

const { createProcessTimeline } = (await import(
  new URL("../public/process.js", import.meta.url).href
)) as {
  createProcessTimeline(options: Record<string, unknown>): {
    element: FakeElement;
    summaryToggle: FakeElement;
    summaryLabel: FakeElement;
    collapseShell: FakeElement;
    stepList: FakeElement;
    hasSteps(): boolean;
    upsertReasoning(opts: Record<string, unknown>): void;
    upsertTool(opts: Record<string, unknown>): void;
    addError(msg: string): void;
    collapseAfterAnswer(): void;
    finalize(status?: string): void;
  };
};

class FakeClassList {
  readonly #set = new Set<string>();
  constructor(private readonly owner: FakeElement) {}
  syncFromString(value: string) {
    this.#set.clear();
    for (const token of value.split(/\s+/).filter(Boolean)) {
      this.#set.add(token);
    }
  }
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.#set.add(t);
    this.owner.syncClassName([...this.#set].join(" "));
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.#set.delete(t);
    this.owner.syncClassName([...this.#set].join(" "));
  }
  toggle(token: string, force?: boolean) {
    const next = force ?? !this.#set.has(token);
    if (next) this.#set.add(token);
    else this.#set.delete(token);
    this.owner.syncClassName([...this.#set].join(" "));
    return next;
  }
  contains(token: string) {
    return this.#set.has(token);
  }
}

class FakeElement {
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<() => void>>();
  hidden = false;
  inert = false;
  type = "";
  textContent = "";
  #className = "";
  readonly classList: FakeClassList;

  constructor(readonly tagName: string) {
    this.classList = new FakeClassList(this);
  }

  get className() {
    return this.#className;
  }
  set className(value: string) {
    this.#className = value;
    this.classList.syncFromString(value);
  }
  syncClassName(value: string) {
    this.#className = value;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "class") {
      this.className = value;
    }
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  append(...nodes: FakeElement[]) {
    for (const node of nodes) {
      node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes: FakeElement[]) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter(
      (c) => c !== this,
    );
    this.parentNode = null;
  }
  addEventListener(type: string, handler: () => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }
  click() {
    for (const handler of this.listeners.get("click") ?? []) handler();
  }
}

function createFakeDoc() {
  return {
    createElement(tag: string) {
      return new FakeElement(tag.toUpperCase());
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag.toUpperCase());
    },
  };
}

describe("two-level smooth accordion & Option B semantic process icons", () => {
  it("animates via grid shells, preserves semantic icons on completion (Option B), and supports 2-level Gemini CoT vs 1-level OpenAI summary", () => {
    const doc = createFakeDoc();
    const renderRichText = vi.fn((el: FakeElement, text: string) => {
      el.textContent = text;
    });

    const timeline = createProcessTimeline({
      doc,
      renderRichText,
      active: true,
    });
    const [summaryShell] = timeline.element.children as [FakeElement];
    const { summaryToggle, summaryLabel, collapseShell, stepList } = timeline;

    // Placeholder while waiting for first step: summary hidden via data-visible="false", list open via data-open="true"
    expect(summaryShell.dataset.visible).toBe("false");
    expect(collapseShell.dataset.open).toBe("true");
    expect(stepList.children).toHaveLength(1);

    // 1. Gemini 2-level expandable thought
    timeline.upsertReasoning({
      key: "thought-1",
      delta: "**核对终章行号**\n\n需要查看 Script/2012 第 420 行。",
      expandable: true,
      streaming: true,
    });
    // 2. OpenAI 1-level encrypted reasoning summary (expandable: false)
    timeline.upsertReasoning({
      key: "rs-openai",
      delta: "**Search plan**\n\nShort summary.",
      expandable: false,
      streaming: true,
    });
    // 3. Tool call start (book fallback) -> arguments ready (search!) -> result completed (retains search icon in done state!)
    timeline.upsertTool({
      key: "call-1",
      toolType: "function_call",
      status: "in_progress",
      icon: "book",
      title: "正在翻阅 Baka-Tsuki 文库…",
    });
    timeline.upsertTool({
      key: "call-1",
      toolType: "function_call",
      status: "completed",
      icon: "search",
      title: "正在 2 节文本中寻检「曜子」…",
    });

    const toolStep = stepList.children[2]!;
    const toolIconSlot = toolStep.children[0]!.children[0]!;
    expect(toolIconSlot.dataset.iconKind).toBe("search");
    expect(toolIconSlot.dataset.state).toBe("active");
    expect(toolIconSlot.children[0]?.dataset.icon).toBe("search");

    timeline.upsertTool({
      key: "call-1",
      toolType: "function_result",
      status: "completed",
      icon: "search",
      title: "在 2 节文本中寻检「曜子」",
      detail: "命中 2 处",
    });

    // Option B verified: state transitions to "done" while keeping the semantic "search" primary icon!
    expect(toolIconSlot.dataset.state).toBe("done");
    expect(toolIconSlot.children[0]?.dataset.icon).toBe("search");

    expect(stepList.children).toHaveLength(3);
    expect(summaryShell.dataset.visible).toBe("false");
    expect(collapseShell.dataset.open).toBe("true");

    // Once prose answer begins streaming, smoothly collapses via data-open="false" and reveals summary line!
    timeline.collapseAfterAnswer();
    expect(summaryShell.dataset.visible).toBe("true");
    expect(collapseShell.dataset.open).toBe("false");
    expect(collapseShell.inert).toBe(true);
    expect(summaryLabel.textContent).toBe("调用了 1 次工具 · 经过 2 步思考");

    // Level 1 click: smoothly opens step list; Gemini CoT body shell remains data-open="false"!
    summaryToggle.click();
    expect(collapseShell.dataset.open).toBe("true");
    expect(collapseShell.inert).toBe(false);

    const geminiStep = stepList.children[0]!;
    const openaiStep = stepList.children[1]!;
    expect(geminiStep.dataset.expandable).toBe("true");
    expect(openaiStep.dataset.expandable).toBe("false");
    expect(openaiStep.children).toHaveLength(1);

    const [geminiToggle, geminiBodyShell] = geminiStep.children as [
      FakeElement,
      FakeElement,
    ];
    expect(geminiBodyShell.dataset.open).toBe("false");
    expect(renderRichText).not.toHaveBeenCalled();

    // Level 2 click on Gemini thought: smoothly opens full CoT body shell!
    geminiToggle.click();
    expect(geminiBodyShell.dataset.open).toBe("true");
    expect(renderRichText).toHaveBeenCalledTimes(1);

    // 4. Failed tool step with errorText renders an expandable error summary panel!
    timeline.upsertTool({
      key: "call-failed",
      toolType: "function_result",
      status: "failed",
      icon: "book",
      title: "细读《Script/9999》受阻",
      detail: "已达单轮翻阅上限",
      errorText: "已触及单轮本地工具翻阅预算上限，请直接作答。",
    });
    expect(summaryLabel.textContent).toBe(
      "调用了 2 次工具 · 经过 2 步思考 · 1 处受阻",
    );
    const failedToolStep = stepList.children[3]!;
    expect(failedToolStep.dataset.expandable).toBe("true");
    const [failedToggle, failedBodyShell] = failedToolStep.children as [
      FakeElement,
      FakeElement,
    ];
    expect(failedBodyShell.dataset.open).toBe("false");
    failedToggle.click();
    expect(failedBodyShell.dataset.open).toBe("true");
    expect(failedBodyShell.children[0]?.children[0]?.textContent).toContain(
      "已触及单轮本地工具翻阅预算上限",
    );
  });
});
