import { linkText } from "../core/markdown";
import { $, el, esc, pad2 } from "../core/dom";
import { ICON } from "../core/icons";
import { record, schedulePersist, state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { append, bumpThinking } from "../chat/conversation";
import { endCountdown, registerCountdown } from "./countdown";
import { addReview, closeReview, restoreReviewButton } from "./review";
import type { PlanCardStatus, PlanDraft } from "../../shared/protocol";

/* ================= Build mode: propose_plan ================= */

const STATUS_TEXT: Record<PlanCardStatus, [string, string]> = {
  read: ["READ-ONLY", "var(--cyan)"],
  auto: ["AUTO-APPROVED", "var(--cyan)"],
  pending: ["NEEDS APPROVAL", "#edc783"],
  approved: ["APPROVED", "var(--green)"],
  changes: ["CHANGES REQUESTED", "#edc783"],
  rejected: ["REJECTED", "var(--red)"],
  cancelled: ["STOPPED", "#7f8ca2"],
};

interface ProposalData { summary: string; steps: string[]; files: string[]; verification?: string }

function proposalCard(p: ProposalData, status: PlanCardStatus) {
  const c = el("div", "interaction-card plan-proposal");
  c.innerHTML = `<div class="interaction-head">${ICON.plan}<span>Kairo’s plan</span><span class="approval-state"></span></div><div class="interaction-body"><p class="interaction-desc"></p><ol class="plan-steps">${p.steps.map((s) => `<li>${linkText(s)}</li>`).join("")}</ol>${p.files.length ? `<div class="plan-files">${p.files.map((f) => `<span class="fileref" data-file="${esc(f)}">${esc(f)}</span>`).join("")}</div>` : ""}${p.verification ? `<p class="interaction-desc" style="margin-top:6px"><strong>Verify:</strong> ${linkText(p.verification)}</p>` : ""}<div class="approval-actions"></div></div>`;
  ($("p.interaction-desc", c) as HTMLElement).textContent = p.summary;
  setStatus(c, status);
  return c;
}

function setStatus(c: HTMLElement, status: PlanCardStatus, feedback?: string) {
  const [text, color] = STATUS_TEXT[status];
  const st = $(".approval-state", c) as HTMLElement;
  st.textContent = text;
  st.style.color = color;
  const actions = $(".approval-actions", c);
  if (status === "read") actions.innerHTML = `<span class="answer-sent">Read-only plan — Kairo continues automatically.</span>`;
  else if (status === "auto") actions.innerHTML = `<span class="answer-sent">Auto-approved after the countdown (your “file edits” setting).</span>`;
  else if (status === "approved") actions.innerHTML = `<span class="answer-sent">Approved — Kairo is carrying it out.</span>`;
  else if (status === "changes") actions.innerHTML = `<span class="answer-sent" style="color:#edc783">${feedback && /^A second reviewer checked this plan/.test(feedback) ? "Sent the reviewer's findings: Kairo is revising the plan." : `You asked for changes${feedback ? `: “${esc(feedback.length > 220 ? feedback.slice(0, 217) + "…" : feedback)}”` : ""}`}</span>`;
  else if (status === "rejected") actions.innerHTML = `<span class="answer-sent" style="color:#f3b3ba">Rejected — no files will be changed.</span>`;
  else if (status === "cancelled") actions.innerHTML = `<span class="answer-sent" style="color:#7f8ca2">Stopped before a decision.</span>`;
}

const pending = new Map<string, { card: HTMLElement; data: ProposalData }>();
/** Apply a decision made earlier (a chat played back after it worked off screen). */
const appliers = new Map<string, (approved: boolean, feedback?: string) => void>();
/** The auto-approve countdown ran out on a plan card. */
const autoAppliers = new Map<string, () => void>();

export function autoApprovePlan(callId: string): boolean {
  const apply = autoAppliers.get(callId);
  if (!apply) return false;
  apply();
  return true;
}

export function addPlanProposal(callId: string, p: ProposalData, status: "read" | "auto" | "pending") {
  const c = proposalCard(p, status);
  append(c, true);
  if (status !== "pending") { record({ kind: "plan", ...p, status }); return; }
  state.awaitingPlan = true;
  pending.set(callId, { card: c, data: p });
  const actions = $(".approval-actions", c);
  const approve = el("button", "btn primary small", "Approve plan");
  const change = el("button", "btn small", "Request changes");
  const reject = el("button", "btn danger small", "Reject");
  actions.append(approve, change, reject);
  const decide = (approved: boolean, feedback?: string, silent = false, auto = false) => {
    if (!pending.has(callId)) return;
    closeReview(callId);
    pending.delete(callId);
    appliers.delete(callId);
    autoAppliers.delete(callId);
    endCountdown(callId);
    state.awaitingPlan = false;
    const st: PlanCardStatus = auto ? "auto" : approved ? "approved" : feedback ? "changes" : "rejected";
    setStatus(c, st, feedback);
    record({ kind: "plan", ...p, status: st, feedback });
    if (silent) return;
    send({ type: "planDecision", callId, approved, feedback });
    bumpThinking(approved ? "Starting" : "Revising");
  };
  appliers.set(callId, (approved, feedback) => decide(approved, feedback, true));
  autoAppliers.set(callId, () => decide(true, undefined, true, true));
  // Auto-approve on: the host counts down on this card first.
  registerCountdown(callId, c, () => decide(true), "starts");
  approve.addEventListener("click", () => decide(true));
  reject.addEventListener("click", () => decide(false));
  // Second opinion (the button): "Send fixes" asks Kairo for a revised plan with the findings.
  addReview(callId, c, (feedback) => decide(false, feedback), false, { kind: "plan" });
  change.addEventListener("click", () => {
    actions.innerHTML = "";
    const row = el("div", "feedback-row");
    const input = el("input", "feedback-input") as HTMLInputElement;
    input.placeholder = "What should change?";
    const go = el("button", "btn primary small", "Send");
    row.append(input, go);
    actions.appendChild(row);
    input.focus();
    const submit = () => { const f = input.value.trim(); if (f) decide(false, f); else input.focus(); };
    go.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
  });
}

export function addPlanStatic(p: ProposalData, status: PlanCardStatus, feedback?: string) {
  const c = proposalCard(p, status === "pending" ? "cancelled" : status);
  if (status === "changes") setStatus(c, status, feedback);
  append(c);
}

/** Show a plan decision that was already sent (playback). */
export function applyPlanDecision(callId: string, approved: boolean, feedback?: string): boolean {
  const apply = appliers.get(callId);
  if (!apply) return false;
  apply(approved, feedback);
  return true;
}

/** Another chat was opened: forget the old chat's plan cards (nothing is recorded). */
export function discardPlans() { pending.clear(); appliers.clear(); autoAppliers.clear(); activeDraft = null; state.awaitingPlan = false; }

export function closeOpenPlans() {
  appliers.clear();
  autoAppliers.clear();
  for (const id of pending.keys()) endCountdown(id);
  for (const { card, data } of pending.values()) {
    setStatus(card, "cancelled");
    record({ kind: "plan", ...data, status: "cancelled" });
  }
  pending.clear();
  state.awaitingPlan = false;
}

/* ================= Plan mode: overview + draft plan ================= */

function overviewBlock(d: PlanDraft) {
  const b = el("div", "result-block");
  const risks = d.risks.map((r) => `<span class="riskpill">${linkText(r)}</span>`).join("") + `<span class="riskpill good">Read-only review</span>`;
  b.innerHTML = `<div class="result-title">${ICON.overview}Review overview</div><div class="overview-card"><p></p>${d.findings.length ? `<div class="finding-list">${d.findings.map((f) => `<div class="finding">${ICON.check}<span>${linkText(f)}</span></div>`).join("")}</div>` : ""}<div class="riskline">${risks}</div></div>`;
  ($(".overview-card p", b) as HTMLElement).innerHTML = linkText(d.overview || "Here is what I found.");
  return b;
}

function draftBlock(d: PlanDraft, finalized: boolean) {
  const b = el("div", "result-block");
  const steps = d.steps.length ? d.steps : [{ title: "Proposed approach", detail: d.overview }];
  b.innerHTML = `<div class="result-title">${ICON.draft}Draft implementation plan</div><div class="draft-card"><div class="draft-top"><div class="draft-label">${ICON.star}<span></span></div><span class="draft-badge">${finalized ? "FINALIZED" : "DRAFT"}</span></div><div class="draft-intro">A proposed sequence of work. Model assignments are made only after you finalize this draft. Direct Supabase tools are not available during staged execution; database changes need a normal Build-mode request and the configured approvals.</div><div class="draft-steps">${steps.map((s, i) => `<div class="draft-step"><span class="draft-num">${pad2(i + 1)}</span><div><strong>${linkText(s.title)}</strong><small>${linkText(s.detail)}</small></div></div>`).join("")}</div><div class="draft-footer"><small>${steps.length} proposed stage${steps.length === 1 ? "" : "s"} · read-only so far</small><span class="draft-actions"></span></div></div>`;
  ($(".draft-label span", b) as HTMLElement).textContent = d.title;
  return b;
}

/**
 * "Tell Kairo…": a small text box under a plan's buttons. Kairo revises the plan with what the
 * user types, in one go, and shows the complete revised plan again. Returns the box element.
 */
export function tellKairoBox(onSend: (text: string) => void, onCancel: () => void): HTMLElement {
  const box = el("div", "tell-plan");
  const input = el("textarea", "tell-plan-input") as HTMLTextAreaElement;
  input.rows = 3;
  input.placeholder = "What should change in the plan? e.g. \"also update the settings page\" or \"skip step 3\"";
  input.setAttribute("aria-label", "Tell Kairo how to change the plan");
  const row = el("div", "tell-plan-actions");
  const hint = el("small", "", "Enter sends · Shift+Enter new line");
  const cancel = el("button", "btn small quiet-btn", "Cancel");
  const go = el("button", "btn primary small", "Revise plan&nbsp; →");
  row.append(hint, cancel, go);
  box.append(input, row);
  const submit = () => {
    const t = input.value.trim();
    if (!t) { input.focus(); return; }
    if (state.busy) { toast("Kairo is still working. Wait until it stops."); return; }
    onSend(t);
  };
  go.addEventListener("click", submit);
  cancel.addEventListener("click", onCancel);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    if (e.key === "Escape") { e.stopPropagation(); onCancel(); }
  });
  setTimeout(() => input.focus(), 0);
  return box;
}

/** Overview card + draft plan card with Finalize Plan (Plan mode). */
export function addDraft(d: PlanDraft, reviewId?: string) {
  append(overviewBlock(d));
  const block = draftBlock(d, false);
  append(block, true);
  state.awaitingPlan = true;
  const entry = { kind: "draft" as const, draft: d, finalized: false };
  record(entry);
  const actions = $(".draft-actions", block);
  const later = el("button", "btn small quiet-btn", "Keep discussing");
  const tell = el("button", "btn small", "Tell Kairo…");
  tell.title = "Type what should change: Kairo revises the plan in one go and shows it again";
  const fin = el("button", "btn primary", "Finalize Plan&nbsp; →");
  actions.append(later, tell, fin);
  const card = $(".draft-card", block) as HTMLElement;
  let box: HTMLElement | null = null;
  const closeBox = () => { box?.remove(); box = null; };
  // Second opinion on the draft (the button): "Send fixes" asks Kairo to revise the plan with them.
  const endReview = () => { if (reviewId) closeReview(reviewId); };
  if (reviewId) addReview(reviewId, card, (feedback) => {
    if (state.busy || entry.finalized) return;
    closeBox(); endReview();
    actions.innerHTML = `<span class="answer-sent" style="color:#9aa7bb">Sent the reviewer's findings: Kairo is revising this plan.</span>`;
    send({ type: "revisePlan", text: feedback });
  }, false, { actions, before: $(".draft-footer", block) as HTMLElement, kind: "plan" });
  tell.addEventListener("click", () => {
    if (state.busy || entry.finalized) return;
    if (box) { ($("textarea", box) as HTMLTextAreaElement).focus(); return; }
    box = tellKairoBox((text) => {
      closeBox();
      endReview();
      actions.innerHTML = `<span class="answer-sent" style="color:#9aa7bb">Sent: Kairo is revising this plan.</span>`;
      send({ type: "revisePlan", text });
    }, closeBox);
    card.appendChild(box);
    const shown = box; setTimeout(() => shown.scrollIntoView({ block: "center" }), 60);
  });
  const markFinalizing = () => {
    endReview();
    actions.innerHTML = `<span class="answer-sent">Finalizing — splitting into stages…</span>`;
    ($(".draft-badge", block) as HTMLElement).textContent = "FINALIZING";
    entry.finalized = true;
    schedulePersist();
  };
  fin.addEventListener("click", () => {
    if (state.busy) return;
    closeBox();
    markFinalizing();
    send({ type: "finalizePlan", model: state.model });
    toast("Finalizing the draft into stages");
  });
  activeDraft = {
    discussed: () => {
      if (entry.finalized) return;
      endReview();
      actions.innerHTML = `<span class="answer-sent" style="color:#9aa7bb">Kept discussing: Kairo will revise this plan.</span>`;
      state.awaitingPlan = false;
    },
    finalizing: () => { closeBox(); markFinalizing(); },
    failed: (error: string) => {
      ($(".draft-badge", block) as HTMLElement).textContent = "DRAFT";
      entry.finalized = false;
      schedulePersist();
      fin.innerHTML = "Try again&nbsp; →";
      actions.innerHTML = "";
      const why = el("span", "answer-sent", "");
      why.style.color = "#f3b3ba";
      why.textContent = `Finalizing failed: ${error.slice(0, 160)}`;
      actions.append(why, later, tell, fin);
      if (reviewId) restoreReviewButton(reviewId);
      state.awaitingPlan = true;
    },
  };
  later.addEventListener("click", () => {
    if (state.busy) return;
    closeBox(); endReview();
    actions.innerHTML = `<span class="answer-sent" style="color:#9aa7bb">Okay — tell me what to change.</span>`;
    send({ type: "discussPlan" });
  });
}

/** The newest live draft card: switch it to "Finalizing", or back to its buttons after a failure. */
let activeDraft: { discussed: () => void; finalizing: () => void; failed: (error: string) => void } | null = null;
export function draftDiscussed() { activeDraft?.discussed(); }
export function draftFinalizing() { activeDraft?.finalizing(); }
export function draftFinalizeFailed(error: string) { activeDraft?.failed(error); }

export function addDraftStatic(d: PlanDraft, finalized?: boolean) {
  append(overviewBlock(d));
  const b = draftBlock(d, !!finalized);
  ($(".draft-actions", b) as HTMLElement).innerHTML = finalized ? `<span class="answer-sent">Finalized</span>` : "";
  append(b);
}
