/**
 * Tools backed by VS Code's language servers, the same information you get in the editor:
 * - get_problems: the Problems panel (errors and warnings), per file, folder or workspace;
 * - find_references: every place a symbol is used ("Find All References");
 * - symbol_info: a symbol's type (hover), its definition and its type's definition;
 * - package_exports: what an installed library really exports (from its type definitions).
 */
import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as path from "path";
import { getWorkspaceRoot, resolveWorkspacePath, toWorkspaceRelative } from "../host/paths";
import { SKIP_DIRS } from "../workspace/files";
import { DiagnosticsApi, Problem, formatProblemList, isCheckedFile, waitForReports } from "./problems";
import { packageExports } from "./packageExports";
import type { ToolResult } from "./index";

/* ------------------------------ the editor's diagnostics ------------------------------ */

function toProblem(d: vscode.Diagnostic): Problem | null {
  const sev = d.severity === vscode.DiagnosticSeverity.Error ? "error" : d.severity === vscode.DiagnosticSeverity.Warning ? "warning" : null;
  if (!sev) return null;
  const code = typeof d.code === "object" && d.code ? String((d.code as any).value) : d.code === undefined ? undefined : String(d.code);
  return { line: d.range.start.line + 1, col: d.range.start.character + 1, severity: sev, message: d.message, ...(code ? { code } : {}), ...(d.source ? { source: d.source } : {}) };
}

/** Lines of a file not open in the editor (the last one is remembered: notes list several lines of one file). */
let lastDisk: { abs: string; at: number; lines: string[] } | null = null;
function diskLines(abs: string): string[] {
  if (lastDisk && lastDisk.abs === abs && Date.now() - lastDisk.at < 2000) return lastDisk.lines;
  let lines: string[] = [];
  try { const st = fsSync.statSync(abs); if (st.size <= 2_000_000) lines = fsSync.readFileSync(abs, "utf8").split(/\r?\n/); } catch { /* gone */ }
  lastDisk = { abs, at: Date.now(), lines };
  return lines;
}

/** The real VS Code diagnostics, or null when this VS Code (or a test stub) has none. */
export function vscodeDiagnosticsApi(): DiagnosticsApi | null {
  const langs: any = (vscode as any).languages;
  if (!langs?.getDiagnostics || !langs?.onDidChangeDiagnostics) return null;
  const conv = (list: readonly vscode.Diagnostic[]) => list.map(toProblem).filter((p): p is Problem => !!p);
  return {
    get: (abs) => conv(langs.getDiagnostics(vscode.Uri.file(abs))),
    all: () => (langs.getDiagnostics() as [vscode.Uri, vscode.Diagnostic[]][])
      .filter(([u]) => u.scheme === "file")
      .map(([u, list]) => ({ abs: u.fsPath, problems: conv(list) }))
      .filter((f) => f.problems.length),
    onChange: (listener) => langs.onDidChangeDiagnostics((e: vscode.DiagnosticChangeEvent) => listener(e.uris.filter((u) => u.scheme === "file").map((u) => u.fsPath))),
    open: async (abs) => { await vscode.workspace.openTextDocument(vscode.Uri.file(abs)); },
    isOpen: (abs) => vscode.workspace.textDocuments.some((d) => d.uri.scheme === "file" && path.normalize(d.uri.fsPath).toLowerCase() === path.normalize(abs).toLowerCase()),
    lineText: (abs, line) => {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === abs);
      if (doc) return line >= 1 && line <= doc.lineCount ? doc.lineAt(line - 1).text : undefined;
      return diskLines(abs)[line - 1];
    },
  };
}

const inWorkspace = (abs: string, root: string) => { const r = path.relative(root, abs); return !!r && !r.startsWith("..") && !path.isAbsolute(r); };
const insideSkipped = (abs: string, root: string) => path.relative(root, abs).split(/[\\/]/).some((seg) => SKIP_DIRS.has(seg));

async function sourceFiles(dir: string, limit: number): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    if (out.length >= limit) return;
    let entries: import("fs").Dirent[] = [];
    try { entries = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= limit) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) await walk(full); }
      else if (e.isFile() && isCheckedFile(full) && !/\.min\.|\.d\.ts$/.test(e.name)) out.push(full);
    }
  };
  await walk(dir);
  return out;
}

export async function getProblems(args: any, signal?: AbortSignal): Promise<ToolResult> {
  const api = vscodeDiagnosticsApi();
  if (!api) return { ok: false, output: "This VS Code does not expose the editor's problem list. Run the project's type check or build with run_command instead." };
  const root = getWorkspaceRoot();
  const warnings = args.include_warnings === true;
  const p = typeof args.path === "string" && args.path.trim() && args.path.trim() !== "." ? args.path.trim() : "";
  let files: { rel: string; abs: string; problems: Problem[] }[];
  let header: string;
  if (p) {
    const abs = resolveWorkspacePath(p);
    const st = await fs.stat(abs).catch(() => null);
    if (!st) return { ok: false, output: `Not found: ${p}` };
    const targets = st.isDirectory() ? await sourceFiles(abs, 40) : [abs];
    if (!targets.length) return { ok: true, output: `No source files the editor checks in ${p}.` };
    const reported = await waitForReports(api, targets, undefined, signal);
    files = targets.map((t) => ({ abs: t, rel: toWorkspaceRelative(t), problems: api.get(t) }));
    const silent = targets.length - reported.size;
    header = st.isDirectory()
      ? `Checked ${targets.length} file${targets.length === 1 ? "" : "s"} in ${p}${targets.length >= 40 ? " (the first 40; pass a smaller folder or a file for the rest)" : ""}.`
      : `Checked ${p}.`;
    if (silent && !files.some((f) => f.problems.length)) header += ` ${silent === targets.length ? "The language server did not report on it (it may still be starting, or no extension checks this file type)" : `${silent} file(s) got no report yet`}; if in doubt run the type check.`;
  } else {
    files = api.all().filter((f) => inWorkspace(f.abs, root) && !insideSkipped(f.abs, root)).map((f) => ({ ...f, rel: toWorkspaceRelative(f.abs) }));
    header = "Problems the editor currently knows about (files that are open, or were opened or edited in this session; TypeScript only checks those). For the whole project run the type check or build; to check a folder pass path.";
  }
  const list = formatProblemList(files, { warnings, text: api.lineText });
  const summary = `${list.errors} error${list.errors === 1 ? "" : "s"}${warnings ? `, ${list.warnings} warning${list.warnings === 1 ? "" : "s"}` : list.warnings ? ` (and ${list.warnings} warnings; include_warnings:true lists them)` : ""}`;
  return { ok: true, output: `${header}\n${summary}${list.text ? `\n\n${list.text}` : ""}` };
}

/* ------------------------------ references, types, definitions ------------------------------ */

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DECL = /\b(?:const|let|var|function|class|interface|type|enum|def|fn|func|struct|import|export|public|private|protected|static)\b/;

/**
 * Where `symbol` is in the file: on `line` when given (1-based; the first whole-word occurrence,
 * or the n-th with `occurrence`), else its declaration (or first use).
 */
export function symbolPosition(text: string, symbol: string, line?: number, occurrence = 1): { line: number; col: number } | { error: string } {
  const name = String(symbol || "").trim();
  if (!name) return { error: "symbol is required (the identifier, e.g. \"setSelectedBank\")." };
  const word = new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, "g");
  const lines = text.split(/\r?\n/);
  if (line !== undefined) {
    if (!Number.isInteger(line) || line < 1 || line > lines.length) return { error: `line ${line} is outside the file (1-${lines.length}).` };
    const hits = [...lines[line - 1].matchAll(word)];
    if (!hits.length) {
      const near: number[] = [];
      lines.forEach((l, i) => { word.lastIndex = 0; if (near.length < 5 && word.test(l)) near.push(i + 1); });
      return { error: `"${name}" is not on line ${line}.${near.length ? ` It appears on line${near.length === 1 ? "" : "s"} ${near.join(", ")}.` : " It does not appear in this file."}` };
    }
    const hit = hits[Math.min(Math.max(1, occurrence), hits.length) - 1];
    return { line, col: (hit.index ?? 0) + 1 };
  }
  let first: { line: number; col: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    word.lastIndex = 0;
    const m = word.exec(lines[i]);
    if (!m) continue;
    const pos = { line: i + 1, col: m.index + 1 };
    if (DECL.test(lines[i].slice(0, m.index))) return pos;
    first ??= pos;
  }
  return first ?? { error: `"${name}" does not appear in this file. find_symbol or search_files can locate it.` };
}

async function openAt(args: any): Promise<{ doc: vscode.TextDocument; pos: vscode.Position; rel: string; line: number } | { error: string }> {
  if (typeof args.path !== "string" || !args.path.trim()) return { error: "path is required: the file where the symbol is used or defined." };
  const abs = resolveWorkspacePath(args.path);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  const at = symbolPosition(doc.getText(), args.symbol, args.line === undefined ? undefined : Number(args.line), Number(args.occurrence) || 1);
  if ("error" in at) return at;
  return { doc, pos: new vscode.Position(at.line - 1, at.col - 1), rel: toWorkspaceRelative(abs), line: at.line };
}

const relOrAbs = (abs: string) => { try { const root = getWorkspaceRoot(); return inWorkspace(abs, root) ? toWorkspaceRelative(abs) : abs; } catch { return abs; } };

async function lineOf(uri: vscode.Uri, line: number): Promise<string> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) return line < open.lineCount ? open.lineAt(line).text : "";
  try { return (await fs.readFile(uri.fsPath, "utf8")).split(/\r?\n/)[line] ?? ""; } catch { return ""; }
}

export async function findReferences(args: any): Promise<ToolResult> {
  const at = await openAt(args);
  if ("error" in at) return { ok: false, output: `find_references: ${at.error}` };
  const locs = await vscode.commands.executeCommand<vscode.Location[]>("vscode.executeReferenceProvider", at.doc.uri, at.pos);
  if (!locs || !locs.length) return { ok: true, output: `No references reported for "${args.symbol}" (${at.rel}:${at.line}). Either nothing uses it, or no language extension handles this file type; search_files with the name is the fallback.` };
  const byFile = new Map<string, vscode.Location[]>();
  for (const l of locs) { const k = l.uri.fsPath; byFile.set(k, [...(byFile.get(k) || []), l]); }
  const max = 100;
  let shown = 0;
  const blocks: string[] = [];
  for (const [file, list] of [...byFile.entries()].sort((a, b) => relOrAbs(a[0]).localeCompare(relOrAbs(b[0])))) {
    const rows: string[] = [];
    for (const l of list.sort((a, b) => a.range.start.line - b.range.start.line)) {
      if (shown >= max) break;
      shown++;
      rows.push(`  ${l.range.start.line + 1}: ${(await lineOf(l.uri, l.range.start.line)).trim().slice(0, 160)}`);
    }
    if (rows.length) blocks.push(`${relOrAbs(file)}\n${rows.join("\n")}`);
  }
  return { ok: true, output: `${locs.length} reference${locs.length === 1 ? "" : "s"} to "${args.symbol}" in ${byFile.size} file${byFile.size === 1 ? "" : "s"} (including its declaration):\n${blocks.join("\n")}${locs.length > shown ? `\n… ${locs.length - shown} more` : ""}` };
}

/** Code of a definition: from its line to the end of its block (max 40 lines). */
async function definitionCode(uri: vscode.Uri, startLine: number): Promise<string> {
  let lines: string[];
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) lines = open.getText().split(/\r?\n/);
  else { try { lines = (await fs.readFile(uri.fsPath, "utf8")).split(/\r?\n/); } catch { return ""; } }
  const out: string[] = [];
  let depth = 0, opened = false;
  for (let i = startLine; i < lines.length && out.length < 40; i++) {
    const l = lines[i];
    out.push(`${i + 1}\t${l}`);
    for (const ch of l.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "")) { if (ch === "{" || ch === "(") { depth++; opened = true; } else if (ch === "}" || ch === ")") depth--; }
    if ((opened && depth <= 0) || (!opened && /[;,]\s*$/.test(l))) break;
  }
  return out.join("\n");
}

function hoverText(hovers: vscode.Hover[] | undefined): string {
  const parts: string[] = [];
  for (const h of hovers || []) for (const c of h.contents as any[]) {
    const v = typeof c === "string" ? c : c?.value ?? "";
    if (v && !parts.includes(v)) parts.push(v);
  }
  return parts.join("\n\n").trim();
}

export async function symbolInfo(args: any): Promise<ToolResult> {
  const at = await openAt(args);
  if ("error" in at) return { ok: false, output: `symbol_info: ${at.error}` };
  const [hovers, defs, typeDefs] = await Promise.all([
    vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", at.doc.uri, at.pos),
    vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>("vscode.executeDefinitionProvider", at.doc.uri, at.pos),
    vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>("vscode.executeTypeDefinitionProvider", at.doc.uri, at.pos),
  ]);
  const where = (l: vscode.Location | vscode.LocationLink) => "targetUri" in l ? { uri: l.targetUri, line: (l.targetSelectionRange ?? l.targetRange).start.line } : { uri: l.uri, line: l.range.start.line };
  const sections: string[] = [`"${args.symbol}" at ${at.rel}:${at.line}`];
  const hover = hoverText(hovers);
  sections.push(hover ? `Type (editor hover):\n${hover.slice(0, 3000)}` : "No hover information (no language extension answered for this file type).");
  const seen = new Set<string>();
  const addDefs = async (label: string, list: (vscode.Location | vscode.LocationLink)[] | undefined) => {
    for (const l of (list || []).slice(0, 3)) {
      const w = where(l);
      const k = `${w.uri.fsPath}:${w.line}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (w.uri.fsPath === at.doc.uri.fsPath && w.line === at.line - 1 && label === "Definition") { sections.push(`${label}: here (${at.rel}:${at.line}).`); continue; }
      sections.push(`${label}: ${relOrAbs(w.uri.fsPath)}:${w.line + 1}\n${(await definitionCode(w.uri, w.line)).slice(0, 4000)}`);
    }
  };
  await addDefs("Definition", defs);
  await addDefs("Type definition", typeDefs);
  return { ok: true, output: sections.join("\n\n") };
}

export async function packageExportsTool(args: any): Promise<ToolResult> {
  const name = typeof args.package === "string" ? args.package.trim() : "";
  if (!name) return { ok: false, output: "package_exports needs \"package\", e.g. {\"package\":\"@phosphor-icons/react\",\"filter\":\"spin\"}." };
  const root = getWorkspaceRoot();
  const from = typeof args.from === "string" && args.from.trim() ? resolveWorkspacePath(args.from.trim()) : root;
  const r = await packageExports(name, { from, root, filter: typeof args.filter === "string" ? args.filter : "" });
  return { ok: !r.error, output: r.error || r.text };
}
