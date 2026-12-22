import { $, esc, pad2 } from "../core/dom";
import { ICON } from "../core/icons";
import { send } from "../core/vscode";
import { showView } from "../core/views";
import { toast } from "../core/toast";
import type { ChangeGroupView, DiffRowView, ToWebview } from "../../shared/protocol";

/**
 * Files & diffs: the persistent change history (Kairo's edits grouped by request, your saves
 * grouped by editing session), side-by-side diffs, revert and "clear undo history".
 */

let scope: "chat" | "workspace" = "chat";
let groups: ChangeGroupView[] = [];
/** Show only requests with changes you haven't looked at yet. */
let onlyUnreviewed = false;
let currentDiff: { ids: string[]; path: string; title: string } | null = null;

const KIND: Record<ChangeGroupView["kind"], { chip: string; who: string }> = {
  ai: { chip: "KAIRO", who: "AI" },
  human: { chip: "YOU", who: "You" },
  restore: { chip: "RESTORE", who: "Restore" },
  external: { chip: "OUTSIDE", who: "Outside VS Code" },
};

function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return d.toDateString() === today.toDateString() ? t : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${t}`;
}

/** Ask the host for fresh history; the view renders when it arrives. */
export function openFiles() { renderFiles(); showView("filesView"); }

export function renderFiles() {
  send({ type: "listChanges", scope });
}

export function onChanges(msg: Extract<ToWebview, { type: "changes" }>) {
  scope = msg.scope;
  const unreviewed = msg.groups.filter((g) => !g.reviewed);
  if (onlyUnreviewed && !unreviewed.length) onlyUnreviewed = false;
  groups = onlyUnreviewed ? unreviewed : msg.groups;
  const files = new Set(groups.flatMap((g) => g.files.map((f) => f.path)));
  const aiFiles = new Set(groups.filter((g) => g.kind === "ai").flatMap((g) => g.files.map((f) => f.path)));
  $("#filesMeta").textContent = `${files.size} FILE${files.size === 1 ? "" : "S"}`;
  // The count rides on the "Files & diffs" item inside the ... menu.
  const badge = $("#fileCountLabel") as HTMLElement | null;
  if (badge) badge.textContent = scope === "chat" && aiFiles.size ? String(aiFiles.size) : "";
  const unreviewedFiles = unreviewed.reduce((n, g) => n + g.files.filter((f) => !f.reviewed).length, 0);
  const tabs = `<div class="scope-tabs"><button class="${scope === "chat" ? "active" : ""}" data-scope="chat">This chat</button><button class="${scope === "workspace" ? "active" : ""}" data-scope="workspace">Whole workspace</button></div>` +
    (msg.groups.length ? `<div class="filter-chips"><button class="${onlyUnreviewed ? "" : "active"}" data-review-filter="all">All<span>${msg.groups.length}</span></button><button class="${onlyUnreviewed ? "active" : ""}" data-review-filter="unreviewed"${unreviewed.length ? "" : " disabled"}>Unreviewed<span>${unreviewedFiles}</span></button>${unreviewed.length ? `<button class="chip-action" data-review-all title="Mark every listed Kairo change as reviewed">Mark all reviewed</button>` : ""}</div>` : "");
  const body = $("#filesBody");
  if (!groups.length) {
    body.innerHTML = tabs + `<div class="empty-state"><strong>No recorded changes${scope === "chat" ? " in this chat" : ""}</strong>${scope === "chat" ? "Files Kairo edits appear here, grouped by the request that caused them." : "Kairo records its own edits, your saves and files created by commands."}</div>` + footerNote(msg.stats);
    return;
  }
  body.innerHTML = tabs +
    `<div class="file-summary"><strong>${onlyUnreviewed ? "Changes you haven't reviewed" : scope === "chat" ? "Changes grouped by request" : "Workspace change history"}</strong><span>Opening a diff marks it reviewed</span></div>` +
    groups.map((g, i) => {
      const k = KIND[g.kind];
      const revertable = g.kind === "ai" || g.kind === "human";
      return `<section class="change-group kind-${g.kind}"><div class="change-group-head"><span class="change-group-number">${pad2(i + 1)}</span><div><strong>${esc(g.kind === "ai" ? `“${g.title.replace(/\s+/g, " ").slice(0, 110)}”` : g.title)}</strong><small>${k.chip} · ${esc(when(g.start))}${g.end - g.start > 60000 ? `–${esc(when(g.end))}` : ""}</small></div>` +
        `<span class="change-group-count">${g.files.length} file${g.files.length === 1 ? "" : "s"}</span>${g.reviewed ? "" : `<button class="turn-btn" data-review-group="${i}" title="Mark this request's changes as reviewed" aria-label="Mark reviewed">${ICON.check}</button>`}${revertable ? `<button class="turn-btn" data-revert-group="${i}" title="Revert these changes">${ICON.rewind}<span>Revert</span></button>` : ""}</div>` +
        `<div class="change-group-files">${g.files.map((f, j) => `<div class="fileitem${f.reviewed ? "" : " unreviewed"}" data-group="${i}" data-file="${j}" title="${f.reviewed ? "" : "Not reviewed yet"}"><div class="fileicon">${ICON.file}</div><div class="fileinfo"><strong>${esc(f.path)}</strong><small>${f.created ? "Created" : f.deleted ? "Deleted" : "Modified"} · ${k.who}${f.ids.length > 1 ? ` · ${f.ids.length} changes` : ""}</small></div><div class="filestats"><span class="plus">+${f.added}</span> <span class="minus">−${f.removed}</span></div></div>`).join("")}</div></section>`;
    }).join("") + footerNote(msg.stats);
}

function footerNote(stats: { records: number; checkpoints: number; oldestRestorable: number | null }) {
  const oldest = stats.oldestRestorable ? ` · oldest from ${esc(when(stats.oldestRestorable))}` : "";
  return `<p class="reviewnote">${stats.checkpoints} restore point${stats.checkpoints === 1 ? "" : "s"} available${oldest}. Old history is sealed automatically (Settings › Kairo › History); sealed points can no longer be restored. <button class="linkbtn" data-clear-undo>Clear undo history</button></p>`;
}

/* ---------------- diff view ---------------- */

function openDiff(ids: string[], path: string, title: string) {
  currentDiff = { ids, path, title };
  $("#diffBody").innerHTML = `<div class="empty-state"><strong>Loading diff…</strong></div>`;
  showView("diffView");
  send({ type: "getDiff", ids, path, title });
}

function cell(r: DiffRowView, side: "left" | "right") {
  if (r.gap) return `<div class="codeline gapline ${side}"><span class="linenumber">⋯</span></div>`;
  const c = r[side];
  if (!c) return `<div class="codeline blank ${side}"><span class="linenumber"></span></div>`;
  const cls = (c as any).removed ? " removed" : (c as any).added ? " added" : "";
  return `<div class="codeline${cls} ${side}"><span class="linenumber">${c.n}</span><span class="codetext">${esc(c.text) || " "}</span></div>`;
}

/** Row-major grid: both sides of a row share a grid row, so wrapped long lines stay aligned. */
function rowsHtml(rows: DiffRowView[]) {
  return rows.map((r) => cell(r, "left") + cell(r, "right")).join("");
}

export function onDiff(msg: Extract<ToWebview, { type: "diff" }>) {
  if (!currentDiff || currentDiff.path !== msg.path) currentDiff = { ids: msg.ids, path: msg.path, title: msg.title };
  const head = `<div class="diff-toolbar"><div class="diff-context"><span id="diffTaskLabel">${esc(msg.title.slice(0, 90))}</span><span class="diffname">${esc(msg.path)}</span></div><div class="diff-actions"><span class="filestats"><span class="plus">+${msg.added}</span> <span class="minus">−${msg.removed}</span></span><button class="turn-btn" data-native-diff>Open in editor</button><button class="turn-btn" data-revert-file>${ICON.rewind}<span>Revert file</span></button></div></div>`;
  let grid: string;
  if (msg.missing) grid = `<div class="empty-state"><strong>Not available</strong>These changes are no longer in the history (sealed by retention).</div>`;
  else if (msg.binary) grid = `<div class="empty-state"><strong>Binary file</strong>Open it in the editor to compare.</div>`;
  else if (msg.tooLarge) grid = `<div class="empty-state"><strong>File too large for the inline diff</strong>Use “Open in editor”.</div>`;
  else if (!msg.rows.length) grid = `<div class="empty-state"><strong>No differences</strong>The file ended up as it started.</div>`;
  else grid = `<div class="diffgrid rows"><div class="diffcoltitle left">ORIGINAL</div><div class="diffcoltitle">CHANGED</div>${rowsHtml(msg.rows)}</div>`;
  $("#diffBody").innerHTML = head + grid;
}

export function initFiles() {
  $("#filesBody").addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const tab = t.closest<HTMLElement>("[data-scope]");
    if (tab) { scope = tab.dataset.scope === "workspace" ? "workspace" : "chat"; renderFiles(); return; }
    if (t.closest("[data-clear-undo]")) { send({ type: "clearUndoHistory" }); return; }
    const rf = t.closest<HTMLElement>("[data-review-filter]");
    if (rf) { onlyUnreviewed = rf.dataset.reviewFilter === "unreviewed"; renderFiles(); return; }
    if (t.closest("[data-review-all]")) {
      send({ type: "markReviewed", ids: groups.filter((g) => !g.reviewed).flatMap((g) => g.files.flatMap((f) => f.ids)), scope });
      return;
    }
    const rv = t.closest<HTMLElement>("[data-review-group]");
    if (rv) {
      e.stopPropagation();
      const g = groups[Number(rv.dataset.reviewGroup)];
      if (g) send({ type: "markReviewed", ids: g.files.flatMap((f) => f.ids), scope });
      return;
    }
    const rg = t.closest<HTMLElement>("[data-revert-group]");
    if (rg) {
      e.stopPropagation();
      const g = groups[Number(rg.dataset.revertGroup)];
      if (g) send({ type: "revertChanges", ids: g.files.flatMap((f) => f.ids), label: g.kind === "ai" ? `“${g.title.slice(0, 60)}”` : "your edits" });
      return;
    }
    const item = t.closest<HTMLElement>("[data-file]");
    if (item) {
      const g = groups[Number(item.dataset.group)];
      const f = g?.files[Number(item.dataset.file)];
      if (f) openDiff(f.ids, f.path, g.kind === "ai" ? g.title : KIND[g.kind].who === "You" ? "Your edits" : g.title);
    }
  });
  $("#diffBody").addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (!currentDiff) return;
    if (t.closest("[data-native-diff]")) send({ type: "openNativeDiff", ids: currentDiff.ids, path: currentDiff.path });
    else if (t.closest("[data-revert-file]")) send({ type: "revertChanges", ids: currentDiff.ids, label: currentDiff.path });
  });
}

/** After a restore/revert, refresh whatever history view is open. */
export function refreshIfOpen() {
  if ($("#filesView")?.classList.contains("active")) renderFiles();
  else if ($("#diffView")?.classList.contains("active") && currentDiff) { toast("Files changed — reopen the diff to refresh"); }
}
