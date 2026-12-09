import { $ } from "./dom";

let timer: ReturnType<typeof setTimeout> | undefined;

/** Small status message at the bottom of the window (design: .toast). */
let muted = false;
/** While a chat is played back, its old toasts are not shown again. */
export function muteToasts(on: boolean) { muted = on; }

export function toast(message: string, ms = 2100): void {
  if (muted) return;
  const t = $("#toast");
  if (!t) return;
  t.textContent = message;
  t.classList.add("show");
  clearTimeout(timer);
  timer = setTimeout(() => t.classList.remove("show"), ms);
}
