import { $, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { showView } from "../core/views";
import type { ChatSummary, TaskStatus } from "../../shared/protocol";
import { fmt, fmtCost } from "./usage";

function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return clock(ts);
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

/** Date groups like ChatGPT: Today, Yesterday, Previous 7 days, Older. */
export function dateGroup(ts: number, now = Date.now()): string {
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  if (ts >= start.getTime()) return "Today";
  if (ts >= start.getTime() - day) return "Yesterday";
  if (ts >= start.getTime() - 7 * day) return "Previous 7 days";
  return "Older";
}

const STATUS: Record<TaskStatus, { label: string; hint: string }> = {
  running: { label: "WORKING", hint: "Kairo is working on it" },
  pending: { label: "PENDING", hint: "Waiting for you: a plan decision, or a stopped/interrupted request you can continue" },
  failed: { label: "FAILED", hint: "The last request ended with an error — open it to continue" },
  completed: { label: "DONE", hint: "You marked this task complete" },
  open: { label: "", hint: "" },
};

type Filter = "all" | "live" | "pending" | "failed" | "completed";
let filter: Filter = "all";

const isLive = (c: ChatSummary) => !!c.live && c.live !== "queued" || !!c.queued;
const matches = (c: ChatSummary, f: Filter) => f === "all" || (f === "live" ? isLive(c) : (c.status || "open") === f);

/** Chats: every saved conversation in this workspace, newest first, grouped by day. */
export function renderHistory() {
  const chats = state.chats;
  const working = chats.filter((c) => c.live === "running").length;
  $("#historyMeta").textContent = working ? `${chats.length} · ${working} WORKING` : `${chats.length} CHAT${chats.length === 1 ? "" : "S"}`;
  if (!chats.length) {
    $("#historyBody").innerHTML = `<div class="empty-state"><strong>No chats yet</strong>Chats are saved automatically and survive restarts.</div>`;
    return;
  }
  const count = (f: Filter) => chats.filter((c) => matches(c, f)).length;
  const chips: [Filter, string, number][] = [["all", "All", chats.length], ["live", "Active now", count("live")], ["pending", "Pending", count("pending")], ["failed", "Failed", count("failed")], ["completed", "Done", count("completed")]];
  if (filter !== "all" && !count(filter)) filter = "all";
  const shown = chats.filter((c) => matches(c, filter)).sort((a, b) => b.updatedAt - a.updatedAt);
  const now = Date.now();
  let html = `<div class="filter-chips">${chips.filter(([id, , n]) => id === "all" || n).map(([id, label, n]) => `<button class="${filter === id ? "active" : ""}" data-filter="${id}">${label}<span>${n}</span></button>`).join("")}</div>`;
  let group = "";
  for (const c of shown) {
    const g = dateGroup(c.updatedAt, now);
    if (g !== group) { group = g; html += `<div class="chat-group">${g}</div>`; }
    html += row(c);
  }
  $("#historyBody").innerHTML = html;
}

function liveBadge(c: ChatSummary): string {
  if (c.live === "running") return `<span class="chat-live running" title="Kairo is working in this chat right now"><i></i>Working</span>`;
  if (c.live === "needs") return `<span class="chat-live needs" title="Kairo is waiting for your answer or approval in this chat">Needs you</span>`;
  return "";
}

function row(c: ChatSummary) {
  const st = STATUS[c.status || "open"];
  const open = c.id === state.chatId;
  const meta = [
    esc(when(c.updatedAt)),
    c.requests ? `${c.requests} request${c.requests === 1 ? "" : "s"}` : "",
    c.files ? `${c.files} file${c.files === 1 ? "" : "s"}` : "",
    c.tokens ? `${fmt(c.tokens)} tokens` : "",
    c.cost !== undefined ? fmtCost(c.cost) : "",
    c.queued ? `${c.queued} queued` : "",
  ].filter(Boolean).join(" · ");
  const last = c.lastRequest && c.lastRequest !== c.title ? `<small class="history-last">Last: ${esc(c.lastRequest)}</small>` : "";
  // A chat that is working right now shows that instead of its saved status.
  const badge = liveBadge(c) || (st.label && c.status !== "running" ? `<span class="task-status" title="${esc(st.hint)}">${st.label}</span>` : "");
  const busy = c.live === "running" || c.live === "needs";
  return `<div class="fileitem history-item status-${c.status || "open"}${open ? " active" : ""}${busy ? " live" : ""}" data-chat="${esc(c.id)}">` +
    `<div class="fileicon">${ICON.sparkFull}</div>` +
    `<div class="fileinfo"><strong>${esc(c.title || "New chat")}</strong><small>${meta}${open ? " · open now" : ""}</small>${last}</div>` +
    badge +
    (busy ? "" : `<button class="delete" title="Delete" data-delete="${esc(c.id)}">×</button>`) + `</div>`;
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
