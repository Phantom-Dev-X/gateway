import { marked } from "marked";

/* ------------------------------------------------------------------ */
/* Types (mirror of src/types.ts)                                      */
/* ------------------------------------------------------------------ */

type GatewayMode = "plan" | "build";
type GatewayModel = "SONNET" | "OPUS" | "HAIKU";

interface Attachment {
  name: string;
  path?: string;
  content: string;
  selection?: boolean;
  kind?: "text" | "image";
}

type UiHistEntry =
  | { kind: "user"; text: string; attachments: { name: string; selection?: boolean }[] }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string; seconds?: number }
  | { kind: "error"; text: string }
  | { kind: "note"; text: string }
  | { kind: "tool"; name: string; ok: boolean; summary: string; args: string }
  | { kind: "question"; question: string; options?: string[]; answer?: string }
  | { kind: "plan"; summary: string; steps: string[]; files: string[]; verification?: string; status: PlanCardStatus; feedback?: string };

type PlanCardStatus = "read" | "auto" | "pending" | "approved" | "changes" | "rejected" | "cancelled";
interface PlanData { summary: string; steps: string[]; files: string[]; verification?: string }

type ToWebview =
  | { type: "init"; mode: GatewayMode; model: GatewayModel; gatewayUrl: string; hasWorkspace: boolean; rootName: string }
  | { type: "health"; ok: boolean }
  | { type: "state"; mode: GatewayMode }
  | { type: "model"; model: GatewayModel }
  | { type: "chatStart" }
  | { type: "userMessage"; text: string; attachments: { name: string; selection?: boolean }[] }
  | { type: "assistantDelta"; text: string }
  | { type: "thinkingDelta"; text: string }
  | { type: "thinkingDone" }
  | { type: "assistantDone" }
  | { type: "toolStart"; callId: string; name: string; args: string }
  | { type: "toolEnd"; callId: string; name: string; ok: boolean; summary: string }
  | { type: "approvalRequest"; callId: string; name: string; args: string; diff?: string }
  | { type: "imageApprovalRequest"; callId: string; filename: string; provider: string; reason: string; question: string }
  | { type: "questionRequest"; callId: string; question: string; options?: string[] }
  | { type: "planProposal"; callId: string; summary: string; steps: string[]; files: string[]; verification?: string; kind: "read" | "edit"; status: "read" | "auto" | "pending" }
  | { type: "chatEnd"; error?: string }
  | { type: "clear" }
  | { type: "attachedFile"; name: string; path?: string; preview: string; selection: boolean; kind?: "text" | "image" }
  | { type: "busy"; busy: boolean }
  | { type: "restoreHistory"; entries: UiHistEntry[] }
  | { type: "chatLoaded"; id: string; entries: UiHistEntry[] }
  | { type: "chatList"; chats: { id: string; title: string; updatedAt: number; count: number }[]; activeId: string; legacyAvailable: boolean }
  | { type: "draftPlan"; draft: string }
  | { type: "planFinalizing" }
  | { type: "planReady"; plan: string; paused?: boolean; resumeNotBefore?: number }
  | { type: "planCleared" }
  | { type: "stageProgress"; stage: number; total: number; phase: "working" | "editing" | "checking" | "completed" | "waiting" | "review" | "paused" | "finished"; detail?: string }
  | { type: "discussPlanResult"; ok: boolean; message: string }
  | { type: "planFinished" }
  | { type: "shellPolicy"; enabled: boolean }
  | { type: "planPolicy"; enabled: boolean };

type FromWebview =
  | { type: "ready" }
  | { type: "send"; text: string; attachments: Attachment[]; model: GatewayModel }
  | { type: "stop" }
  | { type: "clear" }
  | { type: "setModel"; model: GatewayModel }
  | { type: "setMode"; mode: GatewayMode }
  | { type: "approve"; callId: string; approved: boolean }
  | { type: "answer"; callId: string; answer: string }
  | { type: "attachActiveFile" }
  | { type: "attachDropped"; path: string }
  | { type: "attachImage" }
  | { type: "toggleAutoShell" }
  | { type: "toggleAutoPlans" }
  | { type: "planDecision"; callId: string; approved: boolean; feedback?: string }
  | { type: "persistHistory"; id: string; entries: UiHistEntry[] }
  | { type: "listChats" }
  | { type: "openChat"; id: string }
  | { type: "deleteChat"; id: string }
  | { type: "importLegacy" }
  | { type: "discussPlan"; keepChanges?: boolean }
  | { type: "finalizePlan"; model: GatewayModel }
  | { type: "executePlan"; model: GatewayModel };

declare const acquireVsCodeApi: () => {
  postMessage(msg: unknown): void;
  getState(): any;
  setState(s: any): void;
};

const vscode = acquireVsCodeApi();

/* ------------------------------------------------------------------ */
/* DOM refs                                                            */
/* ------------------------------------------------------------------ */

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

const chatEl = $("#chat");
const inputEl = $<HTMLTextAreaElement>("#input");
const sendBtn = $<HTMLButtonElement>("#btn-send");
const clearBtn = $<HTMLButtonElement>("#btn-clear");
const attachBtn = $<HTMLButtonElement>("#btn-attach");
const modelSel = $<HTMLSelectElement>("#model-select");
const modeSel = $<HTMLSelectElement>("#mode-select");
const statusDot = $("#status-dot");
const statusText = $("#status-text");
const hintEl = $("#hint");
const attachmentsEl = $("#attachments");
const jumpBtn = $<HTMLButtonElement>("#jump-bottom");
const composer = $("#composer");
const dropOverlay = $("#drop-overlay");
const autoShellBtn = $<HTMLButtonElement>("#btn-auto-shell");
const autoPlansBtn = $<HTMLButtonElement>("#btn-auto-plans");
const imageBtn = $<HTMLButtonElement>("#btn-image");
const historyBtn = $<HTMLButtonElement>("#btn-history");
const historyCloseBtn = $<HTMLButtonElement>("#btn-history-close");
const historyPanel = $("#history-panel");
const historyList = $("#history-list");

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let model: GatewayModel = "SONNET";
let mode: GatewayMode = "plan";
let gatewayUrl = "http://localhost:4000";
let busy = false;
let pendingChoice: "plan" | "interaction" | null = null;
let discussInFlight = false;
/** A plan card waiting for Approve / Reject / Request changes. */
let pendingPlan: { data: PlanData } | null = null;
let resumeTimer: ReturnType<typeof setInterval> | undefined;
let attachments: Attachment[] = [];
let assistantBuf = "";
let assistantEl: HTMLElement | null = null;
let renderHandle: number | null = null;
let emptyShown = false;
let thinkingEl: HTMLElement | null = null;
/** Live reasoning block (the model's streamed thoughts). */
let reasoningEl: HTMLDetailsElement | null = null;
let reasoningBuf = "";
let reasoningStarted = 0;
let reasoningRender: number | null = null;

/** Transcript for persistence / restore */
let history: UiHistEntry[] = [];
let currentChatId = "";

/** Finalized plan text (set by planReady; cleared on new chat). */
let finalizedPlan: string | null = null;
let progressPlan = "";
let progressStages: { label: string; status: string }[] = [];
function resetProgress(planText: string) {
  if (progressPlan === planText && progressStages.length) return;
  progressPlan = planText;
  try {
    const plan = JSON.parse(planText);
    progressStages = Array.isArray(plan.stages) ? plan.stages.map((s: any, i: number) => ({
      label: `Stage ${i + 1}${Array.isArray(s.files) && s.files.length ? ` · ${s.files.join(", ")}` : ""}`,
      status: "Not started",
    })) : [];
  } catch { progressStages = []; }
  document.getElementById("stage-progress")?.remove();
}
function showProgress(heading: string, detail?: string) {
  if (!progressStages.length) return;
  let card = document.getElementById("stage-progress");
  if (!card) { card = document.createElement("section"); card.id = "stage-progress"; card.className = "card approval plan-question"; chatEl.appendChild(card); }
  card.replaceChildren();
  const title = document.createElement("h4"); title.textContent = "Plan progress"; card.appendChild(title);
  const summary = document.createElement("p"); summary.textContent = heading + (detail ? ` — ${detail}` : ""); card.appendChild(summary);
  for (const stage of progressStages) {
    const row = document.createElement("div"); row.className = "plan-stage";
    const name = document.createElement("strong"); name.textContent = stage.label;
    const status = document.createElement("span"); status.textContent = ` · ${stage.status}`;
    row.append(name, status); card.appendChild(row);
  }
}

/**
 * Smart auto-scroll:
 * - stickToBottom=true  → stream auto-scrolls with the reply
 * - user scrolls up during a reply → stickToBottom=false, show ↓ arrow
 * - user scrolls back to bottom (or clicks ↓) → stickToBottom=true again
 */
let stickToBottom = true;
const NEAR_BOTTOM_PX = 48;

/* ------------------------------------------------------------------ */
/* Markdown (GFM)                                                      */
/* ------------------------------------------------------------------ */

marked.setOptions({ gfm: true, breaks: true });

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderMarkdown(src: string): string {
  try {
    const html = marked.parse(src, { async: false }) as string;
    return enhanceCodeBlocks(html);
  } catch {
    return `<pre>${escapeHtml(src)}</pre>`;
  }
}

function enhanceCodeBlocks(html: string): string {
  return html.replace(
    /<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g,
    (_m, lang: string | undefined, body: string) => {
      const label = lang ? escapeHtml(lang) : "code";
      return (
        `<div class="code-block">` +
        `<div class="code-header"><span>${label}</span>` +
        `<button class="copy-btn" type="button" data-copy>Copy</button></div>` +
        `<pre><code class="language-${label}">${body}</code></pre>` +
        `</div>`
      );
    }
  );
}

/* ------------------------------------------------------------------ */
/* History persistence                                                 */
/* ------------------------------------------------------------------ */

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function flushPersist() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (!currentChatId) return;
  vscode.setState({ history, model, mode, finalizedPlan, currentChatId });
  vscode.postMessage({ type: "persistHistory", id: currentChatId, entries: [...history] });
}
function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { persistTimer = null; flushPersist(); }, 300);
}

function pushHist(entry: UiHistEntry) {
  history.push(entry);
  if (history.length > 500) history = history.slice(-500);
  schedulePersist();
}

function restoreFromLocal() {
  const st = vscode.getState();
  if (st?.history?.length) {
    history = st.history;
    if (st.model) model = st.model;
    if (st.mode) mode = st.mode;
    if (typeof st.finalizedPlan === "string") finalizedPlan = st.finalizedPlan;
    renderHistory(history);
    return true;
  }
  if (st?.finalizedPlan) {
    finalizedPlan = st.finalizedPlan;
  }
  return false;
}

function renderHistory(entries: UiHistEntry[]) {
  chatEl.innerHTML = "";
  assistantEl = null;
  assistantBuf = "";
  emptyShown = false;
  thinkingEl = null;
  reasoningEl = null;
  reasoningBuf = "";
  if (!entries.length) {
    showEmpty();
    return;
  }
  for (const e of entries) {
    switch (e.kind) {
      case "user":
        appendUser(e.text, e.attachments, false);
        break;
      case "assistant":
        appendAssistantFull(e.text, false);
        break;
      case "thinking":
        appendReasoningDone(e.text, e.seconds);
        break;
      case "error":
        addError(e.text, false);
        break;
      case "note":
        addSystemNote(e.text, false);
        break;
      case "tool":
        appendToolDone(e.name, e.ok, e.summary, e.args, false);
        break;
      case "question":
        appendQuestionDone(e.question, e.options, e.answer, false);
        break;
      case "plan":
        chatEl.appendChild(buildPlanCard(e, e.status, e.feedback));
        break;
    }
  }
  stickToBottom = true;
  scrollBottom(true);
}

/* ------------------------------------------------------------------ */
/* Chat click delegation                                               */
/* ------------------------------------------------------------------ */

chatEl.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;

  // Copy whole user / assistant message — icon → tick; taps while ticked do nothing
  const msgCopy = t.closest("[data-copy-msg]") as HTMLButtonElement | null;
  if (msgCopy) {
    if (msgCopy.classList.contains("copied")) {
      // Already showing the tick — ignore until it reverts
      return;
    }
    const msg = msgCopy.closest(".msg");
    const text = msg?.querySelector(".msg-body")?.textContent ?? msg?.querySelector(".md")?.textContent ?? "";
    void navigator.clipboard.writeText(text).then(() => {
      msgCopy.classList.add("copied");
      msgCopy.title = "Copied!";
      msgCopy.innerHTML = CHECK_SVG;
      setTimeout(() => {
        // Only revert if still in copied state (not re-clicked into something else)
        if (msgCopy.classList.contains("copied")) {
          msgCopy.classList.remove("copied");
          msgCopy.title = "Copy message";
          msgCopy.innerHTML = COPY_SVG;
        }
      }, 1500);
    });
    return;
  }

  // Copy fenced code block
  const btn = t.closest("[data-copy]") as HTMLButtonElement | null;
  if (btn) {
    const pre = btn.closest(".code-block")?.querySelector("pre");
    if (!pre) return;
    void navigator.clipboard.writeText(pre.innerText).then(() => {
      btn.textContent = "Copied!";
      setTimeout(() => (btn.textContent = "Copy"), 1200);
    });
    return;
  }
  const img = t.closest(".md img") as HTMLImageElement | null;
  if (img?.src) {
    openLightbox(img.src, img.alt || "");
  }
});

const COPY_SVG =
  `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">` +
  `<rect x="5.5" y="5.5" width="8" height="9" rx="1.5" stroke="currentColor" stroke-width="1.3"/>` +
  `<path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v6A1.5 1.5 0 0 0 4 11.5h1.5" stroke="currentColor" stroke-width="1.3"/>` +
  `</svg>`;

const CHECK_SVG =
  `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">` +
  `<circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.3"/>` +
  `<path d="M5.2 8.2 7.1 10.1 10.8 6.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>` +
  `</svg>`;

/** Bottom-right hover copy-icon for a chat message (icon only, no label covering text). */
function addMsgCopyBar(div: HTMLElement) {
  const bar = document.createElement("div");
  bar.className = "msg-copy-bar";
  const b = document.createElement("button");
  b.type = "button";
  b.className = "msg-copy-btn";
  b.setAttribute("data-copy-msg", "1");
  b.title = "Copy message";
  b.setAttribute("aria-label", "Copy message");
  b.innerHTML = COPY_SVG;
  bar.appendChild(b);
  div.appendChild(bar);
}

/* ------------------------------------------------------------------ */
/* Finalize Plan / Execute Finalized Plan                              */
/* ------------------------------------------------------------------ */

function updatePlanButtons() {
  // Plan decisions are conversation cards, never composer buttons.
}

function setFinalizedPlan(plan: string | null) {
  finalizedPlan = plan;
  vscode.setState({ history, model, mode, finalizedPlan });
  updatePlanButtons();
}

function openLightbox(src: string, alt: string) {
  const overlay = document.createElement("div");
  overlay.className = "img-lightbox";
  const big = document.createElement("img");
  big.src = src;
  big.alt = alt;
  overlay.appendChild(big);
  overlay.addEventListener("click", () => overlay.remove());
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      overlay.remove();
      window.removeEventListener("keydown", onKey);
    }
  };
  window.addEventListener("keydown", onKey);
  document.body.appendChild(overlay);
}

/* ------------------------------------------------------------------ */
/* Smart scrolling + jump-to-bottom                                    */
/* ------------------------------------------------------------------ */

function distanceFromBottom(): number {
  return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
}

function isNearBottom(): boolean {
  return distanceFromBottom() <= NEAR_BOTTOM_PX;
}

function updateJumpBtn() {
  jumpBtn.hidden = isNearBottom();
}

/** Scroll only if user hasn't interrupted (or force when they ask). */
function scrollBottom(force = false) {
  if (force || stickToBottom) {
    chatEl.scrollTop = chatEl.scrollHeight;
  }
  updateJumpBtn();
}

/**
 * After the user sends: park their message near the top of the viewport and
 * leave empty space below so the incoming reply is clearly visible.
 */
function scrollForNewReply(userMsg: HTMLElement) {
  // Add temporary bottom padding = ~55% of viewport, then scroll message into view
  chatEl.classList.add("reply-space");
  const top = Math.max(0, userMsg.offsetTop - 8);
  chatEl.scrollTop = top;
  updateJumpBtn();
}

function clearReplySpace() {
  chatEl.classList.remove("reply-space");
}

chatEl.addEventListener("scroll", () => {
  const near = isNearBottom();
  // Scrolling up (away from bottom) pauses auto-scroll during a reply.
  // Scrolling back to the bottom resumes it.
  stickToBottom = near;
  updateJumpBtn();
});

jumpBtn.addEventListener("click", () => {
  stickToBottom = true;
  scrollBottom(true);
  inputEl.focus();
});

/* ------------------------------------------------------------------ */
/* Empty / user / assistant / tools                                    */
/* ------------------------------------------------------------------ */

function showEmpty() {
  if (emptyShown) return;
  emptyShown = true;
  const div = document.createElement("div");
  div.className = "empty-state";
  div.id = "empty-state";
  div.innerHTML =
    `<div class="empty-icon">` +
    `<svg width="24" height="24" viewBox="0 0 16 16" fill="none">` +
    `<path d="M8 1.5 9.6 5.4 13.5 7 9.6 8.6 8 12.5 6.4 8.6 2.5 7l3.9-1.6L8 1.5Z" fill="#fff"/>` +
    `</svg></div>` +
    `<div class="empty-title">Start a conversation</div>` +
    `<div class="empty-sub">Ask about your workspace, drop files here, or press 📎 to attach the open editor.</div>`;
  chatEl.appendChild(div);
}

function clearEmpty() {
  const el = document.getElementById("empty-state");
  if (el) el.remove();
  emptyShown = false;
}

function appendUser(text: string, atts: { name: string; selection?: boolean }[], record = true) {
  clearEmpty();
  const div = document.createElement("div");
  div.className = "msg user";
  if (atts.length) {
    const chips = document.createElement("div");
    chips.className = "attach-chips";
    for (const a of atts) {
      const c = document.createElement("span");
      c.className = "chip";
      c.textContent = (a.selection ? "§ " : "📎 ") + a.name;
      chips.appendChild(c);
    }
    div.appendChild(chips);
  }
  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text;
  div.appendChild(body);
  addMsgCopyBar(div);
  chatEl.appendChild(div);
  if (record) {
    // Leave clear space below the user message so the reply has room (Claude-style)
    stickToBottom = true;
    scrollForNewReply(div);
    pushHist({ kind: "user", text, attachments: atts });
  }
}

function appendAssistantFull(text: string, record = true) {
  clearEmpty();
  const div = document.createElement("div");
  div.className = "msg assistant";
  const md = document.createElement("div");
  md.className = "md";
  md.innerHTML = renderMarkdown(text);
  div.appendChild(md);
  addMsgCopyBar(div);
  chatEl.appendChild(div);
  if (record && text.trim()) pushHist({ kind: "assistant", text });
}

function ensureAssistantEl(): HTMLElement {
  if (!assistantEl) {
    clearEmpty();
    assistantEl = document.createElement("div");
    assistantEl.className = "msg assistant";
    const md = document.createElement("div");
    md.className = "md";
    assistantEl.appendChild(md);
    chatEl.appendChild(assistantEl);
  }
  return assistantEl;
}

function scheduleAssistantRender() {
  if (renderHandle != null) return;
  renderHandle = requestAnimationFrame(() => {
    renderHandle = null;
    if (!assistantEl) return;
    const md = assistantEl.querySelector(".md");
    if (md) {
      md.innerHTML = renderMarkdown(assistantBuf);
      scrollBottom();
    }
  });
}

function finishAssistant() {
  if (renderHandle != null) {
    cancelAnimationFrame(renderHandle);
    renderHandle = null;
  }
  const finalText = assistantBuf;
  if (assistantEl) {
    const md = assistantEl.querySelector(".md");
    if (md) md.innerHTML = renderMarkdown(finalText);
    if (!finalText.trim()) {
      assistantEl.remove();
    } else {
      if (!assistantEl.querySelector(".msg-copy-bar")) addMsgCopyBar(assistantEl);
      pushHist({ kind: "assistant", text: finalText });
    }
  }
  assistantEl = null;
  assistantBuf = "";
  scrollBottom();
}

function addSystemNote(text: string, record = true) {
  clearEmpty();
  const div = document.createElement("div");
  div.className = "msg system-note";
  div.textContent = text;
  chatEl.appendChild(div);
  scrollBottom();
  if (record) pushHist({ kind: "note", text });
}

function addError(text: string, record = true) {
  clearEmpty();
  const div = document.createElement("div");
  div.className = "msg error";
  div.textContent = text;
  chatEl.appendChild(div);
  scrollBottom();
  if (record) pushHist({ kind: "error", text });
}

function shortArgs(args: string): string {
  try {
    const o = JSON.parse(args);
    return Object.keys(o)
      .map((k) => `${k}=${String(o[k]).slice(0, 40)}`)
      .join(", ");
  } catch {
    return args.slice(0, 80);
  }
}

// Group only consecutive reads of the same identifiable file. Each tool still executes normally.
let readGroup: { key: string; callId: string; name: string; args: string; count: number; summaries: string[] } | null = null;
function readKey(name: string, args: string): string | null {
  try {
    const a = JSON.parse(args);
    if (name === "read_file" && typeof a.path === "string" && a.path) return `path:${a.path.replace(/\\/g, "/")}`;
    if (name === "recall_memory") {
      const id = typeof a.id === "string" ? /^chunk_(file_[a-f0-9]{32})_\d+$/.exec(a.id)?.[1] : null;
      const queryId = typeof a.query === "string" ? /^file:(file_[a-f0-9]{32})(?:\s|$)/.exec(a.query)?.[1] : null;
      if (id || queryId) return `indexed:${id || queryId}`;
    }
  } catch { /* non-JSON or non-file arguments are not grouped */ }
  return null;
}
function finishReadGroup() {
  if (!readGroup) return;
  const g = readGroup; readGroup = null;
  chatEl.querySelector("details.tool-card[data-read-group='active']")?.removeAttribute("data-read-group");
  const text = `${g.count} ${g.count === 1 ? "read" : "reads"} completed.\n${g.summaries.join("\n\n")}`;
  endToolCard(g.callId, true, text);
  pushHist({ kind: "tool", name: g.name, ok: true, summary: text.slice(0, 1000), args: g.args });
}
function startGroupedTool(callId: string, name: string, args: string) {
  const key = readKey(name, args);
  if (readGroup && key && readGroup.key === key) {
    readGroup.callId = callId;
    const card = chatEl.querySelector("details.tool-card[data-read-group='active']") as HTMLElement | null;
    if (card) { card.dataset.callId = callId; const body = card.querySelector(".tool-body"); if (body) body.textContent = `Reading next chunk… (${readGroup.count} retrieved)`; }
    return;
  }
  finishReadGroup();
  addToolCard(callId, name, args);
  if (key) {
    const card = chatEl.querySelector(`details.tool-card[data-call-id="${CSS.escape(callId)}"]`) as HTMLElement | null;
    if (card) card.dataset.readGroup = "active";
    readGroup = { key, callId, name, args, count: 0, summaries: [] };
  }
}
function finishGroupedTool(callId: string, name: string, ok: boolean, summary: string) {
  if (readGroup && readGroup.callId === callId) {
    if (!ok) {
      readGroup = null; chatEl.querySelector("details.tool-card[data-read-group='active']")?.removeAttribute("data-read-group"); endToolCard(callId, false, summary);
      pushHist({ kind: "tool", name, ok, summary: summary.slice(0, 300), args: "" }); return;
    }
    readGroup.count++; readGroup.summaries.push(summary.slice(0, 300));
    const det = chatEl.querySelector(`details.tool-card[data-call-id="${CSS.escape(callId)}"]`);
    const body = det?.querySelector(".tool-body");
    if (body) body.textContent = `${readGroup.count} ${readGroup.count === 1 ? "chunk" : "chunks"} retrieved; checking if more are needed…`;
    return;
  }
  endToolCard(callId, ok, summary);
  pushHist({ kind: "tool", name, ok, summary: summary.slice(0, 300), args: "" });
}

function addToolCard(callId: string, name: string, args: string) {
  clearEmpty();
  const det = document.createElement("details");
  det.className = "tool-card";
  det.dataset.callId = callId;
  const sum = document.createElement("summary");
  sum.innerHTML =
    `<span class="tool-badge run">run</span>` +
    `<span class="tool-name">${escapeHtml(name)}</span>` +
    `<span class="tool-args">${escapeHtml(shortArgs(args))}</span>`;
  det.appendChild(sum);
  const body = document.createElement("div");
  body.className = "tool-body";
  body.textContent = "Running…";
  det.appendChild(body);
  chatEl.appendChild(det);
  // Thinking sits UNDER the tool card, never above the message
  showThinkingAfter(det);
  scrollBottom();
}

function endToolCard(callId: string, ok: boolean, summary: string) {
  const det = chatEl.querySelector(`details.tool-card[data-call-id="${CSS.escape(callId)}"]`);
  if (!det) return;
  const badge = det.querySelector(".tool-badge");
  if (badge) {
    badge.className = `tool-badge ${ok ? "ok" : "err"}`;
    badge.textContent = ok ? "ok" : "err";
  }
  const body = det.querySelector(".tool-body");
  if (body) body.textContent = summary;
  // Stay "thinking" under this card until the next token or chat end
  if (busy) showThinkingAfter(det);
}

function appendToolDone(name: string, ok: boolean, summary: string, args: string, record = true) {
  clearEmpty();
  const det = document.createElement("details");
  det.className = "tool-card";
  const sum = document.createElement("summary");
  sum.innerHTML =
    `<span class="tool-badge ${ok ? "ok" : "err"}">${ok ? "ok" : "err"}</span>` +
    `<span class="tool-name">${escapeHtml(name)}</span>` +
    `<span class="tool-args">${escapeHtml(shortArgs(args))}</span>`;
  det.appendChild(sum);
  const body = document.createElement("div");
  body.className = "tool-body";
  body.textContent = summary;
  det.appendChild(body);
  chatEl.appendChild(det);
  scrollBottom();
  if (record) pushHist({ kind: "tool", name, ok, summary, args });
}

/* ------------------------------------------------------------------ */
/* Streamed reasoning ("thoughts")                                     */
/* ------------------------------------------------------------------ */

function buildReasoningEl(open: boolean): HTMLDetailsElement {
  const det = document.createElement("details");
  det.className = "msg reasoning";
  det.open = open;
  const sum = document.createElement("summary");
  sum.innerHTML = `<span class="reasoning-icon" aria-hidden="true">✦</span><span class="reasoning-label">Thinking…</span>`;
  const body = document.createElement("div");
  body.className = "reasoning-body";
  det.appendChild(sum);
  det.appendChild(body);
  return det;
}

function appendReasoningDelta(text: string) {
  clearEmpty();
  hideThinking();
  if (!reasoningEl) {
    // Thoughts belong before the reply text of the same step.
    if (assistantEl && !assistantBuf.trim()) { assistantEl.remove(); assistantEl = null; }
    else if (assistantEl) finishAssistant();
    finishReadGroup();
    reasoningEl = buildReasoningEl(true);
    reasoningBuf = "";
    reasoningStarted = Date.now();
    chatEl.appendChild(reasoningEl);
  }
  reasoningBuf += text;
  if (reasoningRender != null) return;
  reasoningRender = requestAnimationFrame(() => {
    reasoningRender = null;
    const body = reasoningEl?.querySelector(".reasoning-body") as HTMLElement | null;
    if (body) { body.textContent = reasoningBuf.replace(/^\s+/, ""); body.scrollTop = body.scrollHeight; }
    scrollBottom();
  });
}

function finishReasoning() {
  if (!reasoningEl) return;
  if (reasoningRender != null) { cancelAnimationFrame(reasoningRender); reasoningRender = null; }
  const text = reasoningBuf.trim();
  const seconds = Math.max(1, Math.round((Date.now() - reasoningStarted) / 1000));
  if (!text) { reasoningEl.remove(); }
  else {
    const body = reasoningEl.querySelector(".reasoning-body") as HTMLElement | null;
    if (body) body.textContent = text;
    const label = reasoningEl.querySelector(".reasoning-label");
    if (label) label.textContent = `Thought for ${seconds}s`;
    reasoningEl.open = false;
    reasoningEl.classList.add("done");
    pushHist({ kind: "thinking", text, seconds });
  }
  reasoningEl = null;
  reasoningBuf = "";
}

function appendReasoningDone(text: string, seconds?: number) {
  if (!text.trim()) return;
  const det = buildReasoningEl(false);
  det.classList.add("done");
  const body = det.querySelector(".reasoning-body") as HTMLElement;
  body.textContent = text;
  const label = det.querySelector(".reasoning-label");
  if (label) label.textContent = seconds ? `Thought for ${seconds}s` : "Thoughts";
  chatEl.appendChild(det);
}

/* ------------------------------------------------------------------ */
/* Thinking indicator                                                  */
/* ------------------------------------------------------------------ */

function showThinking() {
  clearEmpty();
  if (thinkingEl) {
    // Always park thinking AFTER the latest message/tool (never above)
    chatEl.appendChild(thinkingEl);
    return;
  }
  thinkingEl = document.createElement("div");
  thinkingEl.className = "msg assistant thinking";
  thinkingEl.innerHTML =
    `<span class="think-label">Thinking</span>` +
    `<span class="think-dots" aria-hidden="true"><i></i><i></i><i></i></span>`;
  chatEl.appendChild(thinkingEl);
  stickToBottom = true;
  scrollBottom(true);
}

/** Insert thinking immediately after `anchor` so it never floats above the reply. */
function showThinkingAfter(anchor: Element | null) {
  clearEmpty();
  if (!thinkingEl) {
    thinkingEl = document.createElement("div");
    thinkingEl.className = "msg assistant thinking";
    thinkingEl.innerHTML =
      `<span class="think-label">Thinking</span>` +
      `<span class="think-dots" aria-hidden="true"><i></i><i></i><i></i></span>`;
  }
  if (anchor && anchor.parentElement === chatEl) {
    anchor.insertAdjacentElement("afterend", thinkingEl);
  } else {
    chatEl.appendChild(thinkingEl);
  }
  stickToBottom = true;
  scrollBottom(true);
}

function hideThinking() {
  if (thinkingEl) {
    thinkingEl.remove();
    thinkingEl = null;
  }
}

/* ------------------------------------------------------------------ */
/* Approval / question cards                                           */
/* ------------------------------------------------------------------ */

function addImageApprovalCard(callId: string, filename: string, provider: string, reason: string, question: string) {
  clearEmpty();
  const card = document.createElement("section");
  card.className = "card approval image-approval"; card.dataset.pendingInteraction = "1";
  const heading = document.createElement("h4");
  heading.textContent = "🖼  Another look at your image?";
  card.appendChild(heading);
  const intro = document.createElement("p");
  intro.className = "image-approval-intro";
  intro.textContent = `The AI wants to send “${filename}” to ${provider} again. This can use additional vision quota.`;
  card.appendChild(intro);
  for (const [label, text] of [["Why the description isn't enough", reason], ["What it wants to check", question]]) {
    const field = document.createElement("div"); field.className = "image-approval-field";
    const title = document.createElement("strong"); title.textContent = label;
    const value = document.createElement("p"); value.textContent = text;
    field.append(title, value); card.appendChild(field);
  }
  const actions = document.createElement("div"); actions.className = "card-actions";
  const allow = document.createElement("button"); allow.className = "card-btn"; allow.textContent = "Allow one more look";
  const deny = document.createElement("button"); deny.className = "card-btn danger"; deny.textContent = "Don't send";
  const settle = (approved: boolean) => {
    actions.remove(); card.classList.add("resolved"); delete card.dataset.pendingInteraction; pendingChoice = null;
    const status = document.createElement("div"); status.className = "resolution";
    status.textContent = approved ? "✓ Approved for this question" : "✕ Not sent";
    card.appendChild(status); vscode.postMessage({ type: "approve", callId, approved });
    setBusy(true); showThinking();
  };
  allow.addEventListener("click", () => settle(true)); deny.addEventListener("click", () => settle(false));
  actions.append(allow, deny); card.appendChild(actions); chatEl.appendChild(card); stickToBottom = true; scrollBottom(true);
}

function addApprovalCard(callId: string, name: string, args: string, diff?: string) {
  clearEmpty();
  hideThinking();
  const card = document.createElement("div");
  card.className = "card approval";
  card.dataset.callId = callId; card.dataset.pendingInteraction = "1";
  let pathLabel = "";
  try {
    const o = JSON.parse(args);
    if (o.path) pathLabel = String(o.path);
  } catch {
    /* */
  }
  const pretty = (() => {
    try {
      return JSON.stringify(JSON.parse(args), null, 2);
    } catch {
      return args;
    }
  })();

  // Prefer a clean −/+ line diff; fall back to path + collapsed raw args only.
  const diffHtml = diff
    ? `<div class="diff-legend"><span class="del">− removed</span><span class="add">+ added</span>${pathLabel ? `<span class="diff-path">${escapeHtml(pathLabel)}</span>` : ""}</div>` +
      `<div class="diff">${diff
        .split("\n")
        .map((l) =>
          l.startsWith("- ")
            ? `<span class="del">${escapeHtml(l)}</span>`
            : l.startsWith("+ ")
              ? `<span class="add">${escapeHtml(l)}</span>`
              : escapeHtml(l)
        )
        .join("\n")}</div>`
    : `<div class="diff-legend">${pathLabel ? `<span class="diff-path">${escapeHtml(pathLabel)}</span>` : ""}</div>` +
      `<div class="diff muted-diff">${escapeHtml(pretty.slice(0, 1200))}${pretty.length > 1200 ? "\n…" : ""}</div>`;

  card.innerHTML =
    `<h4>⏳ Action approval · <code>${escapeHtml(name)}</code></h4>` +
    diffHtml +
    `<details class="raw-args"><summary>Raw args</summary><div class="diff">${escapeHtml(pretty)}</div></details>` +
    `<div class="card-actions">` +
    `<button class="card-btn" data-approve="1">Approve</button>` +
    `<button class="card-btn danger" data-reject="1">Reject</button>` +
    `</div>`;

  const settle = (approved: boolean) => {
    // Keep the card in the transcript — just lock it in place
    delete card.dataset.pendingInteraction; card.classList.add("resolved");
    card.querySelector(".card-actions")?.remove();
    card.querySelector(".raw-args")?.remove();
    const tag = document.createElement("div");
    tag.className = "resolution";
    tag.textContent = approved ? "✓ Approved" : "✕ Rejected";
    card.appendChild(tag);
    pendingChoice = null;
    vscode.postMessage({ type: "approve", callId, approved });
    setBusy(true);
    showThinking();
  };
  card.querySelector("[data-approve]")!.addEventListener("click", () => settle(true));
  card.querySelector("[data-reject]")!.addEventListener("click", () => settle(false));
  chatEl.appendChild(card);
  stickToBottom = true;
  scrollBottom(true);
}

/* ------------------------------------------------------------------ */
/* Plan cards (Build mode: research → plan → approval → act)           */
/* ------------------------------------------------------------------ */

const PLAN_STATUS_LABEL: Record<PlanCardStatus, string> = {
  read: "Read-only · continuing",
  auto: "Auto-approved · continuing",
  pending: "Waiting for your approval",
  approved: "✓ Approved",
  changes: "✎ Changes requested",
  rejected: "✕ Rejected",
  cancelled: "Cancelled or interrupted",
};

function setPlanStatus(card: HTMLElement, status: PlanCardStatus, feedback?: string) {
  card.dataset.status = status;
  const badge = card.querySelector(".plan-status");
  if (badge) { badge.className = `plan-status ${status}`; badge.textContent = PLAN_STATUS_LABEL[status]; }
  card.querySelector(".plan-feedback")?.remove();
  if (feedback) {
    const fb = document.createElement("div"); fb.className = "plan-feedback";
    const label = document.createElement("span"); label.className = "answer-label"; label.textContent = "Your changes";
    fb.append(label, document.createTextNode(" " + feedback));
    card.appendChild(fb);
  }
  if (status !== "pending") { card.classList.add("resolved"); delete card.dataset.pendingInteraction; card.querySelector(".plan-decide")?.remove(); }
}

function buildPlanCard(plan: PlanData, status: PlanCardStatus, feedback?: string, onDecide?: (approved: boolean, feedback?: string) => void): HTMLElement {
  const card = document.createElement("section");
  card.className = "card plan-card";
  const head = document.createElement("div"); head.className = "plan-head";
  const title = document.createElement("h4"); title.textContent = plan.files.length ? "📋 Plan" : "🔎 Plan (read-only)";
  const badge = document.createElement("span"); badge.className = "plan-status";
  head.append(title, badge); card.appendChild(head);

  const summary = document.createElement("div"); summary.className = "plan-summary md";
  summary.innerHTML = renderMarkdown(plan.summary); card.appendChild(summary);

  const ol = document.createElement("ol"); ol.className = "plan-steps md";
  for (const step of plan.steps) { const li = document.createElement("li"); li.innerHTML = renderMarkdown(step).replace(/^<p>|<\/p>\s*$/g, ""); ol.appendChild(li); }
  card.appendChild(ol);

  if (plan.files.length) {
    const files = document.createElement("div"); files.className = "plan-files";
    const label = document.createElement("span"); label.className = "plan-label"; label.textContent = "Files to change";
    files.appendChild(label);
    for (const f of plan.files) { const chip = document.createElement("code"); chip.className = "plan-file"; chip.textContent = f; files.appendChild(chip); }
    card.appendChild(files);
  }
  if (plan.verification) {
    const v = document.createElement("div"); v.className = "plan-verify";
    const label = document.createElement("span"); label.className = "plan-label"; label.textContent = "Check";
    v.append(label, document.createTextNode(" " + plan.verification)); card.appendChild(v);
  }

  if (status === "pending" && onDecide) {
    card.dataset.pendingInteraction = "1";
    const box = document.createElement("div"); box.className = "plan-decide";
    const actions = document.createElement("div"); actions.className = "card-actions";
    const approve = document.createElement("button"); approve.type = "button"; approve.className = "card-btn"; approve.textContent = "Approve & start";
    const reject = document.createElement("button"); reject.type = "button"; reject.className = "card-btn danger"; reject.textContent = "Reject";
    actions.append(approve, reject);
    const row = document.createElement("div"); row.className = "other-row";
    const inp = document.createElement("input"); inp.type = "text"; inp.placeholder = "Request changes to the plan…";
    const go = document.createElement("button"); go.type = "button"; go.className = "card-btn secondary"; go.textContent = "Send changes";
    row.append(inp, go);
    box.append(actions, row); card.appendChild(box);
    const decide = (approved: boolean, fb?: string) => {
      setPlanStatus(card, approved ? "approved" : fb ? "changes" : "rejected", fb);
      onDecide(approved, fb);
    };
    approve.addEventListener("click", () => decide(true));
    reject.addEventListener("click", () => decide(false));
    const sendChanges = () => { const v = inp.value.trim(); if (v) decide(false, v); else inp.focus(); };
    go.addEventListener("click", sendChanges);
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sendChanges(); } });
  }
  setPlanStatus(card, status, feedback);
  return card;
}

function addPlanProposal(callId: string, plan: PlanData, status: "read" | "auto" | "pending") {
  clearEmpty();
  finishReadGroup();
  finishReasoning();
  const data: PlanData = { summary: plan.summary, steps: plan.steps, files: plan.files, ...(plan.verification ? { verification: plan.verification } : {}) };
  if (status !== "pending") {
    const card = buildPlanCard(data, status);
    chatEl.appendChild(card);
    pushHist({ kind: "plan", ...data, status });
    showThinkingAfter(card);
    return;
  }
  hideThinking();
  pendingChoice = "interaction"; setBusy(true);
  pendingPlan = { data };
  const card = buildPlanCard(data, "pending", undefined, (approved, feedback) => {
    pendingChoice = null; pendingPlan = null;
    vscode.postMessage({ type: "planDecision", callId, approved, ...(feedback ? { feedback } : {}) });
    pushHist({ kind: "plan", ...data, status: approved ? "approved" : feedback ? "changes" : "rejected", ...(feedback ? { feedback } : {}) });
    setBusy(true);
    showThinkingAfter(card);
  });
  chatEl.appendChild(card);
  stickToBottom = true;
  scrollBottom(true);
}

/** Build a question card. When `answered`, it stays in the transcript with the reply. */
function buildQuestionCard(
  question: string,
  options: string[] | undefined,
  answerText: string | undefined,
  onAnswer?: (a: string) => void
): HTMLElement {
  const card = document.createElement("div");
  card.className = "card question" + (answerText ? " resolved" : "");
  card.innerHTML = `<h4>❓ Question</h4><div class="question-text">${escapeHtml(question)}</div>`;

  if (answerText) {
    const ans = document.createElement("div");
    ans.className = "answer-line";
    ans.innerHTML = `<span class="answer-label">You answered</span> ${escapeHtml(answerText)}`;
    card.appendChild(ans);
    return card;
  }

  const actions = document.createElement("div");
  actions.className = "card-actions";

  const answer = (a: string) => {
    // Persist in place — do NOT remove the card
    card.classList.add("resolved");
    actions.remove();
    otherRow.remove();
    const ans = document.createElement("div");
    ans.className = "answer-line";
    ans.innerHTML = `<span class="answer-label">You answered</span> ${escapeHtml(a)}`;
    card.appendChild(ans);
    onAnswer?.(a);
  };

  for (const opt of options ?? []) {
    const b = document.createElement("button");
    b.className = "card-btn secondary";
    b.textContent = opt;
    b.addEventListener("click", () => answer(opt));
    actions.appendChild(b);
  }

  const otherRow = document.createElement("div");
  otherRow.className = "other-row";
  const inp = document.createElement("input");
  inp.type = "text";
  inp.placeholder = "Other…";
  const go = document.createElement("button");
  go.className = "card-btn";
  go.textContent = "Send";
  const sendOther = () => {
    const v = inp.value.trim();
    if (v) answer(v);
  };
  go.addEventListener("click", sendOther);
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      sendOther();
    }
  });
  otherRow.appendChild(inp);
  otherRow.appendChild(go);

  card.appendChild(actions);
  card.appendChild(otherRow);
  // Defer focus so caller can append first
  queueMicrotask(() => inp.focus());
  return card;
}

function addQuestionCard(callId: string, question: string, options?: string[]) {
  clearEmpty();
  hideThinking();
  const card = buildQuestionCard(question, options, undefined, (a) => {
    pendingChoice = null; delete card.dataset.pendingInteraction;
    vscode.postMessage({ type: "answer", callId, answer: a });
    // Record the answered question so it survives reloads
    pushHist({ kind: "question", question, options, answer: a });
    setBusy(true);
    showThinking();
  });
  card.dataset.pendingInteraction = "1";
  chatEl.appendChild(card);
  stickToBottom = true;
  scrollBottom(true);
}

function appendQuestionDone(question: string, options?: string[], answer?: string, record = true) {
  clearEmpty();
  const card = buildQuestionCard(question, options, answer);
  chatEl.appendChild(card);
  scrollBottom();
  if (record) pushHist({ kind: "question", question, options, answer });
}

/* ------------------------------------------------------------------ */
/* Attachments UI                                                      */
/* ------------------------------------------------------------------ */

function renderAttachments() {
  if (!attachments.length) {
    attachmentsEl.hidden = true;
    attachmentsEl.innerHTML = "";
    return;
  }
  attachmentsEl.hidden = false;
  attachmentsEl.innerHTML = "";
  attachments.forEach((a, i) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    const label = document.createElement("span");
    label.textContent = (a.selection ? "§ " : "📎 ") + a.name;
    const rm = document.createElement("button");
    rm.className = "rm";
    rm.textContent = "×";
    rm.title = "Remove";
    rm.addEventListener("click", () => {
      attachments.splice(i, 1);
      renderAttachments();
    });
    chip.appendChild(label);
    chip.appendChild(rm);
    attachmentsEl.appendChild(chip);
  });
}

function addAttachment(a: Attachment) {
  const existing = attachments.findIndex((x) => x.path === a.path && x.name === a.name);
  if (existing >= 0) attachments[existing] = a;
  else attachments.push(a);
  renderAttachments();
}

function extractMentions(text: string): string[] {
  const re = /@([\w./\\-]+\.[\w]+)/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

/* ------------------------------------------------------------------ */
/* Busy / Send ↔ Stop                                                  */
/* ------------------------------------------------------------------ */

function updateSendButton() {
  const sendIcon = document.getElementById("send-icon");
  const stopIcon = document.getElementById("stop-icon");
  // SVG elements do not implement HTMLElement.hidden; set the real attribute.
  sendIcon?.toggleAttribute("hidden", busy);
  stopIcon?.toggleAttribute("hidden", !busy);
  sendBtn.classList.toggle("stop-mode", busy);
  sendBtn.disabled = !busy && (!!pendingChoice || !inputEl.value.trim());
  sendBtn.title = busy ? "Stop generating" : sendBtn.disabled ? "Enter a message to send" : "Send (Enter)";
  sendBtn.setAttribute("aria-label", busy ? "Stop generating" : "Send");
}

function setBusy(b: boolean) {
  busy = b;
  modeSel.disabled = b || !!pendingChoice;
  inputEl.disabled = b || !!pendingChoice;
  hintEl.textContent = pendingChoice ? "Please answer the card above first." : b ? "Generating…" : "";
  if (!b) hideThinking();
  updateSendButton();
  updatePlanButtons();
}

/* ------------------------------------------------------------------ */
/* Send                                                                */
/* ------------------------------------------------------------------ */

async function send() {
  const text = inputEl.value.trim();
  if (!text || busy || pendingChoice) return;

  const mentions = extractMentions(text);
  if (mentions.length) {
    hintEl.textContent = `Mentions: ${mentions.join(", ")} — 📎 attaches full file content`;
    setTimeout(() => {
      if (!busy) hintEl.textContent = "";
    }, 4000);
  }

  document.getElementById("draft-plan-card")?.remove();
  document.getElementById("plan-approval-card")?.remove();
  vscode.postMessage({
    type: "send",
    text,
    attachments: [...attachments],
    model,
  });

  inputEl.value = "";
  autoGrow();
  attachments = [];
  renderAttachments();
  setBusy(true);
  stickToBottom = true;
  // Thinking is inserted after the user message once it arrives (not before)
}

function autoGrow() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + "px";
}

/* ------------------------------------------------------------------ */
/* Drag & drop files                                                   */
/* ------------------------------------------------------------------ */

let dragDepth = 0;

composer.addEventListener("dragenter", (e) => {
  e.preventDefault();
  e.stopPropagation();
  dragDepth++;
  dropOverlay.hidden = false;
  composer.classList.add("drag-over");
});

composer.addEventListener("dragover", (e) => {
  e.preventDefault();
  e.stopPropagation();
  // Allow drop
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
});

composer.addEventListener("dragleave", (e) => {
  e.preventDefault();
  e.stopPropagation();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    dropOverlay.hidden = true;
    composer.classList.remove("drag-over");
  }
});

composer.addEventListener("drop", (e) => {
  e.preventDefault();
  e.stopPropagation();
  dragDepth = 0;
  dropOverlay.hidden = true;
  composer.classList.remove("drag-over");

  const files = e.dataTransfer?.files;
  if (!files?.length) return;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    // VS Code / Electron exposes file.path on dropped File objects
    const anyF = f as any;
    if (typeof anyF.path === "string" && anyF.path) {
      vscode.postMessage({ type: "attachDropped", path: anyF.path });
    } else {
      // Identify image bytes, not only extension or a potentially missing browser MIME type.
      if (f.size > 5 * 1024 * 1024) { hintEl.textContent = `${f.name}: too large (5MB maximum)`; continue; }
      void f.arrayBuffer().then(buffer => {
        const bytes = new Uint8Array(buffer);
        const ascii = (start: number, n: number) => String.fromCharCode(...bytes.slice(start, start + n));
        const mime = bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v, i) => bytes[i] === v) ? "image/png"
          : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? "image/jpeg"
          : ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP" ? "image/webp"
          : /^GIF8[79]a$/.test(ascii(0, 6)) ? "image/gif" : null;
        if (mime) {
          const reader = new FileReader(); reader.onload = () => addAttachment({ name: f.name, content: String(reader.result || ""), kind: "image" });
          reader.readAsDataURL(new Blob([buffer], { type: mime })); return;
        }
        if (f.size > 2 * 1024 * 1024) { hintEl.textContent = `${f.name}: text file too large (2MB maximum)`; return; }
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error("binary");
          addAttachment({ name: f.name, content: text, kind: "text" });
        } catch { hintEl.textContent = `${f.name}: unsupported binary file; attach UTF-8 text or a supported image`; }
      }).catch(() => { hintEl.textContent = `${f.name}: could not read attachment`; });
    }
  }
});

/* ------------------------------------------------------------------ */
/* Wire controls                                                       */
/* ------------------------------------------------------------------ */

sendBtn.addEventListener("click", () => {
  if (busy) {
    vscode.postMessage({ type: "stop" });
    hintEl.textContent = "Stopping…";
    sendBtn.disabled = true;
  } else {
    void send();
  }
});

clearBtn.addEventListener("click", () => {
  flushPersist();
  vscode.postMessage({ type: "clear" });
});
historyBtn.addEventListener("click", () => {
  const opening = historyPanel.hidden;
  historyPanel.hidden = !opening;
  if (opening) { flushPersist(); vscode.postMessage({ type: "listChats" }); }
});
historyCloseBtn.addEventListener("click", () => { historyPanel.hidden = true; });

attachBtn.addEventListener("click", () => {
  vscode.postMessage({ type: "attachActiveFile" });
});
imageBtn.addEventListener("click", () => vscode.postMessage({ type: "attachImage" }));
autoShellBtn.addEventListener("click", () => vscode.postMessage({ type: "toggleAutoShell" }));
autoPlansBtn.addEventListener("click", () => vscode.postMessage({ type: "toggleAutoPlans" }));

modelSel.addEventListener("change", () => {
  model = modelSel.value as GatewayModel;
  vscode.postMessage({ type: "setModel", model });
  schedulePersist();
});

modeSel.addEventListener("change", () => {
  mode = modeSel.value as GatewayMode;
  vscode.postMessage({ type: "setMode", mode });
  updatePlanButtons();
  schedulePersist();
});

// Enter = send · Shift+Enter = newline
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!busy) void send();
  }
});

inputEl.addEventListener("input", () => { autoGrow(); updateSendButton(); });

/** Keep jump button clear of the composer height. */
function syncJumpOffset() {
  document.documentElement.style.setProperty("--composer-h", `${composer.offsetHeight}px`);
}
window.addEventListener("resize", syncJumpOffset);
new ResizeObserver(syncJumpOffset).observe(composer);
syncJumpOffset();

/* ------------------------------------------------------------------ */
/* Host → webview                                                      */
/* ------------------------------------------------------------------ */

window.addEventListener("message", (event: MessageEvent<ToWebview>) => {
  const msg = event.data;
  switch (msg.type) {
    case "init":
      mode = msg.mode;
      model = msg.model;
      gatewayUrl = msg.gatewayUrl;
      modeSel.value = mode;
      modelSel.value = model;
      statusText.textContent = msg.hasWorkspace
        ? `${msg.rootName || "workspace"} · ${gatewayUrl}`
        : "No workspace open";
      if (!msg.hasWorkspace) addError("Open a workspace folder to use the agent.");
      break;

    case "health":
      statusDot.className = `dot ${msg.ok ? "on" : "off"}`;
      statusDot.title = msg.ok ? "Gateway online" : "Gateway offline";
      if (msg.ok) {
        if (!statusText.textContent?.trim() || statusText.textContent.startsWith("Gateway")) {
          statusText.textContent = `Gateway online · ${gatewayUrl}`;
        }
      } else {
        statusText.textContent = `Gateway offline · ${gatewayUrl}`;
      }
      break;

    case "state":
      mode = msg.mode;
      modeSel.value = mode;
      updatePlanButtons();
      break;

    case "model":
      model = msg.model;
      modelSel.value = model;
      break;

    case "draftPlan": {
      pendingChoice = "plan"; setBusy(busy);
      clearEmpty();
      document.getElementById("draft-plan-card")?.remove();
      if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = undefined; }
      document.getElementById("plan-approval-card")?.remove();
      const card = document.createElement("section");
      card.id = "draft-plan-card"; card.className = "card approval plan-question";
      const title = document.createElement("h4"); title.textContent = "Draft plan";
      const draft = document.createElement("div"); draft.className = "plan-draft-text"; draft.textContent = msg.draft;
      const question = document.createElement("p"); question.textContent = "Would you like me to finalize this plan?";
      const actions = document.createElement("div"); actions.className = "card-actions";
      const yes = document.createElement("button"); yes.type = "button"; yes.className = "card-btn"; yes.textContent = "Yes, finalize";
      const later = document.createElement("button"); later.type = "button"; later.className = "card-btn secondary"; later.textContent = "Keep discussing";
      yes.addEventListener("click", () => {
        if (busy || mode !== "plan") return;
        pendingChoice = null; actions.remove(); question.textContent = "Finalizing selected.";
        vscode.postMessage({ type: "finalizePlan", model }); setBusy(true);
      });
      later.addEventListener("click", () => { if (busy || discussInFlight) return; discussInFlight = true; yes.disabled = later.disabled = true; question.textContent = "Preparing discussion…"; vscode.postMessage({ type: "discussPlan" }); });
      actions.append(yes, later); card.append(title, draft, question, actions); chatEl.appendChild(card); scrollBottom(true);
      break;
    }

    case "planFinalizing":
      addSystemNote("Finalizing plan…");
      break;

    case "planReady": {
      pendingChoice = "plan"; setBusy(busy);
      setFinalizedPlan(msg.plan); resetProgress(msg.plan);
      addSystemNote(msg.paused ? "Plan paused. Review any partial changes before deciding whether to retry the current stage." : "Plan finalized. Please review it before deciding whether to start.");
      clearEmpty();
      if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = undefined; }
      document.getElementById("plan-approval-card")?.remove();
      const card = document.createElement("section"); card.id = "plan-approval-card"; card.className = "card approval plan-question";
      try {
        const plan = JSON.parse(msg.plan);
        const heading = document.createElement("h4"); heading.textContent = String(plan.title || "Finalized plan"); card.appendChild(heading);
        if (Array.isArray(plan.stages)) plan.stages.forEach((stage: any, index: number) => {
          const part = document.createElement("div"); part.className = "plan-stage";
          const name = document.createElement("strong"); name.textContent = `Stage ${index + 1} · ${String(stage.group || "")}`;
          const files = document.createElement("div"); files.className = "plan-files"; files.textContent = `Files: ${Array.isArray(stage.files) ? stage.files.join(", ") : ""}`;
          const prompt = document.createElement("div"); prompt.className = "plan-draft-text"; prompt.textContent = String(stage.prompt || "");
          part.append(name, files, prompt); card.appendChild(part);
        });
      } catch {
        const text = document.createElement("p"); text.textContent = "Plan could not be displayed. Do not start. You may keep all changes and discuss instead.";
        const actions = document.createElement("div"); actions.className = "card-actions";
        const keep = document.createElement("button"); keep.className = "card-btn danger"; keep.textContent = "Keep changes and discuss";
        keep.addEventListener("click", () => { if (busy || discussInFlight) return; discussInFlight = true; keep.disabled = true; vscode.postMessage({ type: "discussPlan", keepChanges: true }); });
        actions.appendChild(keep); card.append(text, actions); chatEl.appendChild(card); break;
      }
      const question = document.createElement("p"); question.textContent = msg.paused ? "The plan is paused. Resume will first undo safely tracked partial edits, then retry this stage from the beginning. Continue?" : "Approve this plan and start its stages?";
      const actions = document.createElement("div"); actions.className = "card-actions";
      const approve = document.createElement("button"); approve.type = "button"; approve.className = "card-btn"; approve.textContent = msg.paused ? "Resume plan" : "Approve and start";
      const later = document.createElement("button"); later.type = "button"; later.className = "card-btn secondary"; later.textContent = msg.paused ? "Discuss instead" : "Not yet";
      const cooldown = document.createElement("p");
      const updateCooldown = () => {
        if (!card.isConnected && resumeTimer) { clearInterval(resumeTimer); resumeTimer = undefined; return; }
        const seconds = Math.max(0, Math.ceil(((msg.resumeNotBefore || 0) - Date.now()) / 1000));
        approve.disabled = seconds > 0 || discussInFlight;
        cooldown.textContent = seconds ? `Rate limit reached. Wait ${seconds}s before resuming; some provider limits may last longer than one minute.` : "";
        if (!seconds && resumeTimer) { clearInterval(resumeTimer); resumeTimer = undefined; }
      };
      approve.addEventListener("click", () => { if (busy || !finalizedPlan || Date.now() < (msg.resumeNotBefore || 0)) return; pendingChoice = null; actions.remove(); question.textContent = msg.paused ? "Approved — checking partial edits before retrying." : "Approved — starting stages."; vscode.postMessage({ type: "executePlan", model }); setBusy(true); showThinking(); });
      later.addEventListener("click", () => {
        if (busy || discussInFlight) return;
        discussInFlight = true; approve.disabled = later.disabled = true;
        question.textContent = msg.paused ? "Checking and undoing safe partial edits…" : "Preparing discussion…";
        vscode.postMessage({ type: "discussPlan" });
      });
      actions.append(approve, later); card.append(question, cooldown, actions); chatEl.appendChild(card);
      updateCooldown();
      if ((msg.resumeNotBefore || 0) > Date.now()) resumeTimer = setInterval(updateCooldown, 1000);
      showProgress(msg.paused ? "Paused · awaiting your decision" : "Awaiting your decision"); scrollBottom(true);
      break;
    }

    case "discussPlanResult": {
      discussInFlight = false;
      const card = document.getElementById("plan-approval-card") || document.getElementById("draft-plan-card");
      if (msg.ok) {
        pendingChoice = null; setFinalizedPlan(null);
        card?.querySelector(".card-actions")?.remove();
        const question = card?.querySelector("p"); if (question) question.textContent = `${msg.message} What would you like to change or discuss?`;
        addSystemNote(msg.message); setBusy(false); inputEl.focus();
      } else {
        const question = card?.querySelector("p"); if (question) question.textContent = msg.message;
        const actions = card?.querySelector(".card-actions");
        actions?.querySelectorAll<HTMLButtonElement>("button").forEach(b => { b.disabled = false; });
        if (resumeTimer) { const resume = actions?.querySelector<HTMLButtonElement>("button"); if (resume) resume.disabled = true; }
        if (actions && !actions.querySelector("[data-keep-partial]")) {
          const keep = document.createElement("button"); keep.type = "button"; keep.className = "card-btn danger"; keep.dataset.keepPartial = "1"; keep.textContent = "Keep changes and discuss";
          keep.addEventListener("click", () => { if (discussInFlight) return; discussInFlight = true; actions.querySelectorAll<HTMLButtonElement>("button").forEach(b => { b.disabled = true; }); vscode.postMessage({ type: "discussPlan", keepChanges: true }); });
          actions.appendChild(keep);
        }
        setBusy(false);
      }
      break;
    }

    case "planCleared":
      if (pendingChoice === "plan") { pendingChoice = null; setBusy(busy); }
      if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = undefined; }
      document.getElementById("plan-approval-card")?.remove();
      setFinalizedPlan(null);
      break;

    case "planPolicy":
      autoPlansBtn.textContent = msg.enabled ? "Plans: auto" : "Plans: ask";
      autoPlansBtn.setAttribute("aria-pressed", String(msg.enabled));
      autoPlansBtn.title = msg.enabled
        ? "Plans are shown and carried out immediately. Click so plans that edit files wait for your approval."
        : "Plans that edit files wait for your approval (read-only plans always continue). Click to auto-approve plans.";
      break;

    case "shellPolicy":
      autoShellBtn.textContent = msg.enabled ? "⚠ Auto shell ON" : "Auto shell OFF";
      autoShellBtn.setAttribute("aria-pressed", String(msg.enabled));
      autoShellBtn.title = msg.enabled ? "Automatic shell commands ON in trusted Build mode and approved stages; Plan and final review remain read-only. Click to disable." : "Automatic shell commands OFF. Click to enable with confirmation.";
      break;

    case "stageProgress": {
      clearEmpty();
      const label: Record<string, string> = { working: "Working", editing: "Editing", checking: "Checking", completed: "Completed", waiting: "Waiting for you", review: "Final review", paused: "Paused", finished: "Finished" };
      if (msg.stage >= 1 && msg.stage <= progressStages.length && !["review", "finished"].includes(msg.phase)) progressStages[msg.stage - 1].status = label[msg.phase] || msg.phase;
      showProgress(msg.phase === "review" || msg.phase === "finished" ? label[msg.phase] : `Stage ${msg.stage || "–"} of ${msg.total} · ${label[msg.phase] || msg.phase}`, msg.detail);
      scrollBottom();
      break;
    }

    case "planFinished":
      addSystemNote("All stages completed and the final AI integration review passed. Review the changes and run any project-specific tests before relying on them.");
      break;

    case "chatStart":
      break;

    case "userMessage": {
      appendUser(msg.text, msg.attachments);
      // Thinking goes UNDER the user message, not above it
      const last = chatEl.querySelector(".msg.user:last-of-type") ?? chatEl.lastElementChild;
      showThinkingAfter(last);
      break;
    }

    case "thinkingDelta":
      appendReasoningDelta(msg.text);
      break;

    case "thinkingDone":
      finishReasoning();
      break;

    case "assistantDelta":
      if (msg.text.trim()) { finishReasoning(); finishReadGroup(); }
      hideThinking();
      // Keep reply-space until chatEnd so the reply fills the gap without jumping
      ensureAssistantEl();
      assistantBuf += msg.text;
      scheduleAssistantRender();
      break;

    case "assistantDone":
      finishReasoning();
      finishAssistant();
      break;

    case "toolStart":
      finishReasoning();
      startGroupedTool(msg.callId, msg.name, msg.args);
      break;

    case "toolEnd":
      finishGroupedTool(msg.callId, msg.name, msg.ok, msg.summary);
      schedulePersist();
      break;

    case "imageApprovalRequest":
      pendingChoice = "interaction"; setBusy(true);
      hideThinking();
      addImageApprovalCard(msg.callId, msg.filename, msg.provider, msg.reason, msg.question);
      break;

    case "approvalRequest":
      pendingChoice = "interaction"; setBusy(true);
      addApprovalCard(msg.callId, msg.name, msg.args, msg.diff);
      break;

    case "planProposal":
      addPlanProposal(msg.callId, msg, msg.status);
      break;

    case "questionRequest":
      pendingChoice = "interaction"; setBusy(true);
      hideThinking();
      addQuestionCard(msg.callId, msg.question, msg.options);
      break;

    case "chatEnd":
      finishReadGroup();
      if (pendingPlan) {
        pushHist({ kind: "plan", ...pendingPlan.data, status: "cancelled" });
        chatEl.querySelectorAll<HTMLElement>(".plan-card[data-pending-interaction]").forEach(card => setPlanStatus(card, "cancelled"));
        pendingPlan = null;
      }
      if (pendingChoice === "interaction") {
        pendingChoice = null;
        chatEl.querySelectorAll<HTMLElement>("[data-pending-interaction]").forEach(card => {
          delete card.dataset.pendingInteraction; card.classList.add("resolved");
          card.querySelector(".card-actions")?.remove(); card.querySelector(".other-row")?.remove();
          const note = document.createElement("div"); note.className = "resolution"; note.textContent = "Cancelled or interrupted."; card.appendChild(note);
        });
      }
      hideThinking();
      finishReasoning();
      finishAssistant();
      setBusy(false);
      if (msg.error) addError(msg.error);
      clearReplySpace();
      stickToBottom = true;
      scrollBottom(true);
      break;

    case "clear":
      readGroup = null; progressPlan = ""; progressStages = []; discussInFlight = false;
      pendingChoice = null; setBusy(false);
      flushPersist();
      currentChatId = "";
      chatEl.innerHTML = "";
      reasoningEl = null; reasoningBuf = "";
      assistantEl = null;
      assistantBuf = "";
      emptyShown = false;
      thinkingEl = null;
      clearReplySpace();
      history = [];
      finalizedPlan = null;
      vscode.setState({ history: [], model, mode, finalizedPlan: null });
      updatePlanButtons();
      showEmpty();
      break;

    case "attachedFile":
      addAttachment({
        name: msg.name,
        path: msg.path,
        content: msg.preview,
        selection: msg.selection,
        kind: msg.kind,
      });
      break;

    case "busy":
      setBusy(msg.busy);
      if (msg.busy) showThinking();
      break;

    case "chatLoaded":
      readGroup = null; progressPlan = ""; progressStages = []; discussInFlight = false;
      pendingChoice = null; setBusy(false);
      if (currentChatId && currentChatId !== msg.id) flushPersist();
      currentChatId = msg.id;
      history = Array.isArray(msg.entries) ? msg.entries : [];
      finalizedPlan = null;
      attachments = []; renderAttachments();
      inputEl.value = ""; autoGrow(); updateSendButton();
      renderHistory(history);
      historyPanel.hidden = true;
      vscode.setState({ history, model, mode, finalizedPlan, currentChatId });
      break;

    case "chatList": {
      historyList.innerHTML = "";
      if (!msg.chats.length) {
        const empty = document.createElement("p"); empty.className = "history-empty"; empty.textContent = "No saved conversations yet."; historyList.appendChild(empty);
      }
      if (msg.legacyAvailable) {
        const legacy = document.createElement("button"); legacy.type = "button"; legacy.className = "legacy-import";
        legacy.textContent = "Import previous transcript";
        legacy.title = "Import the last transcript saved by an older version";
        legacy.addEventListener("click", () => { flushPersist(); vscode.postMessage({ type: "importLegacy" }); });
        historyList.appendChild(legacy);
      }
      for (const item of msg.chats) {
        const row = document.createElement("div"); row.className = "history-row" + (item.id === msg.activeId ? " active" : "");
        const open = document.createElement("button"); open.type = "button"; open.className = "history-open";
        const title = document.createElement("strong"); title.textContent = item.title;
        const meta = document.createElement("span"); meta.textContent = new Date(item.updatedAt).toLocaleString() + (item.id === msg.activeId ? " · Current" : "");
        open.append(title, meta); open.addEventListener("click", () => { flushPersist(); vscode.postMessage({ type: "openChat", id: item.id }); });
        const del = document.createElement("button"); del.type = "button"; del.className = "history-delete"; del.textContent = "×"; del.title = "Delete conversation"; del.setAttribute("aria-label", `Delete ${item.title}`);
        del.addEventListener("click", () => { flushPersist(); vscode.postMessage({ type: "deleteChat", id: item.id }); });
        row.append(open, del); historyList.appendChild(row);
      }
      break;
    }

    case "restoreHistory":
      // Prefer host-saved transcript (survives window reloads)
      if (msg.entries?.length) {
        history = msg.entries;
        renderHistory(history);
        schedulePersist();
      }
      break;
  }
});

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

// The host owns workspace-scoped sessions; do not restore a potentially stale webview transcript.
showEmpty();
updateJumpBtn();
updatePlanButtons();
autoGrow();
updateSendButton();
vscode.postMessage({ type: "ready" });
