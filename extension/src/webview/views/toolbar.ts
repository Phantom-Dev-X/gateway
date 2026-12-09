import { $, $$, esc } from "../core/dom";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { MODELS, modelLabel, GatewayModel } from "../../shared/models";
import type { GatewayMode } from "../../shared/protocol";

/** Build/Plan/Teach switch and model picker (in the composer). */
export function initToolbar() {
  $("#modelOptions").innerHTML = MODELS.map((m) => `<button class="modelopt" data-model="${m.id}"><span class="modelsigil">${esc(m.sigil)}</span><span><strong>${esc(m.label)}</strong><small>${esc(m.blurb)}</small></span><span class="tick"></span></button>`).join("");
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
  $("#currentModel").textContent = modelLabel(model).toUpperCase();
  $$<HTMLButtonElement>(".modelopt").forEach((x) => {
    const on = x.dataset.model === model;
    x.classList.toggle("selected", on);
    $(".tick", x).textContent = on ? "✓" : "";
  });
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

/** While this chat works the button stops it — unless a message is typed: then it sends it to the queue. */
export function syncSendButton() {
  const btn = $("#sendButton");
  const typed = !!$<HTMLTextAreaElement>("#promptInput").value.trim() || state.attachments.length > 0;
  const stop = state.busy && !typed;
  btn.classList.toggle("stop", stop);
  btn.title = stop ? "Stop" : state.busy ? "Send — it waits until Kairo finishes here (or goes to a new chat)" : "Send message";
  btn.setAttribute("aria-label", btn.title);
}

export function renderHealth(ok: boolean) {
  state.healthy = ok;
  const dot = $("#healthDot");
  dot.classList.toggle("ok", ok);
  dot.classList.toggle("down", !ok);
  dot.title = ok ? "Gateway connected" : "Gateway not reachable — start it on localhost:4000";
}
