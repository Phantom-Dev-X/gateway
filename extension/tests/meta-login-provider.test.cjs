// Offline: the logged-in Meta AI model (Thinking mode). No network, no cookies.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

function load(contents) {
  const code = esbuild.buildSync({
    stdin: {
      contents: contents || `export { MetaLoginProvider } from "./src/gateway/providers/meta-login-provider";
                 export { setMetaLoginCookies, hasMetaLoginCookies, cookieProblem, missingMetaLoginMessage,
                          explainAuthError, verifyMetaLoginCookies } from "./src/gateway/meta-login";`,
      resolveDir: process.cwd(), loader: "ts",
    },
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["vscode", "bufferutil", "utf-8-validate"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/meta-login-bundle.cjs"), module);
  m.filename = path.resolve("tests/meta-login-bundle.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports;
}
const {
  MetaLoginProvider, setMetaLoginCookies, hasMetaLoginCookies, cookieProblem,
  missingMetaLoginMessage, explainAuthError, verifyMetaLoginCookies,
} = load();

const GOOD_COOKIES = "datr=AbC-123; ecto_1_sess=AQVabc456; wd=1280x720";

const TOOLS = [{
  type: "function",
  function: { name: "read_file", description: "Read a file.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
}];

const OK = '{"status":"complete","answer":"fine"}';

class FakeClient {
  constructor(script) { this.script = [...script]; this.prompts = []; this.reasoning = []; this.closed = false; this.seen = []; }
  async ask(prompt, opts = {}) {
    this.prompts.push(prompt);
    this.seen.push(opts);
    if (opts.signal?.aborted) { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
    if (opts.onReasoning) { opts.onReasoning("checking the arithmetic…"); opts.onReasoning(" 391 is 17 × 23"); }
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error("fake client ran out of scripted replies");
    return { text: next, repaired: 0, conversationId: opts.conversationId || "conv-1" };
  }
  close() { this.closed = true; }
}

const call = (p, body = {}) => {
  const seen = { deltas: [], reasoning: [], routes: [], corrections: [] };
  const done = p.chat({
    model: "META_THINK", stream: true, gateway_meta_chat_id: "chat-1",
    messages: [{ role: "user", content: "is 391 prime?" }], tools: TOOLS, ...body,
  }, {
    onDelta: d => seen.deltas.push(d),
    onReasoning: r => seen.reasoning.push(r),
    onRoute: r => seen.routes.push(r),
    onChatGPTCorrection: r => seen.corrections.push(r),
  });
  return { done, seen };
};

test.beforeEach(() => setMetaLoginCookies(null));
test.after(() => setMetaLoginCookies(null));

test("without a login it explains how to add one and never touches the network", async () => {
  let made = 0;
  const p = new MetaLoginProvider(() => { made++; return new FakeClient([OK]); });
  await assert.rejects(call(p).done, (e) => {
    assert.match(e.message, /needs your meta\.ai login/i);
    assert.match(e.message, /Set Meta AI cookies/, "names the exact command");
    assert.match(e.message, /throwaway/i, "warns about history before anything is sent");
    return true;
  });
  assert.equal(made, 0, "no client was created");
});

test("Thinking mode's reasoning reaches the reasoning pane", async () => {
  setMetaLoginCookies(GOOD_COOKIES);
  const p = new MetaLoginProvider(() => new FakeClient([OK]));
  const { done, seen } = await call(p);
  const r = await done;
  assert.equal(r.content, "fine");
  assert.equal(seen.reasoning.join(""), "checking the arithmetic… 391 is 17 × 23");
  assert.equal(r.nativeReasoning, true, "reasoning came from a native stream, not <think> tags");
  assert.match(seen.routes.at(-1).label, /thinking/i);
  assert.match(r.modelName, /Thinking/);
});

test("a transport without a reasoning stream reports nativeReasoning false", async () => {
  setMetaLoginCookies(GOOD_COOKIES);
  const p = new MetaLoginProvider(() => new FakeClient([OK]));
  const { done } = await call(p, { messages: [{ role: "user", content: "hi" }] });
  // No onReasoning in this call's callbacks: make a provider call without it.
  const plain = new MetaLoginProvider(() => new FakeClient([OK]));
  const r = await plain.chat({
    model: "META_THINK", stream: true, gateway_meta_chat_id: "c2",
    messages: [{ role: "user", content: "hi" }], tools: TOOLS,
  }, { onDelta: () => {} });
  assert.equal(r.nativeReasoning, false);
  assert.equal((await done).content, "fine");
});

test("the login model carries the same tool-call, session and chunking behaviour", async () => {
  setMetaLoginCookies(GOOD_COOKIES);
  const toolReply = '{"status":"needs_results","message":"Reading.","actions":[{"action":"read_file","arguments":{"path":"a.txt"}}]}';
  const p = new MetaLoginProvider(() => new FakeClient([toolReply, OK]));
  const msgs = [{ role: "user", content: "read a.txt" }];
  const first = await call(p, { messages: msgs }).done;
  assert.equal(first.tool_calls[0].name, "read_file");
  msgs.push({ role: "assistant", content: first.content }, { role: "tool", content: "contents" });
  const second = await call(p, { messages: msgs }).done;
  assert.equal(second.content, "fine");
});

test("cookie validation names what is missing before any request", () => {
  assert.match(cookieProblem(""), /connect Meta AI|paste the cookie header/i);
  assert.match(cookieProblem("ecto_1_sess=x"), /no `datr`/);
  assert.match(cookieProblem("datr=x"), /no `ecto_1_sess`/);
  assert.equal(cookieProblem(GOOD_COOKIES), null);
  assert.equal(cookieProblem('datr="x"; ecto_1_sess="y"'), null, "JSON-ish quoting is fine");
  assert.match(cookieProblem("x".repeat(30000)), /far longer/);
});

test("verify says what to do with bad cookies, without needing a socket", async () => {
  const noDatr = await verifyMetaLoginCookies("ecto_1_sess=abc");
  assert.equal(noDatr.ok, false);
  assert.match(noDatr.error, /no `datr`/);
});

test("expired or rejected cookies become instructions, not stack traces", () => {
  assert.match(explainAuthError(new Error("meta.ai served no access token")), /expired.*Set Meta AI cookies/s);
  assert.match(explainAuthError(new Error("BOT_CHECK_REPEATED: /__rd_verify_xyz")), /bot check.*IP/i);
  assert.match(explainAuthError(new Error("gateway rejected the access token (close 4003)")), /next turn/);
  assert.match(explainAuthError(new Error("meta.ai refused the turn: GLOBAL_RATE_LIMITED")), /rate limiting/i);
  assert.equal(explainAuthError(new Error("something else")), "something else");
});

test("the message tells the user it is not private", () => {
  assert.match(missingMetaLoginMessage(), /stored in that account's chat history/);
});

test("the model picker resolves META_THINK to this provider", () => {
  const m = load(`export { MODELS } from "./src/shared/models";
                 export { ProviderRegistry } from "./src/gateway/providers";`);
  const model = m.MODELS.find(x => x.id === "META_THINK");
  assert.ok(model, "META_THINK is in the model list");
  assert.equal(model.backend, "meta_login");
  const registry = new m.ProviderRegistry({ baseUrl: "http://127.0.0.1:9" });
  const provider = registry.get("META_THINK");
  assert.ok(provider);
  assert.equal(provider.backend, "meta_login");
  for (const mk of m.MODELS) assert.ok(registry.get(mk.id), `no provider for ${mk.id}`);
});

test("a dead socket drops the client so the next turn reconnects", async () => {
  setMetaLoginCookies(GOOD_COOKIES);
  const made = [];
  let i = 0;
  const scripts = [[new Error("socket closed (4003)")], [OK]];
  const p = new MetaLoginProvider(() => {
    const c = new FakeClient(scripts[Math.min(i++, scripts.length - 1)] || []);
    made.push(c);
    return c;
  });
  const first = await call(p).done.catch(e => e);
  assert.match(first.message, /logged in.*could not answer/i);
  assert.equal(made[0].closed, true);
  const second = await call(p).done;
  assert.equal(second.content, "fine");
  assert.equal(made.length, 2);
});
