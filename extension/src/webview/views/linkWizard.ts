/**
 * Chrome profile link wizard overlay (Batch 3): pick which profile is the boss,
 * which are workers, then link them one by one — Kairo opens each profile's
 * DeepSeek page, the bridge pairs the account, and the window closes itself.
 */
type Send = (m: any) => void;

let sendFn: Send = () => { };
let overlay: HTMLElement | null = null;
let selected: Record<string, "boss" | "worker"> = {};
let lastState: any = null;

function esc(s: string): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c));
}

function ensureOverlay() {
  if (overlay && overlay.isConnected) return overlay;
  overlay = document.createElement("div");
  overlay.id = "kairoDsLinkOverlay";
  overlay.style.cssText = "position:fixed;inset:0;z-index:2147483646;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;";
  overlay.innerHTML = `<div style="background:#151515;border:1px solid #333;border-radius:12px;padding:18px;width:min(520px,92vw);max-height:82vh;overflow:auto;color:#eee;font-size:13px">
    <h3 style="margin:0 0 4px">Link Chrome profiles</h3>
    <small style="opacity:.75">One Chrome profile = one DeepSeek account. Pick the boss profile and the workers — Kairo opens each profile in turn, the bridge links the account, and the window closes itself.</small>
    <div id="dsLinkList" style="margin:12px 0"></div>
    <div id="dsLinkProgress" style="white-space:pre-wrap;font-size:12px;opacity:.9;max-height:180px;overflow:auto;background:#0d0d0d;border-radius:8px;padding:8px;display:none"></div>
    <div style="margin-top:12px;border-top:1px solid #222;padding-top:10px">
      <small style="opacity:.75">Fallback: in that profile open the Kairo bridge popup \u2192 <strong>Copy token</strong> \u2192 paste it here.</small>
      <input id="dsLinkTokenInput" placeholder="Paste token or login JSON" style="width:100%;margin-top:6px;padding:7px;border-radius:8px;border:1px solid #333;background:#0d0d0d;color:#eee;box-sizing:border-box">
      <div style="display:flex;gap:8px;margin-top:6px">
        <button id="dsLinkTokenBoss" style="padding:7px 12px;border-radius:8px;border:1px solid #4f8cff;background:transparent;color:#4f8cff;cursor:pointer">Add as Boss</button>
        <button id="dsLinkTokenWorker" style="padding:7px 12px;border-radius:8px;border:1px solid #7bdcb5;background:transparent;color:#7bdcb5;cursor:pointer">Add as Worker</button>
      </div>
    </div>
    <div style="display:flex;gap:8px;margin-top:12px">
      <button id="dsLinkStart" style="padding:8px 14px;border-radius:8px;border:0;background:#4f8cff;color:#fff;font-weight:600;cursor:pointer">Start linking</button>
      <button id="dsLinkNext" style="padding:8px 14px;border-radius:8px;border:1px solid #4f8cff;background:transparent;color:#4f8cff;cursor:pointer;display:none">Next profile</button>
      <button id="dsLinkStop" style="padding:8px 14px;border-radius:8px;border:1px solid #666;background:transparent;color:#ccc;cursor:pointer;display:none">Stop</button>
      <span style="flex:1"></span>
      <button id="dsLinkClose" style="padding:8px 14px;border-radius:8px;border:1px solid #444;background:transparent;color:#ccc;cursor:pointer">Close</button>
    </div>
  </div>`;
  document.body.appendChild(overlay);
  (overlay.querySelector("#dsLinkClose") as HTMLButtonElement).onclick = () => { if (overlay) overlay.style.display = "none"; };
  (overlay.querySelector("#dsLinkStart") as HTMLButtonElement).onclick = () => {
    const selections = Object.entries(selected).map(([dir, role]) => ({ dir, role, name: (lastState?.profiles || []).find((p: any) => p.dir === dir)?.name || dir }));
    if (!selections.some((x) => x.role === "boss")) { alert("Pick which profile is the BOSS first."); return; }
    sendFn({ type: "dsLinkStart", selections });
  };
  (overlay.querySelector("#dsLinkNext") as HTMLButtonElement).onclick = () => sendFn({ type: "dsLinkNext" });
  (overlay.querySelector("#dsLinkStop") as HTMLButtonElement).onclick = () => sendFn({ type: "dsLinkStop" });
  const sendToken = (role: "boss" | "worker") => {
    const input = overlay!.querySelector("#dsLinkTokenInput") as HTMLInputElement;
    const token = (input?.value || "").trim();
    if (!token) { alert("Paste the token first (bridge popup \u2192 Copy token)."); return; }
    sendFn({ type: "dsLinkToken", token, role });
    input.value = "";
  };
  (overlay.querySelector("#dsLinkTokenBoss") as HTMLButtonElement).onclick = () => sendToken("boss");
  (overlay.querySelector("#dsLinkTokenWorker") as HTMLButtonElement).onclick = () => sendToken("worker");
  return overlay;
}

export function openLinkWizard(send: Send) {
  sendFn = send;
  const el = ensureOverlay();
  el.style.display = "flex";
  sendFn({ type: "dsLinkGet" });
}

export function renderLinkWizardState(state: any) {
  lastState = state;
  const el = ensureOverlay();
  el.style.display = "flex";
  const list = el.querySelector("#dsLinkList") as HTMLElement;
  const profiles: { dir: string; name: string }[] = state?.profiles || [];
  if (!state?.linking) {
    // selection step: one boss radio + worker checkboxes
    if (!Object.keys(selected).length && profiles.length) selected[profiles[0].dir] = "boss";
    list.innerHTML = profiles.map((p) => {
      const role = selected[p.dir] || "";
      return `<div style="display:flex;align-items:center;gap:10px;padding:6px 4px;border-bottom:1px solid #222">
        <strong style="flex:1">${esc(p.name)} <small style="opacity:.6">(${esc(p.dir)})</small></strong>
        <label style="cursor:pointer"><input type="radio" name="dsLinkBoss" data-dir="${esc(p.dir)}" ${role === "boss" ? "checked" : ""}> Boss</label>
        <label style="cursor:pointer"><input type="checkbox" data-dir="${esc(p.dir)}" ${role === "worker" ? "checked" : ""}> Worker</label>
      </div>`;
    }).join("") || `<div style="opacity:.7">No Chrome profiles found on this machine.</div>`;
    list.querySelectorAll("input[type=radio]").forEach((r) => r.addEventListener("change", () => {
      const dir = (r as HTMLElement).dataset.dir || "";
      const prevBoss = Object.entries(selected).find(([, v]) => v === "boss");
      if (prevBoss && prevBoss[0] !== dir) selected[prevBoss[0]] = "worker";
      selected[dir] = "boss";
      renderLinkWizardState(state);
    }));
    list.querySelectorAll("input[type=checkbox]").forEach((c) => c.addEventListener("change", () => {
      const dir = (c as HTMLElement).dataset.dir || "";
      if ((c as HTMLInputElement).checked) selected[dir] = "worker";
      else delete selected[dir];
    }));
  } else {
    list.innerHTML = `<div style="opacity:.85">Linking in progress…</div>`;
  }
  const prog = el.querySelector("#dsLinkProgress") as HTMLElement;
  const lines: string[] = state?.progress || [];
  if (lines.length) { prog.style.display = "block"; prog.textContent = lines.join("\n"); prog.scrollTop = prog.scrollHeight; }
  (el.querySelector("#dsLinkStart") as HTMLButtonElement).style.display = state?.linking ? "none" : "inline-block";
  (el.querySelector("#dsLinkNext") as HTMLButtonElement).style.display = state?.linking ? "inline-block" : "none";
  (el.querySelector("#dsLinkStop") as HTMLButtonElement).style.display = state?.linking ? "inline-block" : "none";
}
