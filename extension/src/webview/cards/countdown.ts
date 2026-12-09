import { $, el } from "../core/dom";
import { send } from "../core/vscode";
import { scrollDown } from "../chat/conversation";
import type { ToWebview } from "../../shared/protocol";

/**
 * Auto-approve countdown on a waiting card (terminal command, file edit, Supabase change, undo,
 * plan): "Auto-approve is on: this runs in 5s" with "Do it now" and "Wait, I'll decide". The host
 * owns the timer (so a chat that is not on screen still goes ahead); this only shows it. When the
 * host stops the countdown (you, or the second opinion), the row says why.
 */
interface Slot { row: HTMLElement; now: () => void; verb: string; timer?: ReturnType<typeof setInterval>; state: HTMLElement | null; waitText: string; waitColor: string }
const slots = new Map<string, Slot>();

/** Make room for a countdown on a card (above its buttons). `now` approves the card. */
export function registerCountdown(callId: string, card: HTMLElement, now: () => void, verb = "goes ahead") {
  const actions = $(".approval-actions", card) as HTMLElement | null;
  if (!actions) return;
  const row = el("div", "countdown-row");
  row.hidden = true;
  actions.before(row);
  const state = $(".approval-state", card) as HTMLElement | null;
  // A countdown card can start as "AUTO-APPROVE" (terminal): when stopped it needs you, like any card.
  const auto = !state || /^AUTO/.test(state.textContent || "");
  slots.set(callId, { row, now, verb, state, waitText: auto ? "NEEDS APPROVAL" : state.textContent || "NEEDS APPROVAL", waitColor: auto ? "" : state.style.color });
}

/** The card's label follows the countdown: AUTO-APPROVE while it may still go ahead by itself. */
function label(s: Slot, auto: boolean) {
  if (!s.state) return;
  s.state.textContent = auto ? "AUTO-APPROVE" : s.waitText;
  s.state.style.color = auto ? "var(--cyan)" : s.waitColor;
}

function stopTicking(s: Slot) {
  if (s.timer) clearInterval(s.timer);
  s.timer = undefined;
}

export function countdownMessage(msg: Extract<ToWebview, { type: "approvalCountdown" }>) {
  const s = slots.get(msg.callId);
  if (!s) return;
  stopTicking(s);
  s.row.hidden = false;
  if (msg.held) {
    // "goes ahead after the second opinion" / "paused while it checks": still on auto.
    label(s, /^Auto-approve is (on|paused)/.test(msg.held));
    s.row.className = "countdown-row held";
    s.row.textContent = msg.held;
    scrollDown();
    return;
  }
  if (!msg.until) return;
  const until = msg.until;
  label(s, true);
  s.row.className = "countdown-row";
  s.row.innerHTML = `<span class="countdown-text"></span><span class="countdown-buttons"></span>`;
  const text = $(".countdown-text", s.row) as HTMLElement;
  const now = el("button", "btn small primary", "Do it now") as HTMLButtonElement;
  const wait = el("button", "btn small", "Wait, I'll decide") as HTMLButtonElement;
  now.type = "button";
  wait.type = "button";
  wait.title = "Stop the countdown: nothing happens until you choose below";
  now.addEventListener("click", () => s.now());
  wait.addEventListener("click", () => {
    stopTicking(s);
    label(s, false);
    s.row.className = "countdown-row held";
    s.row.textContent = "Stopping auto-approve…";
    send({ type: "holdApproval", callId: msg.callId });
  });
  ($(".countdown-buttons", s.row) as HTMLElement).append(now, wait);
  const tick = () => {
    const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    text.textContent = left ? `Auto-approve is on: this ${s.verb} in ${left}s.` : "Auto-approve is on: going ahead…";
    if (!left) stopTicking(s);
  };
  tick();
  s.timer = setInterval(tick, 250);
  scrollDown();
}

/** The card was decided: remove its countdown. */
export function endCountdown(callId: string) {
  const s = slots.get(callId);
  if (!s) return;
  stopTicking(s);
  s.row.remove();
  slots.delete(callId);
}

/** Stop pressed or the request ended. */
export function closeAllCountdowns() {
  for (const id of [...slots.keys()]) endCountdown(id);
}

/** Another chat was opened: forget the old chat's countdowns (their cards are gone). */
export function discardCountdowns() {
  for (const s of slots.values()) stopTicking(s);
  slots.clear();
}
