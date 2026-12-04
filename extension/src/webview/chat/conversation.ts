import { $, el, esc, timeLabel } from "../core/dom";
import { ICON } from "../core/icons";
import { renderMarkdown } from "../core/markdown";
import { record, state } from "../core/state";
import { modelLabel } from "../../shared/models";
import { describeTool } from "./toolLabels";
import { copyButton, rewindButton } from "./messageActions";
import { send } from "../core/vscode";

/** Raw markdown of each assistant bubble, for the copy button. */
const rawText = new WeakMap<HTMLElement, string>();

/**
 * The chat transcript: user/assistant bubbles, the thinking indicator, Kairo's working notes
 * (streamed reasoning summaries) and the work log of tool activity.
 */
export const conv = () => $("#conversation");

let stick = true;
export function initScroll() {
  conv().addEventListener("scroll", () => {
    const c = conv();
    stick = c.scrollHeight - c.scrollTop - c.clientHeight < 60;
  });
}
export function scrollDown(force = false) {
  const c = conv();
  if (!(force || stick)) return;
  c.scrollTop = c.scrollHeight;
  // Cards often add buttons right after they are appended; follow them on the next frame.
  requestAnimationFrame(() => { c.scrollTop = c.scrollHeight; });
}
export function append(node: HTMLElement, force = false) {
  conv().appendChild(node);
  scrollDown(force);
  return node;
}

export function dateDivider(text: string) {
  return append(el("div", "date-divider", esc(text)));
}

/* ---------------- messages ---------------- */

export function addUser(text: string, attachments: { name: string; selection?: boolean }[] = [], doRecord = true, turnId?: string) {
  const row = el("div", "msg user");
  const atts = attachments.length ? `<div class="msg-attachments">${attachments.map((a) => `<span>${a.selection ? "✂ " : "📎 "}${esc(a.name)}</span>`).join("")}</div>` : "";
  row.innerHTML = `<div class="msgmain"><div class="msghead"><span class="msgactions"></span><span class="sender">You</span><span class="time">${timeLabel()}</span></div><div class="userbubble"></div>${atts}</div><div class="avatar">${ICON.user}</div>`;
  ($(".userbubble", row) as HTMLElement).textContent = text;
  const actions = $(".msgactions", row);
  actions.appendChild(copyButton(() => text));
  if (turnId) { const r = rewindButton(turnId, "before"); r.hidden = !state.turns.has(turnId); actions.appendChild(r); }
  append(row, true);
  if (doRecord) record({ kind: "user", text, attachments, ...(turnId ? { turnId } : {}) });
  return row;
}

function assistantShell(chip: string) {
  const row = el("div", "msg assistant");
  row.innerHTML = `<div class="avatar">${ICON.spark}</div><div class="msgmain"><div class="msghead"><span class="sender">Kairo</span><span class="time">${timeLabel()}</span>${chip ? `<span class="modechip">${esc(chip)}</span>` : ""}<span class="msgactions"></span></div><div class="bubble"></div></div>`;
  $(".msgactions", row).appendChild(copyButton(() => rawText.get(row) ?? (live?.row === row ? live.text : ""), "Copy answer"));
  return row;
}

export function addAssistantStatic(text: string, chip = "", doRecord = true) {
  const row = assistantShell(chip);
  rawText.set(row, text);
  ($(".bubble", row) as HTMLElement).innerHTML = renderMarkdown(text);
  append(row);
  if (doRecord) record({ kind: "assistant", text, model: chip || undefined });
  return row;
}

/* ---------------- streaming answer ---------------- */

let live: { row: HTMLElement; text: string; raf: number | null } | null = null;
/** The model currently answering (from the gateway route), shown as the bubble's chip. */
let routeChip = "";
export function setRouteChip(group?: string) { routeChip = group ? modelLabel(group).toUpperCase() : ""; }

function modeChip() { return routeChip || (state.mode === "plan" ? "PLAN MODE" : "BUILD"); }

export function assistantDelta(text: string) {
  hideThinking();
  if (!live) {
    closeWorklog(false);
    const row = assistantShell(modeChip());
    row.classList.add("streaming");
    live = { row, text: "", raf: null };
    append(row);
  }
  live.text += text;
  if (live.raf == null) {
    live.raf = requestAnimationFrame(() => {
      if (!live) return;
      live.raf = null;
      ($(".bubble", live.row) as HTMLElement).innerHTML = renderMarkdown(live.text);
      scrollDown();
    });
  }
}

export function finishAssistant() {
  if (!live) return;
  if (live.raf != null) cancelAnimationFrame(live.raf);
  const { row, text } = live;
  live = null;
  row.classList.remove("streaming");
  if (!text.trim()) { row.remove(); return; }
  rawText.set(row, text);
  ($(".bubble", row) as HTMLElement).innerHTML = renderMarkdown(text);
  record({ kind: "assistant", text, model: $(".modechip", row)?.textContent || undefined });
}

/* ---------------- thinking indicator ---------------- */

let thinkingRow: HTMLElement | null = null;
export function showThinking(caption = "Thinking") {
  if (thinkingRow) { ($(".thinking-caption", thinkingRow) as HTMLElement).textContent = caption; return; }
  thinkingRow = el("div", "thinking-row");
  thinkingRow.innerHTML = `<div class="avatar">${ICON.spark}</div><div class="msgmain"><div class="msghead"><span class="sender">Kairo</span><span class="time">${timeLabel()}</span></div><div class="thinking-bubble"><span class="thinking-mark"><i></i><i></i><i></i></span><span class="thinking-caption">${esc(caption)}</span></div></div>`;
  append(thinkingRow);
}
export function hideThinking() {
  thinkingRow?.remove();
  thinkingRow = null;
}
/** Keep the indicator at the bottom while waiting (e.g. after a tool finishes). */
export function bumpThinking(caption?: string) {
  if (!state.busy) return;
  hideThinking();
  showThinking(caption);
}

/* ---------------- Kairo's working notes (reasoning summaries) ---------------- */

let notes: { card: HTMLElement; text: string; started: number; raf: number | null } | null = null;

function notesCard(): HTMLElement {
  const card = el("section", "approach-card");
  card.innerHTML = `<button class="approach-head" type="button"><span class="approach-spark">${ICON.spark}</span><span class="approach-title">Kairo’s working notes</span><span class="approach-state">Thinking…</span><span aria-hidden="true">⌄</span></button><div class="approach-body"></div>`;
  $(".approach-head", card).addEventListener("click", () => card.classList.toggle("collapsed"));
  return card;
}

function renderNoteLines(card: HTMLElement, text: string, done: boolean) {
  const body = $(".approach-body", card);
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  body.innerHTML = lines.map((l, i) => `<div class="approach-line${done || i < lines.length - 1 ? " done" : ""}">${esc(l)}</div>`).join("");
  body.scrollTop = body.scrollHeight;
}

export function notesDelta(text: string) {
  hideThinking();
  if (!notes) {
    const card = notesCard();
    notes = { card, text: "", started: Date.now(), raf: null };
    append(card);
  }
  notes.text += text;
  if (notes.raf == null) {
    notes.raf = requestAnimationFrame(() => {
      if (!notes) return;
      notes.raf = null;
      renderNoteLines(notes.card, notes.text, false);
      scrollDown();
    });
  }
}

export function notesDone() {
  if (!notes) return;
  if (notes.raf != null) cancelAnimationFrame(notes.raf);
  const { card, text, started } = notes;
  notes = null;
  const seconds = Math.max(1, Math.round((Date.now() - started) / 1000));
  if (!text.trim()) { card.remove(); return; }
  renderNoteLines(card, text, true);
  card.classList.add("done", "collapsed");
  ($(".approach-state", card) as HTMLElement).textContent = `Thought for ${seconds}s`;
  record({ kind: "thinking", text, seconds });
}

export function addNotesStatic(text: string, seconds?: number) {
  const card = notesCard();
  renderNoteLines(card, text, true);
  card.classList.add("done", "collapsed");
  ($(".approach-state", card) as HTMLElement).textContent = seconds ? `Thought for ${seconds}s` : "Notes";
  append(card);
}

/* ---------------- work log (tool activity) ---------------- */

let worklog: { box: HTMLElement; rows: Map<string, HTMLElement>; count: number; failed: number } | null = null;

function worklogBox(title: string): HTMLElement {
  const box = el("div", "worklog expanded");
  box.innerHTML = `<button class="worklog-head" type="button"><span class="workpulse"></span><span class="worktitle">${esc(title)}</span><span class="workstate">In progress</span><svg class="workchev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button><div class="workbody"></div>`;
  $(".worklog-head", box).addEventListener("click", () => {
    const collapsed = box.classList.toggle("collapsed");
    box.classList.toggle("expanded", !collapsed);
  });
  return box;
}

function workRow(label: string, detail: string, stateText: string, cls: string) {
  const row = el("div", `workrow ${cls}`);
  // The state floats right, so it must come first to sit on the label's line.
  row.innerHTML = `<span class="rowstate">${esc(stateText)}</span>${esc(label)}${detail ? `<span class="rowdetail">${esc(detail)}</span>` : ""}`;
  return row;
}

export function toolStart(callId: string, name: string, args: string) {
  hideThinking();
  if (live) finishAssistant();
  if (!worklog) {
    const box = worklogBox(state.planRunning ? "Working on the current stage" : "Working on your request");
    worklog = { box, rows: new Map(), count: 0, failed: 0 };
    append(box);
  }
  const d = describeTool(name, args);
  const row = workRow(d.label, d.detail, "working", "active");
  $(".workbody", worklog.box).appendChild(row);
  worklog.rows.set(callId, row);
  worklog.count++;
  scrollDown();
}

export function toolEnd(callId: string, name: string, ok: boolean, summary: string, args = "") {
  const row = worklog?.rows.get(callId);
  if (row) {
    row.classList.remove("active");
    row.classList.add(ok ? "done" : "failed");
    ($(".rowstate", row) as HTMLElement).textContent = ok ? "done" : "failed";
    if (!ok) row.title = summary;
    if (!ok && worklog) worklog.failed++;
  }
  record({ kind: "tool", name, ok, summary: summary.slice(0, 300), args: args.slice(0, 600) });
  bumpThinking("Working");
}

/** Mark the current work log finished (collapses it once the answer starts). */
export function closeWorklog(collapse = true) {
  if (!worklog) return;
  const { box, count, failed } = worklog;
  worklog = null;
  box.classList.add("done");
  ($(".worktitle", box) as HTMLElement).textContent = failed ? "Work finished with issues" : "Work complete";
  ($(".workstate", box) as HTMLElement).textContent = `${count} step${count === 1 ? "" : "s"}${failed ? ` · ${failed} failed` : ""}`;
  if (collapse || count > 3) { box.classList.add("collapsed"); box.classList.remove("expanded"); }
}

export function addToolStatic(name: string, ok: boolean, args: string) {
  // Consecutive saved tool entries are shown in one collapsed work log.
  const last = conv().lastElementChild as HTMLElement | null;
  let box = last && last.classList.contains("worklog") && last.dataset.static === "1" ? last : null;
  if (!box) {
    box = worklogBox("Work complete");
    box.dataset.static = "1";
    box.classList.add("done", "collapsed");
    box.classList.remove("expanded");
    append(box);
  }
  const d = describeTool(name, args);
  $(".workbody", box).appendChild(workRow(d.label, d.detail, ok ? "done" : "failed", ok ? "done" : "failed"));
  const n = $(".workbody", box).children.length;
  ($(".workstate", box) as HTMLElement).textContent = `${n} step${n === 1 ? "" : "s"}`;
}

/* ---------------- notes and errors ---------------- */

export function addNote(text: string, doRecord = true) {
  const row = el("div", "note-row");
  row.textContent = text;
  append(row);
  if (doRecord) record({ kind: "note", text });
}

/**
 * A failed, stopped or interrupted request. With `resumable`, a Continue button picks the request up
 * where it stopped; only the newest one stays active (a new request removes the buttons).
 */
export function addError(text: string, doRecord = true, resumable = false, opts: { stopped?: boolean; active?: boolean } = {}) {
  const row = el("div", opts.stopped ? "note-row stopped-row" : "error-row");
  const span = el("span", "");
  span.textContent = text;
  row.appendChild(span);
  if (resumable && opts.active !== false) {
    const actions = el("div", "error-actions resume-actions");
    const b = el("button", "btn small primary", "Continue");
    b.type = "button";
    b.title = "Continue this request where it stopped";
    b.addEventListener("click", () => {
      if (state.busy) return;
      clearResumeButtons();
      send({ type: "resumeTurn" });
    });
    actions.appendChild(b);
    row.appendChild(actions);
  }
  append(row, true);
  if (doRecord) record({ kind: "error", text, ...(resumable ? { resumable } : {}), ...(opts.stopped ? { stopped: true } : {}) });
}

export function clearResumeButtons() { conv().querySelectorAll(".resume-actions").forEach((n) => n.remove()); }

/** "Continue" started: a divider that is also the rewind point of the resumed request. */
export function addResume(text: string, turnId?: string, doRecord = true) {
  clearResumeButtons();
  const row = el("div", "resume-row");
  row.innerHTML = `<span class="resume-icon">↻</span><span class="resume-text">Continuing: <em></em></span><span class="msgactions"></span>`;
  ($(".resume-text em", row) as HTMLElement).textContent = text;
  if (turnId) { const r = rewindButton(turnId, "before"); r.hidden = !state.turns.has(turnId); $(".msgactions", row).appendChild(r); }
  append(row, true);
  if (doRecord) record({ kind: "resume", text, ...(turnId ? { turnId } : {}) });
}

/** End of a turn: close everything that was streaming. */
export function endTurn() {
  hideThinking();
  notesDone();
  finishAssistant();
  closeWorklog(true);
}

export function clearConversation() {
  hideThinking();
  live = null;
  notes = null;
  worklog = null;
  conv().innerHTML = "";
}
