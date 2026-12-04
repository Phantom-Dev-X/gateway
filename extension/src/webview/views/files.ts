import { $, esc, pad2 } from "../core/dom";
import { ICON } from "../core/icons";
import { state } from "../core/state";
import { send } from "../core/vscode";
import type { UiHistEntry } from "../../shared/protocol";

const EDIT_TOOLS = new Set(["edit_file", "write_file", "save_image"]);

interface Group { request: string; files: Map<string, { path: string; edits: number; created: boolean }> }

/**
 * Changed files grouped by the request that caused them (from this chat's transcript).
 * The workspace-wide, persistent change history with diffs replaces this in a later stage.
 */
function groups(entries: UiHistEntry[]): Group[] {
  const out: Group[] = [];
  let current: Group | null = null;
  for (const e of entries) {
    if (e.kind === "user") { current = { request: e.text, files: new Map() }; out.push(current); continue; }
    if (e.kind !== "tool" || !e.ok || !EDIT_TOOLS.has(e.name)) continue;
    let path = "";
    try { path = String(JSON.parse(e.args || "{}").path || ""); } catch { /* truncated args */ }
    if (!path) continue;
    if (!current) { current = { request: "Earlier work", files: new Map() }; out.push(current); }
    const f = current.files.get(path) || { path, edits: 0, created: e.name !== "edit_file" };
    f.edits++;
    current.files.set(path, f);
  }
  return out.filter((g) => g.files.size);
}

export function renderFiles() {
  const gs = groups(state.entries);
  const total = new Set(gs.flatMap((g) => [...g.files.keys()])).size;
  $("#filesMeta").textContent = `${total} FILE${total === 1 ? "" : "S"}`;
  $("#fileCountLabel").textContent = total ? `${total} changed file${total === 1 ? "" : "s"}` : "Files & diffs";
  const body = $("#filesBody");
  if (!gs.length) {
    body.innerHTML = `<div class="file-summary"><strong>Changes grouped by request</strong><span>Each request keeps its own file changes</span></div><div class="empty-state"><strong>No file changes yet</strong>When Kairo edits files in this conversation, they appear here grouped by the request that caused them.</div>`;
    return;
  }
  body.innerHTML = `<div class="file-summary"><strong>Changes grouped by request</strong><span>Click a file to open it</span></div>` +
    gs.map((g, i) => `<section class="change-group"><div class="change-group-head"><span class="change-group-number">${pad2(i + 1)}</span><div><strong>Request ${i + 1}</strong><small>“${esc(g.request.replace(/\s+/g, " ").slice(0, 110))}”</small></div><span class="change-group-count">${g.files.size} file${g.files.size === 1 ? "" : "s"}</span></div><div class="change-group-files">${[...g.files.values()].map((f) => `<div class="fileitem" data-open="${esc(f.path)}"><div class="fileicon">${ICON.file}</div><div class="fileinfo"><strong>${esc(f.path)}</strong><small>${f.created ? "Written" : "Modified"} · ${f.edits} edit${f.edits === 1 ? "" : "s"} · AI</small></div></div>`).join("")}</div></section>`).join("") +
    `<p class="reviewnote">The same file can appear under more than one request. Workspace-wide history with side-by-side diffs and restore points is coming in the next Kairo update.</p>`;
}

export function initFiles() {
  $("#filesBody").addEventListener("click", (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>("[data-open]");
    if (item?.dataset.open) send({ type: "openFile", path: item.dataset.open });
  });
}
