import { $ } from "./dom";

let timer: ReturnType<typeof setTimeout> | undefined;

/** Small status message at the bottom of the window (design: .toast). */
export function toast(message: string, ms = 2100): void {
  const t = $("#toast");
  if (!t) return;
  t.textContent = message;
  t.classList.add("show");
  clearTimeout(timer);
  timer = setTimeout(() => t.classList.remove("show"), ms);
}
