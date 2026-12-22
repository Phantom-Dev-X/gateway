/**
 * Kairo webview entry: wires the modules together and routes host messages.
 *
 *   core/   state, DOM helpers, markdown, toast, view switching, host bridge
 *   chat/   transcript (bubbles, thinking, working notes, work log), composer, welcome, replay
 *   cards/  question, terminal, approval and plan cards
 *   views/  toolbar, settings, stage review + execution, files, history
 */
import "./styles/index.css";
import type { ToWebview } from "../shared/protocol";
import { $ } from "./core/dom";
import { state, flushPersist, persistNow } from "./core/state";
import { send, webviewState } from "./core/vscode";
import { toast, muteToasts } from "./core/toast";
import { showView, wireBackButtons, onViewChange, currentView } from "./core/views";
import * as chat from "./chat/conversation";
import { initComposer, addAttachment, clearAttachments, onVoiceState } from "./chat/composer";
import { showWelcome } from "./chat/welcome";
import { onMapProgress, onMapState, openWorkspaceMap } from "./chat/workspaceMap";
import { replay } from "./chat/replay";
import { addQuestionCard, closeOpenQuestions, applyAnswer, discardQuestions } from "./cards/question";
import { addTerminalCard, terminalOutput, terminalEnd, closeOpenTerminals, applyTerminalDecision, discardTerminals, autoApproveTerminal } from "./cards/terminal";
import { addApprovalCard, addImageApprovalCard, approvalResult, closeOpenApprovals, applyApproval, discardApprovals, autoApproveCard } from "./cards/approval";
import { countdownMessage } from "./cards/countdown";
import { reviewResult } from "./cards/review";
import { showTurnReview } from "./cards/turnReview";
import { addPlanProposal, autoApprovePlan, addDraft, closeOpenPlans, draftFinalizing, draftFinalizeFailed, draftDiscussed, applyPlanDecision, discardPlans } from "./cards/plan";
import { initToolbar, renderMode, renderModel, renderBusy, renderHealth, renderActiveModel, renderChatgptState, renderDeepseekAccounts } from "./views/toolbar";
import { openLinkWizard, renderLinkWizardState } from "./views/linkWizard";
import { initSettings, renderPermissions, renderTextSizes, renderSupabase } from "./views/settings";
import { applyInitialTextSizes, applyTextSizes, textSizes } from "./core/textSize";
import { initPlanViews, showStagePlan, clearStagePlan, stageProgress, execLog, endExecution, isExecuting, setStageWorkers, planStarted, planNotStarted, resetPlanViews } from "./views/planViews";
import { initQueue, renderQueue, renderOthersBanner } from "./views/queue";
import { initFiles, renderFiles, openFiles, onChanges, onDiff, refreshIfOpen } from "./views/files";
import { initUsage, renderTaskHeader, renderUsageView, openUsage } from "./views/usage";
import { addTurnFooter, showTaskPrompt, hideTaskPrompt, addRestoreNote, refreshTurnControls, closeRewindMenu } from "./chat/messageActions";
import { addSelfCheck } from "./cards/selfCheck";
import type { TurnView, UsageTotals, UserActionView } from "../shared/protocol";
import { initHistory, renderHistory } from "./views/history";
import { describeTool } from "./chat/toolLabels";

/* ---------------- user actions ---------------- */

/** Tool arguments by call id, so the finished tool entry is saved with its target. */
const toolArgs = new Map<string, string>();

/** The message you sent, drawn at once; the host's echo adopts this row instead of adding another. */
let pendingUser: { row: HTMLElement; text: string } | null = null;

function sendMessage(text: string) {
  hideTaskPrompt();
  closeRewindMenu();
  chat.clearResumeButtons();
  const attachments = [...state.attachments];
  for (const a of attachments) if (a.kind === "image") chat.rememberImage(a.name, a.content);
  // Never make the user wait for a round trip to see their own words.
  pendingUser = { row: chat.addUser(text, attachments, false), text };
  chat.showThinking();
  send({ type: "send", text, attachments, model: state.model });
  clearAttachments();
}

/** Always allowed: a chat that is working keeps working in the background. */
function newSession() {
  // Pressed from the history or settings view, it must come back to the chat it just cleared.
  showView("chatView");
  send({ type: "newChat" });
  syncNewSession();
}

/**
 * The + means "throw this chat away", which is nothing to do on a chat that has not started yet.
 * Grey it out until a message exists, then let the transcript drive it back to life.
 */
function syncNewSession() {
  const btn = $<HTMLButtonElement>("#newSessionBtn");
  if (!btn) return;
  const conv = $("#conversation");
  const started = !!conv && !!conv.querySelector(".msg.user, .userbubble");
  // Off the chat view the + is a way back to a fresh chat, so it stays live there.
  const idle = !started && !state.busy && currentView() === "chatView";
  btn.disabled = idle;
  btn.title = idle ? "This is already a new chat" : "New session";
}

function watchNewSession() {
  const conv = $("#conversation");
  if (conv) new MutationObserver(syncNewSession).observe(conv, { childList: true, subtree: true });
  syncNewSession();
}

/* ---------------- init ---------------- */

function init() {
  const saved = webviewState.get();
  if (saved?.mode) renderMode(saved.mode);
  initToolbar();
  applyInitialTextSizes();
  initSettings();
  initPlanViews();
  initFiles();
  initHistory();
  initUsage();
  initQueue();
  wireBackButtons();
  chat.initScroll();
  initComposer(sendMessage);
  clearStagePlan();

  $("#newSessionBtn").addEventListener("click", newSession);
  $("#settingsBtn").addEventListener("click", () => showView("settingsView"));
  $("#historyBtn").addEventListener("click", () => { send({ type: "listChats" }); renderHistory(); showView("historyView"); });
  $("#moreBtn").addEventListener("click", (e) => { e.stopPropagation(); $("#moreMenu").classList.toggle("open"); });
  $("#moreMenu").addEventListener("click", (e) => {
    const action = (e.target as HTMLElement).closest<HTMLElement>("[data-more]")?.dataset.more;
    $("#moreMenu").classList.remove("open");
    if (action === "files") openFiles();
    else if (action === "usage") openUsage();
    else if (action === "map") openWorkspaceMap();
    else if (action === "settingsJson") send({ type: "openSettingsJson" });
    else if (action === "wrapup") send({ type: "wrapUpChat" });
  });
  onViewChange((id) => {
    if (id === "filesView") renderFiles();
    // The header says where you are: Chats and Settings light up while they are open.
    $("#historyBtn").classList.toggle("view-active", id === "historyView");
    $("#settingsBtn").classList.toggle("view-active", id === "settingsView");
  });

  // File references and code copy buttons anywhere in the conversation.
  document.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    // A link in an answer: VS Code blocks navigation, so without this the click does nothing.
    const anchor = t.closest<HTMLAnchorElement>("a[href]");
    if (anchor) { e.preventDefault(); send({ type: "openLink", url: anchor.getAttribute("href") || "" }); return; }
    const ref = t.closest<HTMLElement>(".fileref");
    if (ref?.dataset.file) { send({ type: "openFile", path: ref.dataset.file, line: ref.dataset.line ? Number(ref.dataset.line) : undefined, endLine: ref.dataset.end ? Number(ref.dataset.end) : undefined }); return; }
    const copy = t.closest<HTMLElement>("[data-copy]");
    if (copy) {
      const box = copy.closest(".code-block, .copy-wrap");
      const code = (box?.querySelector("[data-copy-src]") || box?.querySelector("code"))?.textContent || "";
      const label = copy.dataset.label || (copy.dataset.label = copy.textContent || "Copy");
      void navigator.clipboard.writeText(code).then(() => { copy.textContent = "Copied"; setTimeout(() => (copy.textContent = label), 1200); }, () => { copy.textContent = "Copy failed"; setTimeout(() => (copy.textContent = label), 1500); });
    }
  });
  watchNewSession();
  onViewChange(() => syncNewSession());
  document.addEventListener("pointerdown", (e) => {
    const b = (e.target as HTMLElement | null)?.closest<HTMLElement>("button");
    if (!b || (b as HTMLButtonElement).disabled) return;
    b.classList.remove("tap");
    void b.offsetWidth;   // restart the animation even when pressed twice quickly
    b.classList.add("tap");
    window.setTimeout(() => b.classList.remove("tap"), 320);
  }, true);

  window.addEventListener("beforeunload", flushPersist);
  window.addEventListener("message", (e) => onHost(e.data as ToWebview));
  send({ type: "ready" });
}

/** Turn finished or stopped: close every live element. */
function closeTurn() {
  syncNewSession();
  chat.endTurn();
  closeOpenQuestions();
  closeOpenTerminals();
  closeOpenApprovals();
  closeOpenPlans();
}

function setTurns(turns: TurnView[] | undefined) {
  state.turns = new Map((turns || []).map((t) => [t.id, t]));
}

const zeroUsage = (): UsageTotals => ({ prompt: 0, completion: 0, total: 0, requests: 0, estimated: 0 });

function loadChat(id: string, entries: typeof state.entries, turns?: TurnView[], usage?: UsageTotals) {
  // The cards of the chat on screen until now belong to it (it may still be working in the
  // background): forget them here without recording anything into the chat being opened.
  if (id !== state.chatId) {
    flushPersist(); // save what was drawn in the chat being left before its entries are replaced
    discardQuestions();
    discardTerminals();
    discardApprovals();
    chat.clearDock();
    discardPlans();
    resetPlanViews();
    toolArgs.clear();
    closeRewindMenu();
  }
  chat.setRouteChip(undefined);
  renderActiveModel();
  state.chatId = id;
  state.entries = [...entries];
  state.runFrom = null;
  state.awaitingPlan = false;
  setTurns(turns);
  state.tokens = { ...zeroUsage(), ...(usage || {}) };
  state.lastUsage = null;
  renderTaskHeader();
  hideTaskPrompt();
  chat.clearConversation();
  // The greeting and the workspace-map card are furniture, not the first message: they stay at the
  // top of the chat for its whole life, above whatever was said in it.
  showWelcome();
  if (entries.length) replay(entries, "THIS CHAT SO FAR");
  renderFiles();
  chat.scrollDown(true);
  syncNewSession();
}

/**
 * Draw what a chat did while it was not on screen, exactly as if it had been watched, then save
 * it as normal transcript entries (the host then forgets the played-back events).
 */
function playBack(id: string, events: ToWebview[]) {
  if (!events.length) { state.replayedId = id; persistNow(); return; }
  if (!state.entries.length) chat.clearConversation();
  state.replaying = true;
  muteToasts(true);
  try {
    for (const ev of events) {
      try { onHost(ev); } catch (err) { console.error("Kairo playback:", ev.type, err); }
    }
  } finally {
    state.replaying = false;
    muteToasts(false);
  }
  state.replayedId = id;
  persistNow();
  chat.scrollDown(true);
}

/** A choice the user already made on a card (kept by the host while the chat was not on screen). */
function applyUserAction(a: UserActionView) {
  if (a.kind === "answer") applyAnswer(a.callId, a.answer);
  else if (a.kind === "planDecision") applyPlanDecision(a.callId, a.approved, a.feedback);
  else if (!applyTerminalDecision(a.callId, a.approved, a.scope, a.feedback)) applyApproval(a.callId, a.approved, a.scope, a.feedback);
}


/* ---------------- host → webview ---------------- */

function onHost(msg: ToWebview) {
  switch (msg.type) {
    case "init":
      renderMode(msg.mode);
      renderModel(msg.model);
      renderDeepseekAccounts((msg as any).deepseekAccounts || [], (msg as any).deepseekQueue ?? null);
      renderPermissions(msg.permissions);
      if (msg.textSizes) { applyTextSizes(msg.textSizes); renderTextSizes(textSizes()); }
      state.rootName = msg.rootName;
      state.hasWorkspace = msg.hasWorkspace;
      $("#rootName").textContent = msg.rootName || "no folder open";
      { const dt = document.getElementById("deepthinkToggle") as HTMLInputElement | null; if (dt && msg.deepthink === false) dt.checked = false; }
      { const mt = document.getElementById("metaThinkToggle") as HTMLInputElement | null; if (mt && typeof (msg as any).metaThink === "boolean") mt.checked = (msg as any).metaThink; }
      break;
    case "branch": { const b = $("#branchName"); b.hidden = !msg.branch; b.textContent = msg.branch || ""; break; }
    case "health": renderHealth(msg.ok); break;
    case "state": renderMode(msg.mode); break;
    case "deepseekAccounts": renderDeepseekAccounts(msg.accounts || [], (msg as any).queue ?? null); break;
    case "dsLinkState": renderLinkWizardState(msg); break;
    case "model": renderModel(msg.model); break;
    case "permissions": renderPermissions(msg.permissions); break;
    case "supabaseState": renderSupabase(msg.state); break;
    case "chatgptState": renderChatgptState(msg); break;
    case "textSizes": applyTextSizes(msg.textSizes); renderTextSizes(textSizes()); break;
    case "toast": toast(msg.text); break;
    case "notice": chat.notesDone(); chat.finishAssistant(); chat.addNote(msg.text); if (state.busy) chat.showThinking(msg.caption || "Working"); break;
    case "busy":
      renderBusy(msg.busy);
      if (!msg.busy) chat.hideThinking();
      break;
    case "chatStart": chat.notesEndTurn(); chat.showThinking(); break;
    case "userMessage":
      if (!state.planRunning) {
        hideTaskPrompt();
        if (pendingUser && pendingUser.text === msg.text) {
          chat.finishUserRow(pendingUser.row, msg.text, msg.attachments, msg.turnId);
          pendingUser = null;
        } else {
          chat.addUser(msg.text, msg.attachments, true, msg.turnId);
        }
        chat.showThinking();
      }
      break;
    case "modelInUse":
      chat.setRouteChip(msg.group, msg.label);
      renderActiveModel(msg.group, msg.label);
      break;
    case "usage":
      state.lastUsage = { prompt: msg.prompt, completion: msg.completion, total: msg.total, estimated: msg.estimated, contextWindow: msg.contextWindow, model: msg.model, group: msg.group, cacheRead: msg.cacheRead, cacheWrite: msg.cacheWrite, cost: msg.cost };
      break;
    case "chatUsage":
      state.tokens = { ...zeroUsage(), ...msg.usage };
      renderTaskHeader();
      if ($("#usageView").classList.contains("active")) renderUsageView();
      break;
    case "selfCheck": chat.notesDone(); chat.finishAssistant(); addSelfCheck(msg.check); if (!msg.check.ok) chat.showThinking("Checking"); break;
    case "resumeStart": hideTaskPrompt(); chat.addResume(msg.text, msg.turnId); chat.showThinking(); break;
    case "thinkingDelta": chat.notesDelta(msg.text); break;
    case "thinkingDone": chat.notesDone(); break;
    case "assistantDelta": chat.notesDone(); chat.assistantDelta(msg.text); break;
    case "assistantDone": chat.finishAssistant(); break;
    case "toolStart":
      chat.notesDone();
      toolArgs.set(msg.callId, msg.args);
      chat.toolStart(msg.callId, msg.name, msg.args);
      if (isExecuting()) execLog(describeTool(msg.name, msg.args).label);
      break;
    case "toolEnd": {
      chat.toolEnd(msg.callId, msg.name, msg.ok, msg.summary, toolArgs.get(msg.callId) || "");
      toolArgs.delete(msg.callId);
      if (isExecuting() && !msg.ok) execLog(`${msg.name} failed: ${msg.summary.slice(0, 120)}`, "err");
      if (["edit_file", "write_file", "apply_file_draft", "save_editor_file", "save_image"].includes(msg.name) && msg.ok) renderFiles();
      break;
    }
    case "approvalRequest": chat.notesDone(); chat.hideThinking(); addApprovalCard(msg.callId, msg.kind, msg.name, msg.args, msg.path, msg.supabase, msg.review === "auto"); break;
    case "approvalResult": approvalResult(msg.callId, msg.ok, msg.text); break;
    case "reviewResult": reviewResult(msg); break;
    case "turnReview": showTurnReview(msg.review); break;
    case "approvalCountdown": countdownMessage(msg); break;
    case "autoApproved":
      if (!autoApproveTerminal(msg.callId) && !autoApproveCard(msg.callId)) autoApprovePlan(msg.callId);
      chat.bumpThinking("Continuing");
      break;
    case "imageApprovalRequest": chat.hideThinking(); addImageApprovalCard(msg.callId, msg.filename, msg.provider, msg.reason, msg.question); break;
    case "questionRequest": chat.notesDone(); chat.finishAssistant(); chat.hideThinking(); addQuestionCard(msg.callId, msg.question, msg.options); break;
    case "terminalRequest":
      chat.notesDone(); chat.finishAssistant(); chat.hideThinking();
      addTerminalCard(msg.callId, msg.command, msg.cwd, msg.status, msg.reason);
      if (isExecuting()) execLog(`$ ${msg.command}`);
      break;
    case "terminalOutput": terminalOutput(msg.callId, msg.chunk); break;
    case "terminalEnd": terminalEnd(msg.callId, msg.exitCode, msg.ok); chat.bumpThinking("Working"); break;
    case "planProposal":
      chat.notesDone(); chat.finishAssistant(); chat.hideThinking();
      addPlanProposal(msg.callId, { summary: msg.summary, steps: msg.steps, files: msg.files, verification: msg.verification }, msg.status);
      break;
    case "draftPlan": closeTurn(); addDraft(msg.draft, msg.reviewId); break;
    case "planFinalizing": chat.addNote("Finalizing the plan into stages…"); chat.showThinking("Finalizing"); break;
    case "finalizeFromChat": draftFinalizing(); break;
    case "finalizeFailed": chat.hideThinking(); draftFinalizeFailed(msg.error); break;
    case "replaceAnswer": chat.replaceAnswer(msg.text); break;
    case "planReady": chat.hideThinking(); showStagePlan(msg.plan, msg.paused, msg.resumeNotBefore, state.replaying || !!msg.restore, msg.reviewId, msg.review === "auto"); break;
    case "planStarted": planStarted(msg.plan, state.replaying); break;
    case "planNotStarted": planNotStarted(msg.text); break;
    case "runStart": state.runFrom = { runId: msg.runId, index: state.entries.length }; break;
    case "userAction": applyUserAction(msg.action); break;
    case "queue": state.queue = msg.items; renderQueue(); break;
    case "planCleared": if (!state.planRunning) { clearStagePlan(); state.awaitingPlan = false; } break;
    case "stageProgress": stageProgress(msg.stage, msg.total, msg.phase, msg.detail, msg.model); break;
    case "stageWorkers": setStageWorkers(msg.workers); break;
    case "planFinished":
      endExecution();
      chat.addNote("All stages completed and the final AI review passed. Review the changes and run your checks before relying on them.");
      toast("Plan completed");
      break;
    case "discussPlanResult":
      if (msg.ok && msg.implicit) { state.awaitingPlan = false; clearStagePlan(); draftDiscussed(); }
      else if (msg.ok) { state.awaitingPlan = false; clearStagePlan(); draftDiscussed(); chat.addNote(`${msg.message} What would you like to change?`); $<HTMLTextAreaElement>("#promptInput").focus(); }
      else toast(msg.message);
      break;
    case "chatEnd":
      closeTurn();
      if (state.planRunning) endExecution();
      if (msg.error) chat.addError(msg.error, true, !!msg.resumable && !state.awaitingPlan);
      else if (msg.stopped) chat.addError("Stopped.", true, !!msg.resumable, { stopped: true });
      chat.setRouteChip(undefined);
      renderFiles();
      flushPersist();
      break;
    case "clear":
      closeTurn();
      state.tokens = zeroUsage();
      state.lastUsage = null;
      hideTaskPrompt();
      renderTaskHeader();
      renderActiveModel();
      break;
    case "attachedFile":
      addAttachment({ name: msg.name, path: msg.path, content: msg.preview, selection: msg.selection, kind: msg.kind });
      toast(`Attached ${msg.name}`);
      break;
    case "chatLoaded":
      pendingUser = null;   // that row belongs to the chat we are leaving
      if (typeof msg.askTaskComplete === "boolean") state.askTaskComplete = msg.askTaskComplete;
      renderBusy(false);
      loadChat(msg.id, msg.entries, msg.turns, msg.usage);
      if (msg.replay) playBack(msg.replay.id, msg.replay.events);
      for (const review of msg.turnReviews || []) showTurnReview(review);
      renderBusy(!!msg.busy);
      if (!msg.busy) chat.hideThinking();
      renderQueue();
      renderOthersBanner();
      break;
    case "turns": setTurns(msg.turns); refreshTurnControls(); break;
    case "turnEnd":
      addTurnFooter(msg.turnId, msg.files, true, msg.usage);
      if (msg.files) renderFiles();
      if (msg.askComplete && state.askTaskComplete && !state.busy) showTaskPrompt();
      break;
    case "mapState": onMapState(msg); break;
    case "mapProgress": onMapProgress(msg); break;
    case "restored": addRestoreNote(msg.text, msg.undoCp); refreshIfOpen(); break;
    case "voiceState": onVoiceState(msg); break;
    case "toolImages": chat.addPageImages(msg.title, msg.images); break;
    case "imagesLoaded": chat.onImagesLoaded(msg.key, msg.images); break;
    case "composerFill": {
      const input = $<HTMLTextAreaElement>("#promptInput");
      input.value = msg.text;
      input.dispatchEvent(new Event("input"));
      input.focus();
      break;
    }
    case "changes": onChanges(msg); break;
    case "diff": onDiff(msg); break;
    case "chatList":
      state.chats = msg.chats;
      renderHistory();
      renderOthersBanner();
      break;
  }
}

init();
