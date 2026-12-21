// Isolated world: relay page records to the service worker, and show a small badge so the
// user can see capture is live without opening the popup.
(function () {
  "use strict";
  let count = 0;
  let badge = null;

  function paint() {
    if (!badge) {
      badge = document.createElement("div");
      badge.id = "kairoMetaBadge";
      badge.style.cssText = "position:fixed;bottom:14px;left:14px;z-index:2147483647;background:#111;color:#fff;border:1px solid #333;border-radius:9px;padding:7px 11px;font:12px/1.3 system-ui,sans-serif;opacity:.82;pointer-events:none";
      document.body.appendChild(badge);
    }
    badge.textContent = `Kairo capture · ${count}`;
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const data = e.data;
    if (!data || !data.__kairoMeta || !data.payload) return;
    count++;
    try { chrome.runtime.sendMessage({ type: "meta-record", record: data.payload }); } catch { /* worker asleep */ }
    if (count === 1 || count % 5 === 0) paint();
  });

  // Ask the page for a snapshot when the user opens the popup.
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "meta-snapshot") window.postMessage({ __kairoMetaAsk: true }, "*");
    });
  } catch { /* */ }

  document.addEventListener("DOMContentLoaded", paint);
})();
