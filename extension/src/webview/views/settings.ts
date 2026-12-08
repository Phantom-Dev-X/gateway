import { $, $$, esc } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { DEFAULT_TEXT_SIZES, TEXT_SIZE_MAX, TEXT_SIZE_MIN } from "../../shared/protocol";
import type { PermissionKey, Permissions, SupabaseStateView, TextSizes } from "../../shared/protocol";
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
  $("#settingsBody").insertAdjacentHTML("beforeend", supabaseSection());
  initSupabaseControls();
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

/* ---------------- Supabase ---------------- */

let sb: SupabaseStateView = { available: false, connections: [], autoAllow: false };

function supabaseSection(): string {
  return `<div class="sectionlabel">Supabase</div><div class="settinggroup sb-group" id="sbBox"></div>` +
    `<div class="scope-note sb-note">Lets Kairo read and change this workspace's Supabase project (tables, data, functions, row level security, storage, Edge Functions, logs, settings). The sign-in is kept by your local gateway (gateway\\data, never committed); each workspace picks its own project. Only Build mode can make changes.</div>`;
}

function initSupabaseControls() {
  const box = $("#sbBox");
  const act = (action: string, extra: Record<string, unknown> = {}) => send({ type: "supabase", action, ...extra } as any);
  box.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-sb]");
    if (!b || (b as HTMLButtonElement).disabled) return;
    const a = b.dataset.sb!;
    if (a === "saveToken") {
      const input = $<HTMLInputElement>("#sbToken");
      const token = input.value.trim();
      input.value = "";
      act("addToken", { value: token, label: $<HTMLInputElement>("#sbTokenLabel").value.trim() || undefined });
    } else if (a === "remove") act("removeConnection", { value: sb.connectionId });
    else if (a === "autoAllow") act("setAutoAllow", { on: !sb.autoAllow });
    else act(a);
  });
  box.addEventListener("change", (e) => {
    const t = e.target as HTMLSelectElement;
    if (t.id === "sbConn") act("selectConnection", { value: t.value });
    if (t.id === "sbProject") act("selectProject", { value: t.value });
  });
  box.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement).id === "sbToken" && (e as KeyboardEvent).key === "Enter") { e.preventDefault(); $<HTMLButtonElement>('[data-sb="saveToken"]').click(); }
  });
  renderSupabase(sb);
}

export function renderSupabase(state: SupabaseStateView) {
  sb = state;
  const box = document.getElementById("sbBox");
  if (!box) return;
  // Keep a half-typed token when the state refreshes.
  const typed = (document.getElementById("sbToken") as HTMLInputElement | null)?.value || "";
  const typedLabel = (document.getElementById("sbTokenLabel") as HTMLInputElement | null)?.value || "";
  const tokenOpen = (document.getElementById("sbTokenBox") as HTMLDetailsElement | null)?.open || false;
  const busy = state.busy;
  const icon = `<div class="settingicon">${ICON.database}</div>`;
  const msg = state.message ? `<div class="sb-msg ${state.message.ok ? "ok" : "bad"}">${esc(state.message.text)}</div>` : "";
  if (!state.available) {
    box.innerHTML = `<div class="settingrow">${icon}<div class="settingcopy"><strong>Gateway not reachable</strong><small>Start the gateway (npm start), then press Retry.</small>${msg}</div><button class="btn small" data-sb="refresh">Retry</button></div>`;
    return;
  }
  const conn = state.connections.find((c) => c.id === state.connectionId);
  const connOptions = `<option value="">${state.connections.length ? "Choose a sign-in…" : "No sign-in yet"}</option>` +
    state.connections.map((c) => `<option value="${esc(c.id)}"${c.id === state.connectionId ? " selected" : ""}>${esc(c.label)}${c.kind === "token" ? " (token)" : ""}${c.needsSignIn ? " · sign in again" : ""}</option>`).join("");
  const login = busy === "login"
    ? `<button class="btn small" data-sb="cancelLogin">Cancel</button>`
    : `<button class="btn primary small" data-sb="login"${busy ? " disabled" : ""}>Sign in with Supabase</button>`;
  let html = `<div class="settingrow sb-row">${icon}<div class="settingcopy"><strong>Account</strong>` +
    `<small>${busy === "login" ? "Approve Kairo in the browser tab that opened, then come back here…" : "Sign in once; the gateway remembers it for every workspace."}</small>` +
    `<div class="sb-line"><select id="sbConn" class="sb-select"${busy ? " disabled" : ""}>${connOptions}</select>${conn ? `<button class="btn small" data-sb="remove" title="Remove this sign-in from the gateway">Remove</button>` : ""}</div>` +
    `<div class="sb-line">${login}</div>` +
    `<details class="sb-token" id="sbTokenBox"${tokenOpen ? " open" : ""}><summary>Use an access token instead</summary>` +
    `<small>Create one in Supabase: Account → Access Tokens (starts with sbp_). It is sent to your local gateway only.</small>` +
    `<div class="sb-line"><input id="sbToken" class="sb-input" type="password" autocomplete="off" spellcheck="false" placeholder="sbp_…"></div>` +
    `<div class="sb-line"><input id="sbTokenLabel" class="sb-input" type="text" maxlength="60" placeholder="Name (optional), e.g. Work"><button class="btn small" data-sb="saveToken"${busy ? " disabled" : ""}>${busy === "token" ? "Checking…" : "Save"}</button></div></details>` +
    `</div></div>`;
  if (conn) {
    const projects = state.projects;
    const selected = state.project?.ref;
    const options = projects
      ? `<option value="">${projects.length ? "Choose a project…" : "No projects"}</option>` + projects.map((p) => `<option value="${esc(p.ref)}"${p.ref === selected ? " selected" : ""}>${esc(p.name)}${p.region ? ` · ${esc(p.region)}` : ""}${p.status && !/ACTIVE_HEALTHY/i.test(p.status) ? ` · ${esc(p.status.toLowerCase().replace(/_/g, " "))}` : ""}</option>`).join("")
      : selected ? `<option value="${esc(selected)}" selected>${esc(state.project!.name)}</option>` : `<option value="">${busy === "projects" ? "Loading…" : "Press Reload"}</option>`;
    html += `<div class="settingrow sb-row"><div class="settingicon">${ICON.database}</div><div class="settingcopy"><strong>Project for this workspace</strong><small>Kairo works on this project only while this folder is open.</small>` +
      `<div class="sb-line"><select id="sbProject" class="sb-select"${busy ? " disabled" : ""}>${options}</select><button class="btn small" data-sb="loadProjects"${busy ? " disabled" : ""}>${busy === "projects" ? "Loading…" : "Reload"}</button></div>` +
      (selected ? `<div class="sb-line"><button class="btn small" data-sb="test"${busy ? " disabled" : ""}>${busy === "test" ? "Testing…" : "Test connection"}</button></div>` : "") +
      `</div></div>`;
    if (selected) {
      html += `<div class="settingrow"><div class="settingicon">${ICON.shield}</div><div class="settingcopy"><strong>Run changes without asking (this project)</strong><small>Off: every change shows its SQL or details and waits for Allow. Risky changes (deletes without WHERE, drops, turning off row level security) still ask while “Always confirm destructive actions” is on.</small></div>` +
        `<button class="toggle${state.autoAllow ? " on" : ""}" role="switch" aria-checked="${state.autoAllow}" data-sb="autoAllow"></button></div>`;
    }
  }
  if (msg) html += `<div class="settingrow sb-msgrow">${msg}</div>`;
  box.innerHTML = html;
  const t = document.getElementById("sbToken") as HTMLInputElement | null;
  if (t && typed) t.value = typed;
  const tl = document.getElementById("sbTokenLabel") as HTMLInputElement | null;
  if (tl && typedLabel) tl.value = typedLabel;
}
