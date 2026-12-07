import { $, $$ } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { DEFAULT_TEXT_SIZES, TEXT_SIZE_MAX, TEXT_SIZE_MIN } from "../../shared/protocol";
import type { PermissionKey, Permissions, TextSizes } from "../../shared/protocol";
import { applyTextSizes, textSizes } from "../core/textSize";

interface Row { key: PermissionKey; title: string; desc: string; icon: string }
const SECTIONS: { label: string; rows: Row[] }[] = [
  { label: "Workspace access", rows: [
    { key: "autoReads", title: "Auto-approve file reads", desc: "Read, search and inspect files in this workspace", icon: ICON.read },
    { key: "autoEdits", title: "Auto-approve file edits", desc: "Edit files without asking (off: asks once per file, or waits for plan approval)", icon: ICON.edit },
    { key: "planFirst", title: "Plan first in Build mode", desc: "Show a plan to approve before Build edits anything", icon: ICON.plan },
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
  $("#settingsBody").insertAdjacentHTML("beforeend", textSizeSection());
  initTextSizeControls();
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

/* ---------------- text size ---------------- */

const SIZE_ROWS: { key: keyof TextSizes; title: string; desc: string }[] = [
  { key: "text", title: "Text size", desc: "Everything in the Kairo panel" },
  { key: "notes", title: "Working notes text", desc: "Kairo’s working notes, on top of the text size" },
];
const AA_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 19 8.5 5h1L15 19M5 14h8"/><path d="M15.5 19l3-7.5h.5l3 7.5M16.6 16.5h4.3"/></svg>`;

function textSizeSection(): string {
  const rows = SIZE_ROWS.map((r) => `<div class="settingrow sizerow"><div class="settingicon">${AA_ICON}</div><div class="settingcopy"><strong>${r.title}</strong><small>${r.desc}</small>` +
    `<input class="sizeslider" type="range" min="${TEXT_SIZE_MIN}" max="${TEXT_SIZE_MAX}" step="5" data-size="${r.key}" aria-label="${r.title}" />` +
    (r.key === "notes" ? `<div class="size-preview"><div class="approach-line done">Preview: this is how the working notes will look.</div></div>` : "") +
    `</div><span class="sizeval" data-size-val="${r.key}"></span></div>`).join("");
  return `<div class="sectionlabel">Text size</div><div class="settinggroup">${rows}</div>` +
    `<div class="sizeactions"><button type="button" class="btn small" id="sizeReset">Reset to default</button></div>`;
}

function initTextSizeControls() {
  $$<HTMLInputElement>("[data-size]").forEach((input) => {
    const key = input.dataset.size as keyof TextSizes;
    // Live while dragging; saved to your VS Code settings when you let go.
    input.addEventListener("input", () => { applyTextSizes({ [key]: Number(input.value) }); renderTextSizes(textSizes(), input); });
    input.addEventListener("change", () => send({ type: "setTextSize", key, value: Number(input.value) }));
  });
  $("#sizeReset").addEventListener("click", () => {
    applyTextSizes(DEFAULT_TEXT_SIZES);
    renderTextSizes(textSizes());
    for (const r of SIZE_ROWS) send({ type: "setTextSize", key: r.key, value: DEFAULT_TEXT_SIZES[r.key] });
  });
  renderTextSizes(textSizes());
}

/** Show the sizes on the sliders; `except` is the slider being dragged (left alone). */
export function renderTextSizes(sizes: TextSizes, except?: HTMLInputElement) {
  $$<HTMLInputElement>("[data-size]").forEach((input) => {
    const v = sizes[input.dataset.size as keyof TextSizes];
    if (input !== except && input !== document.activeElement) input.value = String(v);
    input.style.setProperty("--fill", `${((v - TEXT_SIZE_MIN) / (TEXT_SIZE_MAX - TEXT_SIZE_MIN)) * 100}%`);
  });
  $$<HTMLElement>("[data-size-val]").forEach((el) => { el.textContent = `${sizes[el.dataset.sizeVal as keyof TextSizes]}%`; });
}
