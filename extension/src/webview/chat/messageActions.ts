import { $, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { record, state, flushPersist } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import type { RewindMode, TurnUsage } from "../../shared/protocol";
import { turnUsageText } from "../views/usage";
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
    f.addEventListener("click", () => { $("#filesBtn").click(); });
    row.appendChild(f);
  }
  const r = rewindButton(turnId, "after", "Restore to here");
  r.hidden = !state.turns.has(turnId);
  row.appendChild(r);
  append(row);
  if (doRecord) record({ kind: "turnEnd", turnId, files, ...(usage ? { usage } : {}) });
}

let taskPrompt: HTMLElement | null = null;
export function hideTaskPrompt() { taskPrompt?.remove(); taskPrompt = null; }

/** "Task done?" — Yes starts a new chat that carries a summary of this one. Never recorded. */
export function showTaskPrompt() {
  hideTaskPrompt();
  const row = el("div", "task-check");
  row.innerHTML = `<span class="task-q">Is this task done?</span><button class="btn small primary" data-task="yes">Yes, start a new chat</button><button class="btn small" data-task="no">Not yet</button>`;
  row.addEventListener("click", (e) => {
    const v = (e.target as HTMLElement).closest<HTMLElement>("[data-task]")?.dataset.task;
    if (!v) return;
    hideTaskPrompt();
    if (v === "yes") { flushPersist(); send({ type: "taskComplete" }); }
  });
  taskPrompt = row;
  append(row);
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
