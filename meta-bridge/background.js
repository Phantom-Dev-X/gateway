/**
 * Service worker: buffer capture records, push them to the local Kairo collector, and serve
 * the popup. Mirrors the DeepSeek log contract — a JSONL file on disk you can open from the
 * command palette — but keeps its own buffer so capture works even when Kairo is closed.
 */
const COLLECTOR_PORTS = [8792, 8793, 8794];
const BATCH = 25;                 // records per POST
const MAX_BUFFER = 4000;          // ring buffer if nothing is listening
const FLUSH_MS = 1500;

let buffer = [];
let counters = { http: 0, dom: 0, note: 0, sent: 0, failed: 0 };
let flushTimer = null;

async function loadState() {
  try {
    const s = await chrome.storage.local.get(["metaBuffer", "metaCounters"]);
    if (Array.isArray(s.metaBuffer)) buffer = s.metaBuffer;
    if (s.metaCounters) counters = Object.assign(counters, s.metaCounters);
  } catch { /* first run */ }
}
async function saveState() {
  try { await chrome.storage.local.set({ metaBuffer: buffer.slice(-MAX_BUFFER), metaCounters: counters }); }
  catch { /* quota — keep going in memory */ }
}

/** Try each collector port; the first that answers wins for this flush. */
async function postBatch(lines) {
  for (const port of COLLECTOR_PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/kairo-meta-log`, {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: lines.join("\n") + "\n",
      });
      if (res.ok) { counters.sent += lines.length; return true; }
    } catch { /* next port */ }
  }
  counters.failed++;
  return false;
}

async function flush() {
  flushTimer = null;
  if (!buffer.length) return;
  const batch = buffer.slice(0, BATCH);
  const ok = await postBatch(batch.map((r) => JSON.stringify(r)));
  if (ok) {
    buffer = buffer.slice(batch.length);
    await saveState();
  } else if (buffer.length > MAX_BUFFER) {
    buffer = buffer.slice(-MAX_BUFFER);   // oldest fall off rather than growing forever
    await saveState();
  }
  if (buffer.length) schedule();
}

function schedule() {
  if (flushTimer) return;
  flushTimer = setTimeout(flush, FLUSH_MS);
}

/** One line per event, stamped the same way the DeepSeek log is. */
function stamp(record) {
  return Object.assign({ t: new Date().toISOString() }, record);
}

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (!msg || !msg.type) return;

  if (msg.type === "meta-record" && msg.record) {
    const rec = stamp(msg.record);
    buffer.push(rec);
    if (rec.kind && counters[rec.kind] != null) counters[rec.kind]++;
    if (buffer.length > MAX_BUFFER * 2) buffer = buffer.slice(-MAX_BUFFER);
    schedule();
    respond({ ok: true, buffered: buffer.length });
    return true;
  }

  if (msg.type === "meta-status") {
    respond({ ok: true, buffered: buffer.length, counters });
    return true;
  }

  if (msg.type === "meta-export") {
    respond({ ok: true, records: buffer });
    return true;
  }

  if (msg.type === "meta-clear") {
    buffer = [];
    counters = { http: 0, dom: 0, note: 0, sent: 0, failed: 0 };
    void chrome.storage.local.set({ metaBuffer: [], metaCounters: counters });
    respond({ ok: true });
    return true;
  }

  if (msg.type === "meta-flush") { void flush(); respond({ ok: true }); return true; }

  if (msg.type === "meta-snapshot") {
    // Forward to the tab's content script, which asks the page for a fresh snapshot.
    chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      if (tab && tab.id) chrome.tabs.sendMessage(tab.id, { type: "meta-snapshot" }).catch(() => {});
    }).catch(() => {});
    respond({ ok: true });
    return true;
  }
});

void loadState();
