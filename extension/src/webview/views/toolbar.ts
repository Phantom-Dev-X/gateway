import { $, $$, esc } from "../core/dom";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { MODELS, modelLabel, GatewayModel } from "../../shared/models";
import type { GatewayMode } from "../../shared/protocol";
import { openLinkWizard } from "./linkWizard";

/** Build/Plan/Teach switch and model picker (in the composer). */
export function initToolbar() {
  const on = (id: string, fn: () => void) => { const b = document.getElementById(id); if (b) b.addEventListener("click", fn); };
  on("chatgptProfileBtn", () => send({ type: "chatgptProfile" }));
  on("chatgptConnectBtn", () => send({ type: "chatgptConnect" }));
  on("chatgptFreshBtn", () => send({ type: "chatgptFresh" }));
  on("chatgptStopBtn", () => send({ type: "chatgptStop" }));
  on("chatgptStatusBtn", () => { chatgpt.expanded = !chatgpt.expanded; renderChatgpt(); });
  $("#modelOptions").innerHTML = MODELS.map((m) => `<button class="modelopt" data-model="${m.id}"><span class="modelsigil">${esc(m.sigil)}</span><span><strong>${esc(m.label)}</strong><small>${esc(m.blurb)}</small></span><span class="tick"></span></button>`).join("")
    + `<label id="deepthinkRow" class="modelopt" style="display:none;cursor:pointer"><input type="checkbox" id="deepthinkToggle" checked style="margin-right:8px"><span><strong>DeepThink</strong><small>DeepSeek reasoning · on/off per request</small></span><span class="tick"></span></label>`
    + `<div id="deepseekConnectRow" class="modelopt" style="display:none"><button id="deepseekConnectBtn" type="button" style="width:100%;padding:8px;border-radius:8px;border:1px solid #4f8cff;background:#4f8cff;color:#fff;font-weight:600;cursor:pointer">Open Chrome & connect DeepSeek</button><small style="display:block;margin-top:6px">One-time login · then close Chrome and chat here</small><div id="deepseekAccountsSummary" style="margin-top:8px;font-size:11px;opacity:.85"></div><button id="deepseekAddAccountBtn" type="button" style="width:100%;margin-top:6px;padding:6px;border-radius:8px;border:1px solid #4f8cff;background:transparent;color:#4f8cff;cursor:pointer">+ Connect another account (worker)</button><button id="dsLinkBtn" type="button" style="width:100%;margin-top:6px;padding:6px;border-radius:8px;border:1px solid #7bdcb5;background:transparent;color:#7bdcb5;cursor:pointer">Link Chrome profiles (boss + workers)</button><span class="tick"></span></div>`;
  const dtToggle = document.getElementById("deepthinkToggle") as HTMLInputElement | null;
  if (dtToggle) dtToggle.addEventListener("change", () => send({ type: "deepseekThink", enabled: !!dtToggle.checked }));
  const dsConnect = document.getElementById("deepseekConnectBtn") as HTMLButtonElement | null;
  if (dsConnect) dsConnect.addEventListener("click", (e) => {
    e.stopPropagation();
    send({ type: "deepseekConnect" });
    toast("Connecting — watch the notice panel for “connected”");
  });
  const dsAdd = document.getElementById("deepseekAddAccountBtn") as HTMLButtonElement | null;
  if (dsAdd) dsAdd.addEventListener("click", (e) => {
    e.stopPropagation();
    send({ type: "deepseekConnect" });
    toast("Connecting another account — log in the worker in Chrome");
  });
  const dsLinkBtn = document.getElementById("dsLinkBtn") as HTMLButtonElement | null;
  if (dsLinkBtn) dsLinkBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openLinkWizard(send);
  });
  $("#buildMode").addEventListener("click", () => chooseMode("build"));
  $("#planMode").addEventListener("click", () => chooseMode("plan"));
  $("#teachMode").addEventListener("click", () => chooseMode("teach"));
  const dd = $("#modelDropdown");
  $("#modelButton").addEventListener("click", (e) => { e.stopPropagation(); dd.classList.toggle("open"); $("#modelButton").setAttribute("aria-expanded", String(dd.classList.contains("open"))); });
  $$<HTMLButtonElement>(".modelopt").forEach((b) => b.addEventListener("click", () => {
    const m = b.dataset.model as GatewayModel;
    renderModel(m);
    send({ type: "setModel", model: m });
    dd.classList.remove("open");
    toast(`${modelLabel(m)} selected`);
  }));
  document.addEventListener("click", (e) => {
    if (!(e.target as HTMLElement).closest(".modelwrap")) { dd.classList.remove("open"); $("#modelButton").setAttribute("aria-expanded", "false"); }
    if (!(e.target as HTMLElement).closest(".morewrap")) $("#moreMenu").classList.remove("open");
  });
}

function chooseMode(mode: GatewayMode) {
  if (state.mode === mode) return;
  renderMode(mode);
  send({ type: "setMode", mode });
  toast(mode === "plan" ? "Plan mode selected — no files will be changed" : mode === "teach" ? "Teach mode selected — Kairo explains, nothing is changed" : "Build mode selected");
}

export function renderMode(mode: GatewayMode) {
  state.mode = mode;
  $("#buildMode").classList.toggle("active", mode === "build");
  $("#planMode").classList.toggle("active", mode === "plan");
  $("#teachMode").classList.toggle("active", mode === "teach");
  $("#buildMode").title = "Build mode · edits and commands follow your permissions";
  $("#planMode").title = "Plan mode · read-only, no files will be changed";
  $("#teachMode").title = "Teach mode · Kairo explains code and concepts step by step, using your project; nothing is changed";
  if (!state.awaitingPlan) ($("#promptInput") as HTMLTextAreaElement).placeholder = mode === "plan" ? "Describe what you want Kairo to plan…" : mode === "teach" ? "Ask Kairo to explain code, a concept or a change…" : "Ask Kairo to build, explain or debug…";
}

export function renderModel(model: GatewayModel) {
  state.model = model;
  const controls=$("#chatgptControls");controls.hidden=model!=="CHATGPT";controls.style.display=model==="CHATGPT"?"flex":"none";
  const dtRow = document.getElementById("deepthinkRow");
  if (dtRow) dtRow.style.display = model === "DEEPSEEK" ? "flex" : "none";
  const dsRow = document.getElementById("deepseekConnectRow");
  if (dsRow) dsRow.style.display = model === "DEEPSEEK" ? "block" : "none";
  renderChatgpt();
  $("#currentModel").textContent = modelLabel(model).toUpperCase();
  $$<HTMLButtonElement>(".modelopt").forEach((x) => {
    const on = x.dataset.model === model;
    x.classList.toggle("selected", on);
    const tick = $(".tick", x);
    if (tick) tick.textContent = on ? "✓" : "";
  });
}

/** ChatGPT connection controls: which buttons show depends on the link state. */
let chatgpt = { profileConfigured: false, connected: false, connecting: false, expanded: false };

export function renderChatgptState(next: { profileConfigured: boolean; connected: boolean; connecting: boolean }) {
  chatgpt = { ...next, expanded: chatgpt.expanded && next.connected };
  renderChatgpt();
}

function renderChatgpt() {
  const show = (id: string, on: boolean) => { const b = document.getElementById(id); if (b) b.hidden = !on; };
  if (chatgpt.connecting) {
    show("chatgptStatusBtn", false); show("chatgptProfileBtn", false); show("chatgptConnectBtn", false); show("chatgptFreshBtn", false); show("chatgptStopBtn", true);
    return;
  }
  show("chatgptStopBtn", false);
  if (chatgpt.connected) {
    // Connected: keep the toolbar clean — one small status button that
    // reveals Connect / refresh and Start fresh when clicked.
    show("chatgptStatusBtn", true);
    show("chatgptProfileBtn", false);
    show("chatgptConnectBtn", chatgpt.expanded);
    show("chatgptFreshBtn", chatgpt.expanded);
    return;
  }
  show("chatgptStatusBtn", false);
  show("chatgptFreshBtn", false);
  show("chatgptProfileBtn", !chatgpt.profileConfigured);
  show("chatgptConnectBtn", true);
}

/**
 * Which model the gateway is actually using right now. Each answer names its model in its footer;
 * the model picker's tooltip shows it too (there is no separate context line any more).
 */
export function renderActiveModel(group?: string, label?: string) {
  const btn = $("#modelButton");
  if (!btn) return;
  btn.title = group || label ? `Handling this task: ${group ? modelLabel(group).toUpperCase() : ""}${label ? ` · ${label}` : ""}` : "Choose the default model";
}

export function renderBusy(busy: boolean) {
  state.busy = busy;
  $("#liveDot")?.classList.toggle("busy", busy);
  syncSendButton();
}

/** While this chat works, Stop is always there (typed text never hides it); Send queues the message. */
export function syncSendButton() {
  const btn = $("#sendButton");
  const stopBtn = $("#stopButton");
  const typed = !!$<HTMLTextAreaElement>("#promptInput").value.trim() || state.attachments.length > 0;
  const busy = state.busy;
  if (btn) {
    btn.classList.remove("stop");
    btn.style.display = busy && !typed ? "none" : "";
    btn.title = busy ? "Send — it waits until Kairo finishes here (or goes to a new chat)" : "Send message";
    btn.setAttribute("aria-label", btn.title);
  }
  if (stopBtn) {
    stopBtn.style.display = busy ? "" : "none";
    stopBtn.title = "Stop now";
    (stopBtn as HTMLButtonElement).disabled = false;
  }
}

export function renderHealth(ok: boolean) {
  state.healthy = ok;
  const dot = $("#healthDot");
  dot.classList.toggle("ok", ok);
  dot.classList.toggle("down", !ok);
  dot.title = ok ? "Gateway connected" : "Gateway not reachable — start it on localhost:4000";
}


/** Multi-account summary (Batch 1): who is boss, who are workers, who is captcha-paused. */
export function renderDeepseekAccounts(accounts: { label: string; role: string; paused: boolean }[]) {
  const el = document.getElementById("deepseekAccountsSummary");
  if (!el) return;
  if (!accounts || !accounts.length) { el.textContent = ""; return; }
  el.textContent = accounts.map((a) => (a.role === "boss" ? "Boss" : "Worker") + ": " + a.label + (a.paused ? " (paused)" : "")).join("  ·  ");
}
