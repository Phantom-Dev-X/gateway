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
    case "get_problems": return { label: `Checking the editor's errors${path ? ` in ${path}` : ""}`, detail: a.include_warnings ? "with warnings" : "" };
    case "find_references": return { label: `Finding every use of “${short(a.symbol, 40)}”`, detail: short(path) };
    case "symbol_info": return { label: `Looking up the type of “${short(a.symbol, 40)}”`, detail: short(path) };
    case "package_exports": return { label: `Checking what ${short(a.package, 40) || "a library"} exports`, detail: a.filter ? `names with “${short(a.filter, 30)}”` : "" };
    case "find_edit_match": return { label: `Locating the edit in ${path || "a file"}`, detail: "" };
    case "save_editor_file": return { label: `Saving unsaved changes in ${path || "a file"}`, detail: "" };
    case "edit_file": return { label: `Editing ${path || "a file"}`, detail: "" };
    case "write_file": return { label: `Writing ${path || "a file"}`, detail: "" };
    case "draft_file_chunk": return { label: `${a.discard ? "Discarding draft for" : a.inspect ? "Reviewing draft for" : "Drafting"} ${path || "a file"}`, detail: a.chunk_index && a.total_chunks ? `Part ${a.chunk_index} of ${a.total_chunks}` : "" };
    case "apply_file_draft": return { label: `Applying complete rewrite to ${path || "a file"}`, detail: "" };
    case "save_image": return { label: `Saving image to ${path || "the workspace"}`, detail: "" };
    case "generate_image": return { label: `Drawing ${path || "a picture"}`, detail: short(a.prompt) };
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
    case "supabase_overview": return { label: "Mapping the Supabase database", detail: "" };
    case "supabase_map": return { label: "Reading the Supabase database map", detail: "" };
    case "supabase_describe": return { label: `Looking at ${short(a.name, 50) || "a table"} in Supabase`, detail: "" };
    case "supabase_list": return { label: `Listing Supabase ${String(a.what || "objects").replace(/_/g, " ")}`, detail: "" };
    case "supabase_query": return { label: "Reading Supabase data", detail: short(a.sql, 80) };
    case "supabase_execute": return { label: "Changing Supabase data", detail: short(a.summary || a.sql, 80) };
    case "supabase_migration": return { label: "Supabase migration", detail: short(a.summary || a.name, 80) };
    case "supabase_migrations": return { label: "Listing Supabase migrations", detail: "" };
    case "supabase_policy": return { label: `Row level security: ${String(a.action || "").replace(/_/g, " ")}`, detail: short([a.table, a.name].filter(Boolean).join(" · "), 80) };
    case "supabase_extension": return { label: `${a.action === "disable" ? "Disabling" : "Enabling"} a Postgres extension`, detail: short(a.name) };
    case "supabase_types": return { label: "Generating Supabase TypeScript types", detail: "" };
    case "supabase_storage": return { label: `Supabase storage: ${String(a.action || "").replace(/_/g, " ")}`, detail: short([a.bucket, a.path || a.file].filter(Boolean).join("/"), 80) };
    case "supabase_edge_function": return { label: `Edge Function: ${a.action || ""}`, detail: short(a.slug) };
    case "supabase_secrets": return { label: `Edge Function secrets: ${a.action || ""}`, detail: "" };
    case "supabase_settings": return { label: `Supabase ${a.area || ""} settings: ${a.action || ""}`, detail: "" };
    case "supabase_api": return { label: "Supabase Management API", detail: short(`${a.method || ""} ${a.path || ""}`, 80) };
    case "supabase_logs": return { label: `Reading Supabase ${a.service || ""} logs`, detail: short(a.search) };
    case "supabase_advisors": return { label: `Supabase ${a.type || ""} advisors`, detail: "" };
    case "supabase_activity": return { label: `Supabase database ${a.action || "activity"}`, detail: a.pid ? `process ${a.pid}` : "" };
    default: return { label: name.replace(/_/g, " "), detail: path };
  }
}
