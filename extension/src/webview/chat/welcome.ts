import { el } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { append, dateDivider } from "./conversation";
import { createMapCard } from "./workspaceMap";

/**
 * Kairo's intro for a new chat, with the workspace map card. Mapping starts only when the user
 * presses Analyze; with a saved map the card says it is reused instead.
 */
export function showWelcome() {
  dateDivider(`NEW CHAT · ${(state.rootName || "WORKSPACE").toUpperCase()}`);
  const msg = el("div", "msg assistant");
  const saved = state.map.status === "ready";
  msg.innerHTML = `<div class="avatar">${ICON.sparkFull}</div><div class="msgmain"><div class="msghead"><span class="sender">Kairo</span><span class="time">just now</span><span class="modechip">READY</span></div><div class="bubble"><p>Hey, I’m Kairo. I’m here to help you understand, plan, and build in this workspace.</p><p>${saved
    ? "Tell me what you’re working on. I already know my way around this project from the saved workspace map."
    : "Tell me what you’re working on. If you like, I’ll first get a simple map of the project so I can find the right places when you need me. <strong>Mapping is read-only — I won’t change any files.</strong>"}</p></div></div>`;
  append(msg);
  append(createMapCard());
}
