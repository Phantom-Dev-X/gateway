import { $, el } from "../core/dom";
import { ICON } from "../core/icons";
import { record } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { append, bumpThinking, scrollDown } from "../chat/conversation";
import type { TerminalStatus } from "../../shared/protocol";

const MAX_KEEP = 4000;
const cards = new Map<string, { card: HTMLElement; command: string; output: string; status: TerminalStatus; reason?: string }>();

function shell(command: string, cwd: string, reason?: string) {
  const card = el("div", "interaction-card terminal");
  card.innerHTML = `<div class="interaction-head">${ICON.terminal}<span>Terminal command</span><span class="approval-state">NEEDS APPROVAL</span></div><div class="interaction-body"><p class="interaction-desc">Kairo wants to run this command. Review it and the working directory before allowing it.</p><div class="terminal-command"><span class="prompt">$</span> <span data-cmd></span></div><div class="terminal-meta"><span data-cwd></span><span>One-time action</span></div>${reason ? `<div class="risk-banner"></div>` : ""}<div class="approval-actions"></div><div class="terminal-output"><div class="terminal-output-head"><span>TERMINAL OUTPUT</span><span data-exit>RUNNING</span></div><pre data-out></pre></div></div>`;
  ($("[data-cmd]", card) as HTMLElement).textContent = command;
  ($("[data-cwd]", card) as HTMLElement).textContent = `Workspace: ${cwd || "."}`;
  if (reason) ($(".risk-banner", card) as HTMLElement).textContent = `⚠ ${reason}. Kairo always asks before risky commands.`;
  return card;
}

function setState(card: HTMLElement, text: string, color: string) {
  const st = $(".approval-state", card) as HTMLElement;
  st.textContent = text;
  st.style.color = color;
}

/** A terminal request: Run once / Allow this session / Reject, or "auto-approved" straight to output. */
export function addTerminalCard(callId: string, command: string, cwd: string, status: "pending" | "auto", reason?: string) {
  const card = shell(command, cwd, reason);
  cards.set(callId, { card, command, output: "", status, reason });
  const actions = $(".approval-actions", card);
  if (status === "auto") {
    card.classList.add("auto");
    setState(card, "AUTO-APPROVED", "var(--cyan)");
    ($(".interaction-desc", card) as HTMLElement).textContent = "Running automatically (terminal auto-approve is on).";
    actions.remove();
    $(".terminal-output", card).classList.add("show");
  } else {
    const run = el("button", "btn primary small", "Run once");
    const session = el("button", "btn small", "Allow this session");
    const deny = el("button", "btn danger small", "Reject");
    run.addEventListener("click", () => decide(callId, true, "once"));
    session.addEventListener("click", () => decide(callId, true, "session"));
    deny.addEventListener("click", () => decide(callId, false));
    actions.append(run, ...(reason ? [] : [session]), deny);
  }
  append(card, true);
}

function decide(callId: string, approved: boolean, scope: "once" | "session" = "once") {
  const entry = cards.get(callId);
  if (!entry) return;
  const { card } = entry;
  const actions = $(".approval-actions", card);
  if (approved) {
    setState(card, scope === "once" ? "APPROVED ONCE" : "SESSION ALLOWED", "var(--green)");
    actions.innerHTML = `<span class="answer-sent">${scope === "once" ? "Approved for this command only." : "Allowed for this session."}</span>`;
    $(".terminal-output", card).classList.add("show");
    entry.status = "running";
  } else {
    setState(card, "REJECTED", "var(--red)");
    actions.innerHTML = `<span class="answer-sent" style="color:#f3b3ba">Command rejected. Kairo will not run it.</span>`;
    entry.status = "rejected";
    toast("Command rejected");
  }
  send({ type: "approve", callId, approved, scope });
  bumpThinking(approved ? "Running" : "Continuing");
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
  const exit = $("[data-exit]", entry.card) as HTMLElement;
  const rejected = entry.status === "rejected" || (entry.status === "pending" && exitCode === null && !entry.output);
  if (rejected) {
    if (entry.status === "pending") { setState(entry.card, "NOT RUN", "#7f8ca2"); $(".approval-actions", entry.card).innerHTML = `<span class="answer-sent" style="color:#7f8ca2">Not run.</span>`; }
    record({ kind: "terminal", command: entry.command, output: "", exitCode: null, status: "rejected", reason: entry.reason });
    return;
  }
  exit.textContent = exitCode === null ? "STOPPED" : `EXIT ${exitCode}`;
  exit.style.color = ok ? "var(--green)" : "var(--red)";
  if (!entry.output) ($("[data-out]", entry.card) as HTMLElement).textContent = "(no output)";
  record({ kind: "terminal", command: entry.command, output: entry.output.slice(-MAX_KEEP), exitCode, status: ok ? "done" : "failed", reason: entry.reason });
}

/** Saved terminal card from history. */
export function addTerminalStatic(command: string, output: string, exitCode: number | null | undefined, status: TerminalStatus, reason?: string) {
  const card = shell(command, "", reason);
  ($(".terminal-meta", card) as HTMLElement).remove();
  ($(".interaction-desc", card) as HTMLElement).remove();
  $(".approval-actions", card).remove();
  if (status === "rejected") setState(card, "REJECTED", "var(--red)");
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
  for (const [id, entry] of cards) if (entry.status === "pending") terminalEnd(id, null, false);
}
