// Offline: the anonymous Meta AI provider, driven by an injected fake socket client.
// No network — every reply below is one Meta actually produced (or one it plausibly would).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

function load() {
  const code = esbuild.buildSync({
    stdin: {
      contents: `export { MetaAnonProvider } from "./src/gateway/providers/meta-anon-provider";
                 export { repairJsonText, closeTruncatedJson } from "./src/gateway/meta-anon";`,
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
const { MetaAnonProvider, repairJsonText, closeTruncatedJson } = load();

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

/** Minimal stand-in for AnonChat: replays a scripted list of replies and records what it was asked. */
class FakeClient {
  constructor(replies) { this.replies = [...replies]; this.prompts = []; this.closed = false; this.aborted = false; }
  async ask(prompt, opts = {}) {
    this.prompts.push(prompt);
    if (opts.signal?.aborted) { this.aborted = true; const e = new Error("aborted"); e.name = "AbortError"; throw e; }
    const next = this.replies.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error("fake client ran out of scripted replies");
    return { text: next };
  }
  close() { this.closed = true; }
}

const made = [];
/** One script per client; extra clients reuse the last script. Keeps reconnects deterministic. */
const providerWith = (...scripts) => {
  let i = 0;
  return new MetaAnonProvider(() => {
    const script = i < scripts.length ? scripts[i] : scripts[scripts.length - 1];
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
  const p = providerWith(['{"status":"needs_results","message":"Reading notes.txt.","actions":[{"action":"read_file","arguments":{"path":"notes.txt"}}]}']);
  const { done, seen } = await call(p);
  const r = await done;
  assert.equal(r.tool_calls.length, 1);
  assert.equal(r.tool_calls[0].name, "read_file");
  assert.deepEqual(JSON.parse(r.tool_calls[0].arguments), { path: "notes.txt" });
  assert.equal(r.finish_reason, "tool_calls");
  assert.equal(r.content, "Reading notes.txt.");
  assert.equal(seen.routes.at(-1).label, "Meta AI · anonymous");
  // No streaming upstream, but the UI must still receive the text.
  assert.equal(seen.deltas.join(""), r.content);
});

test("each turn sends the whole conversation: Meta keeps no session to resume", async () => {
  const good = '{"status":"complete","answer":"ok"}';
  const p = providerWith([good, good, good]);
  for (let i = 1; i <= 3; i++) await call(p).done;
  const c = made[0];
  assert.equal(c.prompts.length, 3, "three turns, one client");
  // Turn 3 must carry the tools contract again — nothing is remembered for us upstream.
  for (const prompt of c.prompts) assert.match(prompt, /read_file/);
  const last = c.prompts.at(-1);
  assert.ok(last.length > 200, "full prompt, not a delta");
});

test("an illegal backslash escape is repaired instead of failing the turn", async () => {
  // Meta escapes `$` inside generated JS; JSON has no \\$ escape. This is the real 57 KB bug.
  const bad = '{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"a.html","content":"<script>var s=\\"$\\\\.x\\"; $\\$(\'.nav a\');</script>"}}]}';
  assert.throws(() => JSON.parse(bad), /escape|Unterminated|position/i, "the raw reply really is invalid JSON");
  const p = providerWith([bad]);
  const { done, seen } = await call(p, { tools: WRITE_TOOLS });
  const r = await done;
  assert.equal(seen.corrections.length, 0, "repaired locally, so no correction round trip was needed");
  assert.equal(r.tool_calls.length, 1);
  const args = JSON.parse(r.tool_calls[0].arguments);
  assert.equal(args.path, "a.html");
  assert.match(args.content, /\$\('\.nav a'\)/, "the code survived, just without the phantom backslash");
});

test("a reply that is still broken after repair gets exactly one correction round", async () => {
  const broken = "I'll write that file for you now.";
  const fixed = '{"status":"complete","answer":"done"}';
  const p = providerWith([broken, fixed]);
  const { done, seen } = await call(p);
  const r = await done;
  assert.equal(seen.corrections.length, 1);
  assert.match(seen.corrections[0], /JSON/i);
  assert.equal(r.content, "done");
  assert.equal(made.length, 1, "the correction went down the same Meta conversation");
  assert.equal(made[0].prompts.length, 2);
  assert.match(made[0].prompts[1], /SAME content again|same content again/i);
});

test("two bad replies fail the turn with a readable message and drop the polluted socket", async () => {
  const p = providerWith(["nope one", "nope two"]);
  const { done } = await call(p);
  await assert.rejects(done, (e) => {
    assert.match(e.message, /unusable reply twice/);
    assert.match(e.message, /Nothing ran/);
    assert.match(e.message, /switch model|Continue/);
    return true;
  });
  assert.equal(made[0].closed, true, "the bad conversation is closed, not reused");
  // A later turn starts from a clean client.
  p.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-1",
    messages: [{ role: "user", content: "hi" }], tools: TOOLS,
  }, { onDelta: () => {} }).catch(() => {});
  assert.equal(made.length, 2);
});

test("a dead socket is dropped so the next turn reconnects instead of failing forever", async () => {
  const p = providerWith([new Error("socket closed (4003)")], ['{"status":"complete","answer":"second try"}']);
  const first = await call(p).done.catch(e => e);
  assert.ok(first instanceof Error);
  assert.match(first.message, /could not answer/);
  assert.match(first.message, /4003/);
  assert.equal(made[0].closed, true);
  const r = await call(p).done;
  assert.equal(r.content, "second try");
  assert.equal(made.length, 2);
});

test("chats do not share a Meta conversation", async () => {
  const ok = '{"status":"complete","answer":"a"}';
  const p = providerWith([ok, ok]);
  await call(p, { gateway_meta_chat_id: "chat-A" }).done;
  await call(p, { gateway_meta_chat_id: "chat-B" }).done;
  assert.equal(made.length, 2);
  assert.equal(made[0].prompts.length, 1);
  assert.equal(made[1].prompts.length, 1);
});

test("abort stops the turn and does not leave a half-used client behind", async () => {
  const p = providerWith(['{"status":"complete","answer":"never"}']);
  const ac = new AbortController();
  ac.abort();
  const { done } = await call(p, {}, ac.signal);
  await assert.rejects(done, (e) => e.name === "AbortError");
  assert.equal(made[0].aborted, true);
});

test("resetMetaContext closes every chat's client", async () => {
  const ok = '{"status":"complete","answer":"a"}';
  const p = providerWith([ok, ok, ok]);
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

test("repairJsonText leaves already-valid JSON byte-for-byte alone", () => {
  const valid = '{"a":"path\\\\to\\\\file","b":"quote \\" and \\n newline","c":"caf\\u00e9"}';
  const r = repairJsonText(valid);
  assert.equal(r.text, valid);
  assert.equal(r.repaired, 0);
  assert.deepEqual(JSON.parse(r.text), { a: "path\\to\\file", b: 'quote " and \n newline', c: "café" });
});

// The real thing: a 6,658-char Meta reply that stopped at `</html>\n"}}` — file complete,
// envelope missing its last two characters.
const CUT_OFF = JSON.stringify({
  status: "needs_results",
  message: "Building your single-file shop page with a 6-item product grid.",
  actions: [{ action: "write_file", arguments: { path: "shop.html", content: "<html>\n<script>const items = [{name: `Tea`}];</script>\n</html>\n" } }],
}).slice(0, -2);

test("a reply whose envelope stopped one step early still runs its action", async () => {
  assert.throws(() => JSON.parse(CUT_OFF), /end of JSON|after|Unexpected/i, "the capture really is cut off");
  const p = providerWith([CUT_OFF]);
  const { done, seen } = await call(p, { tools: WRITE_TOOLS });
  const r = await done;
  assert.equal(seen.corrections.length, 0, "no round trip needed: only the framing was missing");
  assert.equal(r.tool_calls.length, 1);
  const args = JSON.parse(r.tool_calls[0].arguments);
  assert.equal(args.path, "shop.html");
  assert.match(args.content, /<\/html>/);
});

test("closeTruncatedJson restores only the structural tail", () => {
  assert.deepEqual(closeTruncatedJson('{"a":[{"b":1}'), { text: '{"a":[{"b":1}]}', added: "]}" });
  assert.deepEqual(closeTruncatedJson('[1,2'), { text: "[1,2]", added: "]" });
  // Already balanced: nothing to restore.
  assert.equal(closeTruncatedJson('{"a":1}'), null);
  // Cut off inside a string would mean half a file: refuse rather than write a partial file.
  assert.equal(closeTruncatedJson('{"a":"half a fil'), null);
  // Cut off right after a dangling backslash inside a string is still mid-string.
  assert.equal(closeTruncatedJson('{"a":"x\\'), null);
  // Mismatched closers are corruption, not truncation.
  assert.equal(closeTruncatedJson('{"a":1]'), null);
});

test("a half-written file is never written: the turn fails instead", async () => {
  const half = '{"status":"needs_results","actions":[{"action":"write_file","arguments":{"path":"a.html","content":"<html>\n<body>trunc';
  const p = providerWith([half, half]);
  const { done, seen } = await call(p, { tools: WRITE_TOOLS });
  await assert.rejects(done, (e) => {
    assert.match(e.message, /unusable reply twice/);
    assert.match(e.message, /Nothing ran/);
    return true;
  });
  assert.equal(seen.corrections.length, 1, "it did try once more before giving up");
});

test("the model picker entry is wired to this provider, not a stub", () => {
  const code = esbuild.buildSync({
    stdin: {
      contents: `export { MODELS } from "./src/shared/models";
                 export { ProviderRegistry } from "./src/gateway/providers";
                 export { GatewayClient } from "./src/gateway/client";`,
      resolveDir: process.cwd(), loader: "ts",
    },
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["vscode", "bufferutil", "utf-8-validate"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/meta-anon-registry-bundle.cjs"), module);
  m.filename = path.resolve("tests/meta-anon-registry-bundle.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  const { MODELS, ProviderRegistry, GatewayClient } = m.exports;

  const model = MODELS.find(x => x.id === "META_ANON");
  assert.ok(model, "META_ANON is in the model list");
  assert.equal(model.backend, "meta_anon");

  const registry = new ProviderRegistry({ baseUrl: "http://127.0.0.1:9" });
  const provider = registry.get("META_ANON");
  assert.ok(provider, "the registry resolves META_ANON");
  assert.equal(provider.backend, "meta_anon");
  assert.equal(typeof provider.chat, "function");
  assert.equal(typeof provider.resetMetaContext, "function", "its sockets can be dropped");

  // Every model still resolves: adding a backend must not leave a hole in the picker.
  for (const m2 of MODELS) assert.ok(registry.get(m2.id), `no provider for ${m2.id}`);

  // Resetting Meta's continuity must not throw when no anon chat was ever opened.
  const client = new GatewayClient("http://127.0.0.1:9");
  client.resetMetaContext();
});
