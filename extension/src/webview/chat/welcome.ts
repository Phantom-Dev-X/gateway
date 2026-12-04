import { $, el } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { toast } from "../core/toast";
import { append, dateDivider } from "./conversation";

export const ANALYZE_PROMPT =
  "Analyze this workspace and give me a clear workspace map: what the project does, the main folders and feature areas, entry points, APIs and services, scripts to run/build/test, and conventions worth knowing. Read-only — don't change any files.";

/**
 * Kairo's intro for a new chat, with the workspace map card. Analysis starts only when the user
 * presses Analyze. (Saved, reusable maps with background refresh come with workspace intelligence.)
 */
export function showWelcome(onAnalyze: (prompt: string) => void) {
  dateDivider(`NEW CHAT · ${(state.rootName || "WORKSPACE").toUpperCase()}`);
  const msg = el("div", "msg assistant");
  msg.innerHTML = `<div class="avatar">${ICON.sparkFull}</div><div class="msgmain"><div class="msghead"><span class="sender">Kairo</span><span class="time">just now</span><span class="modechip">READY</span></div><div class="bubble"><p>Hey, I’m Kairo. I’m here to help you understand, plan, and build in this workspace.</p><p>Tell me what you’re working on. If you like, I’ll first get a simple map of the project so I can find the right places when you need me. <strong>Mapping is read-only — I won’t change any files.</strong></p></div></div>`;
  append(msg);

  const map = el("section", "workspace-map");
  map.innerHTML = `<button class="map-head" aria-expanded="true"><span class="map-icon">${ICON.layers}</span><span class="map-heading"><strong>Workspace map</strong><small>I can get familiar with this project when you’re ready</small></span><span class="map-badge pending">NOT MAPPED</span><svg class="map-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m7 10 5 5 5-5"/></svg></button><div class="map-content"><p class="map-intro">Before I inspect the project, you decide when to begin. I’ll create a simple guide to the folders, entry points, APIs and useful commands. This is read-only; I won’t edit files.</p><div class="map-start-actions"><button class="btn primary small" data-analyze>Analyze workspace <span aria-hidden="true">→</span></button><button class="btn small quiet-btn" data-skip>Not now</button><small>Your choice. You can start this later, too.</small></div><div class="map-foot"><span><i></i> Read-only · No files changed</span><span>Portable context for another AI</span></div></div>`;
  $(".map-head", map).addEventListener("click", () => { const closed = map.classList.toggle("closed"); $(".map-head", map).setAttribute("aria-expanded", String(!closed)); });
  $("[data-analyze]", map).addEventListener("click", () => {
    if (state.busy) { toast("Kairo is busy — try again when the current task finishes"); return; }
    if (!state.healthy) { toast("The gateway isn’t reachable — start it on localhost:4000"); return; }
    ($(".map-badge", map) as HTMLElement).textContent = "MAPPING";
    $(".map-badge", map).classList.remove("pending");
    ($(".map-heading strong", map) as HTMLElement).textContent = "Getting familiar with your workspace";
    ($(".map-heading small", map) as HTMLElement).textContent = "A quick, read-only project map — follow along below";
    $(".map-start-actions", map).classList.add("hidden");
    ($(".map-intro", map) as HTMLElement).textContent = "I’m reading the project now. You’ll see each step in the work log, then the map as my reply.";
    onAnalyze(ANALYZE_PROMPT);
  });
  $("[data-skip]", map).addEventListener("click", () => {
    toast("No workspace scan started — you can map it later");
    ($(".map-intro", map) as HTMLElement).textContent = "No scan has started. You can chat normally, and ask me to analyze the workspace whenever you’re ready.";
    map.classList.add("closed");
  });
  append(map);
}
