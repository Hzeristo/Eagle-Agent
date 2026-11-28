export interface TooltipController {
  copyWithFeedback(button: HTMLElement, text: string): Promise<void>;
  hide(): void;
  refreshIfActive(target: HTMLElement): void;
}

function isDisabledElement(el: HTMLElement): boolean {
  return "disabled" in el && (el as HTMLButtonElement).disabled === true;
}

/**
 * Viewport-clamped global floating tooltip & clipboard copy feedback controller.
 */
export function createTooltipController(doc: Document = document): TooltipController {
  const floatingTooltip = doc.createElement("div");
  floatingTooltip.className = "ui-floating-tooltip";
  floatingTooltip.setAttribute("role", "tooltip");
  floatingTooltip.dataset.open = "false";
  doc.body.append(floatingTooltip);

  let activeTarget: HTMLElement | null = null;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  const copyTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

  function hide(): void {
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
    }
    activeTarget = null;
    floatingTooltip.dataset.open = "false";
  }

  function position(target: HTMLElement): void {
    if (!target.isConnected || isDisabledElement(target)) {
      hide();
      return;
    }
    const text = target.dataset.tooltip;
    if (!text) {
      hide();
      return;
    }
    floatingTooltip.textContent = text;
    const rect = target.getBoundingClientRect();
    const tipW = floatingTooltip.offsetWidth;
    const tipH = floatingTooltip.offsetHeight;
    const preferBottom =
      target.dataset.tooltipPos === "bottom" || rect.top - tipH - 8 < 8;
    const top = preferBottom ? rect.bottom + 7 : rect.top - tipH - 7;
    const left = Math.min(
      Math.max(8, rect.left + rect.width / 2 - tipW / 2),
      Math.max(8, window.innerWidth - tipW - 8),
    );
    floatingTooltip.dataset.placement = preferBottom ? "bottom" : "top";
    floatingTooltip.style.left = `${Math.round(left)}px`;
    floatingTooltip.style.top = `${Math.round(top)}px`;
    floatingTooltip.dataset.open = "true";
  }

  function schedule(target: HTMLElement): void {
    if (!target || isDisabledElement(target) || !target.dataset.tooltip) {
      hide();
      return;
    }
    if (target === activeTarget && floatingTooltip.dataset.open === "true") {
      position(target);
      return;
    }
    const warm = floatingTooltip.dataset.open === "true";
    if (showTimer !== null) clearTimeout(showTimer);
    activeTarget = target;
    showTimer = setTimeout(
      () => {
        if (activeTarget === target) position(target);
      },
      warm ? 45 : 175,
    );
  }

  function refreshIfActive(target: HTMLElement): void {
    if (activeTarget === target && floatingTooltip.dataset.open === "true") {
      position(target);
    }
  }

  async function copyWithFeedback(button: HTMLElement, text: string): Promise<void> {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    const originalTip =
      button.dataset.originalTooltip ?? button.dataset.tooltip ?? "复制";
    button.dataset.originalTooltip = originalTip;
    button.dataset.copied = "true";
    button.dataset.tooltip = "已复制";
    if (activeTarget === button) {
      position(button);
    }
    const prevTimer = copyTimers.get(button);
    if (prevTimer !== undefined) clearTimeout(prevTimer);
    copyTimers.set(
      button,
      setTimeout(() => {
        delete button.dataset.copied;
        button.dataset.tooltip = originalTip;
        refreshIfActive(button);
      }, 1500),
    );
  }

  doc.addEventListener("pointerover", (event) => {
    const el = event.target instanceof Element ? event.target : null;
    const target = el?.closest("[data-tooltip]") as HTMLElement | null;
    if (!target) {
      if (activeTarget) hide();
      return;
    }
    schedule(target);
  });
  doc.addEventListener("pointerout", (event) => {
    if (!activeTarget) return;
    const related =
      event instanceof PointerEvent && event.relatedTarget instanceof Node
        ? event.relatedTarget
        : null;
    if (related && activeTarget.contains(related)) return;
    const nextTarget =
      related instanceof Element
        ? (related.closest("[data-tooltip]") as HTMLElement | null)
        : null;
    if (!nextTarget) hide();
  });
  doc.addEventListener("focusin", (event) => {
    const el = event.target instanceof Element ? event.target : null;
    const target = el?.closest("[data-tooltip]") as HTMLElement | null;
    if (target) schedule(target);
  });
  doc.addEventListener("focusout", () => {
    hide();
  });
  doc.addEventListener(
    "scroll",
    () => {
      if (floatingTooltip.dataset.open === "true") hide();
    },
    { capture: true, passive: true },
  );
  doc.addEventListener("pointerdown", (event) => {
    const el = event.target instanceof Element ? event.target : null;
    if (!el?.closest(".copy-morph-btn")) {
      hide();
    }
  });

  return {
    copyWithFeedback,
    hide,
    refreshIfActive,
  };
}
