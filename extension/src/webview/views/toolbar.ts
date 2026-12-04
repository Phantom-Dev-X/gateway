import { $, $$, esc } from "../core/dom";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { MODELS, modelLabel, GatewayModel } from "../../shared/models";
import type { GatewayMode } from "../../shared/protocol";

/** Build/Plan switch, model picker and the context line. */
export function initToolbar() {
  $("#modelOptions").innerHTML = MODELS.map((m) => `<button class="modelopt" data-model="${m.id}"><span class="modelsigil">${esc(m.sigil)}</span><span><strong>${esc(m.label)}</strong><small>${esc(m.blurb)}</small></span><span class="tick"></span></button>`).join("");
  $("#buildMode").addEventListener("click", () => chooseMode("build"));
  $("#planMode").addEventListener("click", () => chooseMode("plan"));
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
  toast(mode === "plan" ? "Plan mode selected — no files will be changed" : "Build mode selected");
}

export function renderMode(mode: GatewayMode) {
  state.mode = mode;
  $("#buildMode").classList.toggle("active", mode === "build");
  $("#planMode").classList.toggle("active", mode === "plan");
  $("#modeContext").textContent = mode === "plan" ? "Plan mode · no files will be changed" : "Build mode · edits and commands follow your permissions";
  $("#composerHint").textContent = mode === "plan" ? "Plan mode · read-only until you approve execution" : "Build mode · Enter to send · Shift + Enter for a new line";
  ($("#promptInput") as HTMLTextAreaElement).placeholder = mode === "plan" ? "Describe what you want Kairo to plan…" : "Ask Kairo to build, explain or debug…";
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

/** Which model the gateway is actually using right now (shown in the context line). */
export function renderActiveModel(group?: string, label?: string) {
  const chip = $("#activeModel");
  if (!group && !label) { chip.hidden = true; return; }
  chip.hidden = false;
  chip.textContent = `${group ? modelLabel(group).toUpperCase() : ""}${label ? ` · ${label}` : ""}`;
  chip.title = `Handling this task: ${chip.textContent}`;
}

export function renderBusy(busy: boolean) {
  state.busy = busy;
  $("#liveDot").classList.toggle("busy", busy);
  const btn = $("#sendButton");
  btn.classList.toggle("stop", busy);
  btn.title = busy ? "Stop" : "Send message";
  btn.setAttribute("aria-label", btn.title);
}

export function renderHealth(ok: boolean) {
  state.healthy = ok;
  const dot = $("#healthDot");
  dot.classList.toggle("ok", ok);
  dot.classList.toggle("down", !ok);
  dot.title = ok ? "Gateway connected" : "Gateway not reachable — start it on localhost:4000";
}
