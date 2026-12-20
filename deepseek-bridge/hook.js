// Page-world hook (runs with ds-stream.js first). Taps the DeepSeek chat stream LIVE:
// XHR progress events expose responseText incrementally without stealing the body from the page.
(() => {
  if (window.__kairoDSHook) return;
  window.__kairoDSHook = true;

  const isCompletion = (u) => String(u || "").includes("/api/v0/chat/completion");
  const post = (payload) => { try { window.postMessage({ __kairoDS: true, payload }, "*"); } catch { /* */ } };
  const newDecoder = () => (globalThis.__kairoDSStream ? globalThis.__kairoDSStream.createDecoder() : null);

  /* ---- credential snapshot (for the Kairo connect handoff) ---- */
  const cleanToken = (t) => {
    let s = String(t || "").trim().replace(/^Bearer\s+/i, "");
    if (s.startsWith('"') && s.endsWith('"')) { try { s = JSON.parse(s); } catch { /* */ } }
    return String(s).trim();
  };
  const noteHeaders = (pairs, body) => {
    try {
      const h = {};
      for (const [k, v] of pairs || []) h[String(k).toLowerCase()] = String(v);
      if (!h["x-device-id"] && !h["x-hif-leim"] && !h["authorization"]) return;
      let shumei = "";
      try { shumei = body ? String(JSON.parse(String(body)).shumei_device_id || "") : ""; } catch { /* */ }
      const prev = JSON.parse(localStorage.getItem("__kairoDSCreds") || "{}");
      localStorage.setItem("__kairoDSCreds", JSON.stringify({
        // the EXACT bearer the page sends beats anything read from storage
        token: cleanToken(h["authorization"]) || prev.token || "",
        deviceId: h["x-device-id"] || prev.deviceId || "",
        hifLeim: h["x-hif-leim"] || prev.hifLeim || "",
        shumeiDeviceId: shumei || prev.shumeiDeviceId || "",
        timezoneOffset: h["x-client-timezone-offset"] != null ? Number(h["x-client-timezone-offset"]) : (prev.timezoneOffset ?? 3600),
      }));
    } catch { /* */ }
  };

  /* ---- XHR: live tap via progress + request-body capture ---- */
  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;
  const xhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try { (this.__ds = this.__ds || {}).headers = [...(this.__ds?.headers || []), [name, value]]; } catch { /* */ }
    return xhrSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__ds = { method: String(method || "").toUpperCase(), url: String(url || ""), completion: isCompletion(url), headers: (this.__ds && this.__ds.headers) || [] };
    return xhrOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const meta = this.__ds || {};
    try { noteHeaders(meta.headers, body); } catch { /* */ }
    if (meta.completion) {
      let reqBody = "";
      try { reqBody = typeof body === "string" ? body : JSON.stringify(body); } catch { reqBody = String(body); }
      post({ kind: "request", url: meta.url, body: reqBody.slice(0, 200000) });
      const dec = newDecoder();
      let seen = 0;
      this.addEventListener("progress", () => {
        try {
          const text = this.responseText || "";
          if (text.length > seen) {
            const delta = text.slice(seen);
            seen = text.length;
            if (dec) post({ kind: "events", events: dec.feed(delta) });
          }
        } catch { /* */ }
      });
      this.addEventListener("loadend", () => {
        try {
          const text = this.responseText || "";
          if (text.length > seen && dec) post({ kind: "events", events: dec.feed(text.slice(seen)) });
          if (dec) post({ kind: "events", events: dec.flush() });
        } catch { /* */ }
        post({ kind: "end", status: this.status });
      });
    }
    return xhrSend.apply(this, arguments);
  };

  /* ---- fetch: clone-tee tap (in case the site switches) ---- */
  const nativeFetch = window.fetch;
  window.fetch = async function (input, init) {
    const res = await nativeFetch.apply(this, arguments);
    try {
      const url = typeof input === "string" ? input : (input && input.url) || (init && init.url) || "";
      try {
        const pairs = [];
        const raw = (init && init.headers) || (typeof input !== "string" && input && input.headers) || null;
        if (raw && typeof raw.forEach === "function") raw.forEach((v, k) => pairs.push([k, v]));
        else if (raw && typeof raw === "object") for (const k of Object.keys(raw)) pairs.push([k, raw[k]]);
        noteHeaders(pairs, init && init.body);
      } catch { /* */ }
      if (isCompletion(url)) {
        let reqBody = "";
        try { reqBody = (init && typeof init.body === "string") ? init.body : ""; } catch { /* */ }
        post({ kind: "request", url: String(url), body: reqBody.slice(0, 200000) });
        const dec = newDecoder();
        const clone = res.clone();
        (async () => {
          try {
            const reader = clone.body.getReader();
            const td = new TextDecoder();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (dec) post({ kind: "events", events: dec.feed(td.decode(value, { stream: true })) });
            }
            if (dec) post({ kind: "events", events: dec.flush() });
          } catch { /* */ }
          post({ kind: "end", status: res.status });
        })();
      }
    } catch { /* */ }
    return res;
  };
})();
