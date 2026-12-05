/** Friendly work-log labels for each tool call ("Reading src/app.ts"). Add new tools here. */
export function describeTool(name: string, rawArgs: string): { label: string; detail: string } {
  let a: any = {};
  try { a = JSON.parse(rawArgs || "{}"); } catch { /* show the name only */ }
  const path = typeof a.path === "string" ? a.path : "";
  const short = (s: unknown, n = 70) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
  const batch = name === "read_file" ? (Array.isArray(a.files) ? a.files : Array.isArray(a.paths) ? a.paths : Array.isArray(a.path) && a.path.length > 1 ? a.path : null) : null;
  if (batch) {
    const names = batch.map((f: any) => String(typeof f === "string" ? f : f?.path ?? "").split("/").pop()).filter(Boolean);
    return { label: `Reading ${batch.length} file${batch.length === 1 ? "" : "s"}`, detail: short(names.join(", "), 80) };
  }
  switch (name) {
    case "read_file": return { label: `Reading ${path || "a file"}`, detail: a.symbol ? short(String(a.symbol)) : a.expand ? `whole ${a.expand}${a.start_line ? ` at line ${a.start_line}` : ""}` : a.start_line && (a.before || a.after) ? `around line ${a.start_line}` : a.start_line ? `lines ${a.start_line}–${a.end_line ?? "end"}` : "" };
    case "list_files": return { label: `Looking through ${path || "the workspace"}`, detail: a.recursive ? "including subfolders" : "" };
    case "search_files": return { label: `Searching for “${short(a.query ?? a.pattern, 40)}”`, detail: [a.dir || a.path || a.glob ? short(a.dir || a.path || a.glob) : "", a.expand ? `whole ${a.expand}` : a.before || a.after || a.context ? "with surrounding lines" : ""].filter(Boolean).join(" · ") };
    case "find_symbol": return { label: `Finding the definition of “${short(a.name ?? a.symbol ?? a.query, 40)}”`, detail: a.kind ? String(a.kind) : a.dir ? short(a.dir) : "" };
    case "search_code": return { label: `Searching the code for “${short(a.query, 40)}”`, detail: a.dir || a.glob ? short(a.dir || a.glob) : "" };
    case "find_edit_match": return { label: `Locating the edit in ${path || "a file"}`, detail: "" };
    case "edit_file": return { label: `Editing ${path || "a file"}`, detail: "" };
    case "write_file": return { label: `Writing ${path || "a file"}`, detail: "" };
    case "save_image": return { label: `Saving image to ${path || "the workspace"}`, detail: "" };
    case "run_command": return { label: "Running a command", detail: short(a.command) };
    case "web_search": return { label: `Searching the web for “${short(a.query, 40)}”`, detail: "" };
    case "fetch_url": return { label: "Reading a web page", detail: short(a.url) };
    case "recall_memory": return { label: "Recalling saved context", detail: short(a.query || a.id) };
    case "inspect_image": return { label: "Taking a closer look at an image", detail: short(a.question) };
    case "ask_haiku": return { label: "Asking Haiku for a quick check", detail: short(a.question || a.prompt) };
    case "ask_sonnet": return { label: "Consulting Sonnet", detail: short(a.question || a.prompt) };
    case "ask_opus": return { label: "Consulting Optus", detail: short(a.question || a.prompt) };
    case "ask_question": return { label: "Asking you a question", detail: "" };
    case "list_changes": return { label: a.scope === "human_since_ai" ? "Checking your recent edits" : "Reviewing the change history", detail: short(path || a.query || a.scope || "") };
    case "get_diff": return { label: `Looking at the diff${path ? ` of ${path}` : ""}`, detail: short(a.scope || (Array.isArray(a.change_ids) ? `${a.change_ids.length} change(s)` : "")) };
    case "undo_changes": return { label: `Undoing changes${path ? ` in ${path}` : ""}`, detail: short(a.reason || a.scope || "") };
    case "git_info": return { label: "Checking git", detail: short([a.action, Array.isArray(a.paths) ? a.paths.join(", ") : a.ref].filter(Boolean).join(" ")) };
    case "workspace_map": return { label: "Checking the workspace map", detail: short(a.section) };
    case "recall_history": return { label: a.id ? "Reading an earlier request" : "Searching earlier conversation", detail: short(a.query || a.id) };
    case "read_output": return { label: String(a.id || "").startsWith("out_") ? "Reading more of a command's output" : "Looking at an earlier result again", detail: short(a.find ? `"${a.find}"` : a.lines ? `lines ${a.lines}` : a.block ? `block at line ${a.block}` : "") };
    case "load_tools": return { label: "Loading tools", detail: short(Array.isArray(a.names) ? a.names.join(", ") : "") };
    default: return { label: name.replace(/_/g, " "), detail: path };
  }
}
