import * as fs from "fs/promises";
import * as path from "path";
import * as crypto from "crypto";
import { allSeenScopes, currentRunContext } from "./runContext";
import * as vscode from "vscode";
import * as fsSync from "fs";
import { getWorkspaceRoot, resolveWorkspacePath, toWorkspaceRelative } from "../host/paths";
import { TOOL_DEFS, TOOL_EXAMPLES, canonicalToolName, normalizeToolArgs, parseToolArgs } from "./definitions";
import { deepseekAccounts } from "../gateway/deepseek-accounts";
import { runWorkerTask, startWorkerJob } from "../gateway/deepseek-workers";
import { currentRunContext, runWithContext } from "./runContext";
import { createWorkerSandbox, collectSandboxChanges, diffChange, applySandboxChanges, discardSandbox, workerSandboxDir, type WorkerSandbox } from "./worker-sandbox";
import { runShell } from "./shell";
import { gitInfo } from "./git";
import { findSpans, fuzzyBlock, lineStarts, lineText, wsPattern } from "../codeindex/match";
import { formatGrep } from "../codeindex/format";
import { OUTPUT_BUDGET, enclosingFor, parseContextArgs, renderRange, symbolName, withLeadingDocs } from "../codeindex/context";
import type { CodeSymbol } from "../codeindex/symbols";
import type { GrepMode, Hit } from "../codeindex/codeIndex";
import { ripgrepSearch } from "./ripgrep";
import { ALWAYS_SKIP, SKIP_DIRS, insideSkippedDir } from "../workspace/files";
import { extractSymbols } from "../codeindex/symbols";
import { formatOutline } from "../codeindex/format";
import { findReferences, getProblems, packageExportsTool, symbolInfo } from "./editorTools";
import { rememberClean, saveDirtyEditor } from "./editorBuffers";
export { assessCommandRisk } from "./shell";
export { setRipgrepPath } from "./ripgrep";

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "out",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  ".vscode",
  ".idea",
  "coverage",
  "__pycache__",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  ".venv",
  "venv",
]);

const MAX_LIST = 200;
const MAX_SEARCH = 60;
/** Files up to this many lines are returned whole by default (fewer round-trips). */
const WHOLE_FILE_LINES = 400;
/** For longer files, the default first chunk; an outline of the rest is appended. */
const DEFAULT_READ_LINES = 250;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|svgz|pdf|zip|gz|tgz|tar|rar|7z|woff2?|ttf|otf|eot|mp4|mov|avi|mp3|wav|ogg|wasm|exe|dll|so|dylib|bin|class|jar|pyc|lockb|sqlite|db)$/i;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export interface ToolResult {
  ok: boolean;
  output: string;
  /** The user stopped this command while it was running. */
  userStopped?: boolean;
}

export const TOOLS = TOOL_DEFS;
export { canonicalToolName } from "./definitions";

/** Tools that mutate files or run commands (Plan mode allows run_command only for commands that change nothing). */
export const MUTATING_TOOLS = new Set(["edit_file", "write_file", "draft_file_chunk", "apply_file_draft", "save_editor_file", "run_command", "save_image", "assign_task", "worker_changes"]);

export function isMutating(name: string): boolean {
  return MUTATING_TOOLS.has(name) || name === "undo_changes";
}

/* ---------------- change recording + protection of your edits ---------------- */

/** Told about every file Kairo's tools write, so the change history can record it. */
export interface FileWriteObserver {
  /** Called just before writing (so save events for this path are not mistaken for your edits). */
  begin(abs: string): void;
  /** Called after the attempt with the exact before/after bytes (null = absent). */
  end(abs: string, before: Buffer | null, after: Buffer | null, tool: string, ok: boolean): void | Promise<void>;
  /** run_command is starting / finished (the host watches the workspace in between). */
  commandStart?(): void;
  commandEnd?(command: string): Promise<void>;
}

/** Tools implemented by the host (change history, archive recall). */
export type ExtraToolHandler = (args: any) => Promise<ToolResult>;
const extraTools = new Map<string, ExtraToolHandler>();
export function registerExtraTool(name: string, handler: ExtraToolHandler) { extraTools.set(name, handler); }
let writeObserver: FileWriteObserver | null = null;
export function setFileWriteObserver(o: FileWriteObserver | null) { writeObserver = o; }

/**
 * The code index (host side). When set, search_files is answered from memory, long-file outlines
 * come from real symbol ranges, a failed edit target is located (in the file or elsewhere), and
 * every write updates the index before the next search. Without it the tools scan the disk.
 */
export interface CodeIntel {
  searchFiles(args: any): Promise<ToolResult | null>;
  /** Where a snippet that is not in `abs` actually is (another file), or null. */
  locateElsewhere(abs: string, snippet: string): Promise<string | null>;
  touched(abs: string): void;
}
let codeIntel: CodeIntel | null = null;
export function setCodeIntel(ci: CodeIntel | null) { codeIntel = ci; }

/**
 * SHA-256 of each file as Kairo last saw it (read or written), to notice edits made in between.
 * Each chat has its own record (runContext.ts): a file another chat read is not "seen" by this one,
 * so a whole-file overwrite still needs this chat's own fresh read. Outside any chat a global map
 * is used.
 */
const globalSeen = new Map<string, string>();
const seenMap = () => currentRunContext()?.seen ?? globalSeen;
const sha = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex");
export function rememberSeen(abs: string, content: string | Buffer | null) {
  const ctx = currentRunContext();
  // Inside a chat: only that chat saw it. Outside (files a command produced, seen by the chat that
  // ran it): every chat that already knew the file gets the new version.
  const targets = ctx ? [ctx.seen] : [globalSeen, ...[...allSeenScopes()].filter((m) => m.has(abs))];
  for (const m of targets) { if (content === null) m.delete(abs); else m.set(abs, sha(content)); }
}
/** Forget one file (its bytes changed outside the chats, e.g. a restore) in every chat, or clear this chat's record. */
export function forgetSeen(abs?: string) {
  if (abs) { globalSeen.delete(abs); for (const m of allSeenScopes()) m.delete(abs); return; }
  seenMap().clear();
}

type FileDraft = { baseHash: string | null; total: number; chunks: string[]; bytes: number };
// Drafts are isolated by the per-chat seen map, exist only in memory and disappear with the chat.
const fileDrafts = new WeakMap<Map<string, string>, Map<string, FileDraft>>();
/** Clear drafts when their chat is rewound, archived, reset or disposed. */
export function clearFileDrafts(scope: Map<string, string>): void { fileDrafts.delete(scope); }
function draftsForCurrentChat(): Map<string, FileDraft> {
  const seen = seenMap();
  let drafts = fileDrafts.get(seen);
  if (!drafts) { drafts = new Map(); fileDrafts.set(seen, drafts); }
  return drafts;
}
const MAX_DRAFT_CHUNKS = 128, MAX_CHUNK_BYTES = 16 * 1024, MAX_DRAFTS = 4;

/** Preview assembled draft for the existing file approval card; never changes the file. */
export function fileDraftApprovalArgs(raw: string): string {
  try {
    const args = JSON.parse(raw || "{}");
    const abs = resolveWorkspacePath(args.path);
    const draft = draftsForCurrentChat().get(abs);
    if (!draft || draft.total !== args.total_chunks || draft.chunks.length !== draft.total) return raw;
    return JSON.stringify({ ...args, content: draft.chunks.join("") });
  } catch { return raw; }
}

async function draft_file_chunk(args: any): Promise<ToolResult> {
  const abs = resolveWorkspacePath(args.path);
  const drafts = draftsForCurrentChat();
  if (args.discard === true) {
    const existed = drafts.delete(abs);
    return { ok: true, output: existed ? "Discarded the in-memory draft. The workspace file was not changed." : "There was no draft to discard. The workspace file was not changed." };
  }
  if (args.inspect === true) {
    const draft = drafts.get(abs);
    if (!draft) return { ok: false, output: "No draft exists for this file in this chat." };
    const text = draft.chunks.join("");
    const start = args.inspect_start ?? 0;
    if (!Number.isInteger(start) || start < 0 || start > text.length) return { ok: false, output: "inspect_start must be a valid 0-based character offset." };
    const end = Math.min(start + 12000, text.length);
    return { ok: true, output: `Draft only; workspace file unchanged. Chunks ${draft.chunks.length}/${draft.total}; SHA-256 ${sha(text)}; characters ${start}-${end} of ${text.length}.\n${text.slice(start, end)}${end < text.length ? `\n[Continue with inspect:true, inspect_start:${end}]` : ""}` };
  }
  const index = args.chunk_index, total = args.total_chunks, content = args.content;
  if (!Number.isInteger(total) || total < 1 || total > MAX_DRAFT_CHUNKS || !Number.isInteger(index) || index < 1 || index > total || typeof content !== "string" || !content.length) {
    return { ok: false, output: "Provide a non-empty content string, chunk_index from 1 to total_chunks, and total_chunks from 1 to 128. To discard a draft use discard:true." };
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_CHUNK_BYTES) return { ok: false, output: "Chunk exceeds 16KB; split it into smaller chunks." };
  let draft = drafts.get(abs);
  if (!draft) {
    if (index !== 1) return { ok: false, output: "Start a draft with chunk_index:1." };
    if (drafts.size >= MAX_DRAFTS) return { ok: false, output: "This chat already has four drafts. Finish or discard one first." };
    if (vscode.workspace.textDocuments.some(d => d.uri.fsPath === abs && d.isDirty)) return { ok: false, output: "The editor has unsaved changes. Compare and resolve them before drafting a full rewrite; neither version was changed." };
    let data: Buffer | null;
    try { data = await fs.readFile(abs); } catch (e: any) { if (e?.code === "ENOENT") data = null; else throw e; }
    if (data && data.length > MAX_FILE_BYTES) return { ok: false, output: "The existing file exceeds the 2MB safety limit." };
    if (data && seenMap().get(abs) !== sha(data)) return { ok: false, output: "Read the current saved file first; it is missing from your current read or changed since then." };
    if (!data && vscode.workspace.textDocuments.some(d => d.uri.fsPath === abs)) return { ok: false, output: "This path is open in the editor. Resolve and save it before creating the file." };
    draft = { baseHash: data ? sha(data) : null, total, chunks: [], bytes: 0 };
    drafts.set(abs, draft);
  }
  if (draft.total !== total) return { ok: false, output: "The draft's total_chunks cannot change. Discard the draft explicitly to start over." };
  if (index <= draft.chunks.length) {
    if (draft.chunks[index - 1] === content) return { ok: true, output: `Chunk ${index}/${total} was already stored; no duplicate was added. The workspace file was not changed.` };
    return { ok: false, output: "That chunk number already contains different content. Discard the draft explicitly to start over; the workspace file was not changed." };
  }
  if (index !== draft.chunks.length + 1) return { ok: false, output: `Chunks must be sent in order; next is ${draft.chunks.length + 1}/${total}.` };
  if (draft.bytes + bytes > MAX_FILE_BYTES) return { ok: false, output: "Draft exceeds the 2MB safety limit; the workspace file was not changed." };
  draft.chunks.push(content); draft.bytes += bytes;
  return { ok: true, output: `Stored chunk ${index}/${total} in memory (${draft.bytes} bytes). The workspace file has not changed.${index === total ? " All chunks received; review the complete draft and call apply_file_draft to apply it." : ` Next: chunk ${index + 1}/${total}.`}` };
}

async function apply_file_draft(args: any): Promise<ToolResult> {
  const abs = resolveWorkspacePath(args.path);
  const drafts = draftsForCurrentChat();
  const draft = drafts.get(abs);
  if (!draft) return { ok: false, output: "No draft exists for this file in this chat. The workspace file was not changed." };
  if (args.total_chunks !== draft.total || draft.chunks.length !== draft.total) return { ok: false, output: `Draft is incomplete or total_chunks does not match: ${draft.chunks.length}/${draft.total} chunks. The workspace file was not changed.` };
  if (vscode.workspace.textDocuments.some(d => d.uri.fsPath === abs && d.isDirty)) return { ok: false, output: "The editor has unsaved changes. Compare and resolve them before applying this full rewrite; neither version was changed." };
  let data: Buffer | null;
  try { data = await fs.readFile(abs); } catch (e: any) { if (e?.code === "ENOENT") data = null; else throw e; }
  if ((data ? sha(data) : null) !== draft.baseHash) return { ok: false, output: "The saved file changed since drafting started. The draft was not applied; compare both versions and resolve the conflict." };
  if (draft.baseHash !== null && seenMap().get(abs) !== draft.baseHash) return { ok: false, output: "The saved baseline is no longer the version last read by this chat. Compare the saved file and draft; do not overwrite either." };
  const result = await write_file({ path: args.path, content: draft.chunks.join("") }, draft.baseHash);
  if (result.ok) drafts.delete(abs);
  return result.ok ? { ok: true, output: `Applied the complete ${draft.total}-chunk draft. ${result.output} Check editor diagnostics and run the project's checks.` } : result;
}

async function observedWrite<T extends ToolResult>(abs: string, tool: string, before: Buffer | null, run: () => Promise<T>): Promise<T> {
  writeObserver?.begin(abs);
  let result: T | undefined;
  try { result = await run(); return result; }
  finally {
    const after = result?.ok ? await fs.readFile(abs).catch(() => null) : before;
    if (result?.ok) { rememberSeen(abs, after); codeIntel?.touched(abs); }
    try { await writeObserver?.end(abs, before, after, tool, !!result?.ok); } catch { /* history must never break a write */ }
  }
}

/** Lines that look like declarations, used to outline long files. */
const OUTLINE_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s+\w|class\s+\w|interface\s+\w|type\s+\w+\s*=|enum\s+\w|const\s+\w+\s*=\s*(?:async\s*)?(?:\(|function|\w+\s*=>)|def\s+\w|fn\s+\w|func\s+\w|pub\s+(?:fn|struct|enum)|struct\s+\w|impl\b|(?:public|private|protected|static)\s+[\w<>\[\]]+\s+\w+\s*\(|router\.(?:get|post|put|delete|patch|use)\(|app\.(?:get|post|put|delete|patch|use)\(|#{1,3}\s)/;

function outline(lines: string[], from: number, max = 60): string {
  const out: string[] = [];
  for (let i = from; i < lines.length && out.length < max; i++) {
    if (OUTLINE_RE.test(lines[i])) out.push(`  L${i + 1}: ${lines[i].trim().slice(0, 120)}`);
  }
  return out.join("\n");
}

/** Most files one read_file call may batch, and the shared output budget of a batch. */
export const READ_BATCH_MAX = 10;
const READ_BATCH_BUDGET = 60000;

/**
 * read_file with `files`: several files, ranges, symbols or functions in ONE call. Each item takes
 * the same fields as a single read (a bare string is a path). The outputs share one budget, so a
 * long file is cut with the exact call that reads the rest.
 */
async function read_file(args: any): Promise<ToolResult> {
  const items = Array.isArray(args.files) ? args.files : Array.isArray(args.paths) ? args.paths : Array.isArray(args.path) ? args.path : null;
  if (!items) return read_one(args);
  const list = items.slice(0, READ_BATCH_MAX).map((item: any) => normalizeToolArgs("read_file", typeof item === "string" ? { path: item } : item).args);
  if (!list.length) return { ok: false, output: `read_file "files" is empty. Example: {"files":[{"path":"src/a.ts"},{"path":"src/b.ts","symbol":"Foo"}]}` };
  const share = Math.max(4000, Math.floor(READ_BATCH_BUDGET / list.length));
  const parts: string[] = [];
  let okCount = 0;
  for (const item of list) {
    let res: ToolResult;
    try { res = await read_one(item); } catch (e: any) { res = { ok: false, output: String(e?.message || e) }; }
    if (res.ok) okCount++;
    let text = res.output;
    if (text.length > share) {
      const shown = text.slice(0, share);
      const lastLine = [...shown.matchAll(/^(\d+)\t/gm)].pop()?.[1];
      text = shown.replace(/\n[^\n]*$/, "") + `\n… (cut to share the batch budget${lastLine ? ` — continue with {"path":"${item.path}","start_line":${Number(lastLine) + 1}}` : ""})`;
    }
    const label = [item.path, item.symbol ? `symbol ${item.symbol}` : "", item.start_line ? `from line ${item.start_line}` : ""].filter(Boolean).join(" · ");
    parts.push(`===== ${label || "(no path)"}${res.ok ? "" : " — FAILED"} =====\n${text}`);
  }
  const skipped = items.length > READ_BATCH_MAX ? `\n(${items.length - READ_BATCH_MAX} more files were not read: at most ${READ_BATCH_MAX} per call.)` : "";
  return { ok: okCount > 0, output: parts.join("\n\n") + skipped };
}

async function read_one(args: any): Promise<ToolResult> {
  if (typeof args.path !== "string" || !args.path.trim()) return { ok: false, output: `read_file needs "path" (a workspace-relative FILE path). Example: ${TOOL_EXAMPLES.read_file}` };
  const abs = resolveWorkspacePath(args.path);
  const stat = await fs.stat(abs).catch(() => null);
  if (stat?.isDirectory()) {
    // A very common model mistake: return the listing so the step is not wasted.
    const listing = await list_files({ dir: args.path, depth: 1 });
    return { ok: true, output: `"${args.path}" is a DIRECTORY, not a file — read_file only reads files. Use list_files for folders. Its contents:\n${listing.output}\nNow call read_file on one of these files.` };
  }
  if (args.version !== undefined && !["editor", "saved"].includes(args.version)) return { ok: false, output: 'version must be "editor" or "saved".' };
  const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (doc && !doc.isDirty) rememberClean(doc);
  const useEditor = !!doc?.isDirty && args.version !== "saved";
  if ((!stat || !stat.isFile()) && !useEditor) return { ok: false, output: `File not found on disk: ${args.path}.${await suggestPaths(args.path)}` };
  if (BINARY_EXT.test(abs)) return { ok: false, output: `${args.path} is a binary file and cannot be read as text.` };
  if (!useEditor && stat && stat.size > MAX_FILE_BYTES) return { ok: false, output: "File too large (>2MB). Use search_files to find the relevant lines, then read_file with start_line/end_line." };
  const bytes = useEditor ? null : await fs.readFile(abs);
  const text = useEditor ? doc!.getText() : bytes!.toString("utf8");
  if (bytes && !Buffer.from(text, "utf8").equals(bytes)) return { ok: false, output: `${args.path} is not valid UTF-8 text; cannot safely read or edit it with this tool.` };
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) return { ok: false, output: "File too large (>2MB). Use a smaller file." };
  if (text.includes("\0")) return { ok: false, output: `${args.path} looks like a binary file and cannot be read as text.` };
  let versionNote = "";
  if (doc?.isDirty) {
    const saved = stat?.isFile() && stat.size <= MAX_FILE_BYTES ? await fs.readFile(abs, "utf8").catch(() => null) : null;
    // Ignoring whitespace can identify a textual difference, but not whether it is semantically safe.
    const whitespace = saved !== null && saved !== doc.getText() && saved.replace(/\s/g, "") === doc.getText().replace(/\s/g, "");
    versionNote = useEditor
      ? `[UNSAVED editor version. The saved disk version may differ${saved === null ? " or be absent" : ""}. To read it, call read_file with version:"saved". Read the editor again before saving or editing if it changes.]`
      : `[SAVED disk version. There are unsaved changes in the editor; use version:"editor" to inspect them before editing or saving.]`;
    if (whitespace) versionNote += " [The text differs only in whitespace characters; this can still change code or string values, so do not discard either version.]";
  }
  rememberSeen(abs, text);
  const rel = toWorkspaceRelative(abs);
  const lines = text.split(/\r?\n/);
  const total = lines.length;
  let symbols: CodeSymbol[] | null = null;
  const syms = () => { if (!symbols) { try { symbols = extractSymbols(rel, text); } catch { symbols = []; } } return symbols; };
  const ctx = parseContextArgs(args);
  const before = ctx?.before ?? 0, after = ctx?.after ?? 0;
  let ranged = args.start_line !== undefined || args.end_line !== undefined;
  let start = Math.max(1, Math.floor(Number(args.start_line ?? 1)) || 1);
  if (start > total) return { ok: false, output: `start_line ${start} is past the end of ${args.path} (${total} lines).` };
  let end: number;
  let what = "";

  const symbolArg = typeof args.symbol === "string" ? args.symbol.trim().replace(/\(\)$/, "") : "";
  if (symbolArg) {
    // A named function / class / method / component / section: its whole definition.
    const parts = symbolArg.split(/\.|::|#/).filter(Boolean);
    const name = parts[parts.length - 1], container = parts.length > 1 ? parts[parts.length - 2] : "";
    const all = syms();
    const exact = all.filter((x) => x.name === symbolArg || (x.name === name && (!container || x.container === container)));
    const loose = exact.length ? exact : all.filter((x) => x.name.toLowerCase() === name.toLowerCase());
    const found = loose.length ? loose : all.filter((x) => x.name.toLowerCase().includes(name.toLowerCase()));
    if (!found.length) {
      const list = formatOutline(all, 1, 80);
      return { ok: false, output: `No definition named "${symbolArg}" in ${rel}.${list ? ` Definitions in this file:\n${list}` : " The file has no recognizable definitions — use search_files or a line range."}` };
    }
    // Prefer functions/classes over variables and the smallest exact match.
    const pick = found.slice().sort((a, b) => Number(a.kind === "variable") - Number(b.kind === "variable"))[0];
    start = withLeadingDocs(lines, pick.line) - before;
    end = pick.endLine + after;
    ranged = true;
    what = `${symbolName(pick)} (lines ${pick.line}-${pick.endLine})${found.length > 1 ? `. Also named like this: ${found.filter((x) => x !== pick).slice(0, 5).map((x) => `${symbolName(x)} ${x.line}-${x.endLine}`).join(", ")}` : ""}`;
  } else if (ctx?.expand === "file") {
    start = 1; end = total; ranged = true; what = "whole file";
  } else if (ctx?.expand) {
    // The whole function / class around a line ("expand" from a search hit).
    const at = start, atEnd = args.end_line !== undefined ? Math.max(at, Math.floor(Number(args.end_line)) || at) : at;
    const sym = enclosingFor(syms(), at, atEnd, ctx.expand);
    if (sym) {
      start = withLeadingDocs(lines, sym.line) - before; end = Math.max(sym.endLine, atEnd) + after;
      what = `${symbolName(sym)} (lines ${sym.line}-${sym.endLine}), the ${ctx.expand} around line ${at}`;
    } else {
      const pad = Math.max(before, after, 20);
      start = at - Math.max(before, pad); end = atEnd + Math.max(after, pad);
      what = `no enclosing ${ctx.expand} at line ${at} — showing ±${pad} lines`;
    }
    ranged = true;
  } else if (ctx && (before || after)) {
    // N lines before and after a line (or a range).
    const at = start, atEnd = args.end_line !== undefined ? Math.max(at, Math.floor(Number(args.end_line)) || at) : at;
    start = at - before; end = atEnd + after; ranged = true;
    what = `${before} line${before === 1 ? "" : "s"} before and ${after} after line${atEnd > at ? `s ${at}-${atEnd}` : ` ${at}`}`;
  } else if (args.end_line !== undefined) end = Math.floor(Number(args.end_line));
  else if (ranged) end = start + DEFAULT_READ_LINES - 1;
  else end = total <= WHOLE_FILE_LINES ? total : DEFAULT_READ_LINES;
  start = Math.max(1, start);
  if (!Number.isFinite(end) || end < start) end = start + DEFAULT_READ_LINES - 1;
  end = Math.min(total, end);

  // Any interval the model asks for, up to the output budget; a cut says where to continue.
  const sha = crypto.createHash("sha256").update(text).digest("hex");
  const head = `File: ${rel} (lines ${start}-${end} of ${total})${what ? `\nShowing: ${what}` : ""}${versionNote ? `\n${versionNote}` : ""}\nSHA-256: ${sha}\n`;
  const budget = { left: OUTPUT_BUDGET - head.length };
  const shown = renderRange(lines, { start, end }, budget);
  let footer = "";
  if (shown.cutAt) {
    footer = `\n[Output limit reached at line ${shown.cutAt - 1} (about ${Math.round(OUTPUT_BUDGET / 1000)}k characters per read). Continue with {"path":"${rel}","start_line":${shown.cutAt},"end_line":${end}${args.version ? `,"version":"${args.version}"` : ""}}.]`;
  } else if (end < total) {
    let rest = "";
    try { rest = formatOutline(syms(), end + 1); } catch { /* fall back below */ }
    if (!rest) rest = outline(lines, end);
    footer = `\n[Showing lines ${start}-${end} of ${total}. ${total - end} more lines. Request another range with start_line/end_line only if you need it.]` +
      (rest ? `\nOutline of lines after ${end}:\n${rest}` : "");
  }
  return { ok: true, output: `${head}${shown.text}${footer}` };
}

/** Collect workspace files (bounded) for path suggestions and the environment tree. */
async function walkFiles(limit = 8000): Promise<string[]> {
  const root = getWorkspaceRoot();
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    if (out.length >= limit) return;
    let entries: import("fs").Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.length >= limit) return;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        await walk(path.join(dir, ent.name));
      } else if (ent.isFile()) out.push(toWorkspaceRelative(path.join(dir, ent.name)));
    }
  };
  await walk(root);
  return out;
}

/** "Did you mean" hints for a missing path: same file name elsewhere, or similar names. */
async function suggestPaths(requested: string): Promise<string> {
  try {
    const base = path.basename(String(requested)).toLowerCase();
    if (!base) return "";
    const stem = base.replace(/\.[^.]+$/, "");
    const files = await walkFiles();
    const exact = files.filter((f) => path.basename(f).toLowerCase() === base);
    const similar = exact.length ? [] : files.filter((f) => path.basename(f).toLowerCase().replace(/\.[^.]+$/, "") === stem || (stem.length >= 4 && path.basename(f).toLowerCase().includes(stem)));
    const picks = [...exact, ...similar].slice(0, 8);
    return picks.length ? ` Did you mean: ${picks.join(", ")}?` : " Check the project tree in <environment> or use search_files/list_files to locate it — do not guess paths.";
  } catch { return ""; }
}

/** Compact project tree for the system prompt's environment section. */
export async function buildProjectTree(maxEntries = 150, maxDepth = 2): Promise<string> {
  const root = getWorkspaceRoot();
  const lines: string[] = [];
  let truncated = false;
  const walk = async (dir: string, depth: number, indent: string): Promise<void> => {
    let entries: import("fs").Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries = entries.filter((e) => !(e.isDirectory() && (IGNORE_DIRS.has(e.name) || e.name.startsWith("."))));
    entries.sort((a, b) => (Number(b.isDirectory()) - Number(a.isDirectory())) || a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (lines.length >= maxEntries) { truncated = true; return; }
      if (ent.isDirectory()) {
        if (depth >= maxDepth) {
          let count = 0;
          try { count = (await fs.readdir(path.join(dir, ent.name))).length; } catch { /* ignore */ }
          lines.push(`${indent}${ent.name}/ (${count} entries)`);
        } else {
          lines.push(`${indent}${ent.name}/`);
          await walk(path.join(dir, ent.name), depth + 1, indent + "  ");
        }
      } else lines.push(`${indent}${ent.name}`);
    }
  };
  await walk(root, 1, "");
  return lines.join("\n") + (truncated ? `\n… (tree truncated at ${maxEntries} entries; use list_files for more)` : "");
}

/**
 * Normalize edit_file args. Models sometimes send a single `diff` field using
 * conflict-style markers: `<<<<<<< SEARCH` / `=======` / `>>>>>>> label`.
 */
export function parseEditParts(raw: any): { target: string; replacement: string } {
  if (raw && typeof raw.target === "string" && typeof raw.replacement === "string") {
    return { target: raw.target, replacement: raw.replacement };
  }
  const d = raw && typeof raw.diff === "string" ? raw.diff : "";
  if (!d) {
    return {
      target: typeof raw?.target === "string" ? raw.target : "",
      replacement: typeof raw?.replacement === "string" ? raw.replacement : "",
    };
  }
  // <<<<<<< SEARCH\n<old>\n=======\n<new>\n>>>>>>> label
  const conflict = d.match(/^<<<<<<<[^\n]*\n([\s\S]*?)\n?=======\n?([\s\S]*?)\n?>>>>>>>[^\n]*$/);
  if (conflict) return { target: conflict[1], replacement: conflict[2] };
  // SEARCH/REPLACE blocks without labels
  const sr = d.match(/<<<\s*SEARCH\s*\n([\s\S]*?)\n?={3,}\n?([\s\S]*?)(?:\n?>>>\s*REPLACE)?$/);
  if (sr) return { target: sr[1], replacement: sr[2] };
  // Plain ======= split
  const idx = d.search(/\n?={3,}\n?/);
  if (idx !== -1) {
    const sep = d.slice(idx).match(/^\n?={3,}\n?/)?.[0] ?? "\n";
    return { target: d.slice(0, idx), replacement: d.slice(idx + sep.length) };
  }
  return { target: d, replacement: "" };
}

/** One candidate's context at a time; indices are always recalculated from the current file. */
function describeEditCandidates(text: string, target: string, from: number, until: number, candidate = 1): string {
  const matches: number[] = []; let at = from;
  while (true) {
    const index = text.indexOf(target, at);
    if (index < 0 || index + target.length > until) break;
    matches.push(index); at = index + 1;
  }
  if (candidate > matches.length) return `Candidate ${candidate} is outside the ${matches.length} current matches.`;
  const index = matches[candidate - 1];
  const lines = text.split(/\r?\n/); const line = text.slice(0, index).split("\n").length;
  const linesList = matches.slice(0, 100).map((pos, i) => `${i + 1}:L${text.slice(0, pos).split("\n").length}`).join(", ");
  const start = Math.max(0, line - 2);
  const context = lines.slice(start, Math.min(lines.length, line + 1))
    .map((value, offset) => `${start + offset + 1}: ${value.slice(0, 180)}`).join("\n");
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  return `${matches.length} matches (${linesList}${matches.length > 100 ? ", additional matches omitted" : ""}). Candidate ${candidate} at line ${line}:\n${context}\nSHA-256: ${hash}\nUse find_edit_match with candidate ${candidate + 1} and expected_sha256 to inspect the next match. Re-read and edit with exact unique context or a hash-verified range.`;
}
async function find_edit_match(args: any): Promise<ToolResult> {
  if (typeof args.target !== "string" || !args.target || args.target.length > 20000) return { ok: false, output: "A non-empty exact target of at most 20000 characters is required." };
  const candidate = args.candidate === undefined ? 1 : args.candidate;
  if (!Number.isInteger(candidate) || candidate < 1) return { ok: false, output: "candidate must be a positive integer." };
  const abs = resolveWorkspacePath(args.path);
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) return { ok: false, output: "File not found or too large (>2MB)." };
  const opened = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (opened?.isDirty) return { ok: false, output: "File has unsaved editor changes. Save or revert before inspecting." };
  const text = await fs.readFile(abs, "utf8");
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  if (args.expected_sha256 !== undefined && args.expected_sha256 !== hash) return { ok: false, output: "File changed since previous candidate (SHA-256 mismatch); start again." };
  return { ok: true, output: describeEditCandidates(text, args.target, 0, text.length, candidate) };
}

/** Locate `target` ignoring indentation/trailing whitespace; returns the 1-based line span when unique. */
function looseLineMatch(text: string, target: string): { start: number; end: number; count: number } | null {
  const fileLines = text.split(/\r?\n/).map((l) => l.trim());
  const want = target.split(/\r?\n/).map((l) => l.trim());
  while (want.length && !want[0]) want.shift();
  while (want.length && !want[want.length - 1]) want.pop();
  if (!want.length) return null;
  let found = -1; let count = 0;
  for (let i = 0; i + want.length <= fileLines.length; i++) {
    let ok = true;
    for (let j = 0; j < want.length; j++) if (fileLines[i + j] !== want[j]) { ok = false; break; }
    if (ok) { count++; if (found < 0) found = i; }
  }
  return found < 0 ? null : { start: found + 1, end: found + want.length, count };
}

/** Replace a clean existing document through VS Code, without writing behind its editor buffer. */
async function saveEditorText(abs: string, expected: string, next: string): Promise<ToolResult | null> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  // Opening a document and reading the disk are asynchronous: recheck both immediately before
  // applying. VS Code still owns conflict detection if another process races us after this check.
  const disk = await fs.readFile(abs, "utf8").catch(() => null);
  if (doc.isDirty || doc.getText() !== expected || disk !== expected) {
    return { ok: false, output: "Editor or file changed since read; no edit was applied. Preserve your changes, resolve any VS Code conflict, then save and re-read before editing." };
  }
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), next);
  if (!await vscode.workspace.applyEdit(edit)) return { ok: false, output: "VS Code could not apply the edit; check the file before retrying." };
  // Someone may have typed during applyEdit. Do not save or discard their work.
  if (doc.getText() !== next) {
    return { ok: false, output: "The editor changed while applying the edit. Changes may be unsaved; review and save them before Kairo retries." };
  }
  try {
    if (!await doc.save() || doc.isDirty) {
      return { ok: false, output: "VS Code could not safely save the edit, or new unsaved changes appeared. Review and resolve the editor's save conflict; the edit may remain in the editor. Do not overwrite either version blindly." };
    }
  } catch (e: any) {
    return { ok: false, output: `VS Code could not save the edit (${String(e?.message || e)}). The edit may remain in the editor; review and resolve the conflict before retrying.` };
  }
  return null;
}

async function edit_file(args: any): Promise<ToolResult> {
  if (typeof args.path !== "string" || !args.path.trim()) return { ok: false, output: `edit_file needs "path", "target" and "replacement". Example: ${TOOL_EXAMPLES.edit_file}` };
  const abs = resolveWorkspacePath(args.path);
  const dirStat = await fs.stat(abs).catch(() => null);
  if (dirStat?.isDirectory()) return { ok: false, output: `"${args.path}" is a directory. edit_file needs a file path.` };
  let { target, replacement } = parseEditParts(args);
  const opened = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (opened?.isDirty) return { ok: false, output: "File has unsaved editor changes. Save or revert them before editing." };
  if (!target && !replacement) return { ok: false, output: "target/diff must be non-empty" };
  if (!target) return { ok: false, output: "Could not find SEARCH/target block to replace" };
  let text: string;
  try {
    text = await fs.readFile(abs, "utf8");
  } catch {
    return { ok: false, output: `File not found: ${args.path}` };
  }
  const hasRange = args.start_line !== undefined || args.end_line !== undefined || args.expected_sha256 !== undefined;
  let from = 0, until = text.length;
  if (hasRange) {
    if (!Number.isInteger(args.start_line) || !Number.isInteger(args.end_line) || args.start_line < 1 || args.end_line < args.start_line || !/^[a-f0-9]{64}$/.test(String(args.expected_sha256 || ""))) {
      return { ok: false, output: "Range edit requires valid 1-based start_line, end_line and expected_sha256 from a fresh read_file." };
    }
    const actualHash = crypto.createHash("sha256").update(text).digest("hex");
    if (actualHash !== args.expected_sha256) return { ok: false, output: "File changed since it was read (SHA-256 mismatch); re-read it before editing." };
    const starts = [0]; for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
    if (args.start_line > starts.length || args.end_line > starts.length) return { ok: false, output: "Line range is outside the current file; re-read before editing." };
    from = starts[args.start_line - 1]; until = args.end_line < starts.length ? starts[args.end_line] : text.length;
  }
  // Windows files use CRLF while models write LF: match in the file's own line-ending style.
  if (text.includes("\r\n") && !target.includes("\r\n")) {
    target = target.replace(/\n/g, "\r\n");
    replacement = replacement.replace(/\r?\n/g, "\r\n");
  }
  let first = text.indexOf(target, from);
  // Models often paste read_file output including the "12\t" line-number prefixes.
  if (first === -1) {
    const lines = target.split(/\r?\n/);
    const prefixed = lines.filter((l) => l.length).every((l) => /^\s*\d+\t/.test(l));
    if (prefixed && lines.some((l) => l.length)) {
      const eol = target.includes("\r\n") ? "\r\n" : "\n";
      const stripped = lines.map((l) => l.replace(/^\s*\d+\t/, "")).join(eol);
      const strippedIdx = text.indexOf(stripped, from);
      if (strippedIdx !== -1) {
        const replLines = replacement.split(/\r?\n/);
        if (replLines.filter((l) => l.length).every((l) => /^\s*\d+\t/.test(l))) replacement = replLines.map((l) => l.replace(/^\s*\d+\t/, "")).join(eol);
        target = stripped; first = strippedIdx;
      }
    }
  }
  if (first === -1 || first + target.length > until) {
    const loose = looseLineMatch(text.slice(from, until), target);
    if (loose) {
      const offsetLine = text.slice(0, from).split("\n").length - 1;
      const all = text.split(/\r?\n/);
      const s0 = loose.start + offsetLine, e0 = loose.end + offsetLine;
      const actual = all.slice(s0 - 1, e0).join("\n");
      return { ok: false, output: `target not found exactly — whitespace/indentation differs. A ${loose.count > 1 ? `non-unique (${loose.count} matches) ` : ""}whitespace-insensitive match is at lines ${s0}-${e0}. Retry with target copied exactly from the file:\n${actual.slice(0, 4000)}` };
    }
    // The model's copy is off by more than whitespace: show the closest block so it can retry in one go.
    const region = text.slice(from, until).split(/\r?\n/);
    const offsetLine = text.slice(0, from).split("\n").length - 1;
    const close = fuzzyBlock(region, target, 1)[0];
    if (close) {
      const all = text.split(/\r?\n/);
      const s0 = close.start + offsetLine, e0 = Math.min(close.end + offsetLine, s0 + 60);
      const actual = all.slice(s0 - 1, e0).map((l, i) => `${s0 + i}\t${l}`).join("\n");
      return { ok: false, output: `target not found exactly. The closest block is lines ${s0}-${e0} (${Math.round(close.score * 100)}% of the target's lines match) — the file's current text there:\n${actual.slice(0, 5000)}\nRetry with target copied from this text (without the line-number prefixes), or re-read the file if this is not the right place.` };
    }
    const elsewhere = hasRange ? null : await codeIntel?.locateElsewhere(abs, target).catch(() => null);
    if (elsewhere) return { ok: false, output: `target not found in ${toWorkspaceRelative(abs)}. ${elsewhere}` };
    return { ok: false, output: "target not found in the selected file/range — re-read the relevant lines and copy the target exactly (no line-number prefixes)." };
  }
  const second = text.indexOf(target, first + 1);
  if (second !== -1 && second + target.length <= until) return { ok: false, output: `target is not unique. ${describeEditCandidates(text, target, 0, text.length)}` };
  const next = text.slice(0, first) + replacement + text.slice(first + target.length);
  // Only the target is replaced, so edits made since Kairo's last read are kept — but say so.
  const seen = seenMap().get(abs);
  const changedSinceRead = seen !== undefined && seen !== sha(text);
  return observedWrite(abs, "edit_file", Buffer.from(text, "utf8"), async () => {
    const failure = await saveEditorText(abs, text, next);
    if (failure) { forgetSeen(abs); return failure; }
    return { ok: true, output: `Edited ${toWorkspaceRelative(abs)} (${target.length} → ${replacement.length} chars)${changedSinceRead ? ". Note: this file was changed (probably by the user) after you last read it; their changes were kept. Re-read it before further edits." : ""}` };
  });
}

async function write_file(args: any, draftBaseline?: string | null): Promise<ToolResult> {
  if (typeof args.path !== "string" || !args.path.trim()) return { ok: false, output: `write_file needs "path" and "content". Example: ${TOOL_EXAMPLES.write_file}` };
  if (typeof args.content !== "string") return { ok: false, output: `write_file needs "content" as a string with the complete file. Example: ${TOOL_EXAMPLES.write_file}` };
  const abs = resolveWorkspacePath(args.path);
  if ((await fs.stat(abs).catch(() => null))?.isDirectory()) return { ok: false, output: `"${args.path}" is an existing directory; give a file path.` };
  const content: string = args.content ?? "";
  const opened = vscode.workspace.textDocuments.find(d => d.uri.fsPath === abs);
  if (opened?.isDirty) return { ok: false, output: "File has unsaved editor changes. Save or revert them before writing." };
  // Overwriting an existing file replaces everything, so never do it blind: the model must have
  // seen the current version, or edits made since then (usually the user's) would be lost.
  let existing: Buffer | null;
  try { existing = await fs.readFile(abs); }
  catch (e: any) { if (e?.code === "ENOENT") existing = null; else throw e; }
  if (draftBaseline !== undefined && (existing ? sha(existing) : null) !== draftBaseline) return { ok: false, output: "The saved file changed while applying the draft. The draft was not applied; compare both versions and resolve the conflict." };
  if (existing !== null) {
    const seen = seenMap().get(abs);
    if (seen === undefined) return { ok: false, output: `${toWorkspaceRelative(abs)} already exists. Read it first (read_file), then use edit_file for changes — write_file would replace the whole file.` };
    if (seen !== sha(existing)) return { ok: false, output: `${toWorkspaceRelative(abs)} changed after you last read it (probably edited by the user). Re-read it and keep their changes; prefer edit_file.` };
  }
  return observedWrite(abs, "write_file", existing, async () => {
    if (existing !== null) {
      // Never write behind an open editor: it can produce VS Code's "content is newer" conflict.
      const failure = await saveEditorText(abs, existing.toString("utf8"), content);
      if (failure) { forgetSeen(abs); return failure; }
    } else {
      // A new file must not overwrite something created while this request was in progress.
      if (vscode.workspace.textDocuments.some(d => d.uri.fsPath === abs)) return { ok: false, output: "This new path is already open in the editor. Resolve and save it there before retrying." };
      await fs.mkdir(path.dirname(abs), { recursive: true });
      try { await fs.writeFile(abs, content, { encoding: "utf8", flag: "wx" }); }
      catch (e: any) {
        if (e?.code === "EEXIST") return { ok: false, output: "File appeared during creation; it was not overwritten. Re-read it before editing." };
        throw e;
      }
    }
    return { ok: true, output: `Wrote ${toWorkspaceRelative(abs)} (${content.length} chars)` };
  });
}

async function list_files(args: any): Promise<ToolResult> {
  const root = getWorkspaceRoot();
  const dirArg = typeof args.dir === "string" && args.dir.trim() && args.dir.trim() !== "." && args.dir.trim() !== "/" ? args.dir.trim() : "";
  const startDir = dirArg ? resolveWorkspacePath(dirArg) : root;
  const st = await fs.stat(startDir).catch(() => null);
  if (!st) return { ok: false, output: `Directory not found: ${dirArg}.${await suggestPaths(dirArg)}` };
  if (st.isFile()) return { ok: false, output: `"${dirArg}" is a FILE, not a directory. Use read_file to read it.` };
  const maxDepth = Math.min(8, Math.max(1, Math.floor(Number(args.depth ?? 3)) || 3));
  const results: string[] = [];
  // Inside node_modules (or dist…) on purpose: show a package's dist/ and build/ folders too.
  const deep = !!dirArg && insideSkippedDir(toWorkspaceRelative(startDir));
  const skipDir = (name: string) => (deep ? ALWAYS_SKIP.has(name) : IGNORE_DIRS.has(name));
  let truncated = false;

  const walk = async (dir: string, depth: number, relBase: string): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: import("fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= MAX_LIST) { truncated = true; return; }
      if (ent.name.startsWith(".") && ent.name !== ".env.example") {
        if (ent.isDirectory()) continue;
      }
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (skipDir(ent.name)) continue;
        results.push(`${rel}/`);
        await walk(path.join(dir, ent.name), depth + 1, rel);
      } else if (ent.isSymbolicLink() && (await fs.stat(path.join(dir, ent.name)).catch(() => null))?.isDirectory()) {
        // pnpm links packages: show the folder, list it by name to look inside (links are not followed, no loops).
        if (!skipDir(ent.name)) results.push(`${rel}/ (link)`);
      } else {
        results.push(rel);
      }
    }
  };

  await walk(startDir, 1, dirArg ? toWorkspaceRelative(startDir) : "");
  const suffix = truncated ? `\n…[capped at ${MAX_LIST} entries; list a subdirectory or lower depth for the rest]` : "";
  return { ok: true, output: (results.join("\n") || "(empty directory)") + suffix };
}

function globToRegex(glob: string): RegExp {
  // Supports *, ?, and {a,b} alternatives; matched against the file name (or the relative path if the glob has a slash).
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") { if (glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; } else re += "[^/]*"; }
    else if (c === "?") re += ".";
    else if (c === "{") { const close = glob.indexOf("}", i); if (close > i) { re += "(?:" + glob.slice(i + 1, close).split(",").map(p => p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|") + ")"; i = close; } else re += "\\{"; }
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

/**
 * search_files without the code index (it is still building, or there is no workspace service):
 * ripgrep first (VS Code's bundled binary), then a Node walk as the last resort.
 */
async function search_files(args: any): Promise<ToolResult> {
  const root = getWorkspaceRoot();
  const query: string = typeof args.query === "string" ? args.query : args.query == null ? "" : String(args.query);
  if (!query) return { ok: false, output: `search_files needs "query". Example: ${TOOL_EXAMPLES.search_files}` };
  const caseSensitive = args.case_sensitive === true;
  const regex = args.regex === true;
  if (regex) { try { new RegExp(query); } catch (e: any) { return { ok: false, output: `Invalid regex: ${e?.message || e}. Fix it or search literally (regex:false).` }; } }
  const globRaw = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : "";
  const dirArg = typeof args.dir === "string" && args.dir.trim() && args.dir.trim() !== "." ? args.dir.trim() : "";
  const startDir = dirArg ? resolveWorkspacePath(dirArg) : root;
  const st = await fs.stat(startDir).catch(() => null);
  if (!st) return { ok: false, output: `Directory not found: ${dirArg}` };
  const target = dirArg ? toWorkspaceRelative(startDir) : "";
  const maxHits = Math.min(200, Math.max(1, Number(args.max_results) || MAX_SEARCH));
  const multiLine = !regex && query.trim().includes("\n");

  let res: { hits: Hit[]; total: number; files: number; moreFiles: string[]; scanned: number; capped?: boolean; mode: GrepMode } | null = null;
  if (!multiLine) {
    const rg = await ripgrepSearch(root, { query, regex, caseSensitive, target, glob: globRaw, maxHits }, (vscode as any).env?.appRoot);
    if (rg) res = { ...rg, mode: regex ? "regex" : "exact" };
  }
  if (!res) res = await walkSearch(root, startDir, st.isFile(), { query, regex, caseSensitive, globRaw, maxHits, multiLine });

  const where = `${dirArg ? ` in ${dirArg}` : ""}${globRaw ? ` (glob ${globRaw})` : ""}`;
  if (!res.total) {
    const hint = regex ? "" : multiLine ? " Search one distinctive line of it instead." : query.trim().includes(" ") ? " Try a shorter, more distinctive query (e.g. just the identifier)." : "";
    return { ok: true, output: `No matches for ${JSON.stringify(query.length > 200 ? query.slice(0, 200) + "…" : query)}${where}${res.scanned ? `; scanned ${res.scanned} files` : ""}.${hint}` };
  }
  const symCache = new Map<string, any[]>();
  const disk = {
    content: async (rel: string) => {
      try { const text = await fs.readFile(path.join(root, rel), "utf8"); return { text, starts: lineStarts(text) }; } catch { return null; }
    },
    symbols: (rel: string, text: string) => { let v = symCache.get(rel); if (!v) symCache.set(rel, (v = extractSymbols(rel, text))); return v; },
  };
  let out = await formatGrep(disk, { ...res, timedOut: false }, query, where, parseContextArgs(args));
  if (res.capped) out += `\n[search stopped early — narrow with dir or glob]`;
  return { ok: true, output: out };
}

/** The last-resort scan: walks the workspace in Node (skip folders, binaries, lockfiles). */
async function walkSearch(root: string, start: string, single: boolean, o: { query: string; regex: boolean; caseSensitive: boolean; globRaw: string; maxHits: number; multiLine: boolean }) {
  const flags = o.caseSensitive ? "" : "i";
  const lineRe = o.regex ? new RegExp(o.query, flags) : null;
  const needle = o.caseSensitive ? o.query : o.query.toLowerCase();
  const spanRe = o.multiLine ? wsPattern(o.query, o.caseSensitive) : null;
  const globRe = o.globRaw ? globToRegex(o.globRaw) : null;
  const globOnPath = o.globRaw.includes("/");
  const hits: Hit[] = [];
  const moreFiles: string[] = [];
  const withHits = new Set<string>();
  let total = 0, scanned = 0, capped = false;

  const scanFile = async (full: string) => {
    if (BINARY_EXT.test(full)) return;
    scanned++;
    try {
      const stat = await fs.stat(full);
      if (stat.size > MAX_FILE_BYTES) return;
      const text = await fs.readFile(full, "utf8");
      if (text.includes("\0")) return;
      const rel = toWorkspaceRelative(full);
      const found: Hit[] = [];
      if (spanRe) {
        const starts = lineStarts(text);
        for (const sp of findSpans(text, starts, spanRe, 50)) found.push({ rel, line: sp.start, endLine: sp.end, text: lineText(text, starts, sp.start).trim().slice(0, 220) });
      } else {
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && found.length < 500; i++) {
          const ok = lineRe ? lineRe.test(lines[i]) : (o.caseSensitive ? lines[i] : lines[i].toLowerCase()).includes(needle);
          if (ok) found.push({ rel, line: i + 1, endLine: i + 1, text: lines[i].trim().slice(0, 220) });
        }
      }
      if (!found.length) return;
      withHits.add(rel);
      total += found.length;
      if (hits.length < o.maxHits) hits.push(...found.slice(0, o.maxHits - hits.length));
      else if (moreFiles.length < 30) moreFiles.push(rel);
      if (total >= 5000) capped = true;
    } catch {
      /* skip unreadable */
    }
  };

  const deep = insideSkippedDir(toWorkspaceRelative(start));
  const walk = async (dir: string): Promise<void> => {
    if (capped || scanned > 20000) { capped = true; return; }
    let entries: import("fs").Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (capped) return;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (deep ? ALWAYS_SKIP.has(ent.name) : IGNORE_DIRS.has(ent.name) || SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        await walk(full);
      } else if (ent.isFile()) {
        if (globRe && !globRe.test(globOnPath ? toWorkspaceRelative(full) : ent.name)) continue;
        if (/\.min\.(js|css)$|(?:^|[\\/])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i.test(full)) continue;
        await scanFile(full);
      }
    }
  };
  if (single) await scanFile(start); else await walk(start);
  void root;
  return { hits, total, files: withHits.size, moreFiles, scanned, capped, mode: (spanRe ? "whitespace" : o.regex ? "regex" : "exact") as GrepMode };
}

async function run_command(args: any, signal?: AbortSignal, onOutput?: (chunk: string) => void, runId?: string): Promise<ToolResult> {
  const command: string = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) return { ok: false, output: "run_command needs \"command\"." };
  const res = await runShell(command, { cwd: getWorkspaceRoot(), signal, onOutput, id: runId });
  return { ok: res.ok, output: res.output, ...(res.userStopped ? { userStopped: true } : {}) };
}

/** GET {gateway}/api/memory?id=&query= — gateway token-saver snapshots. */
async function recall_memory(args: any, gatewayUrl: string): Promise<ToolResult> {
  const base = (gatewayUrl || "http://localhost:4000").replace(/\/+$/, "");
  const fullFileQuery = /^file:file_[a-f0-9]{32}\s+all$/i.test(String(args.query || "").trim());
  const qs = new URLSearchParams();
  if (args.id) qs.set("id", String(args.id));
  if (args.query) qs.set("query", String(args.query));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  try {
    const res = await fetch(`${base}/api/memory${suffix}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) {
      return {
        ok: false,
        output:
          "GET /api/memory not found on the gateway (404). " +
          "Add the route in src/routes/admin.js — see memory-route-snippet.js.",
      };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, output: `Gateway /api/memory ${res.status}: ${body.slice(0, 400)}` };
    }
    const data = await res.json();
    const entries = Array.isArray(data?.entries) ? data.entries : Array.isArray(data) ? data : [data];
    if (!entries.length) {
      return { ok: true, output: "No archived memory entries matched." };
    }
    if (fullFileQuery) {
      const file = entries.find((entry: any) => entry?.fullText === true && typeof entry.content === "string");
      if (file) {
        const label = `[Full file: ${String(file.filename || "indexed file")}; ${Number(file.totalLines) || 0} lines]\n`;
        return { ok: true, output: label + file.content };
      }
    }
    // Compact JSON for the model (cap payload)
    let out = JSON.stringify({ entries }, null, 2);
    // Image descriptions and numbered notes must remain complete and valid JSON.
    if (out.length > 20_000 && !String(args.id || "").startsWith("image_")) out = out.slice(0, 20_000) + "\n…[truncated]";
    return { ok: true, output: out };
  } catch (e: any) {
    return {
      ok: false,
      output: `recall_memory failed: ${e?.message ?? e}. Is the gateway running at ${base}?`,
    };
  }
}

/** Clean a model-supplied path: quotes, "./", root-relative "/src/x", or a leading workspace-folder name. */
export function cleanToolPath(p: unknown): unknown {
  if (typeof p !== "string") return p;
  let v = p.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!v) return v;
  let root: string;
  try { root = getWorkspaceRoot(); } catch { return v; }
  if (path.isAbsolute(v)) {
    const rel = path.relative(root, v);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
    if (/^[\\/]/.test(v) && !fsSync.existsSync(v)) v = v.replace(/^[\\/]+/, "");
    else return v;
  }
  v = v.replace(/^\.[\\/]/, "");
  const first = v.split(/[\\/]/)[0];
  if (first && first === path.basename(root) && !fsSync.existsSync(path.join(root, v))) {
    const rest = v.slice(first.length).replace(/^[\\/]+/, "");
    if (!rest || fsSync.existsSync(path.join(root, rest))) v = rest || ".";
  }
  return v;
}

const REQUIRED: Record<string, string[]> = Object.fromEntries(TOOL_DEFS.map((t) => [t.function.name, t.function.parameters.required || []]));

/**
 * Prepare a raw tool call: canonical name, parsed + repaired + normalized arguments.
 * Returns an error string the model can act on when the call cannot be repaired.
 */
export function prepareToolCall(name: string, rawArgs: string): { name: string; args: any; error?: string } {
  const canonical = canonicalToolName(name);
  if (!REQUIRED[canonical]) {
    return { name: canonical, args: {}, error: `Unknown tool "${name}". Available tools: ${TOOL_DEFS.map((t) => t.function.name).join(", ")}. Use one of these exact names.` };
  }
  const parsed = parseToolArgs(rawArgs);
  if (!parsed.ok) {
    return { name: canonical, args: {}, error: `Invalid JSON arguments for ${canonical} (${parsed.error}). Send a single JSON object${TOOL_EXAMPLES[canonical] ? `, e.g. ${TOOL_EXAMPLES[canonical]}` : ""}.` };
  }
  const { args } = normalizeToolArgs(canonical, parsed.value);
  for (const key of ["path", "dir"]) if (key in args) args[key] = cleanToolPath(args[key]);
  const missing = (REQUIRED[canonical] || []).filter((k) => args[k] === undefined || args[k] === null || (k !== "replacement" && k !== "content" && args[k] === ""));
  // edit_file also accepts a legacy single `diff` field.
  if (canonical === "edit_file" && typeof args.diff === "string" && missing.every((k) => k === "target" || k === "replacement")) return { name: canonical, args };
  if (missing.length) {
    const props = Object.keys(TOOL_DEFS.find((t) => t.function.name === canonical)!.function.parameters.properties);
    return { name: canonical, args, error: `${canonical} is missing required parameter(s): ${missing.join(", ")}. Valid parameters: ${props.join(", ")}.${TOOL_EXAMPLES[canonical] ? ` Example: ${TOOL_EXAMPLES[canonical]}` : ""}` };
  }
  return { name: canonical, args };
}

/** The real project root (a fresh run-context without any sandbox). */
function getWorkspaceRootReal(): string {
  return runWithContext({ chatId: "", seen: new Map() }, () => getWorkspaceRoot());
}

/** Nonzero while a worker task runs: workers can never nest assign_task. */
let workerDepth = 0;
/** Batch 5: each dispatched piece of work has a sandbox + a worker chat (revisions continue both). */
const workerWork = new Map<string, { sandbox: WorkerSandbox; chatId: string }>();


export async function executeTool(
  rawName: string,
  rawArgs: string,
  askQuestion: (question: string, options?: string[]) => Promise<string>,
  gatewayUrl = "http://localhost:4000",
  signal?: AbortSignal,
  imageInspectionApproved = false,
  /** Live terminal output for run_command (streamed to the terminal card). */
  onOutput?: (chunk: string) => void,
  /** The tool call id: lets the user stop this command on its own. */
  runId?: string
): Promise<ToolResult> {
  const prepared = prepareToolCall(rawName, rawArgs);
  if (prepared.error) return { ok: false, output: prepared.error };
  const name = prepared.name;
  const args: any = prepared.args;

  // Boss = the brain only. With workers linked, file work belongs to worker accounts —
  // a busy boss account trips DeepSeek's bot detection (token invalidation) and stalls
  // the pool. The boss delegates (assign_task), reviews (worker_changes) and corrects
  // via revisions; workers do every implementation step inside their sandboxes.
  const inSandbox = !!currentRunContext()?.sandboxRoot;
  const isBossLevel = workerDepth === 0 && !inSandbox;
  const bossAllowed = name === "assign_task" || name === "worker_changes";
  if (isBossLevel) {
    let workersLinked = false;
    try { workersLinked = deepseekAccounts.list().some((a) => a.role === "worker"); } catch { /* */ }
    try {
      deepseekAccounts.logger?.write({
        ev: "tool.exec", who: "boss", accountId: deepseekAccounts.bossId(),
        tool: name, ...(typeof (args as any)?.path === "string" ? { path: (args as any).path } : {}),
        ...(workersLinked && MUTATING_TOOLS.has(name) && !bossAllowed ? { blocked: true } : {}),
      });
    } catch { /* */ }
    if (workersLinked && MUTATING_TOOLS.has(name) && !bossAllowed) {
      return {
        ok: false,
        output: "As the boss you do not build directly \u2014 delegate it: {\"action\":\"assign_task\",\"arguments\":{\"task\":\"\u2026\",\"worker\":\"<account label>\",\"wait\":true}} (parallel: several assign_task with wait:false). Fix a worker's earlier work with \"revises\". Workers create and edit the files; you plan, review (worker_changes) and report.",
      };
    }
  }

  try {
    switch (name) {
      case "web_search": {
        if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 1000) return { ok: false, output: "A search query is required (up to 1000 characters)." };
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/mcp/web-search`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: args.query, ...(args.max_results !== undefined ? { max_results: args.max_results } : {}), ...(args.force_google !== undefined ? { force_google: args.force_google } : {}) }),
          signal: signal || AbortSignal.timeout(65000),
        });
        const data: any = await res.json().catch(() => ({}));
        return { ok: res.ok && data.ok === true, output: String(data.content || data.error || `Search failed (HTTP ${res.status}).`) };
      }
      case "ask_haiku":
      case "ask_sonnet":
      case "ask_opus":
      case "fetch_url": {
        // Node's fetch resolves "localhost" to ::1 first and never falls back to 127.0.0.1,
        // which fails against IPv4-only dev servers (curl works, fetch says "fetch failed").
        const fetchArgs = (args && typeof args.url === "string")
          ? { ...args, url: args.url.replace(/^(https?:\/\/)localhost(?=[:/]|$)/i, (_m: string, scheme: string) => scheme + "127.0.0.1") }
          : args;
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/mcp/read-tool`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, arguments: fetchArgs }), signal: signal || AbortSignal.timeout(fetchArgs?.screenshot === true ? 310000 : 100000),
        });
        const data: any = await res.json().catch(() => ({}));
        return { ok: res.ok && data.ok === true, output: String(data.content || data.error || `MCP tool failed (HTTP ${res.status}).`) };
      }
      case "read_file":
        return await read_file(args);
      case "find_edit_match":
        return await find_edit_match(args);
      case "draft_file_chunk":
        return await draft_file_chunk(args);
      case "apply_file_draft":
        return await apply_file_draft(args);
      case "save_editor_file": {
        if (typeof args.path !== "string" || !args.path.trim()) return { ok: false, output: "save_editor_file needs a file path." };
        const abs = resolveWorkspacePath(args.path);
        const result = await saveDirtyEditor(abs, seenMap().get(abs), sha);
        if (result.saved) codeIntel?.touched(abs);
        return { ok: result.ok, output: result.output };
      }
      case "edit_file":
      case "write_file": {
        if (typeof args.path !== "string" || !args.path.trim()) return name === "edit_file" ? await edit_file(args) : await write_file(args);
        const abs = resolveWorkspacePath(args.path);
        if (name === "write_file" && vscode.workspace.textDocuments.some(d => d.uri.fsPath === abs && d.isDirty)) {
          return { ok: false, output: "A full-file overwrite is blocked while this file has unsaved editor changes. Read the editor and saved versions, then use a targeted edit if appropriate or ask the user to resolve and save manually; do not discard either version." };
        }
        const saved = await saveDirtyEditor(abs, seenMap().get(abs), sha);
        if (!saved.ok) return { ok: false, output: saved.output };
        if (saved.saved) codeIntel?.touched(abs);
        const result = name === "edit_file" ? await edit_file(args) : await write_file(args);
        return saved.saved ? { ...result, output: `${saved.output}\n${result.output}` } : result;
      }
      case "list_files":
        return await list_files(args);
      case "git_info":
        return await gitInfo(args, getWorkspaceRoot(), signal);
      case "search_files":
        return (codeIntel ? await codeIntel.searchFiles(args) : null) ?? await search_files(args);
      case "get_problems":
        return await getProblems(args, signal);
      case "find_references":
        return await findReferences(args);
      case "symbol_info":
        return await symbolInfo(args);
      case "package_exports":
        return await packageExportsTool(args);
      case "run_command": {
        // Files a command creates/changes are recorded by the host's file watcher meanwhile.
        writeObserver?.commandStart?.();
        try { return await run_command(args, signal, onOutput, runId); }
        finally { await writeObserver?.commandEnd?.(String(args.command || "")); }
      }
      case "assign_task": {
        const task = String(args?.task || "").trim();
        if (!task) return { ok: false, output: "assign_task needs a task brief." };
        if (task.length > 20000) return { ok: false, output: "The task brief is too long (20k characters max). Point the worker at the files instead of pasting whole files." };
        if (workerDepth > 0) return { ok: false, output: 'A worker cannot assign tasks. Finish your task and return {"status":"complete","answer":...} instead.' };
        const want = typeof args.worker === "string" && args.worker.trim() ? args.worker.trim() : "";
        const listed = deepseekAccounts.list();
        let accountId: string | null = null;
        if (want) {
          const hit = listed.find((a) => a.label === want || a.id === want || a.label.toLowerCase() === want.toLowerCase());
          if (!hit) return { ok: false, output: `No worker account named "${want}". Connected accounts: ${listed.map((a) => a.label).join(", ") || "none"}. Connect more in the model menu (one Chrome profile per account).` };
          if (hit.paused) return { ok: false, output: `Worker "${hit.label}" is paused (${hit.pausedReason || "captcha"}). Pick another worker or wait; the boss can retry this task later.` };
          accountId = hit.id;
        } else {
          accountId = deepseekAccounts.pick();
        }
        if (!accountId) return { ok: false, output: "No healthy worker account is available. Connect worker accounts (one Chrome profile per account) through the model menu's DeepSeek row." };
        const info = deepseekAccounts.get(accountId);
        const label = info ? info.label : accountId;
        // A revision continues the earlier work: same worker chat (full memory) + same sandbox.
        const revises = typeof args.revises === "string" && args.revises.trim() ? args.revises.trim() : "";
        const prior = revises ? workerWork.get(revises) : undefined;
        const chatId = prior ? prior.chatId : `chat-w-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
        let sandbox: WorkerSandbox;
        try {
          sandbox = prior ? prior.sandbox : createWorkerSandbox(chatId, getWorkspaceRootReal());
        } catch (err: any) {
          return { ok: false, output: `Could not prepare the worker sandbox: ${String(err?.message || err).slice(0, 300)}` };
        }
        const workerTools = TOOLS.filter((t) => t.function.name !== "assign_task" && t.function.name !== "worker_changes");
        const runOnWorker = (n: string, a: any) => {
          try {
            deepseekAccounts.logger?.write({
              ev: "tool.exec", who: "worker", label, accountId, tool: n,
              ...(typeof a?.path === "string" ? { path: a.path } : {}),
            });
          } catch { /* */ }
          return runWithContext({ chatId, seen: new Map(), sandboxRoot: sandbox.root }, () =>
            executeTool(n, JSON.stringify(a ?? {}), (q, o) => askQuestion(`The worker (${label}) asks: ${q}`, o), gatewayUrl, signal, imageInspectionApproved, onOutput, runId));
        };
        const nextConn = (failedId: string) => {
          try { deepseekAccounts.pause(failedId, "captcha"); } catch { /* */ }
          const next = deepseekAccounts.pick();
          return next ? { conn: deepseekAccounts.conn(next), accountId: next } : null;
        };
        workerDepth++;
        try {
          // wait:false = fire-and-forget: the boss continues now and the worker's report
          // lands in this chat when it finishes (parallel work across accounts).
          if (args.wait === false) {
            const started = startWorkerJob({
              conn: deepseekAccounts.conn(accountId),
              accountId,
              label,
              chatId: currentRunContext()?.chatId || "",
              workerChatId: chatId,
              task,
              tools: workerTools,
              executeTool: runOnWorker,
              onProgress: (line) => { try { onOutput?.(`[${label}] ${line}\n`); } catch { /* */ } },
              signal,
              sandboxed: true,
              nextConn,
            });
            workerWork.set(started.id, { sandbox, chatId });
            deepseekAccounts.touch(accountId);
            return {
              ok: true,
              output: `Worker "${label}" started in the background (work ${started.id}) on its own account and chat, in an isolated sandbox (the real files are untouched until you accept). Continue with other work — its report arrives in this chat when done. Review later with worker_changes {job: "${started.id}", action: "diff"}.`,
            };
          }
          const result = await runWorkerTask({
            conn: deepseekAccounts.conn(accountId),
            accountId,
            task,
            tools: workerTools,
            executeTool: runOnWorker,
            onProgress: (line) => { try { onOutput?.(`[${label}] ${line}\n`); } catch { /* */ } },
            signal,
            chatId,
            sandboxed: true,
            nextConn,
          });
          deepseekAccounts.touch(accountId);
          const workId = revises || `work-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
          workerWork.set(workId, { sandbox, chatId });
          return {
            ok: true,
            output: `${!result.ok ? '⚠ FLAGGED FOR INSPECTION — the worker hit an issue before finishing. Its partial work is kept in the sandbox and nothing is applied. Show the user and wait for their verdict: "good" keeps the work (then worker_changes accept), "remove" discards it (worker_changes reject).\n\n' : ''}${result.ok ? `Worker "${label}" finished` : `Worker "${label}" did not finish`} (${result.steps} steps, its own account and chat; changes are staged in a sandbox)\n${result.report}\nReview with worker_changes {job: "${workId}", action: "diff"} — then accept, reject, or assign a revision (assign_task revises: "${workId}").`,
          };
        } finally {
          workerDepth--;
        }
      }
      case "worker_changes": {
        const workId = String(args?.job || "").trim();
        const action = String(args?.action || "").trim();
        let entry = workerWork.get(workId);
        if (!entry) {
          // The sandbox survived a restart: still reviewable from disk (accept/reject/diff work).
          try {
            const root = getWorkspaceRootReal();
            const dir = workerSandboxDir(root, workId);
            if (fsSync.existsSync(dir)) {
              entry = { sandbox: { root: dir, realRoot: root }, chatId: "" };
              workerWork.set(workId, entry);
            }
          } catch { /* fall through to the not-found message */ }
        }
        if (!entry) return { ok: false, output: `No work item "${workId}". It may have been accepted or rejected already.` };
        if (action === "diff") {
          const changes = collectSandboxChanges(entry.sandbox);
          if (!changes.length) return { ok: true, output: `Work ${workId}: no file changes staged (the worker may have only reported or run commands).` };
          const cap = 12000;
          let text = `Work ${workId}: ${changes.length} file(s) staged in the sandbox (real files untouched):\n` + changes.map((c) => `\u2022 ${c.rel} (${c.kind})`).join("\n");
          for (const c of changes) {
            const d = diffChange(c);
            if (text.length + d.length > cap) { text += "\n\u2026 diff truncated — ask for a specific file or accept/reject."; break; }
            text += "\n\n" + d;
          }
          return { ok: true, output: text };
        }
        if (action === "accept") {
          const applied = applySandboxChanges(entry.sandbox);
          discardSandbox(entry.sandbox);
          workerWork.delete(workId);
          return { ok: true, output: `Accepted work ${workId}: applied ${applied.length} file(s) to the project: ${applied.join(", ") || "(none)"}. The changes are recorded in the change history and can be undone with undo_changes.` };
        }
        if (action === "reject") {
          discardSandbox(entry.sandbox);
          workerWork.delete(workId);
          return { ok: true, output: `Rejected work ${workId}: the sandbox was discarded. The real files were never touched. You can assign a fresh task or a revision (assign_task revises: "${workId}") — the worker's conversation memory continues.` };
        }
        return { ok: false, output: 'worker_changes action must be "diff", "accept" or "reject".' };
      }
      case "ask_question": {
        const answer = await askQuestion(String(args.question ?? ""), Array.isArray(args.options) ? args.options.map(String) : undefined);
        return { ok: true, output: answer };
      }
      case "recall_memory":
        return await recall_memory(args, gatewayUrl);
      case "save_image": {
        if (!/^image_[a-f0-9]{64}$/.test(String(args.imageId || ""))) return { ok: false, output: "Invalid image ID." };
        const abs = resolveWorkspacePath(args.path);
        const ext = path.extname(abs).toLowerCase();
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/images/${args.imageId}/original`, { signal: signal || AbortSignal.timeout(15000) });
        if (!res.ok) return { ok: false, output: `Could not retrieve original image (HTTP ${res.status}).` };
        const mime = (res.headers.get("content-type") || "").split(";")[0];
        const extensions: Record<string, string[]> = { "image/png": [".png"], "image/jpeg": [".jpg", ".jpeg"], "image/webp": [".webp"], "image/gif": [".gif"] };
        if (!extensions[mime]?.includes(ext)) return { ok: false, output: "File extension must match the stored image format." };
        const bytes = Buffer.from(await res.arrayBuffer());
        if (!bytes.length || bytes.length > 5 * 1024 * 1024) return { ok: false, output: "Invalid image size." };
        return await observedWrite(abs, "save_image", null, async () => {
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await fs.writeFile(abs, bytes, { flag: "wx" });
          return { ok: true, output: `Saved original image to ${toWorkspaceRelative(abs)} (${bytes.length} bytes).` };
        });
      }
      case "inspect_image": {
        if (!/^image_[a-f0-9]{64}$/.test(String(args.imageId || ""))) return { ok: false, output: "Invalid image ID." };
        const res = await fetch(`${gatewayUrl.replace(/\/+$/, "")}/api/images/${args.imageId}/inspect`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: args.question, reason: args.reason, approved: imageInspectionApproved }), signal: signal || AbortSignal.timeout(60000),
        });
        const data: any = await res.json().catch(() => ({}));
        return { ok: res.ok, output: res.ok ? JSON.stringify(data) : `Image inspection failed: ${data.error || res.statusText}` };
      }
      default: {
        const handler = extraTools.get(name);
        if (handler) return await handler(args);
        return { ok: false, output: `Unknown tool: ${name}` };
      }
    }
  } catch (e: any) {
    return { ok: false, output: e?.message ? String(e.message) : String(e) };
  }
}

/** Build a compact line-diff preview for edit_file approval cards. */
export function buildEditDiff(target: string, replacement: string): string {
  if (!target && !replacement) return "";
  const t = target.length ? target.split("\n") : [];
  const r = replacement.length ? replacement.split("\n") : [];
  const lines: string[] = [];
  const max = 50;
  for (let i = 0; i < Math.min(t.length, max); i++) lines.push("- " + t[i]);
  if (t.length > max) lines.push(`- … (${t.length - max} more removed lines)`);
  for (let i = 0; i < Math.min(r.length, max); i++) lines.push("+ " + r[i]);
  if (r.length > max) lines.push(`+ … (${r.length - max} more added lines)`);
  return lines.join("\n");
}
