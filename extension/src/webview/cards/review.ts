import { $, el, esc } from "../core/dom";
import { renderInline } from "../core/markdown";
import { send } from "../core/vscode";
import { scrollDown } from "../chat/conversation";
import { reviewFeedback } from "../../agent/review";
import type { ReviewIssue, ToWebview } from "../../shared/protocol";

/**
 * "Second opinion" on a pending card: a button that asks another model to check the change, and the
 * verdict shown in the card before you decide. With issues found, "Send fixes to Kairo" declines the
 * change and gives Kairo the findings, so it proposes a corrected version (which asks again).
 */
interface ReviewSlot { card: HTMLElement; box: HTMLElement; btn: HTMLButtonElement; sendBack: (feedback: string) => void; issues: ReviewIssue[]; summary: string }
const slots = new Map<string, ReviewSlot>();

/**
 * Add the Second opinion button (into the card's actions) and the place for the verdict (above the
 * actions). `auto`: a review already started (sensitive change), so show it as running.
 */
export function addReview(callId: string, card: HTMLElement, sendBack: (feedback: string) => void, auto = false) {
  const actions = $(".approval-actions", card) as HTMLElement | null;
  if (!actions) return;
  const box = el("div", "review-box");
  box.hidden = true;
  actions.before(box);
  const btn = el("button", "btn small review-btn", "Second opinion") as HTMLButtonElement;
  btn.type = "button";
  btn.title = "Ask another AI to check this Supabase change for mistakes, missed edge cases and security problems before you decide";
  btn.addEventListener("click", () => {
    btn.disabled = true;
    send({ type: "review", callId });
  });
  actions.appendChild(btn);
  slots.set(callId, { card, box, btn, sendBack, issues: [], summary: "" });
  if (auto) showRunning(callId, "");
}

/** Put the button back after the actions were rebuilt (e.g. the terminal card's "Back"). */
export function restoreReviewButton(callId: string) {
  const s = slots.get(callId);
  const actions = s && ($(".approval-actions", s.card) as HTMLElement | null);
  if (s && actions && !actions.contains(s.btn)) actions.appendChild(s.btn);
}

function showRunning(callId: string, model: string) {
  const s = slots.get(callId);
  if (!s) return;
  s.btn.disabled = true;
  s.box.hidden = false;
  s.box.className = "review-box running";
  s.box.innerHTML = `<div class="review-head"><span class="thinking-mark" aria-hidden="true"><i></i><i></i><i></i></span><span>Second opinion${model ? ` from ${esc(model)}` : ""}: another AI is checking this change for mistakes before you decide…</span></div>${ABOUT}`;
}

/** The card was decided or the request ended: no more sending back. */
export function closeReview(callId: string) {
  const s = slots.get(callId);
  if (!s) return;
  slots.delete(callId);
  s.btn.remove();
  for (const b of Array.from(s.box.querySelectorAll(".review-send, .review-actions"))) b.remove();
  if (s.box.classList.contains("running")) s.box.hidden = true;
}

export function closeAllReviews() {
  for (const id of [...slots.keys()]) closeReview(id);
}

/** Another chat was opened: forget the review buttons of the old one (its cards are gone). */
export function discardReviews() { slots.clear(); }

const LABEL: Record<string, string> = { high: "Serious", medium: "Should fix", low: "Minor" };

/** One plain line on what this box is. */
const ABOUT = `<div class="review-about">What this is: before you allow a Supabase change, a different AI reads it and looks for mistakes (wrong SQL, security holes, missed cases). It only advises: you still choose Allow or Deny.</div>`;

export function reviewResult(msg: Extract<ToWebview, { type: "reviewResult" }>) {
  const s = slots.get(msg.callId);
  if (!s) return;
  if (msg.status === "running") { showRunning(msg.callId, msg.model || ""); scrollDown(); return; }
  s.box.hidden = false;
  if (msg.status === "error") {
    s.box.className = "review-box error";
    s.box.innerHTML = `<div class="review-head"><span>Second opinion failed</span></div><div class="review-summary"></div>`;
    ($(".review-summary", s.box) as HTMLElement).textContent = msg.error || "The reviewer did not answer.";
    s.btn.disabled = false;
    s.btn.textContent = "Try the second opinion again";
    scrollDown();
    return;
  }
  const issues = msg.issues || [];
  s.issues = issues;
  s.summary = msg.summary || "";
  const verdict = msg.verdict || "unclear";
  const head = verdict === "ok" ? "Second opinion: looks right" : verdict === "issues" ? `Second opinion: ${issues.length || "some"} problem${issues.length === 1 ? "" : "s"} found` : "Second opinion: no clear answer";
  s.box.className = `review-box ${verdict}`;
  s.box.innerHTML = `<div class="review-head"><span>${esc(head)}</span>${msg.model ? `<span class="review-model">${esc(msg.model)}</span>` : ""}</div>`
    + (s.summary ? `<div class="review-summary">${renderInline(s.summary)}</div>` : "")
    + (issues.length ? `<ol class="review-issues">${issues.map((i) => `<li class="sev-${esc(i.severity)}"><span class="review-sev">${esc(LABEL[i.severity] || i.severity)}</span> ${renderInline(i.problem)}${i.fix ? `<div class="review-fix"><b>Fix:</b> ${renderInline(i.fix)}</div>` : ""}</li>`).join("")}</ol>` : "")
    + ABOUT;
  const row = el("div", "review-actions");
  if (issues.length) {
    // The fixes go to Kairo: this version is not run, Kairo corrects it and shows you a new card.
    const back = el("button", "btn small primary review-send", "Send fixes to Kairo") as HTMLButtonElement;
    back.type = "button";
    back.title = "Don't run this version: Kairo gets the reviewer's findings, fixes the change and asks you again";
    back.addEventListener("click", () => {
      const cur = slots.get(msg.callId);
      if (!cur) return;
      cur.sendBack(reviewFeedback(cur.issues, cur.summary));
    });
    row.appendChild(back);
    const hint = el("small", "review-hint", "Kairo fixes these and shows you the corrected change. Or Allow / Deny below.");
    row.appendChild(hint);
  } else if (verdict === "unclear") {
    // No findings to send: offer to ask again instead.
    const again = el("button", "btn small review-send", "Ask again") as HTMLButtonElement;
    again.type = "button";
    again.addEventListener("click", () => { again.disabled = true; send({ type: "review", callId: msg.callId }); });
    row.appendChild(again);
  }
  if (row.childElementCount) s.box.appendChild(row);
  s.btn.remove();
  scrollDown();
}
