// Offline: the anonymous Meta AI provider, driven by an injected fake socket client.
// No network — the replies below are ones Meta actually produced (or one it plausibly would).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

function load(contents) {
  const code = esbuild.buildSync({
    stdin: {
      contents: contents || `export { MetaAnonProvider, joinCut, joinCandidates } from "./src/gateway/providers/meta-anon-provider";
                 export { repairJsonText, closeTruncatedJson, isCutOffJson, setMetaThinking, setMetaMode,
                          metaModeFor, metaThinkingFor, AnonMetaChat } from "./src/gateway/meta-anon";`,
      resolveDir: process.cwd(), loader: "ts",
    },
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["vscode", "bufferutil", "utf-8-validate"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/meta-anon-bundle.cjs"), module);
  m.filename = path.resolve("tests/meta-anon-bundle.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports;
}
const { MetaAnonProvider, repairJsonText, closeTruncatedJson, joinCut, joinCandidates, isCutOffJson,
        setMetaThinking, setMetaMode, metaModeFor, metaThinkingFor, AnonMetaChat } = load();

const TOOLS = [{
  type: "function",
  function: {
    name: "read_file",
    description: "Read a text file from the workspace.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
}];
const WRITE_TOOLS = [{
  type: "function",
  function: {
    name: "write_file",
    description: "Write a text file.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
}];

/**
 * Minimal stand-in for AnonChat. Meta's side keeps a conversation per id, which is exactly what
 * the provider relies on; `prompts` records what was said and `conversations` records which
 * conversation each turn went to (null = a new one was started).
 */
class FakeClient {
  constructor(script) {
    this.script = [...script];
    this.prompts = [];
    this.conversations = [];
    this.seen = [];
    this.closed = false;
    this.madeConversations = 0;
  }
  async ask(prompt, opts = {}) {
    this.prompts.push(prompt);
    this.seen.push(opts);
    if (opts.signal?.aborted) { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
    const conv = opts.conversationId || `conv-${++this.madeConversations}`;
    this.conversations.push(opts.conversationId || null);
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error("fake client ran out of scripted replies");
    return { text: next, repaired: 0, conversationId: conv };
  }
  close() { this.closed = true; }
}

const made = [];
/**
 * `scripts` is one reply list per client, in creation order (later clients reuse the last list).
 * One client = one socket = one Meta conversation; a client's list is consumed turn by turn.
 */
const providerWith = (scripts = []) => {
  let i = 0;
  return new MetaAnonProvider(() => {
    const script = scripts[Math.min(i, scripts.length - 1)] || [];
    i++;
    const c = new FakeClient(script);
    made.push(c);
    return c;
  });
};
const call = (p, body = {}, signal) => {
  const seen = { deltas: [], routes: [], corrections: [] };
  const done = p.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-1",
    messages: [{ role: "user", content: "read notes.txt" }], tools: TOOLS, ...body,
  }, {
    onDelta: d => seen.deltas.push(d),
    onRoute: r => seen.routes.push(r),
    onChatGPTCorrection: r => seen.corrections.push(r),
  }, signal);
  return { done, seen };
};

test.beforeEach(() => { made.length = 0; });

test("a tool-call reply becomes a real tool_calls entry", async () => {
  const p = providerWith([['{"status":"needs_results","message":"Reading notes.txt.","actions":[{"action":"read_file","arguments":{"path":"notes.txt"}}]}']]);
  const { done, seen } = await call(p);
  const r = await done;
  assert.equal(r.tool_calls.length, 1);
  assert.equal(r.tool_calls[0].name, "read_file");
  assert.deepEqual(JSON.parse(r.tool_calls[0].arguments), { path: "notes.txt" });
  assert.equal(r.finish_reason, "tool_calls");
  assert.equal(r.content, "Reading notes.txt.");
  assert.equal(seen.routes.at(-1).label, "Meta AI · anonymous");
  assert.equal(seen.deltas.join(""), r.content, "the UI still receives the text");
});

// --- sessions -----------------------------------------------------------------------------

test("the first turn sends the full contract; later turns send only what is new", async () => {
  const ok = (answer) => JSON.stringify({ status: "complete", answer });
  const p = providerWith([[ok("one"), ok("two")]]);
  const msgs = [{ role: "user", content: "remember the word PINEAPPLE" }];

  await call(p, { messages: msgs }).done;
  const first = made[0].prompts[0];
  assert.match(first, /PINEAPPLE/, "first turn carries the user's request");
  assert.match(first, /read_file/, "first turn carries the tool contract");
  assert.equal(made[0].conversations[0], null, "no conversation id yet: Meta starts one");

  // Second turn: same chat, one new message. The server already has the rest.
  msgs.push({ role: "assistant", content: "one" }, { role: "user", content: "and what was the word?" });
  await call(p, { messages: msgs }).done;
  const second = made[0].prompts[1];
  assert.equal(made[0].conversations[1], "conv-1", "the conversation is continued, not replaced");
  assert.ok(!/remember the word PINEAPPLE/.test(second), "the old turn is not re-sent");
  assert.match(second, /and what was the word\?/, "the new turn is sent");
  assert.match(second, /Reply with exactly ONE JSON object/, "the JSON contract is restated every turn");
  assert.ok(second.length < first.length, `delta ${second.length}b is smaller than full ${first.length}b`);
});

test("a Kairo chat keeps its own Meta conversation", async () => {
  const ok = '{"status":"complete","answer":"a"}';
  const p = providerWith([[ok, ok], [ok]]);
  await call(p, { gateway_meta_chat_id: "chat-A" }).done;
  await call(p, { gateway_meta_chat_id: "chat-B" }).done;
  assert.equal(made.length, 2, "one client per chat");
  assert.equal(made[0].conversations[0], null);
  assert.equal(made[1].conversations[0], null, "chat B did not borrow chat A's conversation");
});

test("history that went backwards starts a new conversation instead of a broken delta", async () => {
  const ok = '{"status":"complete","answer":"a"}';
  const p = providerWith([[ok, ok]]);
  const long = [{ role: "user", content: "first" }, { role: "assistant", content: "a" }, { role: "user", content: "second" }];
  await call(p, { messages: long }).done;
  // Kairo compacted the chat: now shorter than what Meta has seen.
  const short = [{ role: "user", content: "summary of earlier turns" }];
  await call(p, { messages: short }).done;
  assert.equal(made[0].conversations[1], null, "fresh conversation, full prompt");
  assert.match(made[0].prompts[1], /summary of earlier turns/);
});

test("a poisoned conversation is rebuilt in full rather than failing the turn", async () => {
  const ok = '{"status":"complete","answer":"recovered"}';
  const p = providerWith([["junk one", "junk two"], [ok]]);
  // Turn 1 works so a conversation exists.
  const first = await call(p, { messages: [{ role: "user", content: "hi" }] }).done.catch(e => e);
  assert.ok(first instanceof Error, "turn 1 could not be parsed");
  assert.match(first.message, /unusable reply/);
  // ...and the next turn starts over instead of inheriting a dead chat.
  const r = await call(p, { messages: [{ role: "user", content: "hi again" }] }).done;
  assert.equal(r.content, "recovered");
});

test("after a bad turn the next attempt gets the full prompt, not a delta", async () => {
  const ok = '{"status":"complete","answer":"fine"}';
  const p = providerWith([["junk", "junk2"], [ok]]);
  await call(p, { messages: [{ role: "user", content: "one" }] }).done.catch(() => {});
  await call(p, { messages: [{ role: "user", content: "two" }] }).done;
  // A new client means a new socket, so the full prompt must come with it.
  assert.equal(made.length, 2);
  assert.match(made[1].prompts[0], /## /, "full contract, not a delta fragment");
  assert.match(made[1].prompts[0], /one|two/);
});

// --- broken replies -----------------------------------------------------------------------

test("an illegal backslash escape is repaired instead of failing the turn", async () => {
  const bad = '{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"a.html","content":"<script>var s=\\"$\\\\.x\\"; $\\$(\'.nav a\');</script>"}}]}';
  assert.throws(() => JSON.parse(bad), /escape|Unterminated|position/i, "the raw reply really is invalid JSON");
  const p = providerWith([[bad]]);
  const { done, seen } = await call(p, { tools: WRITE_TOOLS });
  const r = await done;
  assert.equal(seen.corrections.length, 0, "repaired locally, so no correction round trip was needed");
  const args = JSON.parse(r.tool_calls[0].arguments);
  assert.match(args.content, /\$\('\.nav a'\)/, "the code survived, just without the phantom backslash");
});

test("a reply that is still broken after repair gets one correction round", async () => {
  const p = providerWith([["I'll write that file for you now.", '{"status":"complete","answer":"done"}']]);
  const { done, seen } = await call(p);
  const r = await done;
  assert.equal(seen.corrections.length, 1);
  assert.match(seen.corrections[0], /JSON/i);
  assert.equal(r.content, "done");
  assert.equal(made[0].prompts.length, 2, "the correction went down the same conversation");
  assert.match(made[0].prompts[1], /SAME content again|same content again/i);
});

test("a reply whose envelope stopped one step early still runs its action", async () => {
  const CUT = JSON.stringify({
    status: "needs_results",
    message: "Building your shop page.",
    actions: [{ action: "write_file", arguments: { path: "shop.html", content: "<html>\n<body>done</body>\n</html>\n" } }],
  }).slice(0, -2);
  assert.throws(() => JSON.parse(CUT), /end of JSON|after|Unexpected/i, "the capture really is cut off");
  const p = providerWith([[CUT]]);
  const { done, seen } = await call(p, { tools: WRITE_TOOLS });
  const r = await done;
  assert.equal(seen.corrections.length, 0, "only the framing was missing");
  assert.equal(JSON.parse(r.tool_calls[0].arguments).path, "shop.html");
});

test("a file cut off mid-way is finished in pieces, not thrown away", async () => {
  // Meta stopped inside the file body. The provider asks for the rest, twice.
  const head = '{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"long.html","content":"<!DOCTYPE html>\\n<html>\\n';
  const middle = '  <body>\\n    <h1>Shop</h1>\\n';
  const end = '  </body>\\n</html>\\n"}}]}';
  const p = providerWith([[head, middle, end]]);
  const { done, seen } = await call(p, { tools: WRITE_TOOLS });
  const r = await done;
  assert.equal(seen.corrections.length, 0, "it was finished by continuation, not by re-asking for everything");
  assert.equal(r.tool_calls.length, 1);
  const content = JSON.parse(r.tool_calls[0].arguments).content;
  assert.match(content, /<h1>Shop<\/h1>/);
  assert.match(content, /<\/html>/);
  assert.equal(made[0].prompts.length, 3, "one original reply plus two continuations");
  assert.match(made[0].prompts[1], /Continue from EXACTLY where it ended/);
});

test("stitching tries the overlap first and always offers a plain append", () => {
  // Longest overlap first, plain append last: the provider keeps whichever parses.
  const cands = joinCandidates('{"a":"hello wor', 'hello world"');
  assert.equal(cands[0], '{"a":"hello world"', "overlap applied");
  assert.equal(cands.at(-1), '{"a":"hello worhello world"', "plain append still offered");
  assert.equal(joinCut("abcdefghij", "abcdefghijKLMN"), "abcdefghijKLMN", "full repeat of the tail");
  const fenced = joinCandidates('{"a":1}', '```json\n{"b":2}');
  assert.ok(fenced.every(c => !c.includes("```")), "fences stripped from the continuation");
  assert.equal(isCutOffJson('{"a":"hello wor'), true, "inside a string counts as cut off");
  assert.equal(isCutOffJson('{"a":1}'), false);
});

test("a reply that keeps stopping still fails the turn instead of looping forever", async () => {
  const head = '{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"x.html","content":"<html>\\n';
  const p = providerWith([[head, "still not json", "still not json", "still not json", "still not json", "still not json"]]);
  const { done } = await call(p, { tools: WRITE_TOOLS });
  await assert.rejects(done, (e) => {
    assert.match(e.message, /unusable reply/);
    assert.match(e.message, /Nothing ran/);
    return true;
  });
  assert.ok(made[0].prompts.length <= 1 + 3 + 1, "continuations are capped");
});

// --- failure handling ---------------------------------------------------------------------

test("a dead socket is dropped so the next turn reconnects instead of failing forever", async () => {
  const p = providerWith([[new Error("socket closed (4003)")], ['{"status":"complete","answer":"second try"}']]);
  const first = await call(p).done.catch(e => e);
  assert.ok(first instanceof Error);
  assert.match(first.message, /could not answer/);
  assert.match(first.message, /4003/);
  assert.equal(made[0].closed, true);
  const r = await call(p).done;
  assert.equal(r.content, "second try");
  assert.equal(made.length, 2);
});

test("abort stops the turn and does not leave a half-used client behind", async () => {
  const p = providerWith([['{"status":"complete","answer":"never"}']]);
  const ac = new AbortController();
  ac.abort();
  const { done } = await call(p, {}, ac.signal);
  await assert.rejects(done, (e) => e.name === "AbortError");
});

test("resetMetaContext closes every chat's client", async () => {
  const ok = '{"status":"complete","answer":"a"}';
  const p = providerWith([[ok], [ok], [ok]]);
  await call(p, { gateway_meta_chat_id: "chat-A" }).done;
  await call(p, { gateway_meta_chat_id: "chat-B" }).done;
  p.resetMetaContext();
  assert.deepEqual(made.map(c => c.closed), [true, true]);
  await call(p, { gateway_meta_chat_id: "chat-A" }).done;
  assert.equal(made.length, 3, "a fresh client after reset");
});

test("an empty conversation is refused before touching the network", async () => {
  const p = providerWith([]);
  const { done } = await call(p, { messages: [] });
  await assert.rejects(done, /conversation is empty/);
  assert.equal(made.length, 0);
});

// --- helpers ------------------------------------------------------------------------------

test("repairJsonText leaves already-valid JSON byte-for-byte alone", () => {
  const valid = '{"a":"path\\\\to\\\\file","b":"quote \\" and \\n newline","c":"caf\\u00e9"}';
  const r = repairJsonText(valid);
  assert.equal(r.text, valid);
  assert.equal(r.repaired, 0);
  assert.deepEqual(JSON.parse(r.text), { a: "path\\to\\file", b: 'quote " and \n newline', c: "café" });
});

test("closeTruncatedJson restores only the structural tail", () => {
  assert.deepEqual(closeTruncatedJson('{"a":[{"b":1}'), { text: '{"a":[{"b":1}]}', added: "]}" });
  assert.deepEqual(closeTruncatedJson('[1,2'), { text: "[1,2]", added: "]" });
  assert.equal(closeTruncatedJson('{"a":1}'), null);
  assert.equal(closeTruncatedJson('{"a":"half a fil'), null, "mid-string: never guessed");
  assert.equal(closeTruncatedJson('{"a":1]'), null, "corruption, not truncation");
});

test("the model picker entry is wired to this provider, not a stub", () => {
  const m = load(`export { MODELS } from "./src/shared/models";
                 export { ProviderRegistry } from "./src/gateway/providers";
                 export { GatewayClient } from "./src/gateway/client";`);
  const { MODELS, ProviderRegistry, GatewayClient } = m;

  const model = MODELS.find(x => x.id === "META_ANON");
  assert.ok(model, "META_ANON is in the model list");
  assert.equal(model.backend, "meta_anon");

  const registry = new ProviderRegistry({ baseUrl: "http://127.0.0.1:9" });
  const provider = registry.get("META_ANON");
  assert.ok(provider, "the registry resolves META_ANON");
  assert.equal(provider.backend, "meta_anon");
  assert.equal(typeof provider.chat, "function");
  assert.equal(typeof provider.resetMetaContext, "function", "its sockets can be dropped");
  for (const m2 of MODELS) assert.ok(registry.get(m2.id), `no provider for ${m2.id}`);

  new GatewayClient("http://127.0.0.1:9").resetMetaContext();
});

test("the agent loop tells META_ANON which chat it is, so chats cannot share a conversation", () => {
  // The provider keys conversations by gateway_meta_chat_id; without it every Kairo chat collapses
  // into the "default" conversation and two chats would read each other's history.
  const loop = require("fs").readFileSync(path.resolve("src/agent/loop.ts"), "utf8");
  const line = loop.split("\n").find(l => l.includes("gateway_meta_chat_id"));
  assert.ok(line, "the loop passes a chat id");
  assert.match(line, /META_ANON/, "META_ANON is included in that list");
});

// --- Instant / Thinking toggle -------------------------------------------------------------

test("Thinking is the default for every Meta chat", () => {
  assert.equal(metaModeFor("a-chat-nobody-touched"), "thinking");
  assert.equal(metaThinkingFor("a-chat-nobody-touched"), true);
});

test("the toggle reaches the transport on the next turn, per chat", async () => {
  const ok = '{"status":"complete","answer":"a"}';
  const p = providerWith([[ok, ok], [ok]]);
  await call(p, { gateway_meta_chat_id: "chat-1" }).done;
  assert.equal(made[0].seen[0].mode, "thinking", "default turn asks for Thinking");

  setMetaThinking("chat-1", false);
  await call(p, { gateway_meta_chat_id: "chat-1" }).done;
  assert.equal(made[0].seen[1].mode, "instant", "toggle off switches the same chat to Instant");

  // A different chat keeps its own setting.
  await call(p, { gateway_meta_chat_id: "chat-2" }).done;
  assert.equal(made[1].seen[0].mode, "thinking");
  setMetaThinking("chat-1", true);
});

test("setMetaMode accepts only the two modes", () => {
  setMetaMode("m1", "instant");
  assert.equal(metaModeFor("m1"), "instant");
  setMetaMode("m1", "thinking");
  assert.equal(metaModeFor("m1"), "thinking");
  setMetaMode("m1", "nonsense");
  assert.equal(metaModeFor("m1"), "thinking", "anything unknown falls back to Thinking");
});

test("the anonymous client puts the mode on the wire", async () => {
  const seen = [];
  class FakeAnon {
    async complete(prompt, options) {
      seen.push(options);
      this._lastResponse = { conversationId: "c1", text: "x" };
      return '{"status":"complete","answer":"x"}';
    }
  }
  const client = new AnonMetaChat(() => ({ AnonChat: FakeAnon }));
  await client.ask("hello", { mode: "thinking" });
  await client.ask("hello", { mode: "instant" });
  assert.equal(seen[0].mode, "thinking");
  assert.equal(seen[1].mode, "instant");
});

test("Thinking reasoning is forwarded to the reasoning pane for anonymous too", async () => {
  const seen = [];
  class FakeAnon {
    async complete(prompt, options) {
      options.onThinking && options.onThinking({ text: "thinking hard…" });
      this._lastResponse = { conversationId: "c1" };
      return '{"status":"complete","answer":"ok"}';
    }
  }
  const client = new AnonMetaChat(() => ({ AnonChat: FakeAnon }));
  await client.ask("hi", { mode: "thinking", onReasoning: (t) => seen.push(t) });
  assert.deepEqual(seen, ["thinking hard…"]);
});

test("a deleted chat's client and conversation are dropped, the next turn starts clean", async () => {
  // Turn 1 with a delta-shaped reply, then forgetChat, then turn 2: the provider must build a NEW
  // client (one client = one socket) and send a full prompt instead of a delta into a dead chat.
  const ok = '{"status":"complete","answer":"done"}';
  const p = providerWith([[ok], [ok]]);
  const { done: first } = call(p, { gateway_meta_chat_id: "chat-D" });
  await first;
  const firstClient = made.at(-1);
  p.forgetChat("chat-D");
  assert.equal(firstClient.closed, true, "the old client (and its socket) was closed");

  const { done: second } = call(p, { gateway_meta_chat_id: "chat-D" });
  await second;
  assert.equal(made.length, 2, "a fresh client was created for that chat");
  const prompt = made.at(-1).prompts.at(-1);
  assert.match(prompt, /read notes\.txt/, "the full prompt travels again, not a bare delta");
});

test("a request whose history was edited in place is sent whole, not as an empty delta", async () => {
  // The history can be replaced without growing (a request re-sent after a failure, a plan summary
  // where the raw exchange was). A length-only check called that a delta and sent no text at all.
  const ok = '{"status":"complete","answer":"done"}';
  // One client (one conversation) for both turns, so its script holds both replies.
  const p = providerWith([[ok, ok]]);
  const first = call(p, { gateway_meta_chat_id: "chat-E", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "first question" }] });
  await first.done;
  const client = made.at(-1);
  const second = call(p, { gateway_meta_chat_id: "chat-E", messages: [{ role: "system", content: "SYS" }, { role: "user", content: "a different question" }] });
  await second.done;
  const prompt = client.prompts.at(-1);
  assert.match(prompt, /a different question/, "the new text reached the model");
});

/* ---------------- a geo-block is explained, not retried ---------------- */

test('the anonymous region block is reported as Meta\'s geo-block, not as UNKNOWN_ERROR', () => {
  const anon = load(`export { explainAnonError } from "./src/gateway/meta-anon";`);
  const raw = 'createTempUser failed: UNKNOWN_ERROR — GraphQL request failed: 403 Forbidden Response: { "error": { "message": "This service is not available in your region.", "type": "ABRAApiException" } }';
  const msg = anon.explainAnonError(new Error(raw));
  assert.match(msg, /not available in your region/);
  assert.match(msg, /geo-block/);
  assert.match(msg, /logged in/i);
  assert.ok(!/UNKNOWN_ERROR/.test(msg), 'the shrug is gone');
  // Anything else keeps its own words.
  assert.equal(anon.explainAnonError(new Error('DeepSeek refused the file')), 'DeepSeek refused the file');
  assert.match(anon.explainAnonError(new Error('socket hang up')), /could not be reached/);
});

test('the vendored client now carries Meta\'s errorMessage through', () => {
  const fsx = require('node:fs');
  const pathx = require('node:path');
  const src = fsx.readFileSync(pathx.resolve('src/vendor/metaai-reversed/src/clients/AnonChat.js'), 'utf8');
  assert.match(src, /errorMessage/, 'the reason travels with the error');
});

/* ---------------- telling the kinds of anonymous failure apart ---------------- */

test('anonymous failures are classified so the log names the reason', () => {
  const anon = load(`export { anonFailureKind, explainAnonError } from "./src/gateway/meta-anon";`);
  assert.equal(anon.anonFailureKind('createTempUser failed: UNKNOWN_ERROR — 403 Forbidden This service is not available in your region. ABRAApiException'), 'region_block');
  assert.equal(anon.anonFailureKind('createTempUser failed: UNKNOWN_ERROR — birthday is required'), 'age_gate');
  assert.equal(anon.anonFailureKind('graphql 12830 failed: 403 — Forbidden'), 'forbidden');
  assert.equal(anon.anonFailureKind('socket hang up'), 'network');
  assert.equal(anon.anonFailureKind('HTTP 429 too many requests'), 'rate');
  assert.equal(anon.anonFailureKind('something else entirely'), 'other');
});

test('the diagnostic note keeps only known fields and bounds every value', () => {
  const os = require('node:os'), fsx = require('node:fs'), pathx = require('node:path');
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'kairo-metanote-'));
  const { MetaDiagnosticLog } = load(`export { MetaDiagnosticLog } from "./src/host/metaDiagnostics";`);
  const log = new MetaDiagnosticLog(dir, '0.18.33');
  log.note('anon_failed', { ok: false, code: 'region_block', stage: 'ask', detail: `secret-ish ${'x'.repeat(900)}`, httpStatus: 403 });
  return new Promise((r) => setTimeout(async () => {
    const text = fsx.readFileSync(pathx.join(dir, 'meta-diagnostics.jsonl'), 'utf8');
    const rec = JSON.parse(text.trim());
    assert.equal(rec.event, 'anon_failed');
    assert.equal(rec.ok, false);
    assert.equal(rec.code, 'region_block');
    assert.equal(rec.httpStatus, 403);
    assert.ok(rec.detail.length <= 400, 'bounded');
    r();
  }, 120));
});

/* ---------------- refusals say what meta.ai actually said ---------------- */

test('a refused turn quotes meta.ai and its own length instead of a canned sentence', async () => {
  const mod = load(`export { MetaAnonProvider } from "./src/gateway/providers/meta-anon-provider";
                   export { setAnonLogger, explainAnonError } from "./src/gateway/meta-anon";`);
  const told = [];
  mod.setAnonLogger((event, fields) => told.push({ event, fields }));
  const refusal = () => new Error('GraphQL failed: 403 blocked by our security system (refused the turn)');
  const client = new FakeClient([refusal(), refusal()]);
  const p = new mod.MetaAnonProvider(() => client);
  const res = p.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-r",
    messages: [{ role: "user", content: "x".repeat(12000) }], tools: TOOLS,
  }, { onDelta: () => {}, onRoute: () => {}, onChatGPTCorrection: () => {} });
  await assert.rejects(res, (e) => {
    assert.match(e.message, /refused this turn/);
    assert.match(e.message, /blocked by our security system/, "Meta's own words survive");
    assert.match(e.message, /1[0-9],[0-9]{3} characters/, "the length is named");
    assert.match(e.message, /logged in|Your login/i, "a long guest prompt gets the right advice");
    return true;
  });
  const line = told.find((t) => t.event === "meta_refused");
  assert.ok(line, "the refusal is written to the diagnostic log");
  assert.equal(line.fields.code, "refused_large");
  assert.match(line.fields.detail, /security system/);
});

test('a short refusal stays short: no lecture about length when the send was small', async () => {
  const mod = load(`export { MetaAnonProvider } from "./src/gateway/providers/meta-anon-provider";
                   export { setAnonLogger } from "./src/gateway/meta-anon";`);
  mod.setAnonLogger(() => {});
  const refuse = () => new Error('blocked by our security system');
  const p = new mod.MetaAnonProvider(() => new FakeClient([refuse(), refuse()]));
  await assert.rejects(p.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-s",
    messages: [{ role: "user", content: "hi" }], tools: [],
  }, { onDelta: () => {}, onRoute: () => {}, onChatGPTCorrection: () => {} }), (e) => {
    assert.match(e.message, /blocked by our security system/);
    assert.doesNotMatch(e.message, /get far less leeway/);
    return true;
  });
});

test('a long refusal of the anonymous transport explains guest leeway, a short one does not', () => {
  const anon = load(`export { explainAnonError } from "./src/gateway/meta-anon";`);
  const err = new Error('blocked by our security system');
  assert.match(anon.explainAnonError(err, 40000), /40,000|guest account gets far less leeway/);
  assert.doesNotMatch(anon.explainAnonError(err, 500), /far less leeway/);
  assert.match(anon.explainAnonError(new Error('This service is not available in your region.'), 40000), /geo-block/);
});

/* ---------------- the short-turn probe: Kairo's own path, one line ---------------- */

test('a short turn through the real provider path reports ok and what came back', async () => {
  const mod = load(`export { probeAnonTurn } from "./src/gateway/providers/meta-anon-provider";`);
  const client = new FakeClient([JSON.stringify({ status: "complete", answer: "OK" })]);
  const r = await mod.probeAnonTurn({ makeClient: () => client, timeoutMs: 5000 });
  assert.equal(r.ok, true);
  assert.equal(r.kind, "ok");
  assert.match(r.detail, /no tools/);
  assert.match(r.detail, /"OK"/);
  // The provider's contract really was used: one user message went out, not the transport's raw "OK".
  assert.equal(client.prompts.length, 1);
  assert.match(client.prompts[0], /Say OK/);
});

test('the tools variant sends a longer prompt and still reports plainly', async () => {
  const mod = load(`export { probeAnonTurn } from "./src/gateway/providers/meta-anon-provider";`);
  const bare = new FakeClient([JSON.stringify({ status: "complete", answer: "OK" })]);
  const withTools = new FakeClient([JSON.stringify({ status: "complete", answer: "OK" })]);
  const a = await mod.probeAnonTurn({ makeClient: () => bare, timeoutMs: 5000 });
  const b = await mod.probeAnonTurn({ makeClient: () => withTools, tools: TOOLS, timeoutMs: 5000 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.match(b.detail, /with 1 tools/);
  assert.ok(withTools.prompts[0].length > bare.prompts[0].length, "the tool list reaches the prompt");
});

test('a refused short turn is a failure that names the filter, and prose is not a failure', async () => {
  const mod = load(`export { probeAnonTurn } from "./src/gateway/providers/meta-anon-provider"; export { setAnonLogger } from "./src/gateway/meta-anon";`);
  mod.setAnonLogger(() => {});
  const refuse = () => new Error("deepseek-free blocked by our security system");
  const refused = await mod.probeAnonTurn({ makeClient: () => new FakeClient([refuse(), refuse()]), timeoutMs: 8000 });
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /security system/);
  // Two entries: a two-character reply makes the provider try to continue the answer.
  const prose = await mod.probeAnonTurn({ makeClient: () => new FakeClient(["OK", "OK"]), timeoutMs: 5000 });
  assert.equal(prose.kind, "ok_unparsed", "the model answering in prose is still a working path");
  assert.equal(prose.ok, true);
});

/* ---------------- bisecting a refused prompt ---------------- */

const bisectMod = () => load(`export { bisectAnonPrompt, lastAnonPrompt, sendAnonRaw } from "./src/gateway/meta-anon";`);

test('bisect: both halves pass → the verdict blames the total size, not the text', async () => {
  const { bisectAnonPrompt } = bisectMod();
  const text = "a".repeat(30000) + "b".repeat(30000);
  const sent = [];
  const r = await bisectAnonPrompt(text, {
    send: async (t) => { sent.push(t.length); return { ok: t.length < 40000, kind: "refused", detail: "" }; },
    maxSends: 3,
  });
  assert.equal(r.sends[0].ok, false, "the whole prompt was refused");
  assert.equal(r.sends[1].ok, true);
  assert.equal(r.sends[2].ok, true);
  assert.match(r.verdict, /total size/);
  assert.doesNotMatch(r.verdict, /every piece was refused/i);
});

test('bisect: a half that still fails is followed down, and its place in the original is reported', async () => {
  const { bisectAnonPrompt } = bisectMod();
  const head = "x".repeat(15000);
  const bad = "SECRET MATERIAL, do not send: " + ".".repeat(1000);
  const text = head + bad + "y".repeat(15000);
  const badStart = head.length;
  const r = await bisectAnonPrompt(text, {
    send: async (t) => ({ ok: !t.includes("SECRET MATERIAL"), kind: t.includes("SECRET MATERIAL") ? "refused" : "ok", detail: "" }),
    maxSends: 9,
  });
  assert.ok(r.sends.length >= 5, "it keeps halving");
  assert.match(r.verdict, /refuses this \d+-character piece on its own/);
  assert.match(r.verdict, /the trigger is that text, not the size/);
  // The reported range must actually contain the offending text, or the report is useless.
  const m = r.verdict.match(/characters (\d[\d,]*)[\u2013-](\d[\d,]*) of the original/);
  assert.ok(m, `range is named: ${r.verdict}`);
  const from = Number(m[1].replace(/,/g, "")), to = Number(m[2].replace(/,/g, ""));
  assert.ok(from <= badStart && to >= badStart + 10, `range ${from}-${to} brackets the offender at ${badStart}`);
  assert.ok(r.sends.every((s) => s.head.length <= 160), "heads stay readable");
  assert.match(r.sends.at(-1).head, /x×|SECRET|\.×/, "a run of one character is collapsed in the report");
});

test('bisect: a prompt that passes on the retry says so instead of inventing a culprit', async () => {
  const { bisectAnonPrompt } = bisectMod();
  const r = await bisectAnonPrompt("hello", { send: async () => ({ ok: true, kind: "ok", detail: "" }), maxSends: 6 });
  assert.match(r.verdict, /intermittent/);
  assert.equal(r.sends.length, 1);
});


/* ---------------- the two bugs your first report exposed ---------------- */

test('a security block is not called a birthday gate just because the text says "language"', () => {
  const anon = load(`export { anonFailureKind } from "./src/gateway/meta-anon";`);
  assert.equal(anon.anonFailureKind("Your request was blocked by our security system."), "security_block");
  assert.equal(
    anon.anonFailureKind("You are the model for the Kairo coding assistant. The language server reported packages."),
    "other",
    "the word 'language' is not an age signal",
  );
  assert.equal(anon.anonFailureKind("createTempUser failed: birthday is required"), "age_gate");
  assert.equal(anon.anonFailureKind("This service is not available in your region."), "region_block");
});

test('a run where the control also fails blames the channel, and never the text', async () => {
  const { bisectAnonPrompt } = bisectMod();
  const r = await bisectAnonPrompt("x".repeat(30000), {
    send: async () => ({ ok: false, kind: "security_block", detail: "" }),
    control: async () => ({ ok: false, kind: "security_block", detail: "" }),
    maxSends: 9,
  });
  assert.equal(r.sends.length, 1, "it stops before burning nine sends");
  assert.equal(r.sends[0].control, true);
  assert.match(r.verdict, /channel is blocked/);
  assert.match(r.verdict, /cannot name any text/);
  assert.doesNotMatch(r.verdict, /trigger is that text/);
});

test('everything refused while the control passes is called content, not size', async () => {
  const { bisectAnonPrompt } = bisectMod();
  const r = await bisectAnonPrompt("y".repeat(20000), {
    send: async () => ({ ok: false, kind: "security_block", detail: "" }),
    control: async () => ({ ok: true, kind: "ok", detail: "" }),
    maxSends: 5,
    floor: 6000,
  });
  assert.match(r.verdict, /Every piece was refused/);
  assert.match(r.verdict, /content — not its size/);
  assert.ok(r.sends.some((x) => x.control && x.ok), "the passing control is in the report");
});

/* ---------------- the anonymous ceiling is solved by compacting, not by splitting ---------------- */

test('the anonymous turn gets a schema budget: the tools a coding turn needs, the rest by name', () => {
  const { compactAnonTools, anonToolsNote } = load(`export { compactAnonTools, anonToolsNote } from "./src/gateway/meta-anon";`);
  const { TOOL_DEFS } = load(`export { TOOL_DEFS } from "./src/tools/definitions";`);
  const { buildChatGPTPrompt } = require("../src/gateway/chatgpt-prompt.cjs");
  const msgs = [{ role: "user", content: "read notes.txt" }];
  const full = buildChatGPTPrompt(msgs, TOOL_DEFS).length;
  const { tools: small, demoted } = compactAnonTools(TOOL_DEFS);
  const compact = buildChatGPTPrompt(msgs, small).length + anonToolsNote(demoted).length;
  assert.ok(full > 30000, `the full list really is ${full} chars`);
  assert.ok(compact < 8000, `the anonymous turn is ${compact} chars, under the guest ceiling`);
  assert.ok(small.length >= 5, "enough schemas to do real work remain");
  assert.ok(demoted.length >= 20, "the expensive tail is named only");
  // Every tool is still callable: either it has a schema, or it is in the by-name list.
  for (const t of TOOL_DEFS) {
    const named = small.some((x) => x.function.name === t.function.name);
    assert.ok(named || demoted.includes(t.function.name), `${t.function.name} is still reachable`);
  }
  // Schema detail that changes behaviour must survive for the tools that keep a schema.
  for (const kept of small) {
    const original = TOOL_DEFS.find((t) => t.function.name === kept.function.name);
    assert.deepEqual(kept.function.parameters.required, original.function.parameters.required, `${kept.function.name} keeps required`);
  }
  // The first sentence is what survives, and it must still say what the tool does.
  const readFile = small.find((t) => t.function.name === "read_file");
  assert.ok(readFile, "read_file keeps a schema");
  assert.match(readFile.function.description, /read the contents of one file/i);
  assert.ok(readFile.function.description.length <= 200, "and it is still bounded");
});

test('a JSON reply with an answer and no actions is shown, not reported as an invalid action', async () => {
  const { answerFromJson } = load(`export { answerFromJson } from "./src/gateway/providers/meta-chat-provider";`);
  assert.equal(answerFromJson('{"answer":"Hey — I\'m here. What are we building in this workspace today?"}'), "Hey — I'm here. What are we building in this workspace today?");
  assert.equal(answerFromJson('{"status":"complete","answer":"All done, nothing to run."}'), "All done, nothing to run.");
  assert.equal(answerFromJson('{"status":"needs_results","message":"Reading the file.","actions":[{"action":"read_file","arguments":{"path":"a"}}]}'), null, "a real action reply is untouched");
  assert.equal(answerFromJson("just prose"), null);
  assert.equal(answerFromJson('{"answer":"hi"}'), null, "too short to be an answer");
});

test('an anonymous reply of that shape finishes the turn instead of failing it', async () => {
  const p = providerWith([['{"answer":"Hey — I\'m here. What are we building in this workspace today?"}']]);
  const { done, seen } = await call(p);
  const r = await done;
  assert.match(r.content, /What are we building/);
  assert.equal(r.finish_reason, "stop");
  assert.equal(r.tool_calls.length, 0);
  assert.equal(seen.deltas.join(""), r.content);
});

/* ---------------- long turns go as a file, short turns stay as text ---------------- */

test('a long first turn goes as a file with a short JSON pointer, carrying the full prompt', async () => {
  const { toFileSend, META_FILE_POINTER, META_FILE_THRESHOLD } = load(
    `export { toFileSend, META_FILE_POINTER, META_FILE_THRESHOLD } from "./src/gateway/providers/meta-chat-provider";`,
  );
  // Unit: threshold behaviour.
  const small = toFileSend("hello", []);
  assert.equal(small.text, "hello", "short turns stay as text");
  assert.equal(small.files.length, 0);
  const big = "x".repeat(META_FILE_THRESHOLD + 1);
  const large = toFileSend(big, []);
  assert.equal(large.text, META_FILE_POINTER, "long turns send only the pointer as text");
  assert.ok(large.text.length < 500, "the pointer itself is tiny, so the filter lets it through");
  assert.equal(large.files.length, 1);
  assert.equal(large.files[0].name, "kairo-instructions.md");
  assert.equal(large.files[0].mime, "text/markdown");
  assert.equal(large.files[0].bytes.toString("utf8"), big, "the file carries the full prompt, nothing compacted");
  assert.equal(large.fullLength, big.length);

  // Integration: a real provider turn over the threshold uploads the file.
  const ok = '{"status":"complete","answer":"done"}';
  const p = providerWith([[ok]]);
  const longUser = "please do this: " + "y".repeat(9000);
  const { done } = await call(p, { messages: [{ role: "user", content: longUser }] });
  const r = await done;
  assert.equal(r.content, "done");
  const sent = made[0].seen[0];
  assert.ok(sent.files && sent.files.length >= 1, "the long turn was sent with a file");
  const instructions = sent.files.find((f) => f.name === "kairo-instructions.md");
  assert.ok(instructions, "the instructions file is among the attachments");
  assert.match(instructions.bytes.toString("utf8"), /please do this/, "the file carries the user's request");
  assert.match(made[0].prompts[0], /output JSON only/, "the message text is the short pointer asking for JSON");
  assert.ok(made[0].prompts[0].length < 500, "the text message itself is short");
});

test('a short first turn stays as text with no file, so nothing changes for small sends', async () => {
  const ok = '{"status":"complete","answer":"hi"}';
  const p = providerWith([[ok]]);
  const { done } = await call(p, { messages: [{ role: "user", content: "hello" }] });
  await done;
  const sent = made[0].seen[0];
  assert.equal("files" in sent, false, "no files key at all for a short text-only turn");
  assert.match(made[0].prompts[0], /hello/, "the request travels as text");
});

test('a long turn with a picture sends the instructions file AND the picture', async () => {
  const ok = '{"status":"complete","answer":"seen"}';
  const p = providerWith([[ok]]);
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001", "hex");
  const longUser = "look at this: " + "z".repeat(9000);
  const { done } = await call(p, {
    messages: [{ role: "user", content: longUser }],
    gateway_images: [{ name: "red.png", mime: "image/png", bytes: png }],
  });
  await done;
  const sent = made[0].seen[0];
  assert.ok(sent.files.length >= 2, "instructions file plus picture");
  assert.ok(sent.files.some((f) => f.name === "kairo-instructions.md"), "instructions file present");
  assert.ok(sent.files.some((f) => f.name === "red.png" && f.bytes.equals(png)), "picture present and intact");
});
