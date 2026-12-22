import { $, el, esc } from "../core/dom";
import { renderInline } from "../core/markdown";
import { send } from "../core/vscode";
import { scrollDown } from "../chat/conversation";
import { reviewFeedback } from "../../agent/review";
import type { ReviewIssue, ToWebview } from "../../shared/protocol";

/**
 * "Second opinion" on a pending card (Supabase change, terminal command, file edit): a button that
 * asks another model to check it, and the verdict shown in the card before you decide. Kairo can
 * also start one itself. The reviewer's thinking sits behind "Show thinking". With issues found,
 * "Check findings with Kairo" declines the change and gives Kairo only the findings, so it proposes a
 * corrected version (which asks again).
 */
interface ReviewSlot { card: HTMLElement; box: HTMLElement; btn: HTMLButtonElement; sendBack: (feedback: string) => void; issues: ReviewIssue[]; summary: string; kind: "change" | "plan"; actions: HTMLElement }

/** Where the button and the verdict go when the card has no ".approval-actions" row (plans). */
export interface ReviewPlace { actions?: HTMLElement; before?: HTMLElement; kind?: "change" | "plan" }
const slots = new Map<string, ReviewSlot>();

/**
 * Add the Second opinion button (into the card's actions) and the place for the verdict (above the
 * actions). `auto`: a review already started (sensitive change), so show it as running.
 */
/** Second opinion is parked: no button, no verdict box, nothing to leave behind. Flip to true to
 *  bring it back; every call site already knows how to use it. */
export const SECOND_OPINION = false;

export function addReview(callId: string, card: HTMLElement, sendBack: (feedback: string) => void, auto = false, place: ReviewPlace = {}) {
  if (!SECOND_OPINION) return;
  const actions = place.actions || ($(".approval-actions", card) as HTMLElement | null);
  if (!actions) return;
  const kind = place.kind || "change";
  const box = el("div", "review-box");
  box.hidden = true;
  (place.before || actions).before(box);
  const btn = el("button", "btn small review-btn", "Second opinion") as HTMLButtonElement;
  btn.type = "button";
  btn.title = kind === "plan"
    ? "Ask another AI to check this plan for missing steps, wrong files, edge cases and security problems before you approve it"
    : "Ask another AI to check this for mistakes, missed edge cases and security problems before you decide";
  btn.addEventListener("click", () => {
    btn.disabled = true;
    send({ type: "review", callId });
  });
  actions.appendChild(btn);
  slots.set(callId, { card, box, btn, sendBack, issues: [], summary: "", kind, actions });
  if (auto) showRunning(callId, "");
}

/** Put the button back after the actions were rebuilt (e.g. the terminal card's "Back"). */
export function restoreReviewButton(callId: string) {
  const s = slots.get(callId);
  const actions = s && s.actions.isConnected ? s.actions : s && ($(".approval-actions", s.card) as HTMLElement | null);
  if (s && actions && !actions.contains(s.btn)) actions.appendChild(s.btn);
}

function showRunning(callId: string, model: string, asked?: string) {
  const s = slots.get(callId);
  if (!s) return;
  s.btn.disabled = true;
  s.box.hidden = false;
  s.box.className = "review-box running";
  s.box.innerHTML = `<div class="review-head"><span class="thinking-mark" aria-hidden="true"><i></i><i></i><i></i></span><span>Second opinion${model ? ` from ${esc(model)}` : ""}: another AI is thinking this through and checking for mistakes before you decide…</span></div>${askedLine(asked)}${ABOUT}`;
}

/** "Kairo asked for this check: …" when Kairo started the review itself. */
function askedLine(asked?: string): string {
  return asked ? `<div class="review-asked">${esc(asked)}</div>` : "";
}

/** The reviewer's thinking, closed behind a button (only the findings go to Kairo). */
function thinkingBox(thinking: string): HTMLElement {
  const box = el("details", "review-thinking") as HTMLDetailsElement;
  const summary = el("summary", "", "Show thinking");
  const pre = el("pre", "review-thinking-text");
  pre.textContent = thinking;
  box.append(summary, pre);
  box.addEventListener("toggle", () => { summary.textContent = box.open ? "Hide thinking" : "Show thinking"; });
  return box;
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
const ABOUT = `<div class="review-about">What this is: before this goes ahead, a different AI reads it and looks for mistakes (bugs, wrong SQL, security holes, missed cases). It uses limited context and can be wrong; citations are reviewer claims, not independently verified. You decide.</div>`;

export function reviewResult(msg: Extract<ToWebview, { type: "reviewResult" }>) {
  const s = slots.get(msg.callId);
  if (!s) return;
  if (msg.status === "running") { showRunning(msg.callId, msg.model || "", msg.asked); scrollDown(); return; }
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
  const head = verdict === "ok" ? "Second opinion: no issues found in limited context" : verdict === "issues" ? `Second opinion: ${issues.length || "some"} possible problem${issues.length === 1 ? "" : "s"} found` : "Second opinion: no clear answer";
  s.box.className = `review-box ${verdict}`;
  s.box.innerHTML = `<div class="review-head"><span>${esc(head)}</span>${msg.model ? `<span class="review-model">${esc(msg.model)}</span>` : ""}</div>`
    + (s.summary ? `<div class="review-summary">${renderInline(s.summary)}</div>` : "")
    + askedLine(msg.asked)
    + (issues.length ? `<ol class="review-issues">${issues.map((i) => `<li class="sev-${esc(i.severity)}"><span class="review-sev">${esc(LABEL[i.severity] || i.severity)}</span> ${renderInline(i.problem)}${i.evidence ? `<div class="review-fix"><b>Reviewer evidence:</b> ${renderInline(i.evidence)}</div>` : `<div class="review-fix">Evidence not supplied; verify before acting.</div>`}${i.fix ? `<div class="review-fix"><b>Suggested fix:</b> ${renderInline(i.fix)}</div>` : ""}</li>`).join("")}</ol>` : "")
    + ABOUT;
  if (msg.thinking) s.box.appendChild(thinkingBox(msg.thinking));
  const row = el("div", "review-actions");
  if (issues.length) {
    // The fixes go to Kairo: this version is not run, Kairo corrects it and shows you a new card.
    const back = el("button", "btn small primary review-send", "Check findings with Kairo") as HTMLButtonElement;
    back.type = "button";
    back.title = s.kind === "plan"
      ? "Kairo gets only the reviewer's findings (not its thinking), checks each against the code, revises the plan and shows it again"
      : "Don't run this version: Kairo gets only the reviewer's findings (not its thinking), checks each finding, then proposes the change again";
    back.addEventListener("click", () => {
      const cur = slots.get(msg.callId);
      if (!cur) return;
      cur.sendBack(reviewFeedback(cur.issues, cur.summary, cur.kind));
    });
    row.appendChild(back);
    const hint = el("small", "review-hint", s.kind === "plan" ? "Kairo revises the plan with the points that are right and shows it again. Or decide yourself." : "Kairo checks these findings and proposes the change again. Or decide below.");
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
