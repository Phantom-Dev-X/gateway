import { $, $$ } from "./dom";

export type ViewId = "chatView" | "stageView" | "executionView" | "settingsView" | "filesView" | "diffView" | "historyView" | "usageView";

const listeners: ((id: ViewId) => void)[] = [];

/** Show one full-height view (the chat is the default). */
export function showView(id: ViewId): void {
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === id));
  if (id === "chatView") {
    const c = $("#conversation");
    setTimeout(() => { if (c) c.scrollTop = c.scrollHeight; }, 20);
  }
  listeners.forEach((fn) => fn(id));
}

export function onViewChange(fn: (id: ViewId) => void): void {
  listeners.push(fn);
}

/** Wire every [data-back="viewId"] button. */
export function wireBackButtons(): void {
  document.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-back]");
    if (target?.dataset.back) showView(target.dataset.back as ViewId);
  });
}

export function currentView(): ViewId {
  return ($(".view.active")?.id || "chatView") as ViewId;
}
