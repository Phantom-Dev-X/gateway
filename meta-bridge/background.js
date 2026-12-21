// Kairo Meta AI Login Bridge.
//
// meta.ai keeps its session in cookies that a page script cannot read (httpOnly), so the job of
// this extension is simply: read this profile's meta.ai cookies with chrome.cookies, POST them to
// the Kairo that is listening on 127.0.0.1, and report what happened. Nothing else leaves the
// browser, nothing is uploaded anywhere except your own machine.

const KAIRO_PORTS = [8792, 8793, 8794, 8795, 8796];
// The cookies Kairo needs by name; `datr` and `ecto_1_sess` are the two it cannot work without.
// Anything else on meta.ai is carried along as a fallback (Kairo decides what is enough).
const WANTED = ["datr", "ecto_1_sess", "abra_sess"];

function getAllCookies() {
  return new Promise((resolve) => {
    chrome.cookies.getAll({ domain: "meta.ai" }, (list) => {
      if (chrome.runtime.lastError) { resolve({ error: String(chrome.runtime.lastError.message || "cookies unreadable") }); return; }
      const all = Array.isArray(list) ? list : [];
      // Sites can hold the same cookie name on several hosts (meta.ai and www.meta.ai). The
      // site-wide one (".meta.ai") and the newest expiry win, so a stale duplicate cannot win
      // the tie and hand Kairo a dead session.
      const rank = (c) => (String(c.domain || "").startsWith(".") ? 0 : 1);
      const sorted = [...all].sort((a, b) => rank(a) - rank(b) || (b.expirationDate || 0) - (a.expirationDate || 0));
      // Prefer the named ones, and keep any other meta.ai cookie as a fallback (Kairo validates).
      const named = sorted.filter((c) => WANTED.includes(c.name));
      const chosen = named.length ? [...named, ...sorted.filter((c) => !named.includes(c))] : sorted;
      const seen = new Set();
      const out = [];
      for (const c of chosen) {
        if (!c || !c.name || typeof c.value !== "string" || seen.has(c.name)) continue;
        seen.add(c.name);
        out.push({ name: c.name, value: c.value });
      }
      resolve({ cookies: out });
    });
  });
}

/**
 * Who holds this port? `atKairo` is true only when a Kairo answers and names itself, so cookies are
 * never posted to whatever else happens to be listening on 8792-8796. `waiting` also requires
 * Kairo to be expecting a login right now.
 */
async function kairoInfo(port) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`http://127.0.0.1:${port}/kairo-meta-ping`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { atKairo: false, waiting: false };
    const json = await res.json().catch(() => ({}));
    const atKairo = !!(json && json.ok && json.app === "kairo-meta");
    return { atKairo, waiting: atKairo && !!json.waiting };
  } catch { return { atKairo: false, waiting: false }; }
}

/** Is a Kairo actually waiting for a login on this port? Nothing is sent uninvited. */
async function kairoWaiting(port) {
  return (await kairoInfo(port)).waiting;
}

async function postToKairo(payload, preferPort) {
  let answered = null;
  // The port whose ping said "waiting" comes first: with two Kairo windows open, the login goes to
  // the one that asked for it, not to whichever happens to sit on the lowest port.
  const ports = preferPort ? [preferPort, ...KAIRO_PORTS.filter((p) => p !== preferPort)] : KAIRO_PORTS;
  for (const port of ports) {
    {
      try {
        // Never post cookies to a port that has not identified itself as Kairo.
        if (!(await kairoInfo(port)).atKairo) continue;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        const res = await fetch(`http://127.0.0.1:${port}/kairo-meta-login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const json = await res.json().catch(() => ({}));
        if (res.ok && json && json.ok) {
          chrome.storage.local.set({ kairoMetaPairedAt: Date.now(), kairoMetaPort: port });
          return { ok: true, port };
        }
        // A Kairo that answers with an error is up but refused — say why, do not claim silence.
        answered = { port, status: res.status, error: json && json.error };
        if (res.status === 404) return { ok: false, port, error: "This Kairo build has no Meta connect yet — update Kairo, then try again." };
        if (res.status === 400) return { ok: false, port, error: answered.error || "Kairo refused the cookies" };
        if (res.status === 403) return { ok: false, port, error: "Kairo refused the connection (it only accepts browser extensions). Update the bridge and try again." };
      } catch { /* port closed or Kairo not running: try the next one */ }
    }
  }
  if (answered) {
    return { ok: false, port: answered.port, error: answered.error || `Kairo answered with HTTP ${answered.status} and did not take the cookies.` };
  }
  return { ok: false, error: "Kairo is not listening. Press Connect in Meta AI's section in Kairo first, then try again." };
}

/**
 * The automatic path: meta.ai opened in the profile Kairo asked for. Only posts when that Kairo
 * says it is waiting, so no login ever leaves the browser uninvited.
 */
async function autoConnect() {
  for (const port of KAIRO_PORTS) {
    if (!(await kairoWaiting(port))) continue;
    const result = await connect(port);
    // Report plainly, because this happens without the user pressing anything.
    if (result && result.ok) {
      chrome.notifications?.create?.({
        type: "basic",
        iconUrl: "icon.png",
        title: "Kairo Meta AI",
        message: "Login handed over. You can close Chrome.",
      });
    }
    return result;
  }
  return { ok: false, skipped: true, error: "Kairo is not waiting for a Meta AI login." };
}

async function connect(preferPort) {
  const got = await getAllCookies();
  if (got.error) return { ok: false, error: got.error };
  if (!got.cookies.length) {
    return { ok: false, error: "No meta.ai cookies in this Chrome profile. Open meta.ai here, sign in, then reload this popup." };
  }
  if (!got.cookies.some((c) => c.name === "datr") || !got.cookies.some((c) => c.name === "ecto_1_sess")) {
    return { ok: false, error: "This profile has meta.ai cookies but not a signed-in session (no datr/ecto_1_sess). Sign in to meta.ai in this profile first." };
  }
  return postToKairo({ cookies: got.cookies }, preferPort);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "meta-connect") { connect().then(sendResponse); return true; }
  if (msg && msg.type === "meta-auto") {
    // Only the tab Kairo opened (auto.js sends this message only there) may answer on its own.
    autoConnect().then(sendResponse);
    return true;
  }
  if (msg && msg.type === "meta-status") {
    chrome.storage.local.get(["kairoMetaPairedAt", "kairoMetaPort"], (s) => sendResponse({ ok: true, state: s || {} }));
    return true;
  }
  return false;
});
