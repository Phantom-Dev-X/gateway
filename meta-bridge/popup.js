"use strict";
const $ = (id) => document.getElementById(id);
const set = (id, v) => { $(id).textContent = String(v); };

async function refresh() {
  try {
    const s = await chrome.runtime.sendMessage({ type: "meta-status" });
    if (!s || !s.ok) return;
    set("http", s.counters.http || 0);
    set("dom", s.counters.dom || 0);
    set("sent", s.counters.sent || 0);
    set("buffered", s.buffered || 0);
    $("status").textContent = s.counters.failed
      ? `${s.counters.failed} flush attempt(s) found no collector — is Kairo running? Records are buffered.`
      : "Collector reachable. Log: command palette → “Kairo: Open Meta AI capture log”.";
  } catch {
    $("status").textContent = "Could not reach the extension worker.";
  }
}

$("snap").onclick = async () => { await chrome.runtime.sendMessage({ type: "meta-snapshot" }); setTimeout(refresh, 700); };
$("flush").onclick = async () => { await chrome.runtime.sendMessage({ type: "meta-flush" }); setTimeout(refresh, 400); };
$("clear").onclick = async () => { await chrome.runtime.sendMessage({ type: "meta-clear" }); refresh(); };

$("copy").onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: "meta-export" });
  const recs = (r && r.records) ? r.records : [];
  if (!recs.length) { $("status").textContent = "Nothing captured yet — open meta.ai and send a message first."; return; }
  const text = recs.map((x) => JSON.stringify(x)).join("\n") + "\n";
  let copied = false;
  try { await navigator.clipboard.writeText(text); copied = true; } catch { /* fall through */ }
  if (!copied) {
    // Clipboard API can be denied in a popup; this always works.
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { copied = document.execCommand("copy"); } catch { copied = false; }
    ta.remove();
  }
  $("status").textContent = copied
    ? `Copied ${recs.length} record(s) — paste them straight into chat.`
    : "Could not copy automatically — use Download instead.";
};

$("export").onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: "meta-export" });
  const lines = (r && r.records ? r.records : []).map((x) => JSON.stringify(x)).join("\n") + "\n";
  const blob = new Blob([lines], { type: "application/x-ndjson" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `meta-capture-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
};

refresh();
setInterval(refresh, 1500);
