/**
 * Meta AI page driver — DOM scraping shaped like chatgpt-bridge/page-driver.cjs.
 *
 * Selectors come from the captured pages in this repo (see NOTES.md):
 *   composer : [contenteditable="true"][data-testid="composer-input"]
 *              NOTE the same data-testid also sits on a HIDDEN <textarea> used for
 *              prehydration, so anything matching on the testid alone hits the wrong node.
 *   send     : [data-testid="composer-send-button"]
 *   messages : [data-message-item="true"][data-message-role="user|assistant"]
 *   stream   : [data-testid="assistant-message"][data-streaming-state]
 *
 * Runs in the page (MAIN world) and in Node (module.exports) so it can be tested offline.
 */
(function (root, factory) {
  const api = factory();
  root.__kairoMetaDriver = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SEL = {
    composerEditable: 'div[contenteditable="true"][data-testid="composer-input"]',
    composerAny: '[contenteditable="true"][role="textbox"]',
    sendButton: '[data-testid="composer-send-button"]',
    message: '[data-message-item="true"][data-message-role]',
    assistantMessage: '[data-testid="assistant-message"]',
    thinkingStatus: '[data-testid="thinking-status"]',
    conversationLink: 'a[href^="/prompt/"]',
  };

  /** Visible = laid out and not hidden. The prehydration textarea fails this. */
  function visible(el, getComputedStyle) {
    if (!el) return false;
    try {
      if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
      if (getComputedStyle) {
        const st = getComputedStyle(el);
        if (st && (st.visibility === "hidden" || st.display === "none")) return false;
      }
    } catch { /* treat as visible */ }
    return true;
  }

  function textOf(el) {
    if (!el) return "";
    const t = typeof el.innerText === "string" ? el.innerText : el.textContent;
    return String(t || "");
  }

  function createMetaDriver(opts) {
    opts = opts || {};
    const doc = opts.document;
    const getComputedStyle = opts.getComputedStyle || (typeof window !== "undefined" ? window.getComputedStyle.bind(window) : null);
    if (!doc) throw new Error("createMetaDriver needs a document");

    const all = (sel) => {
      try { return Array.prototype.slice.call(doc.querySelectorAll(sel)); }
      catch { return []; }
    };
    const shown = (sel) => all(sel).filter((el) => visible(el, getComputedStyle));

    /** The editor the user actually types into — never the hidden prehydration textarea. */
    function composer() {
      const direct = shown(SEL.composerEditable);
      if (direct.length) return direct[direct.length - 1];
      const any = shown(SEL.composerAny).filter((el) => el.getAttribute("data-testid") === "composer-input");
      return any.length ? any[any.length - 1] : null;
    }

    function sendButton() { return shown(SEL.sendButton)[0] || null; }

    /** Is the send button currently actionable? */
    function canSend() {
      const b = sendButton();
      if (!b) return false;
      if (b.disabled) return false;
      if (b.getAttribute("aria-disabled") === "true") return false;
      return true;
    }

    /**
     * Every rendered message, in document order, with the attributes Meta AI gives us.
     * No class-name guessing: data-message-role is literally "user" or "assistant".
     */
    function messages() {
      return all(SEL.message).map((el) => {
        const id = el.getAttribute("data-message-id") || "";
        const role = el.getAttribute("data-message-role") || "";
        // "<conversationUUID>_<numeric>_<role>" — the leading UUID is the chat id.
        const chatId = /^([0-9a-f-]{36})_/i.exec(id)?.[1] || null;
        return {
          role,
          id,
          chatId,
          turnId: el.getAttribute("data-turn-id") || null,
          chars: textOf(el).length,
          text: textOf(el),
        };
      });
    }

    /** Streaming state of the newest assistant bubble: "DONE" means finished. */
    function streamingState() {
      const bubbles = all(SEL.assistantMessage);
      if (!bubbles.length) return null;
      const last = bubbles[bubbles.length - 1];
      return {
        state: last.getAttribute("data-streaming-state") || null,
        complete: last.getAttribute("data-streaming-complete") === "true",
      };
    }

    /**
     * True while a reply is still being produced. Deliberately keyed on the assistant
     * bubble, NOT on thinking-status: a capture exists where thinking-state is still
     * "in-progress" on a bubble whose streaming state is already DONE.
     */
    function generating() {
      const s = streamingState();
      if (!s || !s.state) return false;
      return s.state !== "DONE" && s.complete !== true;
    }

    function thinking() {
      const el = all(SEL.thinkingStatus)[0];
      return el ? el.getAttribute("data-thinking-state") || null : null;
    }

    /** The chat id from the address bar, or from the newest message id. */
    function chatId() {
      try {
        const path = String((opts.location || (typeof location !== "undefined" ? location : {})).pathname || "");
        const m = /\/prompt\/([0-9a-f-]{36})/i.exec(path);
        if (m) return m[1];
      } catch { /* fall through */ }
      const withId = messages().filter((m) => m.chatId);
      return withId.length ? withId[withId.length - 1].chatId : null;
    }

    /** Compact snapshot for the log — never the whole page. */
    function snapshot() {
      const c = composer();
      const list = messages();
      return {
        url: (() => { try { return String((opts.location || location).href); } catch { return null; } })(),
        title: doc.title || null,
        chatId: chatId(),
        composer: c ? { found: true, chars: textOf(c).length, text: textOf(c) } : { found: false },
        canSend: canSend(),
        sendButton: !!sendButton(),
        streaming: streamingState(),
        generating: generating(),
        thinking: thinking(),
        messageCount: list.length,
        messages: list.map((m) => ({
          role: m.role, id: m.id, turnId: m.turnId, chars: m.chars,
          // keep a short head so the log is readable without being a full transcript
          head: m.text.replace(/\s+/g, " ").trim().slice(0, 160),
        })),
      };
    }

    /* ---------------- driving (used later by a provider, not by capture) ---------------- */

    /** Put text in the composer the way a user would, so the page's own handlers fire. */
    function type(text) {
      const el = composer();
      if (!el) return { ok: false, error: "composer not found" };
      try {
        el.focus();
        const sel = doc.getSelection && doc.getSelection();
        if (sel && doc.createRange) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        let inserted = false;
        try { inserted = !!doc.execCommand && doc.execCommand("insertText", false, text); } catch { inserted = false; }
        if (!inserted) {
          el.textContent = text;
          // InputEvent is not defined everywhere (older engines, or a bare DOM shim), and a
          // ReferenceError here would abort typing after the text had already been placed.
          let ev;
          try { ev = new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }); }
          catch { ev = new Event("input", { bubbles: true }); }
          el.dispatchEvent(ev);
        }
        return { ok: true, chars: textOf(el).length };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    }

    /** Click send, but only when the button is actually enabled. */
    function send() {
      const b = sendButton();
      if (!b) return { ok: false, error: "send button not found" };
      if (!canSend()) return { ok: false, error: "send button disabled" };
      try { b.click(); return { ok: true }; }
      catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
    }

    return { composer, sendButton, canSend, messages, streamingState, generating, thinking, chatId, snapshot, type, send };
  }

  return { createMetaDriver, SEL, visible, textOf };
});
