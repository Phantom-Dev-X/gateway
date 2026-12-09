import { el, esc } from "../core/dom";
import { renderInline } from "../core/markdown";
import { parseNoteItems } from "./noteItems";

/**
 * The small notes button on a step (work-log row, approval, terminal or question card): it opens
 * only the working notes Kairo wrote right before that step, in place, so you don't have to scroll
 * the whole notes card to find them.
 */
const BUBBLE = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 3.5h10a1.5 1.5 0 0 1 1.5 1.5v4.5A1.5 1.5 0 0 1 13 11H8l-3 2.5V11H3a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 3 3.5Z"/><path d="M5 6.5h6M5 8.5h4"/></svg>`;

/** Notes → HTML for the small panel: lines as bullets, code as a box with Copy. */
export function stepNotesHtml(text: string): string {
  return parseNoteItems(text).map((it) => it.kind === "line"
    ? `<div class="step-note-line">${renderInline(it.text)}</div>`
    : `<div class="code-block step-note-code"><div class="code-head"><span>${esc(it.lang || "code")}</span><button type="button" data-copy>Copy</button></div><pre><code>${esc(it.code)}</code></pre></div>`).join("");
}

/**
 * Put the notes button on `host` (where the small button goes) with its panel inserted by `place`.
 * Returns the button, or null when there are no notes.
 */
export function attachStepNote(host: HTMLElement, note: string | null | undefined, place: (panel: HTMLElement) => void): HTMLElement | null {
  const text = String(note ?? "").trim();
  if (!text) return null;
  const btn = el("button", "step-note-btn");
  btn.type = "button";
  btn.title = "Kairo's working notes for this step";
  btn.setAttribute("aria-label", "Show the working notes for this step");
  btn.setAttribute("aria-expanded", "false");
  btn.innerHTML = BUBBLE;
  let panel: HTMLElement | null = null;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!panel) {
      panel = el("div", "step-note-panel");
      panel.innerHTML = `<div class="step-note-head">Working notes for this step</div>${stepNotesHtml(text)}`;
      place(panel);
    } else panel.hidden = !panel.hidden;
    const open = !panel.hidden;
    btn.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", String(open));
  });
  host.appendChild(btn);
  return btn;
}
