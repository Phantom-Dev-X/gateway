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
  `export { MetaConnect, cookieHeaderFrom, META_CONNECT_PORTS } from "./src/gateway/meta-connect";
   export { getMetaLoginCookies, onMetaLoginAccepted, isMetaAuthError, onMetaAuthFailure,
            resetMetaAuthFailureClock, adoptMetaLoginCookies, AuthMetaChat, setMetaLoginCookies }
     from "./src/gateway/meta-login";`,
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

function loadBridge({ cookies = SIGNED_IN, cookieError = null, postStatus = 200, postBody = { ok: true }, waiting = true } = {}) {
  const source = fs.readFileSync(path.resolve("../meta-bridge/background.js"), "utf8");
  const posts = [];
  const pings = [];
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
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).endsWith("/kairo-meta-ping")) {
      pings.push({ url });
      return { ok: true, status: 200, json: async () => ({ ok: true, app: "kairo-meta", waiting }) };
    }
    posts.push({ url, body: JSON.parse(opts.body) });
    return { ok: postStatus === 200, status: postStatus, json: async () => postBody };
  };
  const ctx = vm.createContext({ chrome, fetch: fetchImpl, console, setTimeout, clearTimeout, AbortController, Date, JSON, Array, Buffer });
  vm.runInContext(source, ctx);
  return { listener: listener.fn, posts, pings };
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

/* ---------------- the audit's findings, locked in ---------------- */

test("a login the bridge got is SAVED, not just held in memory (it must survive a reload)", async () => {
  const saved = [];
  mod.onMetaLoginAccepted((value) => saved.push(value));
  try {
    await withServer(async () => ({ ok: true }), async ({ port, events }) => {
      await post(port, { cookies: SIGNED_IN });
      const wait = () => (events.some((e) => e.type === "connected") ? null : new Promise((r) => setTimeout(r, 10)).then(wait));
      await wait();
      assert.deepEqual(saved, ["datr=ABC-123; ecto_1_sess=sess-value; abra_sess=extra"], "the host was given the login to persist");
    });
  } finally {
    mod.onMetaLoginAccepted(null);
  }
});

test("a DEAD session from a stale profile never replaces a login that still works", async () => {
  mod.setMetaLoginCookies("datr=GOOD; ecto_1_sess=GOODSESSION");
  try {
    await withServer(async () => ({ ok: false, error: "your meta.ai cookies are expired" }), async ({ port, events }) => {
      await post(port, { cookies: SIGNED_IN });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(events.some((e) => e.type === "error"));
      assert.equal(mod.getMetaLoginCookies(), "datr=GOOD; ecto_1_sess=GOODSESSION", "the working login was left exactly as it was");
    });
  } finally {
    mod.setMetaLoginCookies(null);
  }
});

test("an accepted login replaces the old one and is saved once", async () => {
  const saved = [];
  mod.setMetaLoginCookies("datr=OLD; ecto_1_sess=OLD");
  mod.onMetaLoginAccepted((v) => saved.push(v));
  try {
    await withServer(async () => ({ ok: true }), async ({ port, events }) => {
      await post(port, { cookies: SIGNED_IN });
      const wait = () => (events.some((e) => e.type === "connected") ? null : new Promise((r) => setTimeout(r, 10)).then(wait));
      await wait();
      assert.match(mod.getMetaLoginCookies(), /sess-value/);
      assert.equal(saved.length, 1);
    });
  } finally {
    mod.onMetaLoginAccepted(null);
    mod.setMetaLoginCookies(null);
  }
});

test("an expired Meta session is recognised as 'needs you', and rate limiting is not", () => {
  assert.equal(mod.isMetaAuthError(new Error("meta.ai served no access token")), true);
  assert.equal(mod.isMetaAuthError(new Error("your meta.ai cookies are expired or not a logged-in session")), true);
  assert.equal(mod.isMetaAuthError(new Error("meta.ai refused the turn: 4003 — bad token")), true);
  assert.equal(mod.isMetaAuthError(new Error("meta.ai is rate limiting this account")), false,
    "a reconnect would not fix rate limiting, so it must not be offered as the fix");
});

test("when the logged-in client hits a dead session the user is told once, so they can reconnect", async () => {
  const reasons = [];
  mod.resetMetaAuthFailureClock();
  mod.onMetaAuthFailure((r) => reasons.push(r));
  mod.setMetaLoginCookies("datr=X; ecto_1_sess=Y");
  try {
    const client = new mod.AuthMetaChat("instant");
    client.chat = {
      _lastResponse: {},
      async complete() { throw new Error("meta.ai served no access token"); },
    };
    await assert.rejects(() => client.ask("hello"), /access token/);
    assert.equal(reasons.length, 1, "the host was asked to offer a reconnect");
    // A second failure in the same minute stays quiet: one warning, not a wall of them.
    await assert.rejects(() => client.ask("hello"), /access token/);
    assert.equal(reasons.length, 1);
  } finally {
    mod.onMetaAuthFailure(null);
    mod.setMetaLoginCookies(null);
  }
});

test("the bridge posts on its own when Kairo is waiting, and stays silent when it is not", async () => {
  const waiting = loadBridge({ waiting: true });
  const r1 = await ask(waiting.listener, { type: "meta-auto" });
  assert.equal(r1.ok, true);
  assert.equal(waiting.posts.length, 1, "with Kairo waiting, the login is handed over without a tap");

  const idle = loadBridge({ waiting: false });
  const r2 = await ask(idle.listener, { type: "meta-auto" });
  assert.equal(r2.ok, false);
  assert.equal(idle.posts.length, 0, "nothing leaves the browser when no Kairo is asking for it");
  assert.equal(idle.pings.length, 5, "it checked every port before deciding");
});

test("after a reconnect the client rebuilds: a refreshed login is actually used, not the dead one", () => {
  mod.setMetaLoginCookies("datr=OLD; ecto_1_sess=OLD");
  try {
    const client = new mod.AuthMetaChat("instant");
    const first = client.instance();
    assert.equal(client.instance(), first, "an unchanged login reuses the open connection (no extra sockets)");
    mod.setMetaLoginCookies("datr=NEW; ecto_1_sess=NEW");
    const second = client.instance();
    assert.notEqual(second, first, "new cookies = new connection, or the old session would keep failing");
    assert.equal(client.instance(), second, "and the new one is reused from then on");
  } finally {
    mod.setMetaLoginCookies(null);
  }
});

test("without a login the client says what to do instead of opening a socket", () => {
  mod.setMetaLoginCookies(null);
  const client = new mod.AuthMetaChat("instant");
  assert.throws(() => client.instance(), /Open Chrome & connect Meta AI|paste the cookie header/i);
});

test("two Chrome windows cannot fight over the account: the first verified login wins", async () => {
  let calls = 0;
  await withServer(async () => { calls++; return { ok: true }; }, async ({ port, events }) => {
    const first = await post(port, { cookies: SIGNED_IN });
    assert.equal(first.status, 200);
    const wait = () => (events.some((e) => e.type === "connected") ? null : new Promise((r) => setTimeout(r, 10)).then(wait));
    await wait();
    // A second profile answers too (another window already open on meta.ai).
    const second = await post(port, { cookies: [{ name: "datr", value: "OTHER" }, { name: "ecto_1_sess", value: "OTHER" }] });
    const body = await second.json();
    assert.equal(body.ignored, true, "the second login is acknowledged but not used");
    assert.equal(calls, 1, "and meta.ai was not even asked about it");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(events.filter((e) => e.type === "connected").length, 1, "one connection, one account");
  });
});

/* ---------------- which tab is allowed to answer on its own ---------------- */

function runAuto(search) {
  const source = fs.readFileSync(path.resolve("../meta-bridge/auto.js"), "utf8");
  const sent = [];
  const chrome = { runtime: { sendMessage: (m) => { sent.push(m); return Promise.resolve({ ok: true }); } } };
  vm.runInContext(source, vm.createContext({ chrome, location: { search, hash: "" }, Promise, console }));
  return sent;
}

test("only the meta.ai tab Kairo opened hands the login over by itself", () => {
  const marked = runAuto("?kairo_connect=1");
  assert.equal(marked.length, 1, "the tab Kairo opened does answer");
  assert.equal(marked[0].type, "meta-auto");

  // Another Chrome window that happens to be on meta.ai must stay silent, or the wrong
  // account could be connected.
  assert.deepEqual(runAuto(""), []);
  assert.deepEqual(runAuto("?other=1"), []);
});

/* ---------------- who may receive the cookies ---------------- */

test("cookies are never posted to a port that does not name itself Kairo, and go to the one that asked", async () => {
  const source = fs.readFileSync(path.resolve("../meta-bridge/background.js"), "utf8");
  const posts = [];
  const listener = { fn: null };
  const chrome = {
    cookies: { getAll: (_q, cb) => cb(SIGNED_IN) },
    runtime: { lastError: null, onMessage: { addListener: (fn) => { listener.fn = fn; } } },
    storage: { local: { set: () => {} } },
    notifications: { create: () => {} },
  };
  // 8792: some other app that even answers POSTs with {ok:true}. 8794: the Kairo that asked.
  const fetchImpl = async (url, opts = {}) => {
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(String(url))[1]);
    if (String(url).endsWith("/kairo-meta-ping")) {
      if (port === 8794) return { ok: true, status: 200, json: async () => ({ ok: true, app: "kairo-meta", waiting: true }) };
      if (port === 8792) return { ok: true, status: 200, json: async () => ({ ok: true, app: "some-other-app", waiting: false }) };
      return { ok: false, status: 404, json: async () => ({}) };
    }
    posts.push({ port, body: JSON.parse(opts.body) });
    return { ok: port === 8794, status: port === 8794 ? 200 : 400, json: async () => ({ ok: port === 8794 }) };
  };
  const ctx = vm.createContext({ chrome, fetch: fetchImpl, console, setTimeout, clearTimeout, AbortController, Date, JSON, Array, Buffer });
  vm.runInContext(source, ctx);

  const r = await new Promise((resolve) => listener.fn({ type: "meta-connect" }, {}, resolve));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(posts.map((p) => p.port), [8794], "only Kairo itself received the cookies");
});

/* ---------------- a later connect owns the listener ---------------- */

test("a finished connect's timer cannot end a later one with 'stopped waiting'", async () => {
  const events = [];
  const conn = new mod.MetaConnect(async () => ({ ok: true }), [0], { idle: 500, afterSuccess: 20 });
  const listening = () => new Promise((r) => { const w = () => (events.some((e) => e.type === "listening") ? r() : setTimeout(w, 5)); w(); });
  conn.startConnect((e) => events.push(e));
  await listening();
  await post(conn.port(), { cookies: SIGNED_IN });
  await new Promise((r) => { const w = () => (events.some((e) => e.type === "connected") ? r() : setTimeout(w, 10)); w(); });

  // The first attempt is over. A little later the user connects a different profile.
  await new Promise((r) => setTimeout(r, 200));
  events.length = 0;
  conn.startConnect((e) => events.push(e));
  await listening();
  // This is past the moment the FIRST attempt's idle timer would have fired (500ms), and well
  // before the new attempt's own (500ms after it started).
  await new Promise((r) => setTimeout(r, 330));
  assert.equal(conn.isConnecting(), true, "still waiting for the new profile");
  assert.equal(events.some((e) => e.type === "error"), false, "and nothing claimed it timed out");
  conn.stopConnect();
});

test('one value per cookie name: the most specific cookie wins, separators are refused', () => {
  // chrome.cookies.getAll returns the same name for several domains/paths. A header with two
  // `datr=` entries makes the server pick whichever comes first.
  const header = mod.cookieHeaderFrom({ cookies: [
    { name: 'datr', value: 'for-dot-meta', domain: '.meta.ai', path: '/' },
    { name: 'datr', value: 'for-www-meta', domain: 'www.meta.ai', path: '/' },
    { name: 'datr', value: 'for-www-path', domain: 'www.meta.ai', path: '/chat' },
    { name: 'ecto_1_sess', value: 'session', domain: '.meta.ai', path: '/' },
    { name: 'ecto_1_sess', value: 'stale', domain: '.meta.ai', path: '/' },
    { name: 'evil', value: 'x; injected=1', domain: '.meta.ai', path: '/' },
    { name: 'nl', value: 'x\r\ny', domain: '.meta.ai', path: '/' },
  ] });
  assert.equal(header, 'datr=for-www-path; ecto_1_sess=session', header);
  assert.equal(header.split('; ').filter((p) => p.startsWith('datr=')).length, 1);
  assert.ok(!/evil|nl=/.test(header), 'a value with a separator or newline is not sent');
});
