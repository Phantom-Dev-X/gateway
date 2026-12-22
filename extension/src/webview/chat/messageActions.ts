import { $, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { record, state, flushPersist } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import type { RewindMode, TurnUsage } from "../../shared/protocol";
import { turnUsageText } from "../views/usage";
import { openFiles } from "../views/files";
import { append, conv } from "./conversation";

/**
 * Per-message actions: one-tap copy, rewind to a request (chat / files / both), the end-of-request
 * footer (changed files + restore point) and the "task done?" prompt.
 */

export function copyButton(getText: () => string, title = "Copy message"): HTMLButtonElement {
  const b = el("button", "msgact", ICON.copy);
  b.type = "button"; b.title = title; b.setAttribute("aria-label", title);
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    const text = getText();
    if (!text.trim()) { toast("Nothing to copy yet"); return; }
    void navigator.clipboard.writeText(text).then(() => {
      b.classList.add("done"); b.innerHTML = ICON.check;
      setTimeout(() => { b.classList.remove("done"); b.innerHTML = ICON.copy; }, 1300);
    }, () => toast("Could not copy"));
  });
  return b;
}

let openMenu: HTMLElement | null = null;
export function closeRewindMenu() { openMenu?.remove(); openMenu = null; }
document.addEventListener("click", (e) => { if (openMenu && !openMenu.contains(e.target as Node)) closeRewindMenu(); });

/** Small menu: rewind the chat and/or files to before (user message) or after (reply) a request. */
function showRewindMenu(anchor: HTMLElement, turnId: string, point: "before" | "after") {
  closeRewindMenu();
  const t = state.turns.get(turnId);
  if (!t) { toast("This request has no restore point"); return; }
  if (state.busy) { toast("Stop the current task first"); return; }
  const filesOk = point === "before" ? t.canBefore : t.canAfter;
  const chatOk = point === "before" || t.finished;
  const menu = el("div", "rewind-menu");
  const label = point === "before" ? `Rewind to before request ${t.n}` : `Restore to after request ${t.n}`;
  const opt = (mode: RewindMode, title: string, sub: string, enabled: boolean) =>
    `<button class="menuitem" data-mode="${mode}"${enabled ? "" : " disabled"}><strong>${esc(title)}</strong><small>${esc(sub)}</small></button>`;
  menu.innerHTML = `<div class="drop-label">${esc(label)}</div>` +
    opt("both", "Chat and files", "Undo the conversation and the file changes", chatOk && filesOk) +
    opt("chat", "Chat only", point === "before" ? "Remove this request and later ones; files stay" : "Remove later requests; files stay", chatOk) +
    opt("files", "Files only", filesOk ? "Put files back exactly as they were; chat stays" : "Too old — this restore point was pruned", filesOk);
  menu.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-mode]");
    if (!b || b.disabled) return;
    e.stopPropagation();
    closeRewindMenu();
    flushPersist();
    send({ type: "rewind", turnId, point, mode: b.dataset.mode as RewindMode });
  });
  const host = (anchor.closest(".msgmain, .turn-footer") as HTMLElement) || anchor.parentElement!;
  host.classList.add("has-menu");
  host.appendChild(menu);
  openMenu = menu;
  menu.scrollIntoView({ block: "nearest" });
}

export function rewindButton(turnId: string, point: "before" | "after", text = ""): HTMLButtonElement {
  const b = el("button", text ? "turn-btn" : "msgact", text ? `${ICON.rewind}<span>${esc(text)}</span>` : ICON.rewind);
  b.type = "button";
  b.dataset.turn = turnId;
  b.title = point === "before" ? "Rewind to before this message" : "Restore to this point";
  b.addEventListener("click", (e) => { e.stopPropagation(); showRewindMenu(b, turnId, point); });
  return b;
}

/** Hide rewind controls for requests the host no longer knows (e.g. chats from before 0.10). */
export function refreshTurnControls() {
  conv().querySelectorAll<HTMLElement>("[data-turn]").forEach((b) => { b.hidden = !state.turns.has(b.dataset.turn!); });
}

/** End of a request: changed-file count (opens Files) and "Restore to here". */
export function addTurnFooter(turnId: string, files: number, doRecord = true, usage?: TurnUsage) {
  const row = el("div", "turn-footer");
  row.dataset.turnFooter = turnId;
  const used = turnUsageText(usage);
  if (used) {
    const u = el("span", "turn-usage", esc(used));
    u.title = `${usage!.requests} model call${usage!.requests === 1 ? "" : "s"} in this request${usage!.cacheRead ? ` · cache reads ${usage!.cacheRead.toLocaleString()}` : ""}${usage!.estimated ? " · partly estimated" : ""}`;
    row.appendChild(u);
  }
  if (files) {
    const f = el("button", "turn-btn", `${ICON.file}<span>${files} file${files === 1 ? "" : "s"} changed</span>`);
    f.type = "button";
    f.addEventListener("click", () => openFiles());
    row.appendChild(f);
  }
  const r = rewindButton(turnId, "after", "Restore to here");
  r.hidden = !state.turns.has(turnId);
  row.appendChild(r);
  append(row);
  if (doRecord) record({ kind: "turnEnd", turnId, files, ...(usage ? { usage } : {}) });
}

let taskPrompt: HTMLElement | null = null;
let taskKeys: ((e: KeyboardEvent) => void) | null = null;
export function hideTaskPrompt() {
  taskPrompt?.remove(); taskPrompt = null;
  document.querySelector(".composer")?.classList.remove("asking");
  if (taskKeys) { document.removeEventListener("keydown", taskKeys, true); taskKeys = null; }
}

const TASK_ICONS = {
  yes: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.6 2.6L16 9.6"/></svg>`,
  no: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/></svg>`,
  keep: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h7M14.5 5.5l4 4L9 19H5v-4z"/></svg>`,
};

/**
 * "Was this task successful?" inside the composer (it replaces the text box until answered):
 * Yes starts a new chat that carries a summary; No and Keep working go back to the text box.
 * Esc = Keep working. Keys 1–3 pick an option. Never recorded.
 */
export function showTaskPrompt() {
  hideTaskPrompt();
  const composer = document.querySelector<HTMLElement>(".composer");
  if (!composer) return;
  const panel = el("div", "task-ask");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Was this task successful?");
  panel.innerHTML = `<div class="task-ask-head"><span>Was this task successful?</span><button type="button" class="task-ask-close" data-task="keep" title="Keep working (Esc)"><kbd>Esc</kbd><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 7 10 10M17 7 7 17"/></svg></button></div>` +
    `<div class="task-ask-list"><button type="button" data-task="yes">${TASK_ICONS.yes}<span>Yes</span></button><button type="button" data-task="no">${TASK_ICONS.no}<span>No</span></button><button type="button" data-task="keep">${TASK_ICONS.keep}<span>Keep working</span></button></div>`;
  const input = document.getElementById("promptInput") as HTMLTextAreaElement | null;
  const pick = (v: string) => {
    hideTaskPrompt();
    if (v === "yes") { flushPersist(); send({ type: "taskComplete" }); return; }
    if (input) {
      if (v === "no") input.placeholder = "What went wrong? Describe it and Kairo will keep going…";
      input.focus();
    }
  };
  panel.addEventListener("click", (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>("[data-task]")?.dataset.task;
    if (v) pick(v);
  });
  taskKeys = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); pick("keep"); }
    else if (e.key === "1" || e.key === "2" || e.key === "3") { e.preventDefault(); pick(["yes", "no", "keep"][Number(e.key) - 1]); }
  };
  document.addEventListener("keydown", taskKeys, true);
  composer.classList.add("asking");
  composer.prepend(panel);
  taskPrompt = panel;
  (panel.querySelector("[data-task=yes]") as HTMLElement | null)?.focus();
}

/** Files were restored/reverted; Undo puts them back. */
export function addRestoreNote(text: string, undoCp?: string, doRecord = true) {
  const row = el("div", "note-row restore-row");
  const span = el("span", "", esc(text));
  row.appendChild(span);
  if (undoCp) {
    const b = el("button", "turn-btn", `${ICON.rewind}<span>Undo</span>`);
    b.type = "button";
    b.addEventListener("click", () => { if (state.busy) { toast("Stop the current task first"); return; } b.disabled = true; send({ type: "restoreCheckpoint", cpId: undoCp }); });
    row.appendChild(b);
  }
  append(row, true);
  if (doRecord) record({ kind: "restore", text, undoCp });
}

/** First entry of a chat that continues a completed task. */
export function addCarryover(title: string, summary: string) {
  const card = el("section", "approach-card done collapsed carryover");
  card.innerHTML = `<button class="approach-head" type="button"><span class="approach-spark">${ICON.layers}</span><span class="approach-title">Continuing from “${esc(title.slice(0, 70))}”</span><span class="approach-state">Summary</span><span aria-hidden="true">⌄</span></button><div class="approach-body">${summary.split(/\n+/).map((l) => `<div class="approach-line done">${esc(l)}</div>`).join("")}</div>`;
  $(".approach-head", card).addEventListener("click", () => card.classList.toggle("collapsed"));
  append(card);
}
