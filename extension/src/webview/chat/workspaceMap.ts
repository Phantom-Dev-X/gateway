import type { ToWebview } from "../../shared/protocol";
import { $, el, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { toast } from "../core/toast";
import { send } from "../core/vscode";
import { append } from "./conversation";
import { showView } from "../core/views";

/**
 * The workspace map card (welcome area). States: not mapped → mapping (real phases from the host)
 * → ready / saved. Analysis runs only when the user presses Analyze; the host keeps the map and
 * refreshes it in the background afterwards.
 */

const PHASES = [
  "Finding the main project folders",
  "Locating where the app or extension starts",
  "Finding APIs, services and how they connect",
  "Checking the scripts used to run and verify the project",
  "Putting the map into a simple handoff guide",
];

/** "just now" / "5 min ago" / "3 days ago" */
const ago = (ts: number) => {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

let justFinished = false;
let skipped = false;

export function createMapCard(): HTMLElement {
  const map = el("section", "workspace-map");
  map.setAttribute("aria-label", "Workspace map");
  map.innerHTML =
    `<button class="map-head" aria-expanded="true"><span class="map-icon">${ICON.layers}</span><span class="map-heading"><strong></strong><small></small></span><span class="map-badge"></span><svg class="map-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button>` +
    `<div class="map-content"><p class="map-intro"></p>` +
    `<div class="map-start-actions"><button class="btn primary small" data-analyze>Analyze workspace <span aria-hidden="true">→</span></button><button class="btn small quiet-btn" data-skip>Not now</button><small>Your choice. You can start this later, too.</small></div>` +
    `<div class="map-progress hidden"><div class="map-progress-track"><span></span></div><div class="map-progress-label"><span class="map-progress-text"></span><span class="map-progress-pct">0%</span></div><div class="map-steps"></div></div>` +
    `<div class="map-results hidden"></div>` +
    `<div class="map-export-actions hidden"><button class="btn primary small" data-export><span aria-hidden="true">↓</span> Export workspace map (.md)</button><button class="btn small" data-refresh>Update map</button></div>` +
    `<div class="map-update-note hidden"><i></i><span>Workspace map updated in the background</span></div>` +
    `<div class="map-foot"><span><i></i> Read-only · No files changed</span><span class="map-portability">Portable context for another AI</span></div></div>`;
  $(".map-head", map).addEventListener("click", () => { const closed = map.classList.toggle("closed"); $(".map-head", map).setAttribute("aria-expanded", String(!closed)); });
  $("[data-analyze]", map).addEventListener("click", () => startAnalysis());
  $("[data-skip]", map).addEventListener("click", () => {
    skipped = true;
    toast("No workspace scan started — you can map it later");
    renderCard(map);
    map.classList.add("closed");
  });
  $("[data-export]", map).addEventListener("click", () => send({ type: "mapExport" }));
  $("[data-refresh]", map).addEventListener("click", () => startAnalysis());
  map.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest(".map-result")) send({ type: "mapOpen" });
  });
  renderCard(map);
  return map;
}

function startAnalysis() {
  if (!state.hasWorkspace) { toast("Open a workspace folder first"); return; }
  if (state.map.status === "mapping") return;
  if (!state.healthy) toast("The gateway isn’t reachable — the map will be built from the files only, without an AI overview");
  skipped = false;
  state.map = { ...state.map, status: "mapping" };
  state.mapProgress = { phase: 0, total: PHASES.length, label: PHASES[0] };
  renderAll();
  send({ type: "mapAnalyze" });
}

function results(map: HTMLElement) {
  const s = state.map.summary;
  if (!s) return "";
  const tile = (icon: string, title: string, detail: string) =>
    `<button class="map-result" title="Open the workspace map"><span class="map-result-icon">${icon}</span><span><strong>${esc(title)}</strong><small>${esc(detail)}</small></span></button>`;
  return (
    tile("⌘", "Project structure", `${plural(s.folders, "folder")} · ${plural(s.areas, "feature area")} · ${s.files} files`) +
    tile("↗", "App entry points", s.entryPoints ? `${s.firstEntry}${s.entryPoints > 1 ? ` +${s.entryPoints - 1} more` : ""}` : "None detected") +
    tile("⇄", "APIs and services", s.routes || s.services ? `${plural(s.routes, "route")} · ${plural(s.services, "service")}` : "No routes or services found") +
    tile("⚙", "Scripts and checks", `${plural(s.scripts, "script")}${s.testCommand ? ` · ${s.testCommand}` : ""}`)
  );
}

function renderCard(map: HTMLElement) {
  const m = state.map;
  const set = (sel: string, text: string) => { ($(sel, map) as HTMLElement).textContent = text; };
  const show = (sel: string, on: boolean) => $(sel, map).classList.toggle("hidden", !on);
  const badge = $(".map-badge", map) as HTMLElement;
  badge.className = "map-badge";
  show(".map-update-note", false);

  if (m.status === "mapping") {
    set(".map-heading strong", "Getting familiar with your workspace");
    set(".map-heading small", "A quick, read-only project map");
    badge.textContent = "MAPPING";
    set(".map-intro", "I’m reading the project structure now. This only reads files — nothing is changed.");
    show(".map-start-actions", false); show(".map-results", false); show(".map-export-actions", false); show(".map-progress", true);
    const p = state.mapProgress || { phase: 0, total: PHASES.length, label: PHASES[0] };
    const pct = Math.round((p.phase / p.total) * 100);
    ($(".map-progress-track span", map) as HTMLElement).style.width = `${pct}%`;
    set(".map-progress-text", p.label); set(".map-progress-pct", `${pct}%`);
    $(".map-steps", map).innerHTML = PHASES.slice(0, p.phase + 1).map((label, i) =>
      `<div class="map-step ${i < p.phase ? "done" : "active"}"><i></i><span>${esc(label)}</span><small>${i < p.phase ? "found" : "checking"}</small></div>`).join("");
    map.classList.remove("closed");
    return;
  }

  show(".map-progress", false);
  if (m.status === "ready" && m.summary) {
    const fresh = justFinished;
    set(".map-heading strong", "Workspace map ready");
    set(".map-heading small", fresh ? "A simple guide you can reuse in future chats" : `Saved project context · updated ${ago(m.summary.updatedAt)}`);
    badge.textContent = fresh ? "READY" : "SAVED";
    badge.classList.add("ready");
    set(".map-intro", fresh
      ? `Done. I’ll reuse this saved map in new conversations${m.summary.aiWritten ? "" : " (built from the files only — the AI overview was skipped)"}, and you can export it as a Markdown handoff for another AI. Click a tile to open it.`
      : "I already have a saved map of this workspace. I’ll use it as context in this chat instead of asking you to map the project again.");
    $(".map-results", map).innerHTML = results(map);
    show(".map-start-actions", false); show(".map-results", true); show(".map-export-actions", true);
    set(".map-portability", "Saved locally · Export for another AI");
    return;
  }

  set(".map-heading strong", "Workspace map");
  set(".map-heading small", "I can get familiar with this project when you’re ready");
  badge.textContent = "NOT MAPPED"; badge.classList.add("pending");
  set(".map-intro", skipped
    ? "No scan has started. You can chat normally, and analyze the workspace whenever you’re ready."
    : "Before I inspect the project, you decide when to begin. I’ll create a simple guide to the folders, entry points, APIs and useful commands. This is read-only; I won’t edit files.");
  show(".map-start-actions", true); show(".map-results", false); show(".map-export-actions", false);
  set(".map-portability", "Portable context for another AI");
}

function renderAll() {
  document.querySelectorAll<HTMLElement>(".workspace-map").forEach(renderCard);
}

export function onMapState(msg: Extract<ToWebview, { type: "mapState" }>) {
  const wasMapping = state.map.status === "mapping";
  state.map = { status: msg.status, summary: msg.summary };
  if (msg.status !== "mapping") state.mapProgress = null;
  if (msg.error) toast(msg.error);
  if (msg.background) {
    renderAll();
    document.querySelectorAll<HTMLElement>(".workspace-map").forEach((card) => {
      $(".map-update-note", card).classList.remove("hidden");
      ($(".map-heading small", card) as HTMLElement).textContent = "Saved project context · updated just now";
    });
    toast("Workspace map updated");
    return;
  }
  if (wasMapping && msg.status === "ready") {
    justFinished = true;
    renderAll();
    justFinished = false;
    toast("Workspace map ready and saved");
    return;
  }
  renderAll();
}

export function onMapProgress(msg: Extract<ToWebview, { type: "mapProgress" }>) {
  state.map = { ...state.map, status: "mapping" };
  state.mapProgress = { phase: msg.phase, total: msg.total, label: msg.label };
  if (!document.querySelector(".workspace-map")) showMapCardInChat();
  renderAll();
}

/** Mapping started from the command palette in a chat that has no welcome card: add one at the end. */
function showMapCardInChat() {
  append(createMapCard());
}

/** More menu → Workspace map: open the saved map, or show the card to create one. */
/** ⋯ → Workspace map: a popup over the chat, so the transcript is never edited by a menu item. */
export function openWorkspaceMap() {
  const popup = document.getElementById("mapPopup");
  const body = document.getElementById("mapPopupBody");
  if (!popup || !body) return;
  body.innerHTML = "";
  body.appendChild(createMapCard());
  popup.hidden = false;
  const card = body.querySelector<HTMLElement>(".workspace-map");
  card?.classList.remove("closed");
  document.getElementById("mapPopupClose")?.focus();
}

export function closeWorkspaceMap() {
  const popup = document.getElementById("mapPopup");
  if (!popup) return;
  popup.hidden = true;
  const body = document.getElementById("mapPopupBody");
  if (body) body.innerHTML = "";
}

// The popup closes the way a dialog should: the X, the backdrop, or Escape.
document.getElementById("mapPopupClose")?.addEventListener("click", closeWorkspaceMap);
document.getElementById("mapPopup")?.addEventListener("click", (e) => {
  if (e.target === document.getElementById("mapPopup")) closeWorkspaceMap();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeWorkspaceMap(); });
