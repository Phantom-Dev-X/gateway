import { linkText } from "../core/markdown";
import { $, $$, el, esc, pad2, clockLabel } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { showView } from "../core/views";
import { append } from "../chat/conversation";
import { tellKairoBox } from "../cards/plan";
import { addReview, closeReview } from "../cards/review";
import { MODELS, modelLabel, GatewayModel } from "../../shared/models";
import type { StagePhase, StagePlan, StageWorkers, StageWorker } from "../../shared/protocol";

/* =============== Stage review: one model per stage, then Approve Plan =============== */

let paused = false;
let resumeTimer: ReturnType<typeof setInterval> | undefined;
/** From the gateway: per group, the Groq workers tried first and the main models that take over. */
let workers: StageWorkers | null = null;

export function setStageWorkers(w: StageWorkers) {
  workers = w;
  if (state.plan && $$(".assign-card").length) updateSummary();
}

const shortName = (m: StageWorker) => m.displayName.replace(/^Groq worker:\s*/i, "").replace(/^Groq\s+/i, "");

/** "Groq: GPT-OSS 20B → Qwen 3.8 27B → GPT-OSS 120B · then 12 Haiku main models" for one stage. */
function chainHtml(group: GatewayModel): string {
  const g = workers?.[group];
  if (!g) return "";
  const ready = g.workers.filter((m) => m.ready);
  const mains = g.mains.filter((m) => m.ready).length;
  const label = modelLabel(group);
  const mainText = mains ? `then ${mains} ${esc(label)} main model${mains === 1 ? "" : "s"} if every worker fails` : `no ${esc(label)} main model has a key`;
  if (!ready.length) return `<span class="chain-warn">No Groq worker has a key</span> · ${mains ? `${mains} ${esc(label)} main model${mains === 1 ? "" : "s"} will do this stage` : mainText}`;
  return `<span class="chain-lead">Groq:</span> ${ready.map((m) => esc(shortName(m))).join(" → ")} · ${mainText}`;
}

export function initPlanViews() {
  $("#approvePlanBtn").addEventListener("click", approvePlan);
  $("#cancelExecBtn").addEventListener("click", () => { send({ type: "stop" }); toast("Stopping after the current step…"); });
  $("#execChatBtn").addEventListener("click", () => showView("chatView"));
}

function stageModels(): GatewayModel[] {
  return $$<HTMLSelectElement>(".stage-select").map((s) => s.value as GatewayModel);
}

function updateSummary() {
  const models = stageModels();
  $("#stageFooter").innerHTML = `${models.length} stage${models.length === 1 ? "" : "s"} configured<br><span>${esc(models.map((m) => modelLabel(m).toUpperCase()).join(" → "))}</span>`;
  $$(".assign-card").forEach((card, i) => {
    ($(".assign-name small", card) as HTMLElement).textContent = `Group ${modelLabel(models[i]).toUpperCase()}`;
    const chain = $(".assign-chain", card) as HTMLElement | null;
    if (chain) { chain.innerHTML = chainHtml(models[i]); chain.hidden = !chain.innerHTML; }
  });
}

/** Finalized plan → stage review view (and a chat card that reopens it). */
/** The finalized plan's second opinion (shown on the stage review screen). */
let planReviewId = "";

export function showStagePlan(plan: StagePlan, isPaused = false, resumeNotBefore = 0, noView = false, reviewId?: string, autoReview = false) {
  state.plan = plan;
  state.awaitingPlan = true;
  paused = isPaused;
  const opts = (sel: GatewayModel) => MODELS.filter((m) => m.id !== "META" && m.id !== "CHATGPT").map((m) => `<option value="${m.id}"${m.id === sel ? " selected" : ""}>${esc(m.label.toUpperCase())}</option>`).join("");
  $("#stageBody").innerHTML =
    `<div class="step-banner">${ICON.shield}<div><strong>${isPaused ? "Plan paused" : "Plan finalized for model assignment"}</strong><p>${isPaused ? "Resuming first undoes the tracked partial edits of the interrupted stage, then retries it from the beginning." : "The draft is now split into stages. Each stage has a group by how big and delicate it is: Groq workers carry it out in the order shown, and if they all fail that group's main models take over. Change a group if you like. Nothing has started yet."}</p></div></div>` +
    `<div class="stagehead"><strong>${esc(plan.title)}</strong><span>Run sequentially · ${plan.stages.length} stage${plan.stages.length === 1 ? "" : "s"}</span></div>` +
    plan.stages.map((s, i) => `<div class="assign-card"><div class="assign-top"><span class="assign-num">${pad2(i + 1)}</span><div class="assign-name"><strong>${esc(s.title)}</strong><small></small></div></div><p>${linkText(s.summary || s.prompt.slice(0, 280))}</p><div class="assign-files">${s.files.map(linkText).join(" · ")}</div><div class="assign-bottom"><label for="stageModel${i}">Group</label><select class="stage-select" id="stageModel${i}">${opts(s.group)}</select></div><div class="assign-chain" hidden></div></div>`).join("") +
    `<p class="model-note">Stages run one at a time, in order. The main model wrote the plan; the workers only apply it.</p>` +
    `<div class="welcome-actions"><button class="btn small quiet-btn" id="discussPlanBtn">${isPaused ? "Discuss instead (undo partial edits)" : "Not yet — keep discussing"}</button>${isPaused ? "" : `<button class="btn small" id="tellPlanBtn" title="Type what should change: Kairo revises the plan in one go and shows it again">Tell Kairo…</button>`}</div><div id="tellPlanSlot"></div>`;
  if (planReviewId) closeReview(planReviewId);
  planReviewId = reviewId || "";
  if (reviewId) {
    // Second opinion on the plan: automatic when the setting is on, and the button. "Send fixes"
    // asks Kairo to revise the plan with the findings (like Tell Kairo…).
    const row = $(".welcome-actions", $("#stageBody")) as HTMLElement;
    addReview(reviewId, $("#stageBody") as HTMLElement, (feedback) => {
      if (state.busy) return;
      closeReview(reviewId);
      send({ type: "revisePlan", text: feedback });
      showView("chatView");
    }, autoReview, { actions: row, kind: "plan" });
  }
  $$<HTMLSelectElement>(".stage-select").forEach((s) => s.addEventListener("change", updateSummary));
  $("#discussPlanBtn").addEventListener("click", () => { send({ type: "discussPlan" }); showView("chatView"); });
  // Not offered while paused: a paused stage first needs its partial edits decided (Discuss instead / Resume).
  document.getElementById("tellPlanBtn")?.addEventListener("click", () => {
    const slot = $("#tellPlanSlot");
    if (slot.firstChild) { ($("textarea", slot) as HTMLTextAreaElement).focus(); return; }
    slot.appendChild(tellKairoBox((text) => {
      slot.innerHTML = "";
      send({ type: "revisePlan", text });
      showView("chatView");
    }, () => { slot.innerHTML = ""; }));
    slot.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
  const btn = $<HTMLButtonElement>("#approvePlanBtn");
  btn.innerHTML = isPaused ? "Resume plan&nbsp; →" : "Approve Plan&nbsp; →";
  btn.disabled = false;
  clearInterval(resumeTimer);
  if (resumeNotBefore > Date.now()) {
    const tick = () => {
      const s = Math.ceil((resumeNotBefore - Date.now()) / 1000);
      btn.disabled = s > 0;
      btn.textContent = s > 0 ? `Rate limited · wait ${s}s` : "Resume plan →";
      if (s <= 0) clearInterval(resumeTimer);
    };
    tick();
    resumeTimer = setInterval(tick, 1000);
  }
  updateSummary();

  const card = el("div", "interaction-card");
  card.innerHTML = `<div class="interaction-head">${ICON.plan}<span>${isPaused ? "Plan paused" : "Plan finalized"}</span><span class="approval-state">${isPaused ? "PAUSED" : "REVIEW"}</span></div><div class="interaction-body"><p class="interaction-desc"><strong>${esc(plan.title)}</strong> · ${plan.stages.length} stage${plan.stages.length === 1 ? "" : "s"}. Review the stages and their groups, then approve.</p><div class="approval-actions"><button class="btn primary small">Review stages →</button></div></div>`;
  $("button", card).addEventListener("click", () => showView("stageView"));
  append(card, true);
  if (!noView) showView("stageView");
}

let approveLabel = "";
function approvePlan() {
  if (!state.plan || state.busy) return;
  const models = stageModels();
  state.plan.stages.forEach((s, i) => { s.group = models[i] || s.group; });
  // The host starts it (planStarted) — or queues it / offers to rethink it first (planNotStarted).
  const btn = $<HTMLButtonElement>("#approvePlanBtn");
  approveLabel = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = "Starting…";
  if (planReviewId) { closeReview(planReviewId); planReviewId = ""; }
  send({ type: "executePlan", model: state.model, stageModels: models });
}

/** The plan really started: show its progress. */
export function planStarted(plan: StagePlan, noView = false) {
  state.awaitingPlan = false;
  if (isExecuting()) return;
  startExecution(plan, noView);
}

/** Approve Plan did not start it (queued, rethinking, or cancelled): the button works again. */
export function planNotStarted(text?: string) {
  const btn = $<HTMLButtonElement>("#approvePlanBtn");
  if (state.plan) { btn.disabled = false; btn.innerHTML = approveLabel || "Approve Plan&nbsp; →"; }
  if (text) toast(text);
}

/** Another chat was opened: forget this chat's plan screens (the host shows the new chat's plan if it has one). */
export function resetPlanViews() {
  clearStagePlan();
  exec = null;
  state.planRunning = false;
  $("#executionBody").innerHTML = "";
  const active = document.querySelector(".view.active")?.id;
  if (active === "stageView" || active === "executionView") showView("chatView");
}

export function clearStagePlan() {
  state.plan = null;
  clearInterval(resumeTimer);
  $("#stageBody").innerHTML = `<div class="empty-state"><strong>No finalized plan</strong>Switch to Plan mode, describe the work, then press Finalize Plan on the draft.</div>`;
  $<HTMLButtonElement>("#approvePlanBtn").disabled = true;
}

/* =============== Execution view =============== */

const PHASE_PCT: Record<StagePhase, number> = { working: 25, editing: 55, waiting: 55, checking: 80, completed: 100, review: 100, paused: 0, finished: 100 };
const PHASE_TEXT: Record<StagePhase, string> = { working: "In progress", editing: "Editing", waiting: "Waiting for you", checking: "Checking", completed: "Complete", review: "Complete", paused: "Paused", finished: "Complete" };

let exec: { plan: StagePlan; done: Set<number>; current: number; updates: number } | null = null;

export function startExecution(plan: StagePlan, noView = false) {
  state.planRunning = true;
  exec = { plan, done: new Set(), current: 0, updates: 0 };
  $("#executionBody").innerHTML =
    `<div class="progress-summary"><div class="progress-top"><strong>Overall progress</strong><span class="running-chip" id="runningChip"><i></i>In progress</span></div><div class="progress-number" id="progressNumber">0%</div><div class="progress-caption" id="progressCaption">Preparing stage 1 of ${plan.stages.length}</div><div class="progressbar"><div class="progressfill" id="overallFill"></div></div><div class="progress-info"><span id="progressStageText">Stage 1 / ${plan.stages.length}</span><span id="progressDoneText">0 of ${plan.stages.length} stages complete</span></div></div>` +
    `<div class="stagehead"><strong>Stage progress</strong><span>Sequential execution</span></div><div id="execStages">` +
    plan.stages.map((s, i) => `<div class="exec-stage" data-exec-stage="${i}"><div class="exec-top"><span class="exec-check">${pad2(i + 1)}</span><div class="exec-copy"><strong>${esc(s.title)}</strong><small>${esc(modelLabel(s.group).toUpperCase())} · ${esc((s.summary || s.files.join(", ")).slice(0, 90))}</small></div><span class="exec-status">Queued</span></div><div class="mini-progress"><span></span></div></div>`).join("") +
    `</div><div class="exec-log"><div class="exec-log-head"><span>Execution activity</span><span id="execLogCount">0 updates</span></div><div class="exec-log-body" id="execLogBody"></div></div>` +
    `<div class="exec-footnote" id="execFootnote">Kairo runs one stage at a time: Groq workers first, then the stage group's main models if they fail. Review the changed files when it finishes.</div>`;
  $("#execHeaderState").textContent = "RUNNING";
  $("#execFooterText").textContent = "Stage 1 is starting…";
  $<HTMLButtonElement>("#cancelExecBtn").disabled = false;
  execLog("Plan approved. Execution is starting…");
  if (!noView) showView("executionView");
}

export function execLog(text: string, kind: "info" | "ok" | "err" = "info") {
  const body = $("#execLogBody");
  if (!body || !exec) return;
  const line = el("div", "logline", `<span class="logtime">${clockLabel()}</span><span class="${kind === "ok" ? "logok" : kind === "err" ? "logerr" : "loginfo"}">${esc(text)}</span>`);
  body.appendChild(line);
  exec.updates++;
  $("#execLogCount").textContent = `${exec.updates} update${exec.updates === 1 ? "" : "s"}`;
  body.scrollTop = body.scrollHeight;
}

export function stageProgress(stage: number, total: number, phase: StagePhase, detail?: string, doneBy?: string) {
  if (!exec) return;
  const idx = stage - 1;
  if (doneBy && idx >= 0 && exec.plan.stages[idx]) {
    const small = $(`.exec-stage[data-exec-stage="${idx}"] .exec-copy small`) as HTMLElement | null;
    if (small) small.textContent = `${modelLabel(exec.plan.stages[idx].group).toUpperCase()} · done by ${doneBy}`;
  }
  if (phase === "completed" && idx >= 0) exec.done.add(idx);
  if (idx >= 0 && phase !== "review" && phase !== "finished") exec.current = idx;
  $$(".exec-stage").forEach((node, i) => {
    const status = $(".exec-status", node) as HTMLElement;
    const fill = $(".mini-progress span", node) as HTMLElement;
    const check = $(".exec-check", node) as HTMLElement;
    node.classList.remove("current", "done", "failed");
    if (exec!.done.has(i) || phase === "finished") { node.classList.add("done"); status.textContent = "Complete"; check.textContent = "✓"; fill.style.width = "100%"; }
    else if (i === idx) {
      node.classList.add(phase === "paused" ? "failed" : "current");
      status.textContent = PHASE_TEXT[phase];
      check.textContent = phase === "paused" ? "!" : "…";
      fill.style.width = `${PHASE_PCT[phase]}%`;
    } else { status.textContent = "Queued"; check.textContent = pad2(i + 1); fill.style.width = "0%"; }
  });
  const stageShare = idx >= 0 && !exec.done.has(idx) && phase !== "paused" ? PHASE_PCT[phase] / 100 : 0;
  const pct = phase === "finished" ? 100 : Math.min(99, Math.round(((exec.done.size + stageShare) / Math.max(1, total)) * 100));
  $("#progressNumber").textContent = `${pct}%`;
  ($("#overallFill") as HTMLElement).style.width = `${pct}%`;
  $("#progressDoneText").textContent = `${exec.done.size} of ${total} stages complete`;
  $("#progressStageText").textContent = `Stage ${Math.max(1, Math.min(total, stage))} / ${total}`;
  const title = exec.plan.stages[idx]?.title || "";
  const model = exec.plan.stages[idx] ? modelLabel(exec.plan.stages[idx].group).toUpperCase() : "";
  if (phase === "finished") {
    $("#progressCaption").textContent = "All stages completed";
    $("#runningChip").innerHTML = "<i></i>Completed";
    $("#execHeaderState").textContent = "COMPLETE";
    $("#execFooterText").textContent = "All planned stages completed";
    $("#execFootnote").textContent = "Plan execution is complete. Review the changed files and run your own checks before relying on the work.";
    $<HTMLButtonElement>("#cancelExecBtn").disabled = true;
    execLog("All plan stages completed — final AI review passed", "ok");
  } else if (phase === "paused") {
    $("#progressCaption").textContent = detail || "Paused";
    $("#runningChip").innerHTML = `<i style="background:var(--amber)"></i>Paused`;
    $("#execHeaderState").textContent = "PAUSED";
    $("#execFooterText").textContent = `Paused at stage ${stage}`;
    $<HTMLButtonElement>("#cancelExecBtn").disabled = true;
    execLog(detail || "Paused", "err");
  } else if (phase === "review") {
    $("#progressCaption").textContent = "Final integration review";
    $("#execFooterText").textContent = "Reviewing all changes together";
    execLog(detail || "Final integration review started");
  } else {
    $("#progressCaption").textContent = `Stage ${stage}: ${detail || title}`;
    $("#execFooterText").textContent = `Working on stage ${stage} of ${total}${model ? ` · ${model}` : ""}`;
    execLog(phase === "completed" ? `${title}: completed${doneBy ? ` by ${doneBy}` : ""}` : `${title ? title + ": " : ""}${detail || PHASE_TEXT[phase]}`, phase === "completed" ? "ok" : "info");
  }
}

export function endExecution() {
  state.planRunning = false;
}

export function isExecuting() {
  return !!exec && state.planRunning;
}
