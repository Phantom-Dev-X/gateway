import { $, $$ } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import type { PermissionKey, Permissions } from "../../shared/protocol";

interface Row { key: PermissionKey; title: string; desc: string; icon: string }
const SECTIONS: { label: string; rows: Row[] }[] = [
  { label: "Workspace access", rows: [
    { key: "autoReads", title: "Auto-approve file reads", desc: "Read, search and inspect files in this workspace", icon: ICON.read },
    { key: "autoEdits", title: "Auto-approve file edits", desc: "Plans that create or modify files start without waiting", icon: ICON.edit },
  ] },
  { label: "Terminal access", rows: [
    { key: "autoTerminal", title: "Auto-approve terminal commands", desc: "Run commands without a one-time approval", icon: ICON.terminal },
  ] },
  { label: "Safety controls", rows: [
    { key: "confirmDestructive", title: "Always confirm destructive actions", desc: "Keep a confirmation for deletes, resets and high-impact commands", icon: ICON.shield },
  ] },
];

/** Permissions view: each switch is independent and saved to the user's VS Code settings. */
export function initSettings() {
  $("#settingsBody").innerHTML =
    `<p class="intro">Choose which actions Kairo can perform without asking every time. Each permission is independent. Safer defaults keep file edits and terminal commands behind an approval step.</p>` +
    SECTIONS.map((s) => `<div class="sectionlabel">${s.label}</div><div class="settinggroup">${s.rows.map((r) => `<div class="settingrow"><div class="settingicon">${r.icon}</div><div class="settingcopy"><strong>${r.title}</strong><small>${r.desc}</small></div><button class="toggle" role="switch" aria-checked="false" data-perm="${r.key}"></button></div>`).join("")}</div>`).join("") +
    `<div class="scope-note">Enforced by the extension host and saved in your user settings (a cloned repository cannot change them). Plan mode is always read-only. Turning on terminal auto-approve or turning off destructive confirmation asks you first.</div>`;
  $$<HTMLButtonElement>("[data-perm]").forEach((t) => t.addEventListener("click", () => {
    const key = t.dataset.perm as PermissionKey;
    const next = !state.permissions[key];
    if (key === "confirmDestructive" && !next) toast("Consider keeping destructive-action confirmation enabled");
    send({ type: "setPermission", key, value: next });
  }));
  renderPermissions(state.permissions);
}

export function renderPermissions(p: Permissions) {
  state.permissions = { ...p };
  $$<HTMLButtonElement>("[data-perm]").forEach((t) => {
    const on = !!p[t.dataset.perm as PermissionKey];
    t.classList.toggle("on", on);
    t.setAttribute("aria-checked", String(on));
  });
}
