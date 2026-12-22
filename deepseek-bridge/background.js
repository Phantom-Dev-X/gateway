// Relays stream events to the popup and routes commands to the active DeepSeek tab.
const ports = new Set();
const recent = []; // last payloads for popup reconnects
const MAX = 300;

// Login handoff + Chrome-rescue channel to a locally running Kairo. JSON POST only, localhost only.
const KAIRO_PORTS = [8787, 8788, 8789, 8790, 8791];
let awaiting = null;      // { id, port, sentAt, respId, answer, thinking } — a rescue send in flight
let lastDoneId = "";
let lastQueuePort = null;
let kairoAccountId = null; // this profile's account id (from the login response) — queue items are routed by it

async function postReply(port, body) {
  try {
    await fetch(`http://127.0.0.1:${port}/kairo-deepseek-reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return true;
  } catch { return false; }
}

async function notifyKairo(login, kairoLink) {
  if (!login || !login.token) return false;
  const body = JSON.stringify({
    token: String(login.token),
    deviceId: String(login.deviceId || ""),
    hifLeim: String(login.hifLeim || ""),
    shumeiDeviceId: String(login.shumeiDeviceId || ""),
    timezoneOffset: typeof login.timezoneOffset === "number" ? login.timezoneOffset : undefined,
    kairoLink: String(kairoLink || ""),
  });
  for (const port of KAIRO_PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/kairo-deepseek-login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (res.ok) {
        const j = await res.json().catch(() => ({}));
        if (j && j.ok) {
          try {
            chrome.storage.local.set({ kairoPairedAt: Date.now(), ...(j.accountId ? { kairoAccountId: j.accountId } : {}) });
            if (j.accountId) kairoAccountId = String(j.accountId);
          } catch { /* */ }
          return { paired: true, closeWindow: j.closeWindow === true };
        }
      }
    } catch { /* try the next port */ }
  }
  return false;
}

// Chrome rescue: Kairo queues a message (usually after a captcha dropped a headless send);
// we type it into the real DeepSeek page and post the captured reply back.
// opts.force = the user's manual paste button: send in whatever chat is open.
function startSend(pend, port, opts = {}) {
  if (awaiting) return;
  chrome.tabs.query({ url: "*://*.deepseek.com/*" }, (tabs) => {
    const tab = tabs.find((t) => t.active) || tabs[0];
    if (!tab) { if (!opts.force) { lastDoneId = pend.id; postReply(port, { id: pend.id, status: "error", text: "No DeepSeek tab is open in Chrome." }); } return; }
    chrome.tabs.sendMessage(tab.id, { type: "ds-send", text: pend.text, thinking: pend.thinking, sessionId: pend.sessionId || null, force: !!opts.force }, (r) => {
      if (!r || !r.ok) {
        if (r && r.retryable) return; // page is navigating to the right chat — keep it queued
        lastDoneId = pend.id;
        postReply(port, { id: pend.id, status: "error", text: String((r && r.error) || "The DeepSeek page did not accept the message (reload the tab).") });
        return;
      }
      awaiting = { id: pend.id, port, sentAt: Date.now(), respId: null, answer: "", thinking: "" };
    });
  });
}

async function findKairoPort() {
  for (const port of KAIRO_PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/kairo-deepseek-queue${kairoAccountId ? "?account=" + encodeURIComponent(kairoAccountId) : ""}`);
      if (res.ok) return port;
    } catch { /* next */ }
  }
  return null;
}

async function checkQueue() {
  if (awaiting && Date.now() - awaiting.sentAt > 240000) {
    const a = awaiting; awaiting = null; lastDoneId = a.id;
    postReply(a.port, { id: a.id, status: "timeout", text: "" });
    return;
  }
  if (awaiting) return;
  for (const port of KAIRO_PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/kairo-deepseek-queue${kairoAccountId ? "?account=" + encodeURIComponent(kairoAccountId) : ""}`);
      if (!res.ok) continue;
      const j = await res.json();
      const pend = j && j.pending;
      // Keep looking: with several Chrome profiles each Kairo connection listens on its own
      // port, and the item meant for THIS profile may well be queued on a later one. Returning
      // on the first port that simply had nothing meant a captcha rescue for profile 2..5 was
      // never picked up and the send timed out instead.
      if (!pend || pend.id === lastDoneId) continue;
      startSend(pend, port);
      return;
    } catch { /* try the next port */ }
  }
}

function trackReplyEvents(payload) {
  if (!awaiting || !payload) return;
  if (payload.kind === "request") { awaiting.respId = null; awaiting.answer = ""; awaiting.thinking = ""; return; }
  if (payload.kind === "events") {
    for (const e of payload.events || []) {
      if (e && e.type === "ready") awaiting.respId = e.responseMessageId;
      if (e && e.type === "fragment" && e.kind === "RESPONSE") awaiting.answer = String(e.content || "");
      if (e && e.type === "fragment" && e.kind === "THINK") awaiting.thinking = String(e.content || "");
    }
    return;
  }
  if (payload.kind === "end") {
    const a = awaiting;
    awaiting = null;
    lastDoneId = a.id;
    const text = a.answer || a.thinking || "";
    postReply(a.port, { id: a.id, text, status: text ? "ok" : "empty", responseMessageId: a.respId });
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "ds-stream") return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  try { port.postMessage({ type: "hello", recent }); } catch { /* */ }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;
  if (msg.type === "ds-hook") {
    recent.push(msg.payload);
    while (recent.length > MAX) recent.shift();
    trackReplyEvents(msg.payload);
    for (const p of ports) { try { p.postMessage({ type: "hook", payload: msg.payload }); } catch { /* */ } }
    return;
  }
  if (msg.type === "ds-notify") {
    try { chrome.storage.local.set({ kairoLastLogin: msg.login }); } catch { /* */ }
    notifyKairo(msg.login, msg.kairoLink).then((r) => {
      sendResponse({ ok: true, paired: !!(r && r.paired) });
      // Link wizard: after this profile pairs, close the window it was opened in so
      // the next profile can take over. Only ever on an explicit wizard request.
      if (r && r.closeWindow && sender && sender.tab && typeof sender.tab.windowId === "number") {
        const winId = sender.tab.windowId;
        setTimeout(() => { try { chrome.windows.remove(winId); } catch { /* */ } }, 1500);
      }
    });
    checkQueue();
    return true;
  }
  if (msg.type === "ds-send-now") {
    // The floating "Kairo: paste & continue" button — send in whatever chat is open.
    if (awaiting) { sendResponse({ ok: false, error: "A message is already being sent — check the chat." }); return; }
    const item = msg.item;
    if (!item || !item.id || !item.text) { sendResponse({ ok: false, error: "Nothing is queued to send." }); return; }
    (async () => {
      const port = await findKairoPort();
      if (!port) { sendResponse({ ok: false, error: "Kairo is not reachable — is VS Code open?" }); return; }
      startSend(item, port, { force: true });
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (msg.type === "ds-command") {
    chrome.tabs.query({ url: "*://*.deepseek.com/*" }, (tabs) => {
      const tab = tabs.find(t => t.active) || tabs[0];
      if (!tab) { sendResponse({ ok: false, error: "No DeepSeek tab is open" }); return; }
      chrome.tabs.sendMessage(tab.id, msg.msg, (r) => sendResponse(r || { ok: false, error: "The page did not answer (reload the DeepSeek tab)" }));
    });
    return true;
  }
});
