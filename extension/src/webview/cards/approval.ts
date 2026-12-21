import { $, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { send } from "../core/vscode";
import { append, bumpThinking, mountRequest, noteForCall, settleRequest } from "../chat/conversation";
import { describeTool } from "../chat/toolLabels";
import { attachStepNote } from "../chat/stepNotes";
import { addReview, closeAllReviews, closeReview, discardReviews } from "./review";
import { closeAllCountdowns, discardCountdowns, endCountdown, registerCountdown } from "./countdown";
import type { ApprovalKind, SupabaseApproval } from "../../shared/protocol";

const open = new Map<string, HTMLElement>();
/** Approved cards waiting for the result of running them. */
const ran = new Map<string, HTMLElement>();
/** Apply a choice made earlier (a chat played back after it worked off screen). */
const appliers = new Map<string, (approved: boolean, scope?: "project", feedback?: string) => void>();

/** A preview box with a small Copy button (copies exactly the text shown). */
export function copyBox(text: string, cls = "args-preview"): string {
  return `<div class="copy-wrap"><button type="button" class="mini-copy" data-copy>Copy</button><div class="${cls}" data-copy-src>${esc(text)}</div></div>`;
}

function card(title: string, icon: string, desc: string, detail?: string) {
  const c = el("div", "interaction-card approval");
  c.innerHTML = `<div class="interaction-head">${icon}<span>${esc(title)}</span><span class="approval-state">NEEDS APPROVAL</span></div><div class="interaction-body"><p class="interaction-desc">${esc(desc)}</p>${detail ? copyBox(detail) : ""}<div class="approval-actions"></div></div>`;
  return c;
}

interface WireOpts { extra?: { label: string; scope: "project"; title: string }; review?: boolean; autoReview?: boolean; verb?: string }

function wire(callId: string, c: HTMLElement, allowLabel: string, opts: WireOpts = {}) {
  const actions = $(".approval-actions", c);
  const yes = el("button", "btn primary small", esc(allowLabel));
  const no = el("button", "btn danger small", "Deny");
  const finish = (approved: boolean, scope?: "project", feedback?: string, silent = false) => {
    // Only the card that is currently live for this call may answer: if the same call was delivered
    // twice (a live event and its playback), a click on the replaced card used to delete the entry
    // and leave the visible card's buttons dead.
    if (open.get(callId) !== c) return;
    open.delete(callId);
    appliers.delete(callId);
    closeReview(callId);
    endCountdown(callId);
    const st = $(".approval-state", c) as HTMLElement;
    st.textContent = approved ? "APPROVED" : feedback ? "SENT BACK" : "DENIED";
    st.style.color = approved ? "var(--green)" : feedback ? "var(--amber)" : "var(--red)";
    actions.innerHTML = `<span class="answer-sent"${approved ? "" : feedback ? ' style="color:var(--amber)"' : ' style="color:#f3b3ba"'}>${approved ? "Approved." : feedback ? "Not run. Kairo got the reviewer's findings and will check them before proposing again." : "Denied — Kairo will continue without it."}</span>`;
    if (approved) ran.set(callId, c);
    settleRequest(c);
    if (silent) return;
    send({ type: "approve", callId, approved, ...(scope ? { scope } : {}), ...(feedback ? { feedback } : {}) });
    bumpThinking(feedback ? "Fixing" : "Continuing");
  };
  appliers.set(callId, (approved, scope, feedback) => finish(approved, scope, feedback, true));
  yes.addEventListener("click", () => finish(true));
  no.addEventListener("click", () => finish(false));
  actions.append(yes, no);
  if (opts.extra) {
    const always = el("button", "btn small", esc(opts.extra.label));
    always.title = opts.extra.title;
    always.addEventListener("click", () => finish(true, opts.extra!.scope));
    actions.append(always);
  }
  if (opts.review) addReview(callId, c, (feedback) => finish(false, undefined, feedback), opts.autoReview);
  // Shown only if the host starts an auto-approve countdown for this card.
  registerCountdown(callId, c, () => finish(true), opts.verb);
  attachStepNote($(".interaction-head", c) as HTMLElement, noteForCall(callId), (panel) => $(".interaction-body", c).prepend(panel));
  open.set(callId, c);
  mountRequest(c);
}

/** After an approved card ran: "Done" or what went wrong (e.g. the SQL failed, so nothing was saved). */
export function approvalResult(callId: string, ok: boolean, text: string) {
  const c = ran.get(callId);
  if (!c) return;
  ran.delete(callId);
  const st = $(".approval-state", c) as HTMLElement;
  st.textContent = ok ? "DONE" : "FAILED";
  st.style.color = ok ? "var(--green)" : "var(--red)";
  const line = el("div", `approval-result ${ok ? "ok" : "bad"}`);
  const supa = c.classList.contains("supabase-approval");
  line.textContent = ok ? "✓ Done." : `✗ It failed${supa ? ", so nothing from it was saved" : ""}: ${text}${supa ? " Kairo will look at the error and may try a fixed version (it asks you again)." : ""}`;
  $(".approval-actions", c).after(line);
}

/** What a file edit will change, for the card (the first edit of the file; later edits of it don't ask again). */
export function editPreview(name: string, args: string): string {
  let a: any = {};
  try { a = JSON.parse(args || "{}"); } catch { return ""; }
  const cap = (t: unknown) => { const s = String(t ?? ""); return s.length > 20000 ? `${s.slice(0, 20000)}\n… (${s.length - 20000} more characters)` : s; };
  if ((name === "write_file" || name === "apply_file_draft") && typeof a.content === "string") return `${a.path || ""}\n\n${name === "apply_file_draft" ? "Assembled draft (preview):" : "New content:"}\n${cap(a.content)}`;
  if (name === "generate_image") {
    // There is no diff to show: the model has not written this file, Meta is about to draw it.
    return `${a.path || ""}\n\nPicture to draw (Meta AI):\n${cap(a.prompt)}`;
  }
  if (name === "edit_file") {
    const where = a.start_line ? ` (lines ${a.start_line}${a.end_line ? `–${a.end_line}` : ""})` : "";
    const parts = [`${a.path || ""}${where}`];
    if (typeof a.target === "string" && a.target) parts.push(`Replace:\n${cap(a.target)}`);
    if (typeof a.replacement === "string") parts.push(`With:\n${cap(a.replacement) || "(nothing: the text is removed)"}`);
    return parts.join("\n\n");
  }
  return "";
}

function retryBanner(c: HTMLElement, retry: NonNullable<SupabaseApproval["retry"]>) {
  const box = el("div", "approval-retry");
  const lines = retry.changes.map((l) => `${l.op === "+" ? "+ " : "− "}${l.text}`).join("\n") + (retry.more ? `\n… ${retry.more} more changed line${retry.more === 1 ? "" : "s"}` : "");
  box.innerHTML = `<div><b>Try ${retry.attempt}:</b> the ${retry.attempt === 2 ? "first" : "previous"} try failed with: <span class="retry-error"></span> Nothing from it was saved.</div>`
    + (retry.changes.length ? `<details class="retry-changes"><summary>What changed since the failed try</summary>${copyBox(lines, "args-preview retry-diff")}</details>` : `<div class="retry-same">This try is the same as the failed one.</div>`);
  ($(".retry-error", box) as HTMLElement).textContent = retry.error.replace(/[.\s]*$/, ".");
  $(".interaction-desc", c).after(box);
}

/** Reads (when auto-approve reads is off), screenshot fetches and file edits. */
/** The auto-approve countdown ran out: show the card as approved (the host already went ahead). */
export function autoApproveCard(callId: string): boolean {
  const apply = appliers.get(callId);
  const c = open.get(callId);
  if (!apply || !c) return false;
  apply(true);
  const st = $(".approval-state", c) as HTMLElement;
  st.textContent = "AUTO-APPROVED";
  st.style.color = "var(--cyan)";
  $(".approval-actions", c).innerHTML = `<span class="answer-sent">Auto-approved after the countdown.</span>`;
  return true;
}

export function addApprovalCard(callId: string, kind: ApprovalKind, name: string, args: string, path?: string, supabase?: SupabaseApproval, autoReview = false) {
  if (kind === "supabase" && supabase) {
    const c = card(supabase.title || "Supabase change", ICON.database, `Kairo wants to change your Supabase project “${supabase.project}”. Nothing runs until you allow it.`, supabase.detail || undefined);
    c.classList.add("supabase-approval");
    if (supabase.risks.length) {
      const warn = el("div", "approval-risks");
      warn.innerHTML = supabase.risks.map((r) => `<div>⚠ ${esc(r.charAt(0).toUpperCase() + r.slice(1))}</div>`).join("");
      $(".interaction-desc", c).after(warn);
    }
    const undo = el("div", `approval-undo${supabase.undoable ? "" : " no"}`);
    undo.textContent = supabase.undoable
      ? "↺ Kairo backs this up first: you can undo it later in Settings → Supabase → Changes."
      : "Kairo can't undo this kind of change.";
    $(".interaction-desc", c).after(undo);
    if (supabase.retry) retryBanner(c, supabase.retry);
    wire(callId, c, "Allow", { extra: supabase.risks.length ? undefined : { label: "Always allow for this project", scope: "project", title: "Changes to this project go ahead by themselves from now on, after a 5-second countdown you can stop (risky ones still ask while “Always confirm destructive actions” is on). Turn it off in Settings → Supabase." }, review: true, autoReview, verb: "runs" });
    return;
  }
  if (kind === "file" || kind === "planFile") {
    const verb = name === "write_file" || name === "apply_file_draft" ? "create or overwrite"
      : name === "save_editor_file" ? "save your unsaved changes in"
      : name === "save_image" ? "save an image to"
      : name === "generate_image" ? "draw a new picture into"
      : "edit";
    const desc = kind === "planFile"
      ? `This file is not in the approved plan. Kairo wants to ${verb} it too.`
      : `Kairo wants to ${verb} this file. Allowing it covers more edits to this file in this request.`;
    const title = kind === "planFile" ? "Also edit this file?" : name === "generate_image" ? "New picture" : "File edit";
    wire(callId, card(title, ICON.edit, desc, editPreview(name, args) || path || describeTool(name, args).detail || undefined), "Allow", { review: name !== "generate_image", autoReview, verb: "is applied" });
    return;
  }
  const d = describeTool(name, args);
  const title = kind === "read" ? "File access request" : name === "fetch_url" ? "Page screenshot request" : "Action approval";
  const desc = kind === "read" ? `Kairo wants to ${d.label.charAt(0).toLowerCase()}${d.label.slice(1)}.` : name === "fetch_url" ? "Kairo wants to screenshot this whole page and send the sections to your image models (dashboard order) for a description." : `Kairo wants to run ${name}.`;
  wire(callId, card(title, kind === "read" ? ICON.read : ICON.eye, desc, d.detail || undefined), kind === "read" ? "Allow" : "Approve");
}

export function addImageApprovalCard(callId: string, filename: string, provider: string, reason: string, question: string) {
  wire(callId, card("Image re-inspection", ICON.eye, `Send ${filename} to ${provider} again for a closer look?`, `Question: ${question}\nWhy: ${reason}`), "Send image");
}

/** Show a choice that was already sent (playback). False when the card is not one of these. */
export function applyApproval(callId: string, approved: boolean, scope?: string, feedback?: string): boolean {
  const apply = appliers.get(callId);
  if (!apply) return false;
  apply(approved, scope === "project" ? "project" : undefined, feedback);
  return true;
}

/** Another chat was opened: forget the old chat's cards without marking them stopped. */
export function discardApprovals() { open.clear(); ran.clear(); appliers.clear(); discardReviews(); discardCountdowns(); }

export function closeOpenApprovals() {
  closeAllReviews();
  closeAllCountdowns();
  ran.clear();
  for (const c of open.values()) {
    const st = $(".approval-state", c) as HTMLElement;
    st.textContent = "STOPPED";
    $(".approval-actions", c).innerHTML = "";
    settleRequest(c);
  }
  open.clear();
}
