import { $, el, esc, timeLabel } from "../core/dom";
import type { UiHistEntry } from "../../shared/protocol";
import { ICON } from "../core/icons";
import { renderMarkdown, renderInline } from "../core/markdown";
import { flushPersist, record, schedulePersist, state } from "../core/state";
import { modelLabel } from "../../shared/models";
import { describeTool } from "./toolLabels";
import { parseNoteItems, dedupeNoteItems, NOTE_CODE_PREVIEW_LINES } from "./noteItems";
import { attachStepNote } from "./stepNotes";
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

/**
 * A request that is waiting for an answer floats above the composer instead of sitting inline, so
 * you never scroll to find it and the transcript stays a record of what happened.
 */
export function mountRequest(node: HTMLElement) {
  const dock = document.getElementById("dockRequests");
  if (!dock) { append(node, true); return; }
  dock.appendChild(node);
}

/** Drop whatever is waiting in the dock: those cards belong to the chat being left. */
export function clearDock() {
  const dock = document.getElementById("dockRequests");
  if (dock) dock.innerHTML = "";
}

/** Its answer arrived (or the run ended): the card takes its place in the transcript. */
export function settleRequest(node: HTMLElement) {
  const dock = document.getElementById("dockRequests");
  if (dock && dock.contains(node)) append(node, true);
}

export function dateDivider(text: string) {
  return append(el("div", "date-divider", esc(text)));
}

/* ---------------- messages ---------------- */

/** Data URIs of pictures attached in this session, so the message can show the real thing. */
const imageSrcs = new Map<string, string>();
export function rememberImage(name: string, dataUri: string) { if (name && dataUri) imageSrcs.set(name, dataUri); }
function shortName(name: string) { const n = name || "image"; return n.length > 28 ? n.slice(0, 15) + "…" + n.slice(-10) : n; }

export function addUser(text: string, attachments: { name: string; selection?: boolean; kind?: "image" | "text" }[] = [], doRecord = true, turnId?: string) {
  const row = el("div", "msg user");
  const images = attachments.filter((a) => a.kind === "image");
  const files = attachments.filter((a) => a.kind !== "image");
  // A picture is shown as a picture, above the words — no filename in the transcript.
  const shots = images.length
    ? `<div class="msg-images">${images.map((a) => {
        const src = imageSrcs.get(a.name);
        return src
          ? `<img src="${esc(src)}" alt="${esc(a.name)}" title="${esc(a.name)}">`
          : `<span class="msg-image-missing" title="${esc(a.name)}">🖼 ${esc(shortName(a.name))}</span>`;
      }).join("")}</div>`
    : "";
  const atts = files.length ? `<div class="msg-attachments">${files.map((a) => `<span>${a.selection ? "✂ " : "📎 "}${esc(a.name)}</span>`).join("")}</div>` : "";
  row.innerHTML = `<div class="msgmain"><div class="msghead"><span class="sender">You</span></div>${shots}<div class="userbubble"></div>${atts}<div class="msgfoot"><span class="msgactions"></span><span class="time">${timeLabel()}</span></div></div><div class="avatar">${ICON.user}</div>`;
  ($(".userbubble", row) as HTMLElement).textContent = text;
  for (const img of Array.from(row.querySelectorAll<HTMLImageElement>(".msg-images img"))) {
    img.tabIndex = 0;
    img.setAttribute("role", "button");
    img.style.cursor = "zoom-in";
    const open = () => openLightbox(img.getAttribute("src") || "", img.getAttribute("alt") || "Image");
    img.addEventListener("click", open);
    img.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
  }
  const actions = $(".msgactions", row);
  actions.appendChild(copyButton(() => text));
  if (turnId) { const r = rewindButton(turnId, "before"); r.hidden = !state.turns.has(turnId); actions.appendChild(r); }
  append(row, true);
  if (doRecord) record({ kind: "user", text, attachments, ...(turnId ? { turnId } : {}) });
  return row;
}

/**
 * The row the composer already drew is now the real one: keep the element (no flicker, no
 * duplicate) and record it so a reload replays it exactly once.
 */
export function finishUserRow(row: HTMLElement, text: string, attachments: { name: string; selection?: boolean; kind?: "image" | "text" }[] = [], turnId?: string) {
  if (turnId) {
    const r = rewindButton(turnId, "before");
    r.hidden = !state.turns.has(turnId);
    $(".msgactions", row).appendChild(r);
  }
  record({ kind: "user", text, attachments, ...(turnId ? { turnId } : {}) });
}

function assistantShell(chip: string, route = "") {
  const row = el("div", "msg assistant");
  row.innerHTML = `<div class="avatar">${ICON.spark}</div><div class="msgmain"><div class="msghead"><span class="sender">Kairo</span>${chip ? `<span class="modechip">${esc(chip)}</span>` : ""}</div><div class="bubble"></div><div class="msgfoot"><span class="time">${timeLabel()}</span>${route ? `<span class="msgmodel" title="Answered by ${esc(route)}">${esc(route)}</span>` : ""}<span class="msgactions"></span></div></div>`;
  $(".msgactions", row).appendChild(copyButton(() => rawText.get(row) ?? (live?.row === row ? live.text : ""), "Copy answer"));
  return row;
}

export function addAssistantStatic(text: string, chip = "", doRecord = true, route = "") {
  const row = assistantShell(chip, route);
  rawText.set(row, text);
  ($(".bubble", row) as HTMLElement).innerHTML = renderMarkdown(text);
  append(row);
  if (doRecord) record({ kind: "assistant", text, model: chip || undefined, ...(route ? { route } : {}) });
  return row;
}

/* ---------------- streaming answer ---------------- */

let live: { row: HTMLElement; text: string; raf: number | null } | null = null;
/** The model currently answering (from the gateway route), shown as the bubble's chip. */
let routeChip = "";
/** "Provider / model" that is answering, shown in each answer's footer. */
let routeLabel = "";
export function setRouteChip(group?: string, label?: string) {
  routeChip = group ? modelLabel(group).toUpperCase() : "";
  routeLabel = group ? String(label || "").trim() : "";
}

function modeChip() { return routeChip || (state.mode === "plan" ? "PLAN MODE" : state.mode === "teach" ? "TEACH" : "BUILD"); }

export function assistantDelta(text: string) {
  hideThinking();
  if (!live) {
    closeWorklog(false);
    const row = assistantShell(modeChip(), routeLabel);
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

/** Replace the streaming answer's text (it is recorded with the new text when it finishes). */
export function replaceAnswer(text: string) {
  if (!live) { assistantDelta(text); return; }
  live.text = text;
  if (live.raf != null) { cancelAnimationFrame(live.raf); live.raf = null; }
  ($(".bubble", live.row) as HTMLElement).innerHTML = renderMarkdown(text);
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
  const route = $(".msgmodel", row)?.textContent || "";
  record({ kind: "assistant", text, model: $(".modechip", row)?.textContent || undefined, ...(route ? { route } : {}) });
}

/* ---------------- thinking indicator ---------------- */

let thinkingRow: HTMLElement | null = null;
export function showThinking(caption = "Thinking") {
  if (thinkingRow) {
    ($(".thinking-caption", thinkingRow) as HTMLElement).textContent = caption;
    // Always below the newest row (e.g. the user's message that arrived after chatStart).
    if (conv().lastElementChild !== thinkingRow) append(thinkingRow);
    return;
  }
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

/**
 * ONE notes card per turn. The model's reasoning arrives in segments (one before each tool round);
 * each new segment is appended to the same card, which moves to the bottom while it streams and
 * collapses when the segment ends. The elapsed time is the total over all segments, empty segments
 * are dropped, and the turn is recorded as a single "thinking" entry that grows with the card.
 */
type NotesEntry = Extract<UiHistEntry, { kind: "thinking" }>;
type NotesState = {
  card: HTMLElement;
  segments: string[];
  seconds: number;
  started: number | null;
  raf: number | null;
  entry: NotesEntry | null;
  /** The user's own expand/collapse choice; null = automatic. */
  pinned: "open" | "closed" | null;
};
let notes: NotesState | null = null;

function notesCard(onToggle?: (collapsed: boolean) => void): HTMLElement {
  const card = el("section", "approach-card");
  card.innerHTML = `<button class="approach-head" type="button"><span class="approach-spark">${ICON.spark}</span><span class="approach-title">Kairo’s working notes</span><span class="thinking-mark approach-live" aria-hidden="true"><i></i><i></i><i></i></span><span class="approach-state">Thinking…</span><span class="approach-chev" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span></button><div class="approach-body"></div>`;
  $(".approach-head", card).addEventListener("click", () => { const collapsed = card.classList.toggle("collapsed"); onToggle?.(collapsed); });
  $(".approach-body", card).addEventListener("click", (e) => {
    const fold = (e.target as HTMLElement).closest<HTMLElement>("[data-note-fold]");
    const box = fold?.closest<HTMLElement>(".approach-code");
    if (!fold || !box) return;
    e.stopPropagation();
    box.dataset.expanded = box.dataset.expanded === "1" ? "" : "1";
    updateNoteCode(box);
  });
  return card;
}

/** A code box in the notes: whole block in one place, folded to a few lines when it is long. */
function noteCodeBox(): HTMLElement {
  const box = el("div", "approach-code code-block");
  box.innerHTML = `<div class="code-head"><span class="approach-code-lang"></span><span class="approach-code-actions"><button type="button" data-note-fold hidden></button><button type="button" data-copy>Copy</button></span></div><pre><code></code></pre>`;
  return box;
}

function updateNoteCode(box: HTMLElement) {
  const lines = (box.dataset.text || "").split("\n").length;
  const long = lines > NOTE_CODE_PREVIEW_LINES;
  const expanded = box.dataset.expanded === "1";
  box.classList.toggle("folded", long && !expanded);
  const fold = $("[data-note-fold]", box) as HTMLButtonElement;
  fold.hidden = !long;
  fold.textContent = expanded ? "Show less" : `Show all ${lines} lines`;
}

/**
 * Render segments as bullet lines, with a thin divider between segments. Fenced code stays together
 * as one code box (see parseNoteItems) instead of one bullet per line. Updates the card in
 * place: existing lines only get their text/state changed and new lines are appended, so the
 * text grows smoothly. Rebuilding the HTML every frame replayed every line's entrance animation,
 * which made the card blink while streaming.
 */
function renderNoteLines(card: HTMLElement, segments: string[], done: boolean) {
  const body = $(".approach-body", card);
  const want: { cls: "approach-sep" | "approach-line" | "approach-code"; text: string; lang?: string; done: boolean }[] = [];
  const filled = dedupeNoteItems(segments.map(parseNoteItems)).filter((items) => items.length);
  filled.forEach((items, si) => {
    if (si) want.push({ cls: "approach-sep", text: "", done: true });
    const lastSeg = si === filled.length - 1;
    items.forEach((it, i) => {
      const itemDone = done || !lastSeg || i < items.length - 1;
      if (it.kind === "line") want.push({ cls: "approach-line", text: it.text, done: itemDone });
      else want.push({ cls: "approach-code", text: it.code, lang: it.lang, done: itemDone && !it.open });
    });
  });
  const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
  const kids = body.children;
  want.forEach((w, i) => {
    let node = kids[i] as HTMLElement | undefined;
    const cls = w.cls;
    if (!node || !node.classList.contains(cls)) {
      const fresh = cls === "approach-code" ? noteCodeBox() : el("div", cls);
      if (node) body.replaceChild(fresh, node); else body.appendChild(fresh);
      node = fresh;
    }
    if (cls === "approach-code") {
      if (node.dataset.text !== w.text || node.dataset.lang !== (w.lang || "")) {
        node.dataset.text = w.text; node.dataset.lang = w.lang || "";
        ($(".approach-code-lang", node) as HTMLElement).textContent = w.lang || "code";
        ($("code", node) as HTMLElement).textContent = w.text;
        updateNoteCode(node);
      }
    } else if (cls === "approach-line") {
      // Only the changed line is rewritten; the element stays, so nothing re-animates.
      if (node.dataset.text !== w.text) { node.dataset.text = w.text; node.innerHTML = renderInline(w.text); }
      node.classList.toggle("done", w.done);
    }
  });
  while (kids.length > want.length) body.removeChild(body.lastChild!);
  if (nearBottom || done) body.scrollTop = body.scrollHeight;
}

function joinSegments(segments: string[]) {
  return segments.map((s) => s.trim()).filter(Boolean).join("\n\n");
}

function setCollapsed(card: HTMLElement, collapsed: boolean) {
  card.classList.toggle("collapsed", collapsed);
}

/** Notes of the segment that just ended, waiting for the step they lead to. */
let stepNote: string | null = null;
/** Notes shown on each work-log row, by call id (approval cards of the same call show them too). */
const rowNotes = new Map<string, string>();

/** The notes for a new step (once: the next step gets none unless new notes are written). */
export function takeStepNote(): string | null {
  const n = stepNote;
  stepNote = null;
  return n;
}
/** Notes for a card that belongs to a work-log row (Supabase/file approvals), else the waiting notes. */
export function noteForCall(callId: string): string | null {
  return rowNotes.get(callId) ?? takeStepNote();
}
/** Notes of the newest row that is still working (e.g. the ask_question step behind a question card). */
export function activeStepNote(): string | null {
  if (worklog) {
    const rows = [...worklog.rows.entries()];
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i][1].classList.contains("active")) { const n = rowNotes.get(rows[i][0]); if (n) return n; break; }
    }
  }
  return takeStepNote();
}

export function notesDelta(text: string) {
  if (!notes && !text.trim()) return; // never open a card for whitespace
  hideThinking();
  if (!notes) {
    const n: NotesState = { card: notesCard((collapsed) => { n.pinned = collapsed ? "closed" : "open"; }), segments: [], seconds: 0, started: null, raf: null, entry: null, pinned: null };
    notes = n;
    append(n.card);
  }
  if (notes.started == null) {
    // A new reasoning segment of the same turn: reuse the card and bring it to the bottom.
    stepNote = null;
    notes.started = Date.now();
    notes.segments.push("");
    notes.card.classList.remove("done");
    ($(".approach-state", notes.card) as HTMLElement).textContent = "Thinking…";
    setCollapsed(notes.card, notes.pinned === "closed");
    if (conv().lastElementChild !== notes.card) { notes.card.classList.add("settled"); append(notes.card); }
  }
  notes.segments[notes.segments.length - 1] += text;
  if (notes.raf == null) {
    notes.raf = requestAnimationFrame(() => {
      if (!notes) return;
      notes.raf = null;
      renderNoteLines(notes.card, notes.segments, false);
      scrollDown();
    });
  }
}

/** End of one reasoning segment: this block closes and shows how long it thought. */
export function notesDone() {
  if (!notes || notes.started == null) return;
  if (notes.raf != null) { cancelAnimationFrame(notes.raf); notes.raf = null; }
  notes.seconds += (Date.now() - notes.started) / 1000;
  notes.started = null;
  // The notes of this segment belong to the next step (its small notes button).
  stepNote = notes.segments[notes.segments.length - 1]?.trim() || null;
  if (!stepNote) notes.segments.pop();
  const text = joinSegments(notes.segments);
  if (!text) { notes.card.remove(); notes = null; return; }
  const seconds = Math.max(1, Math.round(notes.seconds));
  renderNoteLines(notes.card, notes.segments, true);
  notes.card.classList.add("done");
  setCollapsed(notes.card, notes.pinned !== "open");
  ($(".approach-state", notes.card) as HTMLElement).textContent = `Thought for ${seconds}s`;
  if (!notes.entry) { notes.entry = { kind: "thinking", text, seconds }; record(notes.entry); }
  else { notes.entry.text = text; notes.entry.seconds = seconds; schedulePersist(); }
  // Still working (a tool call or the answer is on its way): keep the animation going.
  bumpThinking("Working");
  // One block per stage: this card is finished, so the next reasoning segment opens a fresh one.
  notes = null;
}

/** The turn is over: the next reasoning starts a new card. */
export function notesEndTurn() {
  notesDone();
  notes = null;
  stepNote = null;
}

/**
 * Saved notes. Pass the card returned for an earlier entry of the same turn to merge into it
 * (older chats saved one entry per reasoning segment).
 */
export function addNotesStatic(text: string, seconds?: number, mergeInto?: HTMLElement | null): HTMLElement | null {
  if (!String(text || "").trim()) return mergeInto ?? null;
  const card = mergeInto ?? notesCard();
  const prev = staticNotes.get(card) || { segments: [] as string[], seconds: 0 };
  prev.segments.push(text);
  prev.seconds += seconds || 0;
  staticNotes.set(card, prev);
  renderNoteLines(card, prev.segments, true);
  card.classList.add("done", "collapsed");
  ($(".approach-state", card) as HTMLElement).textContent = prev.seconds ? `Thought for ${Math.max(1, Math.round(prev.seconds))}s` : "Notes";
  if (!mergeInto || conv().lastElementChild !== card) append(card);
  return card;
}
const staticNotes = new WeakMap<HTMLElement, { segments: string[]; seconds: number }>();

/* ---------------- work log (tool activity) ---------------- */

type WorklogState = { box: HTMLElement; rows: Map<string, HTMLElement>; count: number; failed: number; labels: string[]; seen: Map<string, HTMLElement> };
let worklog: WorklogState | null = null;
/** The booklet this request already owns. Steps from a later stage join it instead of opening a
 *  second "Work complete" block — reasoning breaks per stage, the work record does not. */
let turnWorklog: WorklogState | null = null;

function worklogBox(title: string): HTMLElement {
  const box = el("div", "worklog expanded");
  box.innerHTML = `<button class="worklog-head" type="button"><span class="workpulse"></span><span class="worktitle">${esc(title)}</span><span class="workstate">In progress</span><svg class="workchev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button><div class="workbody"></div>`;
  $(".worklog-head", box).addEventListener("click", () => {
    const collapsed = box.classList.toggle("collapsed");
    box.classList.toggle("expanded", !collapsed);
  });
  return box;
}

function workRow(label: string, detail: string, stateText: string, cls: string, note?: string | null) {
  const row = el("div", `workrow ${cls}`);
  row.dataset.label = label;
  // The state floats right, so it must come first to sit on the label's line.
  row.innerHTML = `<span class="rowlabel">${esc(label)}</span><span class="rowstate">${esc(stateText)}</span>${detail ? `<span class="rowdetail">${esc(detail)}</span>` : ""}`;
  attachStepNote($(".rowlabel", row) as HTMLElement, note, (panel) => row.appendChild(panel));
  return row;
}

export function toolStart(callId: string, name: string, args: string) {
  hideThinking();
  if (live) finishAssistant();
  // A later stage of the same request re-opens its booklet instead of starting a new one.
  if (!worklog && turnWorklog && turnWorklog.box.isConnected) {
    worklog = turnWorklog;
    const box = worklog.box;
    box.classList.remove("done", "collapsed");
    box.classList.add("expanded");
    $(".worklog-sum", box)?.remove();
    ($(".worktitle", box) as HTMLElement).textContent = state.planRunning ? "Working on the current stage" : "Working on your request";
    ($(".workstate", box) as HTMLElement).textContent = "In progress";
    append(box); // ...and sits below the prose that streamed after it
  }
  if (!worklog) {
    const box = worklogBox(state.planRunning ? "Working on the current stage" : "Working on your request");
    worklog = { box, rows: new Map(), count: 0, failed: 0, labels: [], seen: new Map() };
    turnWorklog = worklog;
    append(box);
  }
  const d = describeTool(name, args);
  const note = takeStepNote();
  // The same call again after it failed is a retry, not a new step: one row, with a ×N badge.
  const repeatKey = `${name}\u0000${args}`;
  const seenRow = worklog.seen.get(repeatKey);
  if (seenRow && seenRow.isConnected) {
    const n = Number(seenRow.dataset.tries || "1") + 1;
    seenRow.dataset.tries = String(n);
    let badge = $(".rowrepeat", seenRow) as HTMLElement | null;
    if (!badge) { badge = el("span", "rowrepeat"); ($(".rowstate", seenRow) || seenRow).insertAdjacentElement("afterend", badge); }
    badge.textContent = `×${n}`;
    seenRow.classList.add("active");
    worklog.rows.set(callId, seenRow);
    if (note) rowNotes.set(callId, note);
    scrollDown();
    return;
  }
  const row = workRow(d.label, d.detail, "working", "active", note);
  worklog.labels.push(d.label);
  worklog.seen.set(repeatKey, row);
  if (note) rowNotes.set(callId, note);
  $(".workbody", worklog.box).appendChild(row);
  worklog.rows.set(callId, row);
  worklog.count++;
  scrollDown();
}

/** A failed step says why, visibly (one line; the full text on hover). */
function showRowError(row: HTMLElement, summary: string) {
  const text = String(summary || "").replace(/\s+/g, " ").trim();
  if (!text) return;
  // A retried step keeps ONE reason line: the ×N badge says how many attempts there were.
  const existing = row.querySelector(".rowerror") as HTMLElement | null;
  const line = existing ?? el("span", "rowerror");
  line.textContent = text.slice(0, 400);
  if (existing) return;
  const panel = row.querySelector(".step-note-panel");
  if (panel) row.insertBefore(line, panel); else row.appendChild(line);
}

export function toolEnd(callId: string, name: string, ok: boolean, summary: string, args = "") {
  const row = worklog?.rows.get(callId);
  if (row) {
    row.classList.remove("active");
    row.classList.remove(ok ? "failed" : "done");
    row.classList.add(ok ? "done" : "failed");
    ($(".rowstate", row) as HTMLElement).textContent = ok ? "done" : "failed";
    if (!ok) { row.title = summary; showRowError(row, summary); }
    else { row.removeAttribute("title"); $(".rowerror", row)?.remove(); }
    if (!ok && worklog) worklog.failed++;
  }
  const note = rowNotes.get(callId);
  record({ kind: "tool", name, ok, summary: summary.slice(0, 300), args: args.slice(0, 600), ...(note ? { note: note.slice(0, 6000) } : {}) });
  bumpThinking("Working");
}

/** Mark the current work log finished (collapses it once the answer starts). */
export function closeWorklog(collapse = true) {
  if (!worklog) return;
  const { box } = worklog;
  worklog = null;
  // Counted from the rows themselves, so folded repeats ("×4") are one step and a retry that
  // worked is not still called a failure.
  const rows = Array.from(box.querySelectorAll<HTMLElement>(".workrow"));
  const count = rows.length;
  const failed = rows.filter((r) => r.classList.contains("failed")).length;
  box.classList.add("done");
  ($(".worktitle", box) as HTMLElement).textContent = failed ? "Work finished with issues" : "Work complete";
  ($(".workstate", box) as HTMLElement).textContent = `${count} step${count === 1 ? "" : "s"}${failed ? ` · ${failed} failed` : ""}`;
  // The booklet line: what kind of work it was, in words you can read without expanding.
  $(".worklog-sum", box)?.remove();
  const sum = workSummary(rows.filter((r) => r.classList.contains("done")).map((r) => String(r.dataset.label || "")));
  if (sum) {
    const line = el("div", "worklog-sum");
    line.textContent = sum;
    $(".worklog-head", box).insertAdjacentElement("afterend", line);
  }
  if (collapse || count > 3) { box.classList.add("collapsed"); box.classList.remove("expanded"); }
  if (!box.isConnected) turnWorklog = null;
}

/** "Read 3 files · edited 1 · ran 2 commands" — the steps of a finished turn at a glance. */
function workSummary(labels: string[]): string {
  const n = (re: RegExp) => labels.filter((l) => re.test(l)).length;
  const parts: string[] = [];
  const reads = n(/^read|^opened|^checked/i);
  const edits = n(/^edit|^wrote|^created|^applied|^saved|^renamed/i);
  const runs = n(/^ran|^run |^command/i);
  const searches = n(/^search|^found/i);
  const asked = n(/^asked|^question/i);
  if (reads) parts.push(`read ${reads} file${reads === 1 ? "" : "s"}`);
  if (searches) parts.push(`${searches === 1 ? "a search" : `${searches} searches`}`);
  if (edits) parts.push(`edited ${edits} file${edits === 1 ? "" : "s"}`);
  if (runs) parts.push(`ran ${runs} command${runs === 1 ? "" : "s"}`);
  if (asked) parts.push(`asked ${asked === 1 ? "you a question" : `${asked} questions`}`);
  return parts.join(" · ");
}

export function addToolStatic(name: string, ok: boolean, args: string, note?: string, summary?: string) {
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
  const lastRow = $(".workbody", box).lastElementChild as HTMLElement | null;
  if (!ok && lastRow && lastRow.classList.contains("failed") && lastRow.dataset.label === d.label) {
    const n = Number(lastRow.dataset.tries || "1") + 1;
    lastRow.dataset.tries = String(n);
    let badge = $(".rowrepeat", lastRow) as HTMLElement | null;
    if (!badge) { badge = el("span", "rowrepeat"); ($(".rowstate", lastRow) || lastRow).insertAdjacentElement("afterend", badge); }
    badge.textContent = `×${n}`;
    return;
  }
  const row = workRow(d.label, d.detail, ok ? "done" : "failed", ok ? "done" : "failed", note);
  if (!ok && summary) { row.title = summary; showRowError(row, summary); }
  $(".workbody", box).appendChild(row);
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
      const said = span.textContent || "";
      clearResumeButtons();
      // The error has done its job once you continue: it leaves the transcript for good,
      // including the saved entry, so a reload cannot bring it back.
      row.remove();
      forgetError(said);
      flushPersist(); // the host builds the handover from the saved notes of this request
      send({ type: "resumeTurn" });
    });
    actions.appendChild(b);
    row.appendChild(actions);
  }
  append(row, true);
  if (doRecord) record({ kind: "error", text, ...(resumable ? { resumable } : {}), ...(opts.stopped ? { stopped: true } : {}) });
}

/** Drop the saved copy of an error the user dismissed by continuing. */
function forgetError(text: string) {
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const e = state.entries[i] as { kind?: string; text?: string };
    if (e?.kind === "error" && e.text === text) { state.entries.splice(i, 1); break; }
  }
  schedulePersist();
}

/** Mark a tool row done from the UI (e.g. the question it asked has been answered). */
export function settleToolRow(callId: string) {
  const row = worklog?.rows.get(callId);
  if (!row) return;
  row.classList.remove("active");
  row.classList.add("done");
  const st = $(".rowstate", row) as HTMLElement | null;
  if (st) st.textContent = "done";
  const box = worklog?.box;
  if (!box) return;
  const n = $(".workbody", box).children.length;
  const stateEl = $(".workstate", box) as HTMLElement | null;
  if (stateEl) stateEl.textContent = `${n} step${n === 1 ? "" : "s"}`;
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
  notesEndTurn();
  finishAssistant();
  closeWorklog(true);
  turnWorklog = null; // a new request starts its own booklet
  hideThinking(); // notesEndTurn may have put the "Working" indicator back
}

export function clearConversation() {
  hideThinking();
  live = null;
  notes = null;
  stepNote = null;
  rowNotes.clear();
  worklog = null;
  turnWorklog = null;
  conv().innerHTML = "";
}

/* ---------------- page screenshots (fetch_url) ---------------- */

const pendingStrips = new Map<string, HTMLElement>();
let stripSeq = 0;

function hostOf(url: string) { try { return new URL(url).host; } catch { return url; } }

function imageStrip(title: string, captions: string[]): HTMLElement {
  const box = el("div", "page-shots");
  box.innerHTML = `<div class="page-shots-head"><span class="page-shots-icon">▣</span><span>Page screenshots${title ? ` · <span class="page-shots-url" title="${esc(title)}">${esc(hostOf(title))}</span>` : ""}</span><span class="page-shots-count">${captions.length}</span></div><div class="page-shots-row"></div>`;
  const row = $(".page-shots-row", box);
  captions.forEach((caption) => {
    const fig = el("figure", "page-shot loading");
    fig.innerHTML = `<div class="page-shot-frame"></div><figcaption>${esc(caption)}</figcaption>`;
    row.appendChild(fig);
  });
  return box;
}

function fillShot(fig: Element | undefined, dataUrl: string | undefined, caption: string, title: string) {
  if (!fig) return;
  fig.classList.remove("loading");
  const frame = fig.querySelector(".page-shot-frame") as HTMLElement;
  if (!dataUrl) { fig.classList.add("missing"); frame.textContent = "No longer stored"; return; }
  const img = document.createElement("img");
  img.src = dataUrl; img.alt = caption; img.loading = "lazy";
  frame.replaceChildren(img);
  fig.setAttribute("tabindex", "0");
  fig.setAttribute("role", "button");
  fig.setAttribute("aria-label", `Open ${caption}`);
  const open = () => openLightbox(dataUrl, `${hostOf(title)} · ${caption}`);
  fig.addEventListener("click", open);
  fig.addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter") open(); });
}

/** Live: screenshots arrived for a fetch_url call. They sit below the steps so far. */
export function addPageImages(title: string, images: { id: string; dataUrl: string; caption: string }[]) {
  closeWorklog(false);
  const box = imageStrip(title, images.map((i) => i.caption));
  const figs = box.querySelectorAll(".page-shot");
  images.forEach((img, i) => fillShot(figs[i], img.dataUrl, img.caption, title));
  append(box);
  record({ kind: "images", title, ids: images.map((i) => i.id), captions: images.map((i) => i.caption) });
  scrollDown();
}

/** Saved chat: show placeholders and ask the host for the images. */
export function addPageImagesStatic(title: string, ids: string[], captions: string[]) {
  const box = imageStrip(title, captions);
  box.dataset.ids = JSON.stringify(ids);
  box.dataset.title = title;
  append(box);
  const key = `s${++stripSeq}`;
  pendingStrips.set(key, box);
  send({ type: "loadImages", key, ids });
}

export function onImagesLoaded(key: string, images: { id: string; dataUrl: string }[]) {
  const box = pendingStrips.get(key);
  if (!box) return;
  pendingStrips.delete(key);
  const ids: string[] = JSON.parse(box.dataset.ids || "[]");
  const figs = box.querySelectorAll(".page-shot");
  ids.forEach((id, i) => fillShot(figs[i], images.find((x) => x.id === id)?.dataUrl, figs[i]?.querySelector("figcaption")?.textContent || "", box.dataset.title || ""));
}

function openLightbox(src: string, caption: string) {
  document.querySelector(".lightbox")?.remove();
  const overlay = el("div", "lightbox");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", caption);
  overlay.innerHTML = `<div class="lightbox-bar"><span>${esc(caption)}</span><button class="iconbtn lightbox-close" type="button" aria-label="Close">×</button></div><div class="lightbox-body"><img alt="${esc(caption)}"></div>`;
  (overlay.querySelector("img") as HTMLImageElement).src = src;
  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey, true); };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  overlay.addEventListener("click", (e) => { if (e.target === overlay || (e.target as HTMLElement).closest(".lightbox-close")) close(); });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
  const pic = overlay.querySelector("img") as HTMLImageElement;
  pic.addEventListener("click", () => {
    const zoomed = overlay.classList.toggle("zoomed");
    pic.style.cursor = zoomed ? "zoom-out" : "zoom-in";
  });
  pic.style.cursor = "zoom-in";
  (overlay.querySelector(".lightbox-close") as HTMLElement).focus();
}
