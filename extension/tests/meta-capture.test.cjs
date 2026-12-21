// Offline: the Meta AI capture collector that receives the bridge's records.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const Module = require("node:module");
const esbuild = require("esbuild");

function load() {
  const code = esbuild.buildSync({
    stdin: { contents: `export { MetaCaptureLog } from "./src/host/metaCapture";`,
      resolveDir: process.cwd(), loader: "ts" },
    bundle: true, write: false, platform: "node", format: "cjs", external: ["vscode"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/meta-capture-bundle.cjs"), module);
  m.filename = path.resolve("tests/meta-capture-bundle.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports.MetaCaptureLog;
}
const MetaCaptureLog = load();

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "kairo-meta-"));
const freePorts = () => [18792, 18793, 18794];

test("newline-delimited records are written to one JSONL file, in order", () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  const body = [
    JSON.stringify({ kind: "http", method: "POST", url: "https://www.meta.ai/api/graphql", status: 200 }),
    JSON.stringify({ kind: "dom", reason: "load", snapshot: { messageCount: 0 } }),
  ].join("\n") + "\n";

  assert.equal(log.append(body), 2, "both records accepted");
  const lines = fs.readFileSync(log.file, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).kind, "http", "order preserved");
  assert.equal(JSON.parse(lines[1]).kind, "dom");
  assert.deepEqual(log.status().records, 2, "status counts records");
  assert.ok(log.status().bytes > 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a malformed line is skipped and never written", () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  const body = ["{ not json", JSON.stringify({ kind: "http", ok: true }), "", "  "].join("\n");
  assert.equal(log.append(body), 1, "only the valid record was accepted");
  const lines = fs.readFileSync(log.file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.doesNotThrow(() => JSON.parse(lines[0]), "every line on disk parses");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("empty or whitespace payloads write nothing", () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  assert.equal(log.append(""), 0);
  assert.equal(log.append("\n\n\n"), 0);
  assert.equal(log.status().records, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an absurdly long record is cut, not allowed to bloat the log", () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  const huge = JSON.stringify({ kind: "http", responseBody: "x".repeat(400000) });
  assert.equal(log.append(huge), 1);
  const line = fs.readFileSync(log.file, "utf8").trim();
  assert.ok(line.length <= 200000, `line was capped (${line.length})`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the log rotates to .previous instead of growing without bound", () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  const record = JSON.stringify({ kind: "http", pad: "y".repeat(9000) });
  // push past the 8 MB ceiling
  for (let i = 0; i < 950; i++) log.append(record);
  assert.ok(fs.existsSync(log.file + ".previous"), "the old file was kept as .previous");
  const size = fs.statSync(log.file).size;
  assert.ok(size < 8_500_000, `current file stayed bounded (${size} bytes)`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ensure() creates an empty log so the open-log command always has a file", async () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  const file = await log.ensure();
  assert.ok(fs.existsSync(file));
  assert.equal(fs.readFileSync(file, "utf8"), "");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the collector accepts a POST from the bridge and reports back", async () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  const status = await log.start();
  assert.ok(status.port, `bound a port (${status.error || ""})`);

  const body = JSON.stringify({ kind: "http", url: "https://www.meta.ai/api/graphql", status: 200 }) + "\n" +
               JSON.stringify({ kind: "dom", reason: "change" }) + "\n";
  const res = await fetch(`http://127.0.0.1:${status.port}/kairo-meta-log`, {
    method: "POST",
    headers: { "content-type": "application/x-ndjson" },
    body,
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.accepted, 2);
  assert.equal(json.records, 2);

  const statusRes = await fetch(`http://127.0.0.1:${status.port}/kairo-meta-log/status`);
  const st = await statusRes.json();
  assert.equal(st.records, 2);
  assert.ok(st.file.endsWith("meta-capture.jsonl"), "status names the file to open");

  log.stop();
  assert.equal(log.status().port, null, "stop releases the port");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unknown route is refused instead of silently accepted", async () => {
  const dir = tmp();
  const log = new MetaCaptureLog(dir, freePorts());
  const status = await log.start();
  const res = await fetch(`http://127.0.0.1:${status.port}/kairo-meta-log/nope`);
  assert.equal(res.status, 404);
  log.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
