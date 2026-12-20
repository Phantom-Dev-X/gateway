// Headless DeepSeek client — talks to chat.deepseek.com's web API directly (no Chrome):
// create session → POW challenge → solve (DeepSeekHashV1) → completion → decode the SSE stream.
// Credentials come from the browser once (localStorage.userToken etc. — the bridge harvests them).
"use strict";

const { solve, buildPowResponse } = require("./pow.js");
require("./ds-stream.js");
const { createDecoder } = globalThis.__kairoDSStream;

class DeepSeekError extends Error {
  constructor(message, code) { super(message); this.name = "DeepSeekError"; this.code = code; }
}

class DeepSeekClient {
  /**
   * @param {object} opts
   * @param {string} opts.token            Bearer token (localStorage.userToken in the browser)
   * @param {string} opts.deviceId         x-device-id
   * @param {string} opts.hifLeim          x-hif-leim device fingerprint token
   * @param {string} opts.shumeiDeviceId   shumei_device_id from the request body
   * @param {number} [opts.timezoneOffset] minutes, default 60 (WAT)
   * @param {string} [opts.baseUrl]        default https://chat.deepseek.com
   * @param {function} [opts.fetchImpl]    injectable for tests
   * @param {number} [opts.minIntervalMs]  spacing between sends (rate limit), default 2000
   */
  constructor(opts) {
    if (!opts || !opts.token) throw new DeepSeekError("No DeepSeek token — log in via Chrome and harvest one.", "NO_TOKEN");
    this.token = opts.token;
    this.deviceId = opts.deviceId || "";
    this.hifLeim = opts.hifLeim || "";
    this.shumeiDeviceId = opts.shumeiDeviceId || "";
    this.timezoneOffset = opts.timezoneOffset == null ? 60 : opts.timezoneOffset;
    this.baseUrl = (opts.baseUrl || "https://chat.deepseek.com").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl || fetch;
    this.minIntervalMs = opts.minIntervalMs == null ? 2000 : opts.minIntervalMs;
    this.sessionId = opts.sessionId || null;
    this.parentMessageId = null;
    this._lastSend = 0;
  }

  _headers(extra) {
    return Object.assign({
      "authorization": `Bearer ${this.token}`,
      "x-device-id": this.deviceId,
      "x-device-model": "",
      "x-client-bundle-id": "com.deepseek.chat",
      "x-client-platform": "web",
      "x-client-version": "2.10.2",
      "x-client-locale": "en_US",
      "x-client-timezone-offset": String(this.timezoneOffset),
      "x-hif-leim": this.hifLeim,
      "accept": "*/*",
      "origin": this.baseUrl,
      "referer": this.baseUrl + "/",
    }, extra || {});
  }

  async _post(path, body) {
    const res = await this.fetchImpl(this.baseUrl + path, {
      method: "POST",
      headers: this._headers({ "content-type": "application/json" }),
      body: JSON.stringify(body || {}),
    });
    const text = await res.text();
    if (res.status === 401) throw new DeepSeekError("Token expired or invalid. Open Chrome, log in to DeepSeek, then harvest a fresh token.", 401);
    if (/40303|CHALLENGE_REQUIRED/.test(text)) throw new DeepSeekError("DeepSeek asked for a captcha. Open chat.deepseek.com in Chrome, solve it, then retry.", 40303);
    let data = null;
    try { data = JSON.parse(text); } catch { /* */ }
    if (!res.ok || (data && data.code && data.code !== 0)) {
      throw new DeepSeekError(`DeepSeek refused ${path}: ${(data && data.msg) || text.slice(0, 200)}`, res.status);
    }
    return data;
  }

  async createSession() {
    const data = await this._post("/api/v0/chat_session/create", {});
    const s = data && data.data && data.data.biz_data && data.data.biz_data.chat_session;
    if (!s || !s.id) throw new DeepSeekError("Could not create a DeepSeek session.", "BAD_SESSION");
    this.sessionId = s.id;
    this.parentMessageId = null;
    return s;
  }

  async powHeader(targetPath) {
    const data = await this._post("/api/v0/chat/create_pow_challenge", { target_path: targetPath });
    const ch = data && data.data && data.data.biz_data && data.data.biz_data.challenge;
    if (!ch || !ch.challenge || !ch.salt) throw new DeepSeekError("Bad POW challenge from DeepSeek.", "BAD_POW");
    const answer = solve({ salt: ch.salt, expireAt: ch.expire_at, challenge: ch.challenge, difficulty: ch.difficulty || 144000 });
    return buildPowResponse({
      algorithm: ch.algorithm, challenge: ch.challenge, salt: ch.salt,
      answer, signature: ch.signature, targetPath,
    });
  }

  /**
   * Send one message and stream the reply (thinking + answer) as it arrives.
   * @returns {Promise<{requestMessageId:number,responseMessageId:number,thinking:string,answer:string,usage:number|null,contextPercent:number|null,status:string|null,sessionId:string}>}
   */
  async complete(opts) {
    const prompt = String(opts && opts.prompt || "");
    if (!prompt.trim()) throw new DeepSeekError("Empty prompt.", "BAD_PROMPT");
    const thinkingEnabled = opts.thinkingEnabled !== false;
    const searchEnabled = opts.searchEnabled === true;
    const onEvent = opts.onEvent;
    const wait = this._lastSend + this.minIntervalMs - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    if (!this.sessionId) await this.createSession();
    const parent = opts.parentMessageId !== undefined ? opts.parentMessageId : this.parentMessageId;

    for (let attempt = 0; attempt < 2; attempt++) {
      const pow = await this.powHeader("/api/v0/chat/completion");
      const res = await this.fetchImpl(this.baseUrl + "/api/v0/chat/completion", {
        method: "POST",
        headers: this._headers({ "content-type": "application/json", "x-ds-pow-response": pow }),
        body: JSON.stringify({
          chat_session_id: this.sessionId,
          parent_message_id: parent,
          model_type: "default",
          prompt,
          ref_file_ids: [],
          thinking_enabled: !!thinkingEnabled,
          search_enabled: !!searchEnabled,
          action: null,
          preempt: false,
          shumei_device_id: this.shumeiDeviceId,
        }),
      });
      this._lastSend = Date.now();
      if (!res.ok) {
        const asText = await res.text().catch(() => "");
        if (res.status === 401) throw new DeepSeekError("Token expired or invalid. Open Chrome, log in to DeepSeek, then harvest a fresh token.", 401);
        if (res.status === 403 && /40301|INVALID_POW/.test(asText) && attempt === 0) continue; // fresh challenge, retry once
        if (/40303|CHALLENGE_REQUIRED/.test(asText)) throw new DeepSeekError("DeepSeek asked for a captcha. Open chat.deepseek.com in Chrome, solve it, then retry.", 40303);
        throw new DeepSeekError(`DeepSeek HTTP ${res.status}: ${asText.slice(0, 200)}`, res.status);
      }

      // Stream the SSE live: thinking and answer grow as the chunks arrive.
      const dec = createDecoder();
      let thinking = "", answer = "", usage = null, contextPercent = null, reqId = null, respId = null, status = null, hint = "";
      const take = (evs) => {
        for (const e of evs) {
          if (e.type === "ready") { reqId = e.requestMessageId; respId = e.responseMessageId; }
          if (e.type === "fragment") { if (e.kind === "THINK") thinking = e.content; if (e.kind === "RESPONSE") answer = e.content; }
          if (e.type === "usage") usage = e.accumulated;
          if (e.type === "usageBreakdown") contextPercent = e.contextPercent;
          if (e.type === "status") status = e.value;
          if (e.type === "event" && /frequent|rate/i.test(e.content || "")) hint = e.content;
        }
        if (evs.length && onEvent) onEvent(evs);
      };
      const reader = res.body.getReader();
      const td = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        take(dec.feed(td.decode(value, { stream: true })));
      }
      take(dec.flush());
      if (!answer && !thinking && hint) throw new DeepSeekError(hint + " (wait a bit, then retry)", "RATE_LIMIT");
      if (respId != null) this.parentMessageId = respId;
      return {
        requestMessageId: reqId, responseMessageId: respId,
        thinking, answer, usage, contextPercent, status, sessionId: this.sessionId,
      };
    }
    throw new DeepSeekError("POW retry exhausted.", "POW");
  }

  /** New empty chat (resets the parent pointer chain). */
  async newSession() { return this.createSession(); }
}

/** Load credentials from a config.json (see config.example.json). */
function loadConfig(path) {
  const fs = require("fs");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

module.exports = { DeepSeekClient, DeepSeekError, loadConfig };
