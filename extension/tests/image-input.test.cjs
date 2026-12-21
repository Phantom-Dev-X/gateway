// Offline: images the user attaches, all the way to the model that looks at them.
//
// The point of this feature is that the picture itself travels — no description is made first.
// So these tests check the bytes actually reach each transport, that nothing is described, and
// that a retry or a tool round cannot post the same picture twice.
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

/* ---------------- fixtures ---------------- */

/** A real PNG (solid colour), so every layer sees genuine image bytes. */
function png(r, g, b, size = 16) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
    }
  }
  const table = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    let crc = 0xffffffff;
    for (const byte of td) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const cb = Buffer.alloc(4); cb.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, td, cb]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

const RED = png(220, 20, 20);
const BLUE = png(20, 20, 220);
const asDataUri = (bytes, mime = "image/png") => `data:${mime};base64,${bytes.toString("base64")}`;
const img = (name, bytes, mime) => ({ name, mime, content: asDataUri(bytes, mime) });

/* ---------------- loading ---------------- */

function bundle(contents, name, external = ["vscode", "bufferutil", "utf-8-validate"]) {
  const code = esbuild.buildSync({
    stdin: { contents, resolveDir: process.cwd(), loader: "ts" },
    bundle: true, write: false, platform: "node", format: "cjs", external,
  }).outputFiles[0].text;
  const m = new Module(path.resolve(`tests/.${name}.cjs`), module);
  m.filename = path.resolve(`tests/.${name}.cjs`);
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports;
}

const meta = bundle(
  `export { MetaAnonProvider } from "./src/gateway/providers/meta-anon-provider";
   export { AnonMetaChat, MetaFileInput } from "./src/gateway/meta-anon";
   export { AuthMetaChat, setMetaLoginCookies } from "./src/gateway/meta-login";`,
  "img-meta",
);

const ds = bundle(`export { DeepSeekConnection, DeepSeekError, dsHash } from "./src/gateway/deepseek";`, "img-ds");

// The loop itself needs a VS Code stand-in; only the image helpers are exercised here.
const vscodeStub = {
  Uri: { file: (p) => ({ fsPath: p }), joinPath: (b, ...p) => ({ fsPath: [b && b.fsPath, ...p].join("/") }) },
  Range: class { constructor(s, e) { this.start = s; this.end = e; } },
  Position: class { constructor(l, c) { this.line = l; this.character = c; } },
  RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
  WorkspaceEdit: class { replace() {} },
  EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} },
  window: { showInformationMessage() {}, showWarningMessage() {}, showErrorMessage() {}, createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }), visibleTextEditors: [] },
  workspace: {
    isTrusted: true, workspaceFolders: [], textDocuments: [], onDidChangeConfiguration: () => ({ dispose() {} }),
    createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
    getConfiguration: () => ({ get: () => undefined }),
  },
  commands: { registerCommand: () => ({ dispose() {} }) },
  env: { clipboard: { readText: async () => "" } },
};
const oldLoad = Module._load;
Module._load = function (request, parent, isMain) {
  return request === "vscode" ? vscodeStub : oldLoad.call(this, request, parent, isMain);
};
const loop = bundle(
  `export { readAttachedImage, NATIVE_IMAGE_MODELS, MAX_IMAGES_PER_TURN, MAX_IMAGE_BYTES } from "./src/agent/loop";`,
  "img-loop",
);
Module._load = oldLoad;

/* ---------------- what the loop accepts from the composer ---------------- */

test("a real image becomes bytes and its true format, never the label it arrived with", () => {
  const got = loop.readAttachedImage({ name: "shot.png", content: asDataUri(RED, "image/jpeg") });
  assert.ok(got, "an image the composer labelled jpeg was still accepted");
  assert.equal(got.mime, "image/png", "the magic bytes decide the format, not the label");
  assert.equal(got.name, "shot.png");
  assert.ok(got.bytes.equals(RED), "the exact bytes travel");
});

test("something that is not an image is refused instead of being sent as one", () => {
  const fake = Buffer.from("this is a text file pretending to be a png");
  assert.equal(loop.readAttachedImage({ name: "notes.png", content: asDataUri(fake) }), null);
  assert.equal(loop.readAttachedImage({ name: "empty.png", content: "data:image/png;base64," }), null);
  assert.equal(loop.readAttachedImage({ name: "notes.png", content: "not a data uri" }), null);
});

test("an image over the size cap is refused rather than silently truncated", () => {
  const huge = Buffer.concat([RED, Buffer.alloc(loop.MAX_IMAGE_BYTES)]);
  assert.equal(loop.readAttachedImage({ name: "huge.png", content: asDataUri(huge) }), null);
});

test("exactly the models that can look at an image are given one", () => {
  for (const m of ["META_ANON", "META_THINK", "DEEPSEEK"]) assert.ok(loop.NATIVE_IMAGE_MODELS.has(m), m);
  for (const m of ["CHATGPT", "META"]) assert.ok(!loop.NATIVE_IMAGE_MODELS.has(m), `${m} still describes via the gateway`);
  assert.equal(loop.MAX_IMAGES_PER_TURN, 4);
});

/* ---------------- Meta AI: anonymous and logged in ---------------- */

test("the anonymous Meta client hands the image to the transport as a file", async () => {
  const calls = [];
  const client = new meta.AnonMetaChat(() => ({
    AnonChat: class {
      constructor() { this._lastResponse = { conversationId: "conv-1" }; }
      async complete(prompt, options) { calls.push({ prompt, options }); return "{\"status\":\"complete\",\"answer\":\"a red square\"}"; }
    },
  }));
  await client.ask("what colour?", { files: [{ bytes: RED, name: "red.png", mime: "image/png" }] });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options.files.map((f) => [f.name, f.mime]), [["red.png", "image/png"]]);
  assert.ok(calls[0].options.files[0].bytes.equals(RED));
});

test("the logged-in Meta client does the same, and sends no files key at all when there are none", async () => {
  const calls = [];
  meta.setMetaLoginCookies("datr=abc123; ecto_1_sess=def456");
  const client = new meta.AuthMetaChat("instant");
  client.chat = {
    _lastResponse: { conversationId: "conv-auth" },
    async complete(prompt, options) { calls.push({ prompt, options }); return "{\"status\":\"complete\",\"answer\":\"ok\"}"; },
  };
  // Mark it as the connection for these cookies: the client drops any connection built with a
  // different (older) login, which is exactly what a real reconnect must do.
  client.builtWith = "datr=abc123; ecto_1_sess=def456";
  await client.ask("what is this?", { files: [{ bytes: BLUE, name: "blue.png", mime: "image/png" }] });
  assert.equal(calls[0].options.files.length, 1);
  await client.ask("just text");
  assert.equal("files" in calls[1].options, false, "no empty files array to confuse the transport");
});

test("the Meta provider uploads the image with the turn it belongs to, and never twice", async () => {
  const seen = [];
  const replies = [
    "{\"status\":\"complete\",\"answer\":\"It is a red square.\"}",
    "{\"status\":\"complete\",\"answer\":\"Still red.\"}",
  ];
  const provider = new meta.MetaAnonProvider(() => ({
    seen,
    async ask(prompt, opts = {}) {
      seen.push(opts);
      const text = replies.shift() || "{\"status\":\"complete\",\"answer\":\"ok\"}";
      return { text, repaired: 0, conversationId: opts.conversationId || "conv-1" };
    },
    close() {},
  }));
  const body = (extra = {}) => ({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-1",
    messages: [{ role: "user", content: "look at this and tell me the colour" }], tools: [],
    gateway_images: [{ name: "red.png", mime: "image/png", bytes: RED }],
    ...extra,
  });
  const callbacks = { onDelta() {}, onReasoning() {}, onRoute() {} };

  await provider.chat(body(), callbacks);
  assert.equal(seen[0].files.length, 1, "the first turn carries the picture");
  assert.ok(seen[0].files[0].bytes.equals(RED));

  // The same request again (a retry, or Kairo's next round): the picture is already in the
  // conversation, so it must not be posted a second time.
  await provider.chat(body({ messages: [
    { role: "user", content: "look at this and tell me the colour" },
    { role: "assistant", content: "It is a red square." },
    { role: "user", content: "same picture, anything else?" },
  ] }), callbacks);
  assert.equal("files" in seen[1], false, "the second turn sends text only");
});

test("a picture is marked as sent only after Meta accepts the turn, so a failed turn still resends it", async () => {
  const seen = [];
  let fail = true;
  const provider = new meta.MetaAnonProvider(() => ({
    async ask(prompt, opts = {}) {
      seen.push(opts);
      if (fail) throw new Error("socket died");
      return { text: "{\"status\":\"complete\",\"answer\":\"ok\"}", repaired: 0, conversationId: "conv-1" };
    },
    close() {},
  }));
  const body = {
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-9",
    messages: [{ role: "user", content: "what is this" }], tools: [],
    gateway_images: [{ name: "red.png", mime: "image/png", bytes: RED }],
  };
  const callbacks = { onDelta() {}, onReasoning() {}, onRoute() {} };
  await assert.rejects(() => provider.chat(body, callbacks), /socket died/);
  fail = false;
  await provider.chat(body, callbacks);
  assert.equal(seen[1].files.length, 1, "the retry carries the image the failed turn never delivered");
});

test("no more than four images are uploaded for one message", async () => {
  const seen = [];
  const provider = new meta.MetaAnonProvider(() => ({
    async ask(prompt, opts = {}) {
      seen.push(opts);
      return { text: "{\"status\":\"complete\",\"answer\":\"ok\"}", repaired: 0, conversationId: "conv-1" };
    },
    close() {},
  }));
  const variants = [RED, BLUE, png(20, 200, 20), png(200, 200, 20), png(120, 20, 200), png(9, 9, 9)];
  await provider.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-4",
    messages: [{ role: "user", content: "compare these" }], tools: [],
    gateway_images: variants.map((b, i) => ({ name: `i${i}.png`, mime: "image/png", bytes: b })),
  }, { onDelta() {}, onReasoning() {}, onRoute() {} });
  assert.equal(seen[0].files.length, 4, "a message carries at most four pictures");
});

test("a text-only request sends no files key, so nothing changes for models that never see images", async () => {
  const seen = [];
  const provider = new meta.MetaAnonProvider(() => ({
    async ask(prompt, opts = {}) {
      seen.push(opts);
      return { text: "{\"status\":\"complete\",\"answer\":\"ok\"}", repaired: 0, conversationId: "conv-1" };
    },
    close() {},
  }));
  await provider.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "chat-plain",
    messages: [{ role: "user", content: "hello" }], tools: [],
  }, { onDelta() {}, onReasoning() {}, onRoute() {} });
  assert.equal("files" in seen[0], false);
});

/* ---------------- DeepSeek ---------------- */

const MINT = { salt: "kairotest", expireAt: 1999999999, answer: 7, difficulty: 20 };
MINT.challenge = ds.dsHash(`${MINT.salt}_${MINT.expireAt}_${MINT.answer}`).toString("hex");

function sseFor(text) {
  return [
    `event: ready\ndata: {"request_message_id":1,"response_message_id":2,"model_type":"default"}`, "",
    `data: {"p": "response/fragments", "v": [{"id": 1, "type": "THINK", "content": ""}, {"id": 2, "type": "RESPONSE", "content": ""}]}`, "",
    `data: {"p": "response/fragments/1/content", "o": "APPEND", "v": ${JSON.stringify(text)}}`, "",
    `data: {"p": "response/status", "o": "SET", "v": "FINISHED"}`, "", `event: close\ndata: {}`, "",
  ].join("\n");
}

function dsFetch({ uploadReply } = {}) {
  const calls = { create: 0, pow: 0, completion: 0, upload: 0, bodies: [], uploads: [], powTargets: [] };
  const fn = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("chat_session/create")) {
      calls.create++;
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: `sess-${calls.create}` } } } }), { status: 200 });
    }
    if (u.includes("create_pow_challenge")) {
      calls.pow++;
      const target = JSON.parse(opts.body || "{}").target_path || "";
      calls.powTargets.push(target);
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { challenge: { algorithm: "DeepSeekHashV1", challenge: MINT.challenge, salt: MINT.salt, expire_at: MINT.expireAt, difficulty: MINT.difficulty, signature: "sig", target_path: target } } } }), { status: 200 });
    }
    if (u.includes("file/upload_file")) {
      calls.upload++;
      calls.uploads.push({ headers: opts.headers, body: opts.body });
      if (uploadReply) return uploadReply();
      return new Response(JSON.stringify({ code: 0, msg: "", data: { biz_code: 0, biz_data: { id: `file-up-${calls.upload}`, file_name: "red.png" } } }), { status: 200 });
    }
    if (u.includes("chat/completion")) {
      calls.completion++;
      calls.bodies.push(JSON.parse(opts.body));
      return new Response(new ReadableStream({
        start(c) { c.enqueue(Buffer.from(sseFor("{\"status\":\"complete\",\"answer\":\"a red square\"}"))); c.close(); },
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

function dsConn(fetchFn) {
  const conn = new ds.DeepSeekConnection();
  conn.setLogin({ token: "tok-123", deviceId: "dev-1", hifLeim: "leim", shumeiDeviceId: "shumei" });
  conn.setFetch(fetchFn);
  return conn;
}

test("DeepSeek uploads the picture with a proof-of-work header and sends its id with the message", async () => {
  const fetchFn = dsFetch();
  const conn = dsConn(fetchFn);
  await conn.turn({
    chatId: "dc1",
    messages: [{ role: "user", content: "what colour is this?" }],
    files: [{ bytes: RED, name: "red.png", mime: "image/png" }],
  });
  assert.equal(fetchFn.calls.upload, 1, "one upload for one image");
  const up = fetchFn.calls.uploads[0];
  assert.equal(fetchFn.calls.powTargets.includes("/api/v0/file/upload_file"), true, "the upload gets its own POW");
  assert.ok(up.headers["x-ds-pow-response"], "the POW header travels with the upload");
  assert.match(up.headers["content-type"], /^multipart\/form-data; boundary=/);
  assert.match(up.body.toString("latin1"), /name="file"; filename="red.png"/);
  assert.match(up.body.toString("latin1"), /Content-Type: image\/png/);
  assert.ok(up.body.includes(RED), "the image's own bytes are in the upload body");
  assert.deepEqual(fetchFn.calls.bodies[0].ref_file_ids, ["file-up-1"], "the message references the uploaded file");
});

test("the same picture is not uploaded or referenced twice in one DeepSeek chat, but a new chat gets it again", async () => {
  const fetchFn = dsFetch();
  const conn = dsConn(fetchFn);
  const files = [{ bytes: RED, name: "red.png", mime: "image/png" }];
  await conn.turn({ chatId: "dc2", messages: [{ role: "user", content: "look" }], files });
  await conn.turn({ chatId: "dc2", messages: [
    { role: "user", content: "look" },
    { role: "assistant", content: "{\"status\":\"complete\",\"answer\":\"red\"}" },
    { role: "user", content: "anything else?" },
  ], files });
  assert.equal(fetchFn.calls.upload, 1, "uploaded once");
  assert.deepEqual(fetchFn.calls.bodies[1].ref_file_ids, [], "the follow-up does not point at the image again");

  // A different chat has not seen the picture, so it references it — and because DeepSeek's file
  // id belongs to the account, not the chat, the same upload is reused instead of sent again.
  fetchFn.calls.upload = 0;
  await conn.turn({ chatId: "dc3", messages: [{ role: "user", content: "look" }], files });
  assert.equal(fetchFn.calls.upload, 0, "the bytes are already on DeepSeek's side");
  assert.deepEqual(fetchFn.calls.bodies[2].ref_file_ids, ["file-up-1"], "the new chat points at the same file");
});

test("a text-only DeepSeek turn still sends an empty ref_file_ids, exactly as before", async () => {
  const fetchFn = dsFetch();
  const conn = dsConn(fetchFn);
  await conn.turn({ chatId: "dc4", messages: [{ role: "user", content: "hello" }] });
  assert.equal(fetchFn.calls.upload, 0);
  assert.deepEqual(fetchFn.calls.bodies[0].ref_file_ids, []);
});

test("when DeepSeek refuses the upload the turn stops and says so — no description is substituted", async () => {
  const fetchFn = dsFetch({ uploadReply: () => new Response(JSON.stringify({ code: 40003, msg: "FILE_TYPE_NOT_SUPPORTED" }), { status: 200 }) });
  const conn = dsConn(fetchFn);
  await assert.rejects(
    () => conn.turn({ chatId: "dc5", messages: [{ role: "user", content: "look" }], files: [{ bytes: RED, name: "red.png", mime: "image/png" }] }),
    (e) => {
      assert.equal(e.code, "IMAGE_UPLOAD");
      assert.match(e.message, /red\.png/);
      assert.match(e.message, /nothing was sent/i);
      assert.match(e.message, /FILE_TYPE_NOT_SUPPORTED|no file id/i);
      return true;
    },
  );
  assert.equal(fetchFn.calls.completion, 0, "nothing reached the model, so no answer can pretend it saw the image");
  assert.equal(fetchFn.calls.create, 0, "no session was opened for a turn that cannot be sent");
});

test("an upload that fails once is retried with a fresh proof-of-work, then succeeds", async () => {
  let first = true;
  const fetchFn = dsFetch({
    uploadReply: () => {
      if (first) { first = false; return new Response(JSON.stringify({ code: 40301, msg: "INVALID_POW" }), { status: 403 }); }
      return new Response(JSON.stringify({ code: 0, data: { biz_data: { id: "file-after-retry" } } }), { status: 200 });
    },
  });
  const conn = dsConn(fetchFn);
  await conn.turn({ chatId: "dc6", messages: [{ role: "user", content: "look" }], files: [{ bytes: BLUE, name: "blue.png", mime: "image/png" }] });
  assert.equal(fetchFn.calls.upload, 2, "the stale proof-of-work was replaced, not given up on");
  assert.deepEqual(fetchFn.calls.bodies[0].ref_file_ids, ["file-after-retry"]);
});

test("a rebuilt conversation gets the picture again instead of answering blind", async () => {
  // Turn 1 works and holds the image. Turn 2 carries the same image plus a new question; the
  // reply is unusable twice, so the provider rebuilds the conversation — and the rebuilt one has
  // seen nothing, so the picture must travel with it.
  const seen = [];
  const replies = [
    "{\"status\":\"complete\",\"answer\":\"It is red.\"}",
    "garbage one",
    "garbage two",
    "{\"status\":\"complete\",\"answer\":\"Still red.\"}",
  ];
  let conv = null;
  const provider = new meta.MetaAnonProvider(() => ({
    async ask(prompt, opts = {}) {
      seen.push(opts);
      if (opts.conversationId) conv = opts.conversationId;
      const text = replies.shift() || "{\"status\":\"complete\",\"answer\":\"ok\"}";
      return { text, repaired: 0, conversationId: conv || "conv-rebuild" };
    },
    close() {},
  }));
  const first = [{ role: "user", content: "what colour is it?" }];
  await provider.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "rebuild-1",
    messages: first, tools: [], gateway_images: [{ name: "red.png", mime: "image/png", bytes: RED }],
  }, { onDelta() {}, onReasoning() {}, onRoute() {} });
  assert.equal(seen[0].files.length, 1, "turn 1 carries it");

  await provider.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "rebuild-1",
    messages: [...first, { role: "assistant", content: "It is red." }, { role: "user", content: "and again?" }],
    tools: [], gateway_images: [{ name: "red.png", mime: "image/png", bytes: RED }],
  }, { onDelta() {}, onReasoning() {}, onRoute() {} });
  assert.equal("files" in seen[1], false, "the same conversation is not re-sent the picture");
  const rebuild = seen[seen.length - 1];
  assert.ok(rebuild.files && rebuild.files.length === 1, "the rebuilt conversation was given the image again");
  assert.ok(rebuild.files[0].bytes.equals(RED));
});

test("after the history is trimmed the picture travels into the new conversation", async () => {
  const seen = [];
  const provider = new meta.MetaAnonProvider(() => ({
    async ask(prompt, opts = {}) {
      seen.push(opts);
      return { text: "{\"status\":\"complete\",\"answer\":\"red\"}", repaired: 0, conversationId: "conv-t" };
    },
    close() {},
  }));
  const long = [
    { role: "user", content: "one" }, { role: "assistant", content: "two" },
    { role: "user", content: "three" }, { role: "assistant", content: "four" },
  ];
  await provider.chat({ model: "META_ANON", stream: true, gateway_meta_chat_id: "trim-1", messages: long, tools: [],
    gateway_images: [{ name: "red.png", mime: "image/png", bytes: RED }] },
    { onDelta() {}, onReasoning() {}, onRoute() {} });
  assert.equal(seen[0].files.length, 1);
  // Trimmed history (fewer messages than Meta has seen) = a brand new conversation.
  await provider.chat({ model: "META_ANON", stream: true, gateway_meta_chat_id: "trim-1",
    messages: [{ role: "user", content: "three" }, { role: "user", content: "what colour?" }], tools: [],
    gateway_images: [{ name: "red.png", mime: "image/png", bytes: RED }] },
    { onDelta() {}, onReasoning() {}, onRoute() {} });
  assert.equal(seen[1].files.length, 1, "the new conversation is given the image, not just the text");
});

test("a first turn that needed a correction still does not post the image twice", async () => {
  const seen = [];
  const replies = ["garbage reply", "{\"status\":\"complete\",\"answer\":\"red\"}"];
  const provider = new meta.MetaAnonProvider(() => ({
    async ask(prompt, opts = {}) {
      seen.push(opts);
      const text = replies.shift() || "{\"status\":\"complete\",\"answer\":\"ok\"}";
      return { text, repaired: 0, conversationId: opts.conversationId || "conv-same" };
    },
    close() {},
  }));
  await provider.chat({
    model: "META_ANON", stream: true, gateway_meta_chat_id: "corr-1",
    messages: [{ role: "user", content: "what colour?" }], tools: [],
    gateway_images: [{ name: "red.png", mime: "image/png", bytes: RED }],
  }, { onDelta() {}, onReasoning() {}, onRoute() {} });
  assert.equal(seen[0].files.length, 1, "the first turn carries it");
  assert.equal("files" in seen[1], false, "the correction in the SAME conversation does not re-post it");
});

test("a wrap starts a new DeepSeek chat, so the picture is offered to it again", async () => {
  const fetchFn = dsFetch();
  const conn = dsConn(fetchFn);
  const files = [{ bytes: RED, name: "red.png", mime: "image/png" }];
  await conn.turn({ chatId: "dcWrap", messages: [{ role: "user", content: "what colour?" }], files });
  const firstSession = fetchFn.calls.bodies[0].chat_session_id;
  assert.deepEqual(fetchFn.calls.bodies[0].ref_file_ids, ["file-up-1"]);

  // History went backwards (trimmed): DeepSeek wraps into a fresh chat and replays the transcript.
  await conn.turn({ chatId: "dcWrap", messages: [], files });
  assert.notEqual(fetchFn.calls.bodies[1].chat_session_id, firstSession, "a new chat was opened");
  assert.deepEqual(fetchFn.calls.bodies[1].ref_file_ids, ["file-up-1"],
    "so the new chat gets the picture too, instead of a transcript that claims it is attached");
  assert.equal(fetchFn.calls.upload, 1, "and the bytes are not uploaded a second time");
});
