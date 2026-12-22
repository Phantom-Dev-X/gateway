import { $, $$, esc } from "../core/dom";
import { state } from "../core/state";
import { send } from "../core/vscode";
import { toast } from "../core/toast";
import { MODELS, MODEL_GROUPS, GROUPED_IDS, modelLabel, modelDisplayLabel, GatewayModel } from "../../shared/models";
import type { GatewayMode, DeepSeekAccountView, DeepSeekQueueView } from "../../shared/protocol";
import { openLinkWizard } from "./linkWizard";

/** Build/Plan/Teach switch and model picker (in the composer). */
export function initToolbar() {
  const on = (id: string, fn: () => void) => { const b = document.getElementById(id); if (b) b.addEventListener("click", fn); };
  on("chatgptProfileBtn", () => send({ type: "chatgptProfile" }));
  on("chatgptConnectBtn", () => send({ type: "chatgptConnect" }));
  on("chatgptFreshBtn", () => send({ type: "chatgptFresh" }));
  on("chatgptStopBtn", () => send({ type: "chatgptStop" }));
  on("chatgptStatusBtn", () => { chatgpt.expanded = !chatgpt.expanded; renderChatgpt(); });
  $("#modelOptions").innerHTML = modelRows()
    + `<label id="deepthinkRow" class="modelopt" style="display:none;cursor:pointer"><input type="checkbox" id="deepthinkToggle" checked style="margin-right:8px"><span><strong>DeepThink</strong><small>DeepSeek reasoning · on/off per request</small></span><span class="tick"></span></label>`
    + `<label id="metaThinkRow" class="modelopt" style="display:none;cursor:pointer"><input type="checkbox" id="metaThinkToggle" checked style="margin-right:8px"><span><strong>Thinking</strong><small>Meta AI · reasons before answering (+3-4s) · on/off per chat</small></span><span class="tick"></span></label>`
    + `<div id="metaConnectRow" class="modelopt" style="display:none"><button id="metaConnectBtn" type="button" class="connect-btn">Open Chrome &amp; connect Meta AI</button><small class="connect-note">One tap: your chosen profile hands its meta.ai login over. Needed for Thinking and for drawing pictures.</small></div>`
    + `<div id="deepseekConnectRow" class="modelopt" style="display:none"><button id="accountsOpenBtn" type="button" class="ds-accounts-open"><span class="ds-accounts-open-title">DeepSeek accounts</span><span class="ds-accounts-open-count" id="accountsOpenCount">none linked</span><span class="ds-accounts-open-chev" aria-hidden="true">›</span></button><button id="deepseekAddAccountBtn" type="button" class="connect-btn ghost">+ Connect another account</button><div id="deepseekLoginForm" class="ds-login" hidden><input id="deepseekLoginInput" type="text" placeholder="Paste the login JSON (DeepSeek bridge popup → Copy token)" aria-label="DeepSeek login JSON" /><div class="ds-login-actions"><button id="deepseekLoginCancel" type="button" class="ds-mini">Cancel</button><button id="deepseekLoginSave" type="button" class="connect-btn">Save login</button></div></div><button id="dsLinkBtn" type="button" class="connect-btn ghost ok">Link Chrome profiles</button><span class="tick"></span></div>`;
  const dtToggle = document.getElementById("deepthinkToggle") as HTMLInputElement | null;
  if (dtToggle) dtToggle.addEventListener("change", () => send({ type: "deepseekThink", enabled: !!dtToggle.checked }));
  const mtToggle = document.getElementById("metaThinkToggle") as HTMLInputElement | null;
  if (mtToggle) mtToggle.addEventListener("change", () => send({ type: "metaThink", enabled: !!mtToggle.checked }));
  const metaConnectBtn = document.getElementById("metaConnectBtn") as HTMLButtonElement | null;
  if (metaConnectBtn) metaConnectBtn.addEventListener("click", () => send({ type: "metaConnect" }));
  // A new account is a token you paste, not a website Kairo opens for you.
  const dsAdd = document.getElementById("deepseekAddAccountBtn") as HTMLButtonElement | null;
  if (dsAdd) dsAdd.addEventListener("click", (e) => {
    e.stopPropagation();
    const form = document.getElementById("deepseekLoginForm") as HTMLElement | null;
    const input = document.getElementById("deepseekLoginInput") as HTMLInputElement | null;
    if (!form || !input) return;
    form.hidden = false;
    input.value = "";
    input.focus();
    toast("Paste the login JSON, then Save login");
    return;
  });
  const dsLoginInput = document.getElementById("deepseekLoginInput") as HTMLInputElement | null;
  const dsForm = document.getElementById("deepseekLoginForm") as HTMLElement | null;
  const closeDsForm = () => { if (dsForm) dsForm.hidden = true; if (dsLoginInput) dsLoginInput.value = ""; };
  const saveDsLogin = () => {
    const text = (dsLoginInput?.value || "").trim();
    if (!text) { toast("Paste the login JSON first"); dsLoginInput?.focus(); return; }
    send({ type: "deepseekPasteLogin", text });
    closeDsForm();
  };
  document.getElementById("deepseekLoginSave")?.addEventListener("click", (e) => { e.stopPropagation(); saveDsLogin(); });
  document.getElementById("deepseekLoginCancel")?.addEventListener("click", (e) => { e.stopPropagation(); closeDsForm(); });
  dsLoginInput?.addEventListener("click", (e) => e.stopPropagation());
  dsLoginInput?.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); saveDsLogin(); }
    else if (e.key === "Escape") closeDsForm();
  });

  const dsLinkBtn = document.getElementById("dsLinkBtn") as HTMLButtonElement | null;
  // The list has a home of its own now: one row in the menu opens it.
  document.getElementById("accountsOpenBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("modelDropdown")?.classList.remove("open");
    openAccountsPopup();
  });
  document.getElementById("accountsClose")?.addEventListener("click", closeAccountsPopup);
  document.getElementById("accountsPopup")?.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).id === "accountsPopup") closeAccountsPopup();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !(document.getElementById("accountsPopup")?.hidden ?? true)) { e.stopPropagation(); closeAccountsPopup(); }
  }, true);
  if (dsLinkBtn) dsLinkBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openLinkWizard(send);
  });
  $("#buildMode").addEventListener("click", () => chooseMode("build"));
  $("#planMode").addEventListener("click", () => chooseMode("plan"));
  $("#teachMode").addEventListener("click", () => chooseMode("teach"));
  const dd = $("#modelDropdown");
  $("#modelButton").addEventListener("click", (e) => { e.stopPropagation(); dd.classList.toggle("open"); $("#modelButton").setAttribute("aria-expanded", String(dd.classList.contains("open"))); });
  $$<HTMLButtonElement>(".variant").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    const m = b.dataset.model as GatewayModel;
    renderModel(m);
    send({ type: "setModel", model: m });
    dd.classList.remove("open");
    toast(`${modelDisplayLabel(m)} selected`);
  }));
  $$<HTMLButtonElement>("[data-group-pick]").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    const g = MODEL_GROUPS.find((x) => x.key === b.dataset.groupPick);
    if (!g) return;
    // keep the variant you used last, otherwise the group's default
    const active = state.model && g.variants.some((v) => v.id === state.model) ? state.model : (g.pick as GatewayModel);
    renderModel(active as GatewayModel);
    send({ type: "setModel", model: active as GatewayModel });
    dd.classList.remove("open");
    toast(`${modelDisplayLabel(active)} selected`);
  }));
  $$<HTMLButtonElement>(".modelopt").forEach((b) => b.addEventListener("click", () => {
    const m = b.dataset.model as GatewayModel;
    if (!m) return;   // the grouped "Meta AI" row answers through data-group-pick, not data-model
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

/** One row per choice; a group (Meta AI) gets a single row with its variants as a switch. */
function modelRows(): string {
  const out: string[] = [];
  const done = new Set<string>();
  for (const m of MODELS) {
    if (!GROUPED_IDS.includes(m.id)) {
      out.push(`<button class="modelopt" data-model="${m.id}"><span class="modelsigil">${esc(m.sigil)}</span><span><strong>${esc(m.label)}</strong><small>${esc(m.blurb)}</small></span><span class="tick"></span></button>`);
      continue;
    }
    const g = MODEL_GROUPS.find((x) => x.variants.some((v) => v.id === m.id));
    if (!g || done.has(g.key)) continue;
    done.add(g.key);
    out.push(`<div class="modelgroup" data-group="${esc(g.key)}">
      <button class="modelopt" data-group-pick="${esc(g.key)}"><span class="modelsigil">${esc(g.sigil)}</span><span><strong>${esc(g.label)}</strong><small>${esc(g.blurb)}</small></span><span class="tick"></span></button>
      <div class="variants">${g.variants.map((v) => `<button class="variant" data-model="${esc(v.id)}" title="${esc(v.hint)}">${esc(v.label)}</button>`).join("")}</div>
    </div>`);
  }
  return out.join("");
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
  const mtRow = document.getElementById("metaThinkRow");
  if (mtRow) mtRow.style.display = model === "META_THINK" || model === "META_ANON" ? "flex" : "none";
  const mcRow = document.getElementById("metaConnectRow");
  if (mcRow) mcRow.style.display = GROUPED_IDS.includes(model) ? "block" : "none";
  const dsRow = document.getElementById("deepseekConnectRow");
  if (dsRow) dsRow.style.display = model === "DEEPSEEK" ? "block" : "none";
  renderChatgpt();
  $("#currentModel").textContent = modelDisplayLabel(model).toUpperCase();
  $$<HTMLElement>(".modelgroup").forEach((g) => g.classList.toggle("selected", GROUPED_IDS.includes(model)));
  $$<HTMLButtonElement>(".variant").forEach((v) => {
    const on = v.dataset.model === model;
    v.classList.toggle("selected", on);
    v.setAttribute("aria-pressed", String(on));
  });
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


/**
 * DeepSeek profile panel.
 *
 * Each linked Chrome profile gets a row with its live state. Two states need the user:
 *   - captcha → "Open this profile, solve it, then tap Solved"  [Solved]
 *   - token   → "Log in again, copy the token, then add it"     [input] [Add]
 * A parked profile stays out of the rotation until it is cleared, and a queued turn shows
 * as a waiting banner so it is obvious why nothing is happening yet.
 */
let panelAccounts: DeepSeekAccountView[] = [];
let panelQueue: DeepSeekQueueView | null = null;
/** Typed-but-not-yet-added tokens, kept across repaints. */
const tokenDrafts: Record<string, string> = {};
let ticking = false;

function secsLeft(until: number): number {
  return Math.max(0, Math.round((until - Date.now()) / 1000));
}

/** The popup that holds the whole list, so the model menu stays a menu. */
export function openAccountsPopup() {
  const popup = document.getElementById("accountsPopup");
  if (!popup) return;
  popup.hidden = false;
  paintPanel();
  document.getElementById("accountsClose")?.focus();
}
export function closeAccountsPopup() {
  const popup = document.getElementById("accountsPopup");
  if (popup) popup.hidden = true;
}

export function renderDeepseekAccounts(accounts: DeepSeekAccountView[], queue?: DeepSeekQueueView | null) {
  panelAccounts = accounts || [];
  panelQueue = queue ?? null;
  paintPanel();
  // The countdowns are absolute timestamps, so tick locally instead of waiting for the host.
  if (!ticking && panelAccounts.length) {
    ticking = true;
    setInterval(() => {
      if (!panelAccounts.length && !panelQueue) return;
      paintPanel();
    }, 1000);
  }
}

const STATUS_DOT: Record<string, string> = {
  ready: "#3fb950", resting: "#8b949e", captcha: "#d29922", token: "#f85149", paused: "#8b949e",
};

function paintPanel() {
  // The menu shows a one-line count; the list itself is in its own popup.
  const count = document.getElementById("accountsOpenCount");
  if (count) {
    const ready = panelAccounts.filter((a) => a.status === "ready").length;
    count.textContent = panelAccounts.length ? `${panelAccounts.length} linked · ${ready} ready` : "none linked";
  }
  const foot = document.getElementById("accountsFoot");
  if (foot) foot.textContent = panelAccounts.length ? `${panelAccounts.length} account(s) in the rotation · newest first` : "";
  const el = document.getElementById("accountsBody");
  if (!el) return;
  // The account list is repainted whenever DeepSeek reports a change (every few seconds). That used
  // to replace the token box under the user's fingers: focus vanished mid-paste and the box came
  // back empty. Remember where the caret was and put it back after the rebuild.
  const active = document.activeElement as HTMLInputElement | null;
  const keepId = active && el.contains(active) && (active as HTMLInputElement).dataset ? (active as HTMLInputElement).dataset.token || "" : "";
  const keepCaret = keepId ? active!.selectionStart : null;
  if (!panelAccounts.length && !panelQueue) { el.innerHTML = `<p class="accounts-empty">No DeepSeek account is linked yet. Use “+ Connect another account”, or “Link Chrome profiles” to pair the profiles you are already logged in with.</p>`; return; }

  const parts: string[] = [];

  if (panelQueue) {
    const left = secsLeft(panelQueue.until);
    parts.push(`<div style="margin-bottom:8px;padding:6px 8px;border-radius:8px;background:#1d2433;border:1px solid #2d3a52;font-size:11px">
      ⏳ <strong>Queued</strong> — every profile is cooling down. Sending in ${left}s.
    </div>`);
  }

  for (const a of panelAccounts) {
    const dot = STATUS_DOT[a.status] || "#8b949e";
    const detail = a.status === "resting" && a.until ? `Resting — free in ${secsLeft(a.until)}s` : a.detail;
    let actions = "";
    if (a.status === "captcha") {
      actions = `<button type="button" data-solved="${esc(a.id)}" style="margin-top:5px;padding:5px 10px;border-radius:7px;border:0;background:#d29922;color:#111;font-weight:600;cursor:pointer">Solved</button>`;
    } else if (a.status === "token") {
      actions = `<div style="display:flex;gap:6px;margin-top:5px">
        <input data-token="${esc(a.id)}" placeholder="Paste Copy token (whole JSON is best)" value="${esc(tokenDrafts[a.id] || "")}"
          style="flex:1;min-width:0;padding:5px 7px;border-radius:7px;border:1px solid #333;background:#0d0d0d;color:#eee;font-size:11px">
        <button type="button" data-add="${esc(a.id)}" style="padding:5px 10px;border-radius:7px;border:0;background:#4f8cff;color:#fff;font-weight:600;cursor:pointer">Add</button>
      </div>`;
    }
    parts.push(`<div style="padding:6px 4px;border-bottom:1px solid #1e1e1e">
      <div style="display:flex;align-items:center;gap:6px">
        <span style="width:7px;height:7px;border-radius:50%;background:${dot};flex:none"></span>
        <strong style="font-size:11px">${esc(a.label)}</strong>
      </div>
      <small style="opacity:.8;display:block;margin-top:2px">${esc(detail)}</small>
      ${actions}
    </div>`);
  }

  el.innerHTML = parts.join("");

  el.querySelectorAll("[data-solved]").forEach((b) => b.addEventListener("click", () => {
    const id = (b as HTMLElement).dataset.solved || "";
    send({ type: "dsAccountSolved", accountId: id } as any);
    toast("Profile marked solved — rejoining the queue");
  }));

  el.querySelectorAll("[data-token]").forEach((i) => i.addEventListener("input", () => {
    const id = (i as HTMLInputElement).dataset.token || "";
    tokenDrafts[id] = (i as HTMLInputElement).value;
  }));

  el.querySelectorAll("[data-add]").forEach((b) => b.addEventListener("click", () => {
    const id = (b as HTMLElement).dataset.add || "";
    const input = el.querySelector(`[data-token="${id}"]`) as HTMLInputElement | null;
    const token = (input?.value || tokenDrafts[id] || "").trim();
    if (!token) { toast("Paste the token first (bridge popup → Copy token)"); return; }
    send({ type: "dsAccountToken", accountId: id, token } as any);
    toast("Testing that token…");
    delete tokenDrafts[id];
  }));

  // A paste or a drop can land before the input event does; keep the draft in step either way.
  el.querySelectorAll("[data-token]").forEach((i) => {
    const input = i as HTMLInputElement;
    const save = () => { tokenDrafts[input.dataset.token || ""] = input.value; };
    input.addEventListener("paste", () => setTimeout(save, 0));
    input.addEventListener("change", save);
  });

  if (keepId) {
    const again = Array.from(el.querySelectorAll<HTMLInputElement>("[data-token]")).find((i) => (i.dataset.token || "") === keepId);
    if (again) {
      again.focus();
      if (keepCaret != null) { try { again.setSelectionRange(keepCaret, keepCaret); } catch { /* */ } }
    }
  }
}
