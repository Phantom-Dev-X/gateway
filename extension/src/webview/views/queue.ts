import { $, esc } from "../core/dom";
import { state } from "../core/state";
import { send } from "../core/vscode";
import type { QueueItemView } from "../../shared/protocol";

/*
 * Above the message box:
 *  - messages waiting to start (the queue), each with Edit and Remove;
 *  - a short line when another chat is working or needs the user, with a button to open it.
 */

const KIND: Record<QueueItemView["kind"], string> = { send: "", executePlan: "Plan · ", resume: "Continue · " };

export function renderQueue() {
  const box = $("#queueBox");
  const items = state.queue;
  box.hidden = !items.length;
  if (!items.length) { box.innerHTML = ""; return; }
  const here = items.filter((q) => q.chatId === state.chatId);
  const elsewhere = items.filter((q) => q.chatId !== state.chatId);
  const row = (q: QueueItemView, other: boolean) => {
    const where = other ? `In “${esc(q.chatTitle)}” · ` : "";
    const why = other ? q.waitingFor.replace("this chat", "that chat") : q.waitingFor;
    return `<div class="queue-item" data-queue="${esc(q.id)}">` +
      `<div class="queue-text"><strong>${esc(KIND[q.kind])}${esc(q.text.replace(/\s+/g, " ").slice(0, 160))}</strong><small>${where}${esc(q.mode)} mode · ${esc(why)}</small></div>` +
      (q.kind === "send" ? `<button class="queue-btn" data-queue-edit="${esc(q.id)}" title="Take it out of the queue and back into the message box">Edit</button>` : "") +
      (other ? `<button class="queue-btn" data-queue-open="${esc(q.chatId)}" title="Open that chat">Open</button>` : "") +
      `<button class="queue-btn" data-queue-remove="${esc(q.id)}" title="Remove from the queue">Remove</button></div>`;
  };
  box.innerHTML = `<div class="queue-head">Waiting to start · ${items.length}</div>` + here.map((q) => row(q, false)).join("") + elsewhere.map((q) => row(q, true)).join("");
}

/** Other chats that are working or waiting for the user. */
export function renderOthersBanner() {
  const banner = $("#othersBanner");
  const others = state.chats.filter((c) => c.id !== state.chatId);
  const needs = others.filter((c) => c.live === "needs");
  const working = others.filter((c) => c.live === "running");
  if (!needs.length && !working.length) { banner.hidden = true; banner.innerHTML = ""; return; }
  banner.hidden = false;
  const first = needs[0] || working[0];
  const text = needs.length
    ? `<span class="needs">Needs you</span> “${esc(first.title || "New chat")}”${needs.length > 1 ? ` and ${needs.length - 1} more` : ""}`
    : `<i class="spin"></i> ${working.length === 1 ? `“${esc(first.title || "New chat")}” is working` : `${working.length} other chats are working`}`;
  banner.innerHTML = `<span class="others-text">${text}</span><button class="queue-btn" data-queue-open="${esc(first.id)}">Open</button>`;
}

export function initQueue() {
  const onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const edit = t.closest<HTMLElement>("[data-queue-edit]");
    if (edit) { send({ type: "queueEdit", id: edit.dataset.queueEdit! }); return; }
    const remove = t.closest<HTMLElement>("[data-queue-remove]");
    if (remove) { send({ type: "queueRemove", id: remove.dataset.queueRemove! }); return; }
    const open = t.closest<HTMLElement>("[data-queue-open]");
    if (open && open.dataset.queueOpen !== state.chatId) send({ type: "openChat", id: open.dataset.queueOpen! });
  };
  $("#queueBox").addEventListener("click", onClick);
  $("#othersBanner").addEventListener("click", onClick);
}
