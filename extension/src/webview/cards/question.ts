import { $, $$, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { record } from "../core/state";
import { send } from "../core/vscode";
import { activeStepNote, append, bumpThinking, mountRequest, settleRequest, settleToolRow } from "../chat/conversation";
import { renderInline, renderMarkdown } from "../core/markdown";
import { splitQuestion } from "../chat/questionText";
import { attachStepNote } from "../chat/stepNotes";

/** Pending question cards by call id, so Stop can mark them unanswered. */
const open = new Map<string, HTMLElement>();
/** Apply an answer given earlier (a chat played back after it worked off screen). */
const appliers = new Map<string, (answer: string) => void>();

function shell(question: string, note?: string | null) {
  const card = el("div", "interaction-card question");
  card.innerHTML = `<div class="interaction-head">${ICON.question}<span>Question from Kairo</span><span class="approval-state">NEEDS YOUR INPUT</span></div><div class="interaction-body"><div class="question-record"><span class="record-label">KAIRO ASKED</span><div class="question-text"></div></div><div class="question-choices"></div><div class="answer-record hidden"><span class="record-label">YOUR ANSWER</span><strong></strong><small>Saved in this conversation · Kairo can refer back to your choice</small></div></div>`;
  card.dataset.question = question;
  const box = $(".question-text", card) as HTMLElement;
  const { context, ask } = splitQuestion(question);
  if (context) {
    // Long context in a short scrollable box; the question itself stays visible below it.
    const ctx = el("div", "question-context md");
    ctx.innerHTML = renderMarkdown(context);
    const more = el("button", "question-more", "Show all") as HTMLButtonElement;
    more.type = "button";
    more.addEventListener("click", () => { const full = ctx.classList.toggle("full"); more.textContent = full ? "Show less" : "Show all"; });
    box.append(ctx, more);
  }
  const q = el("div", `question-ask md${context ? " split" : ""}`);
  q.innerHTML = renderMarkdown(ask);
  box.appendChild(q);
  attachStepNote($(".interaction-head", card) as HTMLElement, note, (panel) => $(".interaction-body", card).prepend(panel));
  return card;
}

function showAnswer(card: HTMLElement, answer: string) {
  const st = $(".approval-state", card) as HTMLElement;
  st.textContent = "ANSWERED";
  st.style.color = "var(--green)";
  $(".question-choices", card).innerHTML = `<span class="answer-sent">✓ Answer sent to Kairo</span>`;
  const rec = $(".answer-record", card);
  rec.classList.remove("hidden");
  ($("strong", rec) as HTMLElement).textContent = answer;
}

/** Live question: options as radio buttons plus a custom answer; work continues after sending. */
export function addQuestionCard(callId: string, question: string, options?: string[]) {
  const note = activeStepNote();
  const card = shell(question, note);
  const choices = $(".question-choices", card);
  const group = `q_${callId.replace(/\W/g, "")}`;
  const opts = (options || []).filter((o) => String(o).trim()).slice(0, 8);
  choices.innerHTML =
    opts.map((o, i) => `<label class="choice-row"><input type="radio" name="${group}" value="${esc(o)}"${i === 0 ? " checked" : ""}> <span class="choice-text">${renderInline(o)}</span></label>`).join("") +
    (opts.length ? `<label class="choice-row"><input type="radio" name="${group}" value="__custom"> Something else…</label>` : "") +
    `<div class="custom-answer${opts.length ? " hidden" : ""}"><input type="text" placeholder="Type your answer…" aria-label="Your answer"></div>` +
    `<button class="btn primary small" data-submit>Send answer</button>`;
  const input = $<HTMLInputElement>(".custom-answer input", choices);
  const custom = $(".custom-answer", choices);
  $$<HTMLInputElement>(`input[name="${group}"]`, choices).forEach((r) => r.addEventListener("change", () => {
    const isCustom = r.checked && r.value === "__custom";
    custom.classList.toggle("hidden", !isCustom && opts.length > 0);
    if (isCustom) input.focus();
  }));
  const settle = (answer: string, silent: boolean) => {
    if (!open.has(callId)) return;
    open.delete(callId);
    appliers.delete(callId);
    showAnswer(card, answer);
    record({ kind: "question", question, options: opts, answer, ...(note ? { note: note.slice(0, 6000) } : {}) });
    settleRequest(card);
    if (silent) return;
    send({ type: "answer", callId, answer });
    // The step that asked is done the moment you answer it; it must not sit there saying "working".
    settleToolRow(callId);
    bumpThinking("Continuing");
  };
  const submit = () => {
    const picked = $<HTMLInputElement>(`input[name="${group}"]:checked`, choices);
    const answer = (!picked || picked.value === "__custom" ? input.value : picked.value).trim();
    if (!answer) { input.focus(); return; }
    settle(answer, false);
  };
  appliers.set(callId, (answer) => settle(answer, true));
  $("[data-submit]", choices).addEventListener("click", submit);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } });
  open.set(callId, card);
  mountRequest(card);
  if (!opts.length) setTimeout(() => input.focus(), 30);
}

/** Saved question (from history): the question and the answer stay visible. */
export function addQuestionStatic(question: string, answer?: string, note?: string) {
  const card = shell(question, note);
  if (answer) showAnswer(card, answer);
  else markUnanswered(card);
  append(card);
}

function markUnanswered(card: HTMLElement) {
  const st = $(".approval-state", card) as HTMLElement;
  st.textContent = "NOT ANSWERED";
  st.style.color = "var(--muted, #7f8ca2)";
  $(".question-choices", card).innerHTML = `<span class="answer-sent" style="color:#7f8ca2">The task stopped before this was answered.</span>`;
}

/** Show an answer that was already sent (playback). */
export function applyAnswer(callId: string, answer: string): boolean {
  const apply = appliers.get(callId);
  if (!apply) return false;
  apply(answer);
  return true;
}

/** Another chat was opened: forget the old chat's cards (nothing is recorded). */
export function discardQuestions() { open.clear(); appliers.clear(); }

/** The turn ended: unanswered questions are recorded as such and can no longer be sent. */
export function closeOpenQuestions() {
  appliers.clear();
  for (const card of open.values()) {
    markUnanswered(card);
    settleRequest(card);
    record({ kind: "question", question: card.dataset.question || "" });
  }
  open.clear();
}
