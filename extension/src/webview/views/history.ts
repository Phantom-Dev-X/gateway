import { $, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { showView } from "../core/views";
import type { ChatSummary, TaskStatus } from "../../shared/protocol";
import { fmt, fmtCost } from "./usage";

function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? `Today · ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}` : d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

const STATUS: Record<TaskStatus, { label: string; hint: string }> = {
  running: { label: "RUNNING", hint: "Kairo is working on it" },
  pending: { label: "PENDING", hint: "Waiting for you: a plan decision, or a stopped/interrupted request you can continue" },
  failed: { label: "FAILED", hint: "The last request ended with an error — open it to continue" },
  completed: { label: "DONE", hint: "You marked this task complete" },
  open: { label: "OPEN", hint: "Finished its last request; not marked complete yet" },
};

type Filter = "all" | TaskStatus;
let filter: Filter = "all";

/** Task history: every saved conversation in this workspace, with its state. */
export function renderHistory() {
  const chats = state.chats;
  $("#historyMeta").textContent = `${chats.length} TASK${chats.length === 1 ? "" : "S"}`;
  if (!chats.length) {
    $("#historyBody").innerHTML = `<div class="empty-state"><strong>No saved tasks yet</strong>Conversations are saved automatically and survive restarts.</div>`;
    return;
  }
  const count = (s: TaskStatus) => chats.filter((c) => (c.status || "open") === s).length;
  const chips: [Filter, string, number][] = [["all", "All", chats.length], ["running", "Running", count("running")], ["pending", "Pending", count("pending")], ["failed", "Failed", count("failed")], ["completed", "Done", count("completed")]];
  if (filter !== "all" && !count(filter)) filter = "all";
  const shown = filter === "all" ? chats : chats.filter((c) => (c.status || "open") === filter);
  $("#historyBody").innerHTML =
    `<div class="filter-chips">${chips.filter(([id, , n]) => id === "all" || n).map(([id, label, n]) => `<button class="${filter === id ? "active" : ""}" data-filter="${id}">${label}<span>${n}</span></button>`).join("")}</div>` +
    shown.map(row).join("");
}

function row(c: ChatSummary) {
  const st = STATUS[c.status || "open"];
  const meta = [
    esc(when(c.updatedAt)),
    c.requests ? `${c.requests} request${c.requests === 1 ? "" : "s"}` : `${c.count} item${c.count === 1 ? "" : "s"}`,
    c.files ? `${c.files} file${c.files === 1 ? "" : "s"}` : "",
    c.tokens ? `${fmt(c.tokens)} tokens` : "",
    c.cost !== undefined ? fmtCost(c.cost) : "",
  ].filter(Boolean).join(" · ");
  const last = c.lastRequest && c.lastRequest !== c.title ? `<small class="history-last">Last: ${esc(c.lastRequest)}</small>` : "";
  return `<div class="fileitem history-item status-${c.status || "open"}${c.id === state.chatId ? " active" : ""}" data-chat="${esc(c.id)}">` +
    `<div class="fileicon">${ICON.sparkFull}</div>` +
    `<div class="fileinfo"><strong>${esc(c.title || "Untitled task")}</strong><small>${meta}${c.id === state.chatId ? " · open now" : ""}</small>${last}</div>` +
    `<span class="task-status" title="${esc(st.hint)}">${st.label}</span>` +
    `<button class="delete" title="Delete" data-delete="${esc(c.id)}">×</button></div>`;
}

export function initHistory() {
  $("#historyBody").addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const chip = t.closest<HTMLElement>("[data-filter]");
    if (chip) { filter = chip.dataset.filter as Filter; renderHistory(); return; }
    const del = t.closest<HTMLElement>("[data-delete]");
    if (del) { e.stopPropagation(); send({ type: "deleteChat", id: del.dataset.delete! }); return; }
    const item = t.closest<HTMLElement>("[data-chat]");
    if (item?.dataset.chat) {
      if (item.dataset.chat !== state.chatId) send({ type: "openChat", id: item.dataset.chat });
      showView("chatView");
    }
  });
  $("#historyNewBtn").addEventListener("click", () => { send({ type: "newChat" }); showView("chatView"); });
}
