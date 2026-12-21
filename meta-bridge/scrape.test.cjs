// Offline checks for the Meta AI page driver.
//   1. driver logic, against a fake DOM (no jsdom available in this repo)
//   2. selector reality, against the saved meta.ai captures
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createMetaDriver, SEL } = require("./scrape.js");

const CAPTURES = path.resolve(__dirname, "..", "..", "dom-captures", "meta-ai");
const WITH_MESSAGES = path.join(CAPTURES, "meta-ai-with-messages.html");

/* ---------------- fake DOM ---------------- */

function el(attrs = {}, opts = {}) {
  const node = {
    attrs,
    text: opts.text || "",
    hidden: !!opts.hidden,
    disabled: !!opts.disabled,
    clicked: false,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    getClientRects: () => (opts.hidden ? [] : [{ width: 10, height: 10 }]),
    get innerText() { return this.text; },
    set innerText(v) { this.text = String(v); },
    get textContent() { return this.text; },
    set textContent(v) { this.text = String(v); },
    click() { this.clicked = true; },
    focus() {},
    dispatchEvent() {},
  };
  return node;
}

/** A document stub: querySelectorAll is answered from a selector → elements map. */
function doc(map, title = "Meta AI") {
  return {
    title,
    querySelectorAll: (sel) => map[sel] || [],
    getSelection: () => null,
    createRange: () => ({ selectNodeContents() {} }),
    execCommand: () => false,
    body: { appendChild() {} },
  };
}

const location_ = { pathname: "/prompt/206e9710-e64a-419e-8911-ac781aef09d0", href: "https://www.meta.ai/prompt/206e9710-e64a-419e-8911-ac781aef09d0" };

function realisticDoc(overrides = {}) {
  const hiddenTextarea = el({ "data-testid": "composer-input", class: "hidden" }, { hidden: true, text: "" });
  const editor = el({ "data-testid": "composer-input", contenteditable: "true", role: "textbox" }, { text: "build me a site" });
  const send = el({ "data-testid": "composer-send-button" }, { disabled: !!overrides.sendDisabled });
  const user = el({ "data-message-item": "true", "data-message-role": "user", "data-message-id": "206e9710-e64a-419e-8911-ac781aef09d0_7540703697951717308_user", "data-turn-id": "turn-1" }, { text: "build me a site" });
  const assistant = el({ "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "206e9710-e64a-419e-8911-ac781aef09d0_7540703697951717309_assistant", "data-turn-id": "turn-1" }, { text: "Sure. Here is a plan." });
  const bubble = el({ "data-testid": "assistant-message", "data-streaming-state": overrides.streamingState || "DONE", "data-streaming-complete": overrides.complete === false ? "false" : "true" });
  const thinking = el({ "data-testid": "thinking-status", "data-thinking-state": overrides.thinkingState || "in-progress" });
  return doc({
    [SEL.composerEditable]: [editor],
    [SEL.composerAny]: [editor],
    [SEL.sendButton]: [send],
    [SEL.message]: [user, assistant],
    [SEL.assistantMessage]: [bubble],
    [SEL.thinkingStatus]: [thinking],
  }, overrides.title);
}

const mk = (d) => createMetaDriver({ document: d, location: location_, getComputedStyle: null });

/* ---------------- driver logic ---------------- */

test("the composer picked is the visible editor, never the hidden prehydration textarea", () => {
  const d = mk(realisticDoc());
  const c = d.composer();
  assert.ok(c, "a composer was found");
  assert.notEqual(c.getAttribute("class"), "hidden", "the hidden textarea must never be chosen");
  assert.equal(c.getAttribute("contenteditable"), "true");
  assert.equal(c.getAttribute("role"), "textbox");
});

test("no composer on the page is reported as missing, not thrown", () => {
  const d = mk(doc({}));
  assert.equal(d.composer(), null);
  assert.deepEqual(d.snapshot().composer, { found: false });
  assert.equal(d.type("hello").ok, false);
});

test("messages are read by data-message-role with chat id from data-message-id", () => {
  const snap = mk(realisticDoc()).snapshot();
  assert.equal(snap.messageCount, 2);
  assert.deepEqual(snap.messages.map((m) => m.role), ["user", "assistant"], "roles in document order");
  assert.equal(snap.chatId, "206e9710-e64a-419e-8911-ac781aef09d0", "chat id recovered");
  assert.equal(snap.messages[0].turnId, "turn-1", "turn id kept so a reply can be paired with its prompt");
  assert.match(snap.messages[1].head, /plan/, "a readable head is kept for the log");
});

test("a finished reply is not reported as generating, even while thinking still says in-progress", () => {
  const d = mk(realisticDoc({ streamingState: "DONE", thinkingState: "in-progress" }));
  assert.equal(d.generating(), false, "streaming-state DONE wins over a stale thinking-state");
  assert.equal(d.thinking(), "in-progress", "the raw thinking state is still reported");
});

test("a live stream is reported as generating", () => {
  const d = mk(realisticDoc({ streamingState: "STREAMING", complete: false }));
  assert.equal(d.generating(), true);
});

test("send is refused while the send button is disabled", () => {
  const d = mk(realisticDoc({ sendDisabled: true }));
  assert.equal(d.canSend(), false);
  const r = d.send();
  assert.equal(r.ok, false);
  assert.match(r.error, /disabled/);
});

test("send clicks the button once it is enabled", () => {
  const d = mk(realisticDoc());
  assert.equal(d.canSend(), true);
  assert.equal(d.send().ok, true);
});

test("typing into the composer is reported with the resulting length", () => {
  const d = mk(realisticDoc());
  const r = d.type("hello");
  assert.equal(r.ok, true);
  assert.equal(r.chars, 5, "the driver reports what actually landed in the editor");
});

/* ---------------- selector reality against the saved captures ---------------- */

test("every selector the driver uses actually exists in the saved capture", () => {
  if (!fs.existsSync(WITH_MESSAGES)) {
    // captures live outside the repo; skip rather than fail a fresh clone
    return;
  }
  const html = fs.readFileSync(WITH_MESSAGES, "utf8");
  const expectations = [
    [/<div[^>]*contenteditable="true"[^>]*data-testid="composer-input"/, "visible composer editor"],
    [/<textarea[^>]*data-testid="composer-input"/, "hidden prehydration textarea (must be ignored)"],
    [/data-testid="composer-send-button"/, "send button"],
    [/data-message-item="true"/, "message rows"],
    [/data-message-role="user"/, "user role attribute"],
    [/data-message-role="assistant"/, "assistant role attribute"],
    [/data-testid="assistant-message"/, "assistant bubble"],
    [/data-streaming-state="DONE"/, "streaming state"],
    [/data-testid="thinking-status"/, "thinking indicator"],
    [/data-message-id="[0-9a-f-]{36}_\d+_user"/, "message id carrying the chat uuid"],
  ];
  for (const [re, label] of expectations) {
    assert.match(html, re, `saved capture still contains: ${label}`);
  }
});
