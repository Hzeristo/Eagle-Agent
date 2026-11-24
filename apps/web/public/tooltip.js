/**
 * Viewport-clamped global floating tooltip & clipboard copy feedback controller.
 */
export function createTooltipController(doc = document) {
  const floatingTooltip = doc.createElement("div");
  floatingTooltip.className = "ui-floating-tooltip";
  floatingTooltip.setAttribute("role", "tooltip");
  floatingTooltip.dataset.open = "false";
  doc.body.append(floatingTooltip);

  let activeTarget = null;
  let showTimer = null;
  const copyTimers = new WeakMap();

  function hide() {
    clearTimeout(showTimer);
    showTimer = null;
    activeTarget = null;
    floatingTooltip.dataset.open = "false";
  }

  function position(target) {
    if (!target?.isConnected || target.disabled) {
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

  function schedule(target) {
    if (!target || target.disabled || !target.dataset.tooltip) {
      hide();
      return;
    }
    if (target === activeTarget && floatingTooltip.dataset.open === "true") {
      position(target);
      return;
    }
    const warm = floatingTooltip.dataset.open === "true";
    clearTimeout(showTimer);
    activeTarget = target;
    showTimer = setTimeout(
      () => {
        if (activeTarget === target) position(target);
      },
      warm ? 45 : 175,
    );
  }

  function refreshIfActive(target) {
    if (activeTarget === target && floatingTooltip.dataset.open === "true") {
      position(target);
    }
  }

  async function copyWithFeedback(button, text) {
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
    clearTimeout(copyTimers.get(button));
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
    const target = event.target.closest?.("[data-tooltip]");
    if (!target) {
      if (activeTarget) hide();
      return;
    }
    schedule(target);
  });
  doc.addEventListener("pointerout", (event) => {
    if (!activeTarget) return;
    const related = event.relatedTarget;
    if (related && activeTarget.contains(related)) return;
    const nextTarget = related?.closest?.("[data-tooltip]");
    if (!nextTarget) hide();
  });
  doc.addEventListener("focusin", (event) => {
    const target = event.target.closest?.("[data-tooltip]");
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
    if (!event.target.closest?.(".copy-morph-btn")) {
      hide();
    }
  });

  return {
    copyWithFeedback,
    hide,
    refreshIfActive,
  };
}
