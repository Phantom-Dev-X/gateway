// Offline: tool groups — how a compacted prompt keeps every tool reachable without guessing arguments.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

// loopHelpers reaches for vscode at import time; these tests never touch the editor.
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return { workspace: { isTrusted: true, workspaceFolders: [], textDocuments: [] }, Uri: { file: (p) => ({ fsPath: p }) }, window: {}, commands: {} };
  return originalLoad.call(this, request, parent, isMain);
};

function load(contents) {
  const code = esbuild.buildSync({
    stdin: {
      contents: contents || `
        export { TOOL_DEFS } from "./src/tools/definitions";
        export { TOOL_GROUPS, groupsFor, groupLines, toolsNotInAnyGroup, readLoadRequest } from "./src/tools/groups";
        export { loadToolsDef } from "./src/tools/definitions";
        export { compactAnonTools, anonToolsNote } from "./src/gateway/meta-anon";
        export { loadedToolNames } from "./src/agent/loopHelpers";`,
      resolveDir: process.cwd(), loader: "ts",
    },
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["vscode", "bufferutil", "utf-8-validate"],
  }).outputFiles[0].text;
  const m = new Module(path.resolve("tests/tool-groups-bundle.cjs"), module);
  m.filename = path.resolve("tests/tool-groups-bundle.cjs");
  m.paths = module.paths;
  m._compile(code, m.filename);
  return m.exports;
}
const mod = load();
const NAMES = mod.TOOL_DEFS.map((t) => t.function.name);

test("every tool Kairo offers belongs to at least one group", () => {
  assert.deepEqual(mod.toolsNotInAnyGroup(NAMES), [], "a tool in no group is unreachable once the prompt is compacted");
});

test("groups are only offered when the mode actually has their tools", () => {
  const planMode = mod.groupsFor(["read_file", "propose_plan", "offer_plan_finalization", "ask_question"]);
  assert.deepEqual(Object.keys(planMode).sort(), ["files", "plan"], "read_file belongs to files; the planning tools to plan");
  assert.deepEqual(planMode.plan.names.includes("propose_plan"), true);
  const everything = mod.groupsFor(NAMES);
  assert.ok(Object.keys(everything).length >= 8);
  assert.ok(everything.git.names.includes("git_info"));
});

test("asking for a group loads its tools, asking about one describes it, nonsense is reported", () => {
  const groups = mod.groupsFor(NAMES);
  const r = mod.readLoadRequest(["group:git", "info:run_command", "not_a_tool"], groups, NAMES);
  assert.deepEqual(r.load.sort(), ["get_diff", "git_info", "list_changes", "undo_changes"]);
  assert.deepEqual(r.info, ["run_command"]);
  assert.deepEqual(r.unknown, ["not_a_tool"]);
  // A group never promises a tool this mode does not have.
  const limited = mod.readLoadRequest(["group:git"], groups, ["read_file", "git_info"]);
  assert.deepEqual(limited.load, ["git_info"], "only the available member is loaded");
});

test("a group that exists but is empty in this mode is refused by name, not silently ignored", () => {
  const groups = mod.groupsFor(NAMES);
  const r = mod.readLoadRequest(["group:media"], groups, ["read_file"]);
  assert.deepEqual(r.load, []);
  assert.equal(r.unknown.length, 1);
  assert.match(r.unknown[0], /nothing in it is available in this mode/);
});

test("load_tools exists for its groups even when every lazy tool is already loaded", () => {
  const groups = mod.groupsFor(NAMES);
  const def = mod.loadToolsDef([], {}, "", mod.groupLines(groups));
  assert.ok(def, "the loader is not null when there are groups to offer");
  assert.match(def.function.description, /group:git:/);
  assert.match(def.function.description, /info:<tool>/);
  assert.equal(mod.loadToolsDef([], {}, "", []), null, "with nothing to offer it stays out of the prompt");
});

test("loading a group is remembered, and info: does not load anything", () => {
  const groups = mod.groupsFor(NAMES);
  const call = (args) => ({ role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "load_tools", arguments: JSON.stringify(args) } }] });
  const loaded = mod.loadedToolNames([
    { role: "assistant", content: "", tool_calls: [{ id: "0", type: "function", function: { name: "load_tools", arguments: "{}" } }] },
    call({ names: ["group:git", "info:run_command"] }),
  ], groups);
  assert.ok(loaded.has("git_info") && loaded.has("get_diff"), "the whole group is remembered as loaded");
  assert.equal(loaded.has("run_command"), false, "asking about a tool does not load it");
  assert.equal(loaded.has("group:git"), false, "the token itself is not a loaded tool");
});

test("the compacted anonymous turn still carries the group map and names no tool to guess at", () => {
  const groups = mod.groupsFor(NAMES);
  const loader = mod.loadToolsDef([], {}, "", mod.groupLines(groups));
  const withLoader = [...mod.TOOL_DEFS.filter((t) => t.function.name !== "load_tools"), loader];
  const { tools, demoted } = mod.compactAnonTools(withLoader, 5000);
  const kept = tools.map((t) => t.function.name);
  assert.ok(kept.includes("load_tools"), "the way to reach everything else stays in the prompt");
  assert.match(tools.find((t) => t.function.name === "load_tools").function.description, /group:git:/, "with its group map intact");
  const note = mod.anonToolsNote(demoted, Object.values(mod.TOOL_GROUPS).flatMap((g) => g.names));
  assert.equal(note, "", "nothing is left to guess: every demoted tool is inside a group");
  assert.doesNotMatch(note, /arguments you would expect/);
});
