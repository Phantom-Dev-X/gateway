// Offline: the generate_image tool. The picture comes from the host's generator hook, so a fake
// one exercises everything that is ours — argument checks, the write, approvals, the extension.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

let root = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-genimg-"));

const seenWrites = [];
const vscode = {
  Uri: { file: (p) => ({ fsPath: p }) },
  Range: class { constructor(s, e) { this.start = s; this.end = e; } },
  RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
  WorkspaceEdit: class { replace() {} },
  window: { showInformationMessage() {} },
  workspace: {
    isTrusted: true,
    get workspaceFolders() { return [{ uri: { fsPath: root } }]; },
    textDocuments: [],
    createFileSystemWatcher() { return { onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }; },
    async openTextDocument(uri) { return { uri, isDirty: false, getText: () => fs.readFileSync(uri.fsPath, "utf8"), positionAt: (n) => n, async save() { return true; } }; },
    async applyEdit() { return true; },
  },
};
const oldLoad = Module._load;
Module._load = function (request, parent, isMain) { return request === "vscode" ? vscode : oldLoad.call(this, request, parent, isMain); };

function loadTools() {
  const code = esbuild.buildSync({
    entryPoints: [path.resolve("src/tools/index.ts")],
    bundle: true, write: false, platform: "node", format: "cjs", external: ["vscode"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/.genimg-tools.cjs"), module);
  m.filename = path.resolve("tests/.genimg-tools.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports;
}
const tools = loadTools();

// A 1x1 PNG, so the bytes are a real image rather than a string pretending.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const callTool = (name, args, signal) =>
  tools.executeTool(name, JSON.stringify(args), async () => "", "http://127.0.0.1:9", signal);
const writeFile = (args) => callTool("write_file", args);
const genImage = (args, signal) => callTool("generate_image", args, signal);

test.beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "kairo-genimg-"));
  tools.setImageGenerator(null);
  tools.setFileWriteObserver(null);
});

test("without a generator it says how to enable one instead of failing silently", async () => {
  const r = await genImage({ prompt: "a lighthouse", path: "assets/hero.png" });
  assert.equal(r.ok, false);
  assert.match(r.output, /Meta AI login/);
  assert.match(r.output, /Set Meta AI cookies/, "names the exact command");
});

test("it draws the picture and writes it where asked", async () => {
  let asked = null;
  tools.setImageGenerator(async (prompt) => { asked = prompt; return { bytes: PNG, mime: "image/png" }; });
  const r = await genImage({ prompt: "a lighthouse in heavy rain", path: "assets/hero.png" });
  assert.equal(r.ok, true, r.output);
  assert.equal(asked, "a lighthouse in heavy rain");
  const saved = fs.readFileSync(path.join(root, "assets/hero.png"));
  assert.equal(saved.equals(PNG), true, "the bytes on disk are the bytes Meta returned");
  assert.match(r.output, /assets\/hero\.png/);
});

test("a bad destination is refused before Meta is asked to draw (a draw costs a minute)", async () => {
  let calls = 0;
  tools.setImageGenerator(async () => { calls++; return { bytes: PNG, mime: "image/png" }; });
  for (const bad of [{ prompt: "a fox" }, { prompt: "a fox", path: "" }, { prompt: "a fox", path: "../escape.png" }]) {
    const r = await genImage(bad);
    assert.equal(r.ok, false, `refused: ${JSON.stringify(bad)}`);
    assert.match(r.output, /shots\/hero\.png|path/i, "says what to pass");
  }
  assert.equal(calls, 0, "nothing was generated");
});

test("the extension follows the format Meta returns, and says so", async () => {
  tools.setImageGenerator(async () => ({ bytes: PNG, mime: "image/webp" }));
  const r = await genImage({ prompt: "a lighthouse", path: "assets/hero.png" });
  assert.equal(r.ok, true, r.output);
  assert.equal(fs.existsSync(path.join(root, "assets/hero.webp")), true, "saved as .webp");
  assert.equal(fs.existsSync(path.join(root, "assets/hero.png")), false, "no .png full of webp bytes");
  assert.match(r.output, /corrected/);
});

test("it never overwrites a file", async () => {
  await writeFile({ path: "assets/hero.png", content: "mine" });
  tools.setImageGenerator(async () => ({ bytes: PNG, mime: "image/png" }));
  const r = await genImage({ prompt: "a lighthouse", path: "assets/hero.png" });
  assert.equal(r.ok, false, "the write must be refused");
  assert.equal(fs.readFileSync(path.join(root, "assets/hero.png"), "utf8"), "mine", "the user's file is untouched");
});

test("empty prompts, absurd prompts and empty pixels are rejected before anything is written", async () => {
  const empty = await genImage({ prompt: "   ", path: "a.png" });
  assert.equal(empty.ok, false);
  assert.match(empty.output, /needs a prompt/);

  tools.setImageGenerator(async () => ({ bytes: PNG, mime: "image/png" }));
  const tooLong = await genImage({ prompt: "x".repeat(5000), path: "b.png" });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.output, /too long/);

  tools.setImageGenerator(async () => ({ bytes: Buffer.alloc(0), mime: "image/png" }));
  const nothing = await genImage({ prompt: "a lighthouse", path: "c.png" });
  assert.equal(nothing.ok, false);
  assert.match(nothing.output, /no picture/);
  assert.equal(fs.existsSync(path.join(root, "c.png")), false);
});

test("a refusal from Meta reaches the user as a refusal, not a crash", async () => {
  tools.setImageGenerator(async () => { throw new Error("Meta AI refused to draw that: I can't create images of real people."); });
  const r = await genImage({ prompt: "a photo of a real person", path: "x.png" });
  assert.equal(r.ok, false);
  assert.match(r.output, /refused/);
});

test("a generated file is recorded as a change, so it can be undone", async () => {
  const records = [];
  tools.setFileWriteObserver({
    begin: (abs) => { records.push(path.relative(root, abs)); },
    end: () => {},
  });
  tools.setImageGenerator(async () => ({ bytes: PNG, mime: "image/png" }));
  const r = await genImage({ prompt: "a lighthouse", path: "art/one.png" });
  assert.equal(r.ok, true, r.output);
  assert.deepEqual(records, [path.join("art", "one.png")], "the write went through the same observer as edit_file");
});

test("the tool is offered to models as a loadable tool with a usable schema", () => {
  const code = esbuild.buildSync({
    entryPoints: [path.resolve("src/tools/definitions.ts")],
    bundle: true, write: false, platform: "node", format: "cjs", external: ["vscode"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/.genimg-defs.cjs"), module);
  m.filename = path.resolve("tests/.genimg-defs.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  const { TOOL_DEFS, LAZY_TOOLS } = m.exports;

  const def = TOOL_DEFS.find(d => d.function && d.function.name === "generate_image");
  assert.ok(def, "generate_image is a real tool definition");
  assert.deepEqual(def.function.parameters.required.sort(), ["path", "prompt"]);
  assert.match(def.function.description, /Meta AI/, "the model is told who draws the picture");
  assert.match(def.function.description, /login/, "and that a login is required");
  assert.match(def.function.description, /aspect ratio/i, "and that size is set in words");
  assert.ok(LAZY_TOOLS.generate_image, "it is listed by name in load_tools, so it costs nothing until needed");
});

test("the approval card says 'draw', not 'edit', and shows the prompt it will use", () => {
  // The card module expects a browser; only its text builder is under test here.
  const stub = () => {
    const node = { classList: { add() {}, remove() {}, toggle() {} }, style: {}, dataset: {}, children: [],
      appendChild() {}, append() {}, prepend() {}, setAttribute() {}, addEventListener() {},
      insertAdjacentHTML() {}, remove() {}, querySelector: () => null, innerHTML: "", textContent: "" };
    return node;
  };
  global.document = { createElement: stub, createTextNode: stub, getElementById: () => null,
    querySelector: () => null, querySelectorAll: () => [], head: stub(), body: stub(), addEventListener() {} };
  global.window = { addEventListener() {} };
  const code = esbuild.buildSync({
    entryPoints: [path.resolve("src/webview/cards/approval.ts")],
    bundle: true, write: false, platform: "browser", format: "cjs", external: ["vscode"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/.genimg-approval.cjs"), module);
  m.filename = path.resolve("tests/.genimg-approval.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  const preview = m.exports.editPreview("generate_image", JSON.stringify({ path: "shots/fox.png", prompt: "a red fox in snow, landscape 16:9" }));
  assert.match(preview, /shots\/fox\.png/, "the file it will create");
  assert.match(preview, /a red fox in snow/, "and the actual description, so Allow is informed consent");
  assert.match(preview, /Meta AI/, "and who draws it");
});
