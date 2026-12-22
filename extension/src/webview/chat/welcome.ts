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
  const saved = state.map.status === "ready";
  const msg = el("div", "msg assistant welcome-msg");
  msg.innerHTML = `<div class="msgmain"><div class="welcome-line">${ICON.spark}<span>${saved
    ? "Ready — workspace mapped. What are we building?"
    : "Ready. What are we building?"}</span></div></div>`;
  append(msg);
  append(createMapCard());
}
