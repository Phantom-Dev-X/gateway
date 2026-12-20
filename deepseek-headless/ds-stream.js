// DeepSeek SSE stream decoder — runs in the page world before hook.js.
// Interprets the JSON-patch style delta protocol of /api/v0/chat/completion streams.
// Exposed as globalThis.__kairoDSStream so hook.js and tests can share it.
(function () {
  "use strict";

  function createDecoder() {
    let buf = "";
    let evName = "";
    let lastPath = null;
    let lastOp = "SET";
    const response = { fragments: [] };

    function emitFragments(out, list) {
      for (const f of list || []) {
        out.push({ type: "fragment", id: f.id, kind: f.type, content: f.content || "" });
      }
    }

    function applyPatch(full, op, v, out) {
      const segs = String(full).split("/").filter(Boolean); // e.g. response/fragments/-1/content
      if (!segs.length || segs[0] !== "response") return;
      let node = response;
      let owner = null; // the fragment object when we descend through fragments
      for (let i = 1; i < segs.length - 1; i++) {
        const key = segs[i];
        if (Array.isArray(node)) {
          const idx = key === "-1" ? node.length - 1 : Number(key);
          if (!node[idx] || typeof node[idx] !== "object") node[idx] = {};
          node = node[idx];
          owner = node;
        } else {
          const nextIsIndex = segs[i + 1] === "-1" || /^\d+$/.test(segs[i + 1]);
          if (node[key] == null) node[key] = nextIsIndex ? [] : {};
          node = node[key];
          if (key === "fragments") owner = null;
        }
      }
      const lastKey = segs[segs.length - 1];
      let target;
      if (Array.isArray(node)) {
        const idx = lastKey === "-1" ? node.length - 1 : Number(lastKey);
        target = { holder: node, key: idx };
        owner = node[idx] && typeof node[idx] === "object" ? node[idx] : owner;
      } else {
        target = { holder: node, key: lastKey };
      }
      const old = target.holder[target.key];
      target.holder[target.key] = op === "APPEND" ? (old == null ? v : String(old) + String(v)) : v;

      if (full === "response/fragments" && Array.isArray(v)) {
        emitFragments(out, v);
      } else if (owner && owner.id != null && /content$/.test(full)) {
        out.push({ type: "fragment", id: owner.id, kind: owner.type, content: owner.content || "" });
      }
      if (full === "response/accumulated_token_usage") out.push({ type: "usage", accumulated: v });
      if (full === "response/status" || full === "response/quasi_status") out.push({ type: "status", value: v });
      if (full === "response/usage_breakdown") {
        const text = (v && v.footer && v.footer.text) || "";
        const m = /(\d+(?:\.\d+)?)\s*%/.exec(text);
        out.push({ type: "usageBreakdown", text, contextPercent: m ? Number(m[1]) : null, progress: v && v.footer && v.footer.progress });
      }
    }

    function dispatch(ev, line, out) {
      let obj;
      try { obj = JSON.parse(line); } catch { out.push({ type: "raw", text: line }); return; }
      if (!obj || typeof obj !== "object") return;
      if (ev === "ready" || (obj.request_message_id != null && obj.response_message_id != null && obj.p == null)) {
        out.push({ type: "ready", requestMessageId: obj.request_message_id, responseMessageId: obj.response_message_id });
        return;
      }
      if (ev === "title") { out.push({ type: "title", content: obj.content || "" }); return; }
      if (ev === "close") { out.push({ type: "close" }); return; }
      if (ev && ev !== "ready" && ev !== "update_session" && ev !== "update_chat_status" && obj.p == null && obj.v == null) {
        out.push({ type: "event", name: ev, content: obj.content || obj.msg || "", data: obj });
        return;
      }
      if (obj.v && typeof obj.v === "object" && obj.v.response && obj.p == null) {
        const r = obj.v.response;
        if (Array.isArray(r.fragments)) response.fragments = r.fragments;
        for (const k of Object.keys(r)) if (k !== "fragments") response[k] = r[k];
        emitFragments(out, response.fragments);
        if (r.accumulated_token_usage != null) out.push({ type: "usage", accumulated: r.accumulated_token_usage });
        return;
      }
      if (obj.p != null) {
        lastPath = obj.p;
        lastOp = obj.o || "SET";
        if (lastOp === "BATCH" && Array.isArray(obj.v)) {
          for (const sub of obj.v) {
            if (!sub || sub.p == null) continue;
            applyPatch("response/" + String(sub.p).replace(/^response\//, ""), sub.o || "SET", sub.v, out);
          }
          return;
        }
        applyPatch(obj.p, lastOp, obj.v, out);
        return;
      }
      if (obj.v !== undefined && lastPath) {
        applyPatch(lastPath, lastOp, obj.v, out);
        return;
      }
    }

    return {
      feed(text) {
        buf += String(text);
        const out = [];
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          if (!line.trim()) { evName = ""; continue; }
          if (line.startsWith("event:")) { evName = line.slice(6).trim(); continue; }
          if (line.startsWith("data:")) {
            dispatch(evName, line.slice(5).trim(), out);
            continue;
          }
          dispatch(evName, line.trim(), out);
        }
        return out;
      },
      flush() {
        const out = [];
        if (buf.trim()) { dispatch(evName, buf.trim(), out); buf = ""; }
        return out;
      },
    };
  }

  globalThis.__kairoDSStream = { createDecoder };
})();
