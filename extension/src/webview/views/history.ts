import { $, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { showView } from "../core/views";

function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? `Today · ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}` : d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

/** Task history: every saved conversation in this workspace. */
export function renderHistory() {
  const chats = state.chats;
  $("#historyMeta").textContent = `${chats.length} TASK${chats.length === 1 ? "" : "S"}`;
  $("#historyBody").innerHTML = chats.length
    ? chats.map((c) => `<div class="fileitem history-item${c.id === state.chatId ? " active" : ""}" data-chat="${esc(c.id)}"><div class="fileicon">${ICON.sparkFull}</div><div class="fileinfo"><strong>${esc(c.title || "Untitled task")}</strong><small>${esc(when(c.updatedAt))} · ${c.count} item${c.count === 1 ? "" : "s"}${c.id === state.chatId ? " · open" : ""}</small></div><button class="delete" title="Delete" data-delete="${esc(c.id)}">×</button></div>`).join("")
    : `<div class="empty-state"><strong>No saved tasks yet</strong>Conversations are saved automatically and survive restarts.</div>`;
}

export function initHistory() {
  $("#historyBody").addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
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
