const $ = (id) => document.getElementById(id);
let think = "", answer = "", usageLine = "", lastIds = null;

function render() {
  $("think").textContent = think || "(empty)";
  $("answer").textContent = answer || "(empty)";
  $("usage").textContent = usageLine || "(nothing yet)";
  $("thinkPill").textContent = "DeepThink: " + (lastThink == null ? "?" : lastThink ? "ON" : "OFF");
}
let lastThink = null;

function handlePayload(p) {
  if (p.kind === "request") {
    let th = null;
    try { th = JSON.parse(p.body).thinking_enabled; } catch { /* */ }
    lastThink = th;
    $("status").textContent = "Sent from the page ✓ (thinking_enabled=" + th + ")";
  } else if (p.kind === "events") {
    for (const e of p.events || []) {
      if (e.type === "ready") { lastIds = e; $("status").textContent = "Reply coming… (user msg #" + e.requestMessageId + " → reply #" + e.responseMessageId + ")"; }
      if (e.type === "fragment") {
        if (e.kind === "THINK") think = e.content;
        if (e.kind === "RESPONSE") answer = e.content;
      }
      if (e.type === "usage") usageLine = "tokens this turn: " + e.accumulated;
      if (e.type === "usageBreakdown") usageLine = e.text + "  (tokens: " + (usageLine.match(/\d+/) || ["?"])[0] + ")";
      if (e.type === "status" && e.value === "FINISHED") $("status").textContent = "Finished ✓";
    }
    render();
  } else if (p.kind === "end") {
    if (!$("status").textContent.includes("Finished")) $("status").textContent = "Stream closed (HTTP " + p.status + ")";
  }
}

const port = chrome.runtime.connect({ name: "ds-stream" });
port.onMessage.addListener((m) => {
  if (m.type === "hello") {
    $("link").textContent = "live";
    $("link").classList.add("on");
    for (const p of m.recent || []) handlePayload(p);
  } else if (m.type === "hook") handlePayload(m.payload);
});

function command(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage({ type: "ds-command", msg }, resolve));
}

$("send").addEventListener("click", async () => {
  const text = $("msg").value.trim();
  if (!text) return;
  think = ""; answer = ""; usageLine = "";
  render();
  $("status").textContent = "Typing into the page…";
  const r = await command({ type: "ds-send", text, thinking: $("thinking").checked });
  if (!r || !r.ok) $("status").textContent = "Failed: " + ((r && r.error) || "no answer from the page");
  else { lastThink = r.thinking; $("status").textContent = "Typed + sent — waiting for the stream…"; }
  render();
});

$("refresh").addEventListener("click", async () => {
  const r = await command({ type: "ds-state" });
  if (r && r.ok) {
    const s = r.state;
    $("status").textContent = `page: ${s.url} | composer:${s.hasComposer ? "yes" : "no"} | send:${s.sendReady ? "ready" : "busy/missing"} | DeepThink:${s.deepThink == null ? "?" : s.deepThink ? "ON" : "OFF"} | typed: "${s.typed.slice(0, 60)}"`;
    lastThink = s.deepThink;
  } else $("status").textContent = "Failed: " + ((r && r.error) || "no answer");
  render();
});

$("clear").addEventListener("click", () => {
  think = ""; answer = ""; usageLine = ""; $("status").textContent = "";
  render();
});

$("copyToken").addEventListener("click", async () => {
  let r = await command({ type: "ds-token" });
  if (!r || !r.ok || !r.token) {
    // tab lookup can fail — fall back to the login the page watcher already captured
    const stored = await new Promise((resolve) => chrome.storage.local.get(["kairoLastLogin"], (s) => resolve(s && s.kairoLastLogin)));
    if (stored && stored.token) r = stored;
  }
  if (r && r.token) {
    await navigator.clipboard.writeText(JSON.stringify({ token: r.token, deviceId: r.deviceId || "", hifLeim: r.hifLeim || "", shumeiDeviceId: r.shumeiDeviceId || "", timezoneOffset: r.timezoneOffset ?? 60 }));
    $("status").textContent = "Login JSON copied ✓ — in VS Code run “Kairo: Set DeepSeek login” and paste";
  } else {
    $("status").textContent = "No token found — log in to DeepSeek in this Chrome profile, then RELOAD the DeepSeek tab";
  }
});

try {
  chrome.storage.local.get("kairoPairedAt", (s) => {
    if (s && s.kairoPairedAt && Date.now() - s.kairoPairedAt < 24 * 3600e3) {
      const d = document.createElement("div");
      d.textContent = "Paired with Kairo ✓ (login sent)";
      d.style.cssText = "color:#7ee787;font-size:12px;padding:4px 12px";
      document.body.prepend(d);
    }
  });
} catch { /* */ }

render();
