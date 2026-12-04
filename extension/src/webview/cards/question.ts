import { $, $$, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { record } from "../core/state";
import { send } from "../core/vscode";
import { append, bumpThinking } from "../chat/conversation";

/** Pending question cards by call id, so Stop can mark them unanswered. */
const open = new Map<string, HTMLElement>();

function shell(question: string) {
  const card = el("div", "interaction-card question");
  card.innerHTML = `<div class="interaction-head">${ICON.question}<span>Question from Kairo</span><span class="approval-state">NEEDS YOUR INPUT</span></div><div class="interaction-body"><div class="question-record"><span class="record-label">KAIRO ASKED</span><p class="interaction-desc"></p></div><div class="question-choices"></div><div class="answer-record hidden"><span class="record-label">YOUR ANSWER</span><strong></strong><small>Saved in this conversation · Kairo can refer back to your choice</small></div></div>`;
  ($(".question-record p", card) as HTMLElement).textContent = question;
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
  const card = shell(question);
  const choices = $(".question-choices", card);
  const group = `q_${callId.replace(/\W/g, "")}`;
  const opts = (options || []).filter((o) => String(o).trim()).slice(0, 8);
  choices.innerHTML =
    opts.map((o, i) => `<label class="choice-row"><input type="radio" name="${group}" value="${esc(o)}"${i === 0 ? " checked" : ""}> ${esc(o)}</label>`).join("") +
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
  const submit = () => {
    const picked = $<HTMLInputElement>(`input[name="${group}"]:checked`, choices);
    const answer = (!picked || picked.value === "__custom" ? input.value : picked.value).trim();
    if (!answer) { input.focus(); return; }
    open.delete(callId);
    showAnswer(card, answer);
    record({ kind: "question", question, options: opts, answer });
    send({ type: "answer", callId, answer });
    bumpThinking("Continuing");
  };
  $("[data-submit]", choices).addEventListener("click", submit);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } });
  open.set(callId, card);
  append(card, true);
  if (!opts.length) setTimeout(() => input.focus(), 30);
}

/** Saved question (from history): the question and the answer stay visible. */
export function addQuestionStatic(question: string, answer?: string) {
  const card = shell(question);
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

/** The turn ended: unanswered questions are recorded as such and can no longer be sent. */
export function closeOpenQuestions() {
  for (const card of open.values()) {
    markUnanswered(card);
    record({ kind: "question", question: ($(".question-record p", card) as HTMLElement).textContent || "" });
  }
  open.clear();
}
