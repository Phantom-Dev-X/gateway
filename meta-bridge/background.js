// Kairo Meta AI Login Bridge.
//
// meta.ai keeps its session in cookies that a page script cannot read (httpOnly), so the job of
// this extension is simply: read this profile's meta.ai cookies with chrome.cookies, POST them to
// the Kairo that is listening on 127.0.0.1, and report what happened. Nothing else leaves the
// browser, nothing is uploaded anywhere except your own machine.

const KAIRO_PORTS = [8792, 8793, 8794, 8795, 8796];
// The cookies Kairo needs; `datr` and `ecto_1_sess` are the two it cannot work without.
const WANTED = ["datr", "ecto_1_sess", "abra_sess", "datr_sess", "sb", "c_user", "xs"];

function getAllCookies() {
  return new Promise((resolve) => {
    chrome.cookies.getAll({ domain: "meta.ai" }, (list) => {
      if (chrome.runtime.lastError) { resolve({ error: String(chrome.runtime.lastError.message || "cookies unreadable") }); return; }
      const all = Array.isArray(list) ? list : [];
      // Prefer the named ones, and keep any other meta.ai cookie as a fallback (Kairo validates).
      const named = all.filter((c) => WANTED.includes(c.name));
      const chosen = named.length ? [...named, ...all.filter((c) => !named.includes(c))] : all;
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

/** Is a Kairo actually waiting for a login on this port? Nothing is sent unless it is. */
async function kairoWaiting(port) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`http://127.0.0.1:${port}/kairo-meta-ping`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const json = await res.json().catch(() => ({}));
    return !!(json && json.ok && json.waiting);
  } catch { return false; }
}

async function postToKairo(payload) {
  for (const port of KAIRO_PORTS) {
    {
      try {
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
        // A Kairo that answers 400 is up but refused these cookies — say why, do not keep trying.
        if (res.status === 400) return { ok: false, port, error: json && json.error ? json.error : "Kairo refused the cookies" };
        if (res.status === 404) return { ok: false, port, error: "This Kairo build has no Meta connect yet — update Kairo, then try again." };
      } catch { /* port closed or Kairo not running: try the next one */ }
    }
  }
  return { ok: false, error: "Kairo is not listening. Press Connect in Kairo first (the Meta AI section), then try again." };
}

/**
 * The automatic path: meta.ai opened in the profile Kairo asked for. Only posts when that Kairo
 * says it is waiting, so no login ever leaves the browser uninvited.
 */
async function autoConnect() {
  for (const port of KAIRO_PORTS) {
    if (!(await kairoWaiting(port))) continue;
    const result = await connect();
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

async function connect() {
  const got = await getAllCookies();
  if (got.error) return { ok: false, error: got.error };
  if (!got.cookies.length) {
    return { ok: false, error: "No meta.ai cookies in this Chrome profile. Open meta.ai here, sign in, then reload this popup." };
  }
  if (!got.cookies.some((c) => c.name === "datr") || !got.cookies.some((c) => c.name === "ecto_1_sess")) {
    return { ok: false, error: "This profile has meta.ai cookies but not a signed-in session (no datr/ecto_1_sess). Sign in to meta.ai in this profile first." };
  }
  return postToKairo({ cookies: got.cookies });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "meta-connect") { connect().then(sendResponse); return true; }
  if (msg && msg.type === "meta-auto") { autoConnect().then(sendResponse); return true; }
  if (msg && msg.type === "meta-status") {
    chrome.storage.local.get(["kairoMetaPairedAt", "kairoMetaPort"], (s) => sendResponse({ ok: true, state: s || {} }));
    return true;
  }
  return false;
});
