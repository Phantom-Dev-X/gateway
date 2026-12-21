// Offline: the Meta AI login handoff ("Open Chrome & connect Meta AI").
//
// Two halves, tested separately: Kairo's listener (what it accepts, what it refuses, when it
// believes the cookies are real) and the bridge's own script (what it reads from Chrome and what
// it says when the profile is not signed in). No network anywhere.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");
const esbuild = require("esbuild");

function bundle(contents, name) {
  const code = esbuild.buildSync({
    stdin: { contents, resolveDir: process.cwd(), loader: "ts" },
    bundle: true, write: false, platform: "node", format: "cjs", external: ["vscode", "bufferutil", "utf-8-validate"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/.${name}.cjs`), module);
  m.filename = path.resolve(`tests/.${name}.cjs`);
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports;
}

const mod = bundle(
  `export { MetaConnect, cookieHeaderFrom, META_CONNECT_PORTS } from "./src/gateway/meta-connect";`,
  "meta-connect-bundle",
);

const SIGNED_IN = [
  { name: "datr", value: "ABC-123" },
  { name: "ecto_1_sess", value: "sess-value" },
  { name: "abra_sess", value: "extra" },
];

/* ---------------- the cookie header Kairo builds ---------------- */

test("a cookie list from chrome.cookies becomes one Cookie header", () => {
  assert.equal(mod.cookieHeaderFrom({ cookies: SIGNED_IN }), "datr=ABC-123; ecto_1_sess=sess-value; abra_sess=extra");
});

test("a header sent as-is is taken as-is", () => {
  assert.equal(mod.cookieHeaderFrom({ cookie: " datr=x; ecto_1_sess=y " }), "datr=x; ecto_1_sess=y");
});

test("cookie names that are not tokens are dropped, so the header cannot be corrupted", () => {
  const header = mod.cookieHeaderFrom({ cookies: [
    { name: "datr", value: "ok" },
    { name: "bad name=injected", value: "x" },
    { name: "ecto_1_sess", value: "ok2" },
    { name: 42, value: "nope" },
  ] });
  assert.equal(header, "datr=ok; ecto_1_sess=ok2");
  assert.ok(!header.includes("injected"));
});

/* ---------------- Kairo's listener ---------------- */

async function withServer(verify, run) {
  const events = [];
  const conn = new mod.MetaConnect(verify, [0]);
  conn.startConnect((e) => events.push(e));
  await new Promise((resolve) => {
    const wait = () => (events.some((e) => e.type === "listening") ? resolve() : setTimeout(wait, 5));
    wait();
  });
  const port = conn.port();
  try {
    await run({ conn, events, port });
  } finally {
    conn.stopConnect();
  }
}

const post = (port, body, headers = {}) => fetch(`http://127.0.0.1:${port}/kairo-meta-login`, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

test("a bridge-only channel: a web page origin is refused, an extension origin is allowed", async () => {
  await withServer(async () => ({ ok: true }), async ({ port }) => {
    const fromPage = await post(port, { cookies: SIGNED_IN }, { origin: "https://evil.example" });
    assert.equal(fromPage.status, 403);
    const fromExtension = await post(port, { cookies: SIGNED_IN }, { origin: "chrome-extension://abcdefghijklmnop" });
    assert.equal(fromExtension.status, 200);
  });
});

test("cookies without ecto_1_sess are refused with the reason, not stored", async () => {
  await withServer(async () => ({ ok: true }), async ({ port, events }) => {
    const res = await post(port, { cookies: [{ name: "datr", value: "only-datr" }] });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /ecto_1_sess/);
    assert.ok(!events.some((e) => e.type === "connected"), "nothing was confirmed");
  });
});

test("a body that is not JSON is refused before anything is read", async () => {
  await withServer(async () => ({ ok: true }), async ({ port }) => {
    const res = await fetch(`http://127.0.0.1:${port}/kairo-meta-login`, { method: "POST", headers: { "content-type": "text/plain" }, body: "datr=x" });
    assert.equal(res.status, 415);
  });
});

test("the cookies are only called connected after meta.ai accepts them", async () => {
  await withServer(async () => ({ ok: true }), async ({ port, events }) => {
    const res = await post(port, { cookies: SIGNED_IN });
    assert.equal(res.status, 200, "the bridge is answered immediately");
    const wait = () => (events.some((e) => e.type === "connected") ? null : new Promise((r) => setTimeout(r, 10)).then(wait));
    await wait();
    const connected = events.find((e) => e.type === "connected");
    assert.ok(connected, "connected was reported");
    assert.equal(connected.cookies, "datr=ABC-123; ecto_1_sess=sess-value; abra_sess=extra");
  });
});

test("an expired session is reported honestly and the listener keeps waiting", async () => {
  await withServer(async () => ({ ok: false, error: "your meta.ai cookies are expired or not a logged-in session" }), async ({ conn, port, events }) => {
    const res = await post(port, { cookies: SIGNED_IN });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    const err = events.find((e) => e.type === "error");
    assert.ok(err, "the failure was reported");
    assert.match(err.message, /expired/);
    assert.equal(conn.isConnecting(), true, "still waiting: the user can sign in and press the bridge again");
  });
});

test("a ping tells the bridge which Kairo is up", async () => {
  await withServer(async () => ({ ok: true }), async ({ port }) => {
    const res = await fetch(`http://127.0.0.1:${port}/kairo-meta-ping`);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.app, "kairo-meta");
  });
});

/* ---------------- the bridge's own script ---------------- */

function loadBridge({ cookies = SIGNED_IN, cookieError = null, postStatus = 200, postBody = { ok: true } } = {}) {
  const source = fs.readFileSync(path.resolve("../meta-bridge/background.js"), "utf8");
  const posts = [];
  const listener = { fn: null };
  const chrome = {
    cookies: {
      getAll: (_q, cb) => {
        if (cookieError) { chrome.runtime.lastError = { message: cookieError }; cb([]); chrome.runtime.lastError = null; return; }
        cb(cookies);
      },
    },
    runtime: { lastError: null, onMessage: { addListener: (fn) => { listener.fn = fn; } } },
    storage: { local: { set: () => {} } },
  };
  const fetchImpl = async (url, opts) => {
    posts.push({ url, body: JSON.parse(opts.body) });
    return { ok: postStatus === 200, status: postStatus, json: async () => postBody };
  };
  const ctx = vm.createContext({ chrome, fetch: fetchImpl, console, setTimeout, clearTimeout, AbortController, Date, JSON, Array, Buffer });
  vm.runInContext(source, ctx);
  return { listener: listener.fn, posts };
}

const ask = (listener, msg) => new Promise((resolve) => listener(msg, {}, resolve));

test("the bridge reads this profile's meta.ai cookies and posts them to Kairo", async () => {
  const { listener, posts } = loadBridge();
  const r = await ask(listener, { type: "meta-connect" });
  assert.equal(r.ok, true);
  assert.equal(posts.length, 1);
  assert.match(posts[0].url, /127\.0\.0\.1:\d+\/kairo-meta-login$/);
  assert.deepEqual(posts[0].body.cookies.map((c) => c.name), ["datr", "ecto_1_sess", "abra_sess"]);
});

test("a profile that is not signed in is told so instead of posting nonsense", async () => {
  const { listener, posts } = loadBridge({ cookies: [{ name: "datr", value: "x" }] });
  const r = await ask(listener, { type: "meta-connect" });
  assert.equal(r.ok, false);
  assert.match(r.error, /not a signed-in session|Sign in/i);
  assert.equal(posts.length, 0, "nothing was sent");
});

test("with no meta.ai cookies at all the bridge says which profile to sign in", async () => {
  const { listener, posts } = loadBridge({ cookies: [] });
  const r = await ask(listener, { type: "meta-connect" });
  assert.equal(r.ok, false);
  assert.match(r.error, /Open meta\.ai here, sign in/i);
  assert.equal(posts.length, 0);
});

test("when Kairo refuses the cookies the bridge repeats Kairo's reason word for word", async () => {
  const { listener } = loadBridge({ postStatus: 400, postBody: { ok: false, error: "These cookies have no `ecto_1_sess`." } });
  const r = await ask(listener, { type: "meta-connect" });
  assert.equal(r.ok, false);
  assert.match(r.error, /ecto_1_sess/);
});
