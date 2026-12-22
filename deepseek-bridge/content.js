// Isolated-world content script: relays hook events to the extension and runs page commands.
window.addEventListener("message", (ev) => {
  if (ev.source !== window) return;
  const data = ev.data;
  if (!data || data.__kairoDS !== true || !data.payload) return;
  try { chrome.runtime.sendMessage({ type: "ds-hook", payload: data.payload }); } catch { /* */ }
});

function dsTextarea() {
  return document.querySelector('textarea[placeholder="Message DeepSeek"]') || document.querySelector("textarea");
}
function dsSendButton() {
  return document.querySelector('div[role="button"].ds-button--primary.ds-button--filled.ds-button--circle');
}
function dsDeepThinkToggle() {
  for (const el of document.querySelectorAll(".ds-toggle-button")) {
    if ((el.textContent || "").includes("DeepThink")) return el;
  }
  return null;
}
function dsDeepThinkState() {
  const t = dsDeepThinkToggle();
  return t ? t.getAttribute("aria-pressed") === "true" : null;
}

async function dsSend(text, thinking, sessionId, force) {
  // The rescue must land in the exact Kairo chat — navigate there first and retry via the queue.
  // force = the user's paste button: send in whatever chat is open on purpose.
  if (!force && sessionId && !location.href.includes(String(sessionId))) {
    try { location.assign("https://chat.deepseek.com/a/chat/s/" + encodeURIComponent(String(sessionId))); } catch { /* */ }
    return { ok: false, retryable: true, error: "navigating to the chat" };
  }
  const ta = dsTextarea();
  if (!ta) return { ok: false, error: "Composer not found (is the DeepSeek chat page open?)" };
  if (typeof thinking === "boolean") {
    const t = dsDeepThinkToggle();
    if (t && dsDeepThinkState() !== thinking) { t.click(); await new Promise(r => setTimeout(r, 150)); }
  }
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
  setter.call(ta, String(text));
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  ta.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise(r => setTimeout(r, 250));
  const btn = dsSendButton();
  if (!btn) return { ok: false, error: "Send button not found (it may be busy generating)" };
  btn.click();
  return { ok: true, thinking: dsDeepThinkState() };
}

function dsState() {
  const ta = dsTextarea();
  return {
    url: location.href,
    hasComposer: !!ta,
    typed: ta ? ta.value.slice(0, 2000) : "",
    sendReady: !!dsSendButton(),
    deepThink: dsDeepThinkState(),
  };
}

function dsToken() {
  const store = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      store[k] = localStorage.getItem(k);
    }
  } catch { /* */ }
  let creds = {};
  try { creds = JSON.parse(localStorage.getItem("__kairoDSCreds") || "{}"); } catch { /* */ }
  let token = creds.token || store.userToken || store.user_token || store.token || "";
  token = String(token).trim().replace(/^Bearer\s+/i, "");
  if (token.startsWith('"') && token.endsWith('"')) { try { token = JSON.parse(token); } catch { /* */ } }
  return {
    ok: true,
    token: String(token).trim(),
    deviceId: creds.deviceId || "",
    hifLeim: creds.hifLeim || "",
    shumeiDeviceId: creds.shumeiDeviceId || "",
    timezoneOffset: typeof creds.timezoneOffset === "number" ? creds.timezoneOffset : -new Date().getTimezoneOffset() * 60,
    store,
  };
}

// Auto-handoff: push the login to a waiting Kairo — on change AND as a 10s heartbeat,
// so the flow works no matter whether the user logged in before or after clicking Connect.
let lastNotifiedToken = "";
function notifyKairo() {
  const login = dsToken();
  if (!login.token) return;
  if (login.token === lastNotifiedToken && Date.now() - (window.__kairoLastNotify || 0) < 10000) return;
  lastNotifiedToken = login.token;
  window.__kairoLastNotify = Date.now();
  // The link wizard opens this profile with ?kairo-link=<nonce>; echoing it back is the only way
  // Kairo can tell THIS profile's login from the nine other profiles heartbeating at the same time.
  let kairoLink = "";
  try { kairoLink = new URL(location.href).searchParams.get("kairo-link") || ""; } catch { /* */ }
  try { chrome.runtime.sendMessage({ type: "ds-notify", login, kairoLink }); } catch { /* */ }
}
setInterval(notifyKairo, 4000);
setTimeout(notifyKairo, 800);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;
  if (msg.type === "ds-send") {
    dsSend(msg.text, msg.thinking, msg.sessionId, msg.force).then(sendResponse).catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === "ds-state") { sendResponse({ ok: true, state: dsState() }); return; }
  if (msg.type === "ds-token") { sendResponse(dsToken()); return; }
});

// ---- Kairo: paste & continue button (manual rescue) ----
// Shows while a message is queued on the extension side (captcha/rescue case).
// Tap it in the chat you want: the message pastes in and sends from THIS page.
let kairoBtn = null;
async function kairoQueueState() {
  let pending = null;
  let accId = null;
  try { const st = await chrome.storage.local.get(["kairoAccountId"]); accId = st.kairoAccountId || null; } catch { /* */ }
  for (const port of [8787, 8788, 8789, 8790, 8791]) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/kairo-deepseek-queue${accId ? "?account=" + encodeURIComponent(accId) : ""}`);
      const j = await r.json();
      // Only stop at the port that actually holds this profile's item; several Kairo
      // connections listen on consecutive ports (one per Chrome profile).
      if (j && j.pending && j.pending.id) { pending = j.pending; break; }
    } catch { /* try the next port */ }
  }
  if (pending) {
    if (!kairoBtn) {
      kairoBtn = document.createElement("button");
      kairoBtn.id = "kairoPasteBtn";
      kairoBtn.textContent = "📋 Kairo: paste & continue";
      kairoBtn.style.cssText = "position:fixed;bottom:96px;right:18px;z-index:2147483647;background:#2563eb;color:#fff;border:0;border-radius:10px;padding:12px 16px;font-size:14px;font-weight:600;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.35);";
      document.body.appendChild(kairoBtn);
    }
    kairoBtn.dataset.itemId = pending.id;
    kairoBtn.onclick = () => {
      kairoBtn.disabled = true;
      kairoBtn.textContent = "⏳ Sending…";
      chrome.runtime.sendMessage({ type: "ds-send-now", item: pending }, (r) => {
        if (!r || !r.ok) {
          kairoBtn.disabled = false;
          kairoBtn.textContent = "📋 Kairo: paste & continue";
          try { alert("Kairo: " + String((r && r.error) || "Could not send — reload this tab.")); } catch { /* */ }
        } else {
          kairoBtn.textContent = "✓ Sent — watch this chat";
        }
      });
    };
    if (!kairoBtn.isConnected) document.body.appendChild(kairoBtn);
    kairoBtn.hidden = false;
  } else if (kairoBtn) {
    kairoBtn.remove();
    kairoBtn = null;
  }
}
setInterval(kairoQueueState, 5000);
setTimeout(kairoQueueState, 1200);
