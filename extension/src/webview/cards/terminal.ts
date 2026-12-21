import { $, el } from "../core/dom";
import { ICON } from "../core/icons";
import { record } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { append, bumpThinking, mountRequest, scrollDown, settleRequest, takeStepNote } from "../chat/conversation";
import { attachStepNote } from "../chat/stepNotes";
import { addReview, closeReview, restoreReviewButton } from "./review";
import { closeAllCountdowns, discardCountdowns, endCountdown, registerCountdown } from "./countdown";
import type { TerminalStatus } from "../../shared/protocol";

const MAX_KEEP = 4000;
const cards = new Map<string, { card: HTMLElement; command: string; output: string; status: TerminalStatus; reason?: string; feedback?: string; note?: string }>();

function shell(command: string, cwd: string, reason?: string) {
  const card = el("div", "interaction-card terminal");
  card.innerHTML = `<div class="interaction-head">${ICON.terminal}<span>Terminal command</span><span class="approval-state">NEEDS APPROVAL</span></div><div class="interaction-body"><p class="interaction-desc">Kairo wants to run this command. Review it and the working directory before allowing it.</p><div class="terminal-command copy-wrap"><button type="button" class="mini-copy" data-copy>Copy</button><span class="prompt">$</span> <span data-cmd data-copy-src></span></div><div class="terminal-meta"><span data-cwd></span><span>One-time action</span></div>${reason ? `<div class="risk-banner"></div>` : ""}<div class="approval-actions"></div><div class="terminal-output copy-wrap"><div class="terminal-output-head"><span>TERMINAL OUTPUT</span><span class="terminal-output-tools"><button type="button" class="mini-copy inline" data-copy>Copy</button><button type="button" class="btn danger small" data-stop hidden>Stop</button><span data-exit>RUNNING</span></span></div><pre data-out data-copy-src></pre></div></div>`;
  ($("[data-cmd]", card) as HTMLElement).textContent = command;
  ($("[data-cwd]", card) as HTMLElement).textContent = `Workspace: ${cwd || "."}`;
  if (reason) ($(".risk-banner", card) as HTMLElement).textContent = `⚠ ${reason}. Kairo always asks before risky commands.`;
  return card;
}

/** Reveal the card's own Stop button while the command runs (kills just this command). */
function showStop(card: HTMLElement, callId: string) {
  const btn = $("[data-stop]", card) as HTMLElement | null;
  if (!btn) return;
  btn.hidden = false;
  btn.addEventListener("click", () => {
    if (btn.dataset.stopped) return;
    btn.dataset.stopped = "1";
    btn.textContent = "Stopping…";
    (btn as HTMLButtonElement).disabled = true;
    send({ type: "stopCommand", callId });
  });
}

function setState(card: HTMLElement, text: string, color: string) {
  const st = $(".approval-state", card) as HTMLElement;
  st.textContent = text;
  st.style.color = color;
}

/**
 * A terminal request: Run once / Allow this session / Reject, or "auto-approved" straight to output.
 * "countdown": the same buttons, but it runs by itself after the auto-approve countdown (or after
 * the second opinion Kairo asked for says it looks right). Waiting cards have a Second opinion button.
 */
export function addTerminalCard(callId: string, command: string, cwd: string, status: "pending" | "auto" | "countdown", reason?: string) {
  const card = shell(command, cwd, reason);
  const note = takeStepNote() || undefined;
  attachStepNote($(".interaction-head", card) as HTMLElement, note, (panel) => $(".interaction-body", card).prepend(panel));
  cards.set(callId, { card, command, output: "", status: status === "countdown" ? "pending" : status, reason, note });
  const actions = $(".approval-actions", card);
  if (status === "auto") {
    card.classList.add("auto");
    setState(card, "AUTO-APPROVED", "var(--cyan)");
    ($(".interaction-desc", card) as HTMLElement).textContent = "Running automatically (terminal auto-approve is on).";
    actions.remove();
    $(".terminal-output", card).classList.add("show");
    showStop(card, callId);
  } else {
    const choices = () => {
      actions.innerHTML = "";
      const run = el("button", "btn primary small", "Run once");
      const session = el("button", "btn small", "Allow this session");
      const tell = el("button", "btn small", "Tell Kairo instead");
      tell.title = "Don't run it: tell the AI what to do instead (e.g. \"use npm, not pnpm\")";
      const deny = el("button", "btn danger small", "Reject");
      run.addEventListener("click", () => decide(callId, true, "once"));
      session.addEventListener("click", () => decide(callId, true, "session"));
      tell.addEventListener("click", () => {
        actions.innerHTML = "";
        const row = el("div", "feedback-row");
        const input = el("input", "feedback-input") as HTMLInputElement;
        input.placeholder = "e.g. use npm, not pnpm";
        const go = el("button", "btn primary small", "Send");
        const back = el("button", "btn small", "Back");
        row.append(input, go, back);
        actions.appendChild(row);
        input.focus();
        const submit = () => { const f = input.value.trim(); if (f) decide(callId, false, "once", f); else input.focus(); };
        go.addEventListener("click", submit);
        back.addEventListener("click", choices);
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); if (e.key === "Escape") { e.stopPropagation(); choices(); } });
      });
      deny.addEventListener("click", () => decide(callId, false));
      actions.append(run, ...(reason ? [] : [session]), tell, deny);
      restoreReviewButton(callId);
    };
    choices();
    addReview(callId, card, (feedback) => decide(callId, false, "once", feedback));
    if (status === "countdown") {
      setState(card, "AUTO-APPROVE", "var(--cyan)");
      ($(".interaction-desc", card) as HTMLElement).textContent = "Kairo wants to run this command. Auto-approve runs it by itself unless you stop it.";
      registerCountdown(callId, card, () => decide(callId, true, "once"), "runs");
    }
  }
  // A command that runs by itself is not waiting for anything: it belongs in the transcript at once.
  if (status === "auto") append(card, true);
  else mountRequest(card);
}

/** The auto-approve countdown ran out: the command runs (the host already approved it). */
export function autoApproveTerminal(callId: string): boolean {
  const entry = cards.get(callId);
  if (!entry || entry.status !== "pending") return false;
  decide(callId, true, "once", undefined, true);
  setState(entry.card, "AUTO-APPROVED", "var(--cyan)");
  ($(".approval-actions", entry.card) as HTMLElement).innerHTML = `<span class="answer-sent">Auto-approved after the countdown.</span>`;
  return true;
}

/** "You told Kairo: …" under a command that was not run. */
function showFeedback(card: HTMLElement, feedback: string) {
  const note = el("div", "terminal-feedback");
  note.textContent = feedback.startsWith("A second reviewer") ? "Not run: you sent the second opinion's findings to Kairo." : `You told Kairo: ${feedback}`;
  ($(".terminal-command", card) as HTMLElement).after(note);
}

/** Show a choice that was already sent (playback). False when there is no such waiting card. */
export function applyTerminalDecision(callId: string, approved: boolean, scope?: string, feedback?: string): boolean {
  const entry = cards.get(callId);
  if (!entry || entry.status !== "pending") return false;
  decide(callId, approved, scope === "session" ? "session" : "once", feedback, true);
  return true;
}

/** Another chat was opened: forget the old chat's cards (nothing is recorded). */
export function discardTerminals() { cards.clear(); discardCountdowns(); }

function decide(callId: string, approved: boolean, scope: "once" | "session" = "once", feedback?: string, silent = false) {
  const entry = cards.get(callId);
  if (!entry) return;
  if (entry.status !== "pending") return;
  closeReview(callId);
  endCountdown(callId);
  const { card } = entry;
  const actions = $(".approval-actions", card);
  if (approved) {
    setState(card, scope === "once" ? "APPROVED ONCE" : "SESSION ALLOWED", "var(--green)");
    actions.innerHTML = `<span class="answer-sent">${scope === "once" ? "Approved for this command only." : "Allowed for this session."}</span>`;
    $(".terminal-output", card).classList.add("show");
    entry.status = "running";
    showStop(card, callId);
  } else if (feedback) {
    setState(card, "NOT RUN · YOUR INSTRUCTION", "var(--amber)");
    actions.innerHTML = `<span class="answer-sent">Not run. Kairo will follow your instruction.</span>`;
    showFeedback(card, feedback);
    entry.status = "rejected";
    entry.feedback = feedback;
  } else {
    setState(card, "REJECTED", "var(--red)");
    actions.innerHTML = `<span class="answer-sent" style="color:#f3b3ba">Command rejected. Kairo will not run it.</span>`;
    entry.status = "rejected";
    if (!silent) toast("Command rejected");
  }
  settleRequest(card);   // answered: the card takes its place in the transcript
  if (silent) return;
  send({ type: "approve", callId, approved, scope, ...(feedback ? { feedback } : {}) });
  bumpThinking(approved ? "Running" : feedback ? "Adjusting" : "Continuing");
}

export function terminalOutput(callId: string, chunk: string) {
  const entry = cards.get(callId);
  if (!entry) return;
  entry.output = (entry.output + chunk).slice(-MAX_KEEP * 4);
  const pre = $("[data-out]", entry.card) as HTMLElement;
  pre.textContent = entry.output;
  pre.scrollTop = pre.scrollHeight;
  $(".terminal-output", entry.card).classList.add("show");
  scrollDown();
}

export function terminalEnd(callId: string, exitCode: number | null, ok: boolean) {
  const entry = cards.get(callId);
  if (!entry) return;
  cards.delete(callId);
  $("[data-stop]", entry.card)?.remove();
  const exit = $("[data-exit]", entry.card) as HTMLElement;
  const rejected = entry.status === "rejected" || (entry.status === "pending" && exitCode === null && !entry.output);
  if (rejected) {
    if (entry.status === "pending") { setState(entry.card, "NOT RUN", "#7f8ca2"); $(".approval-actions", entry.card).innerHTML = `<span class="answer-sent" style="color:#7f8ca2">Not run.</span>`; }
    closeReview(callId);
    endCountdown(callId);
    record({ kind: "terminal", command: entry.command, output: "", exitCode: null, status: "rejected", reason: entry.reason, ...(entry.feedback ? { feedback: entry.feedback.slice(0, 2000) } : {}), ...(entry.note ? { note: entry.note.slice(0, 6000) } : {}) });
    settleRequest(entry.card);   // never leave a dead request above the composer
    return;
  }
  exit.textContent = exitCode === null ? "STOPPED" : `EXIT ${exitCode}`;
  exit.style.color = ok ? "var(--green)" : "var(--red)";
  if (!entry.output) ($("[data-out]", entry.card) as HTMLElement).textContent = "(no output)";
  record({ kind: "terminal", command: entry.command, output: entry.output.slice(-MAX_KEEP), exitCode, status: ok ? "done" : "failed", reason: entry.reason, ...(entry.note ? { note: entry.note.slice(0, 6000) } : {}) });
  settleRequest(entry.card);
}

/** Saved terminal card from history. */
export function addTerminalStatic(command: string, output: string, exitCode: number | null | undefined, status: TerminalStatus, reason?: string, feedback?: string, note?: string) {
  const card = shell(command, "", reason);
  attachStepNote($(".interaction-head", card) as HTMLElement, note, (panel) => $(".interaction-body", card).prepend(panel));
  ($(".terminal-meta", card) as HTMLElement).remove();
  ($(".interaction-desc", card) as HTMLElement).remove();
  $(".approval-actions", card).remove();
  $("[data-stop]", card)?.remove();
  if (status === "rejected" && feedback) { setState(card, "NOT RUN · YOUR INSTRUCTION", "var(--amber)"); showFeedback(card, feedback); }
  else if (status === "rejected") setState(card, "REJECTED", "var(--red)");
  else {
    setState(card, status === "failed" ? "FAILED" : "COMPLETED", status === "failed" ? "var(--red)" : "var(--green)");
    $(".terminal-output", card).classList.add("show");
    ($("[data-out]", card) as HTMLElement).textContent = output || "(no output)";
    const exit = $("[data-exit]", card) as HTMLElement;
    exit.textContent = exitCode == null ? "STOPPED" : `EXIT ${exitCode}`;
    exit.style.color = status === "failed" ? "var(--red)" : "var(--green)";
  }
  append(card);
}

/** Stop pressed: pending cards can no longer be approved. */
export function closeOpenTerminals() {
  closeAllCountdowns();
  for (const [id, entry] of cards) if (entry.status === "pending") terminalEnd(id, null, false);
}
