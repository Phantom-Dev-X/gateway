/**
 * Meta AI capture hook — MAIN world, document_start.
 *
 * Two jobs, both read-only:
 *   1. network  — tap fetch + XMLHttpRequest so the real API shape (URL, GraphQL
 *                 operation, request body, response stream) is recorded. This is the
 *                 part that reveals any anti-bot puzzle or token, exactly like the
 *                 DeepSeek log did for POW.
 *   2. dom      — snapshot the page on change using scrape.js selectors.
 *
 * Nothing here clicks, types or modifies the page. Records go to content.js over
 * window.postMessage; secrets are redacted to a length + short head.
 */
(function () {
  "use strict";
  if (window.__kairoMetaHook) return;
  window.__kairoMetaHook = true;

  const MAX_FIELD = 32 * 1024;     // per captured string
  const MAX_RECORDS = 600;         // per page load, then it stops
  const SECRET_HEADERS = /^(authorization|cookie|set-cookie|x-csrf-token|x-fb-lsd|x-asbd-id|datr|x-crumb)$/i;
  const INTERESTING = /\/(api|graphql|prompt|chat|conversation|stream)\b|\/api\//i;

  let sent = 0;
  const post = (payload) => {
    if (sent >= MAX_RECORDS) return;
    sent++;
    try { window.postMessage({ __kairoMeta: true, payload }, "*"); } catch { /* */ }
  };

  const clamp = (s) => {
    const str = typeof s === "string" ? s : "";
    return { text: str.slice(0, MAX_FIELD), bytes: str.length, truncated: str.length > MAX_FIELD };
  };

  /** Never write a live credential to disk — keep its name, size and a small head. */
  function redactHeaders(pairs) {
    const out = {};
    for (const [k, v] of pairs || []) {
      const key = String(k || "").toLowerCase();
      if (!key) continue;
      if (SECRET_HEADERS.test(key)) out[key] = { redacted: true, len: String(v || "").length, head: String(v || "").slice(0, 8) };
      else out[key] = String(v == null ? "" : v).slice(0, 300);
    }
    return out;
  }

  /* ---------------- fetch ---------------- */

  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      const started = Date.now();
      let url = "", method = "GET", headers = [], body = null;
      try {
        url = typeof input === "string" ? input : (input && input.url) || "";
        method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
        if (init && init.headers) {
          if (typeof init.headers.forEach === "function") { const h = []; init.headers.forEach((v, k) => h.push([k, v])); headers = h; }
          else if (Array.isArray(init.headers)) headers = init.headers;
          else headers = Object.entries(init.headers);
        }
        if (init && typeof init.body === "string") body = init.body;
      } catch { /* */ }

      const p = origFetch.apply(this, arguments);
      if (INTERESTING.test(url)) {
        p.then((res) => {
          let clone = null;
          try { clone = res.clone(); } catch { /* body already used */ }
          const record = () => post({
            kind: "http",
            via: "fetch",
            method, url,
            status: res.status,
            contentType: res.headers.get("content-type") || null,
            requestHeaders: redactHeaders(headers),
            requestBody: body ? clamp(body) : null,
            ms: Date.now() - started,
          });
          if (!clone) { record(); return; }
          const ctype = res.headers.get("content-type") || "";
          // Streams: keep a bounded transcript of what actually arrived.
          if (/event-stream|ndjson|json-seq/i.test(ctype) || /stream/i.test(url)) {
            const reader = clone.body && clone.body.getReader ? clone.body.getReader() : null;
            if (!reader) { record(); return; }
            const dec = new TextDecoder();
            let seen = "";
            const pump = () => reader.read().then(({ done, value }) => {
              if (done) {
                post({ kind: "http", via: "fetch", method, url, status: res.status, contentType: ctype,
                  requestHeaders: redactHeaders(headers), requestBody: body ? clamp(body) : null,
                  responseBody: clamp(seen), streamed: true, ms: Date.now() - started });
                return;
              }
              if (seen.length < MAX_FIELD) seen += dec.decode(value, { stream: true });
              return pump();
            }).catch(() => { record(); });
            pump();
            return;
          }
          clone.text().then((t) => {
            post({ kind: "http", via: "fetch", method, url, status: res.status, contentType: ctype,
              requestHeaders: redactHeaders(headers), requestBody: body ? clamp(body) : null,
              responseBody: clamp(t), ms: Date.now() - started });
          }).catch(() => record());
        }).catch((err) => {
          post({ kind: "http", via: "fetch", method, url, error: String((err && err.message) || err), ms: Date.now() - started });
        });
      }
      return p;
    };
  }

  /* ---------------- XMLHttpRequest ---------------- */

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const open = XHR.prototype.open;
    const send = XHR.prototype.send;
    const setHeader = XHR.prototype.setRequestHeader;

    XHR.prototype.setRequestHeader = function (k, v) {
      try { (this.__kairo = this.__kairo || {}).headers = (this.__kairo.headers || []).concat([[k, v]]); } catch { /* */ }
      return setHeader.apply(this, arguments);
    };

    XHR.prototype.open = function (method, url) {
      this.__kairo = Object.assign(this.__kairo || {}, {
        method: String(method || "GET").toUpperCase(), url: String(url || ""),
        started: Date.now(), headers: [],
      });
      return open.apply(this, arguments);
    };

    XHR.prototype.send = function (body) {
      const meta = this.__kairo;
      if (meta && INTERESTING.test(meta.url)) {
        try {
          this.addEventListener("loadend", () => {
            let resp = "";
            try { resp = this.responseType === "" || this.responseType === "text" ? this.responseText : ""; } catch { /* */ }
            post({ kind: "http", via: "xhr", method: meta.method, url: meta.url, status: this.status,
              contentType: this.getResponseHeader && this.getResponseHeader("content-type"),
              requestHeaders: redactHeaders(meta.headers),
              requestBody: typeof body === "string" ? clamp(body) : null,
              responseBody: resp ? clamp(resp) : null, ms: Date.now() - meta.started });
          });
        } catch { /* */ }
      }
      return send.apply(this, arguments);
    };
  }

  /* ---------------- DOM snapshots ---------------- */

  const driver = window.__kairoMetaDriver && window.__kairoMetaDriver.createMetaDriver({ document, location });
  if (!driver) return;

  let lastSig = "";
  const signature = (s) => [s.messageCount, s.streaming && s.streaming.state, s.generating, s.composer.chars, s.canSend, s.chatId].join("|");

  function snap(reason) {
    try {
      const s = driver.snapshot();
      const sig = signature(s);
      if (reason === "change" && sig === lastSig) return;
      lastSig = sig;
      post({ kind: "dom", reason, snapshot: s });
    } catch (err) {
      post({ kind: "dom", reason, error: String((err && err.message) || err) });
    }
  }

  // First paint, then only on change (throttled) so the log stays readable.
  setTimeout(() => snap("load"), 1200);
  let timer = null;
  try {
    const mo = new MutationObserver(() => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; snap("change"); }, 1200);
    });
    if (document.body) mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    else document.addEventListener("DOMContentLoaded", () => mo.observe(document.body, { childList: true, subtree: true, characterData: true }));
  } catch { /* */ }

  // The popup can ask for a snapshot at any time.
  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || !e.data.__kairoMetaAsk) return;
    snap("asked");
  });

  post({ kind: "note", text: "kairo meta capture hook installed", href: String(location.href) });
})();
