import * as path from "path";
import * as vscode from "vscode";
import { CodeIndex } from "../codeindex/codeIndex";
import { formatChunks, formatGrep, formatMiss, formatSymbols, indexSource } from "../codeindex/format";
import { parseContextArgs } from "../codeindex/context";
import { SKIP_DIRS } from "../workspace/files";
import { registerExtraTool, setCodeIntel, ToolResult } from "../tools/index";
import { resolveWorkspacePath } from "./paths";

/**
 * Keeps the workspace code index in memory and current, and serves the index-backed tools:
 * search_files (fast path), find_symbol, search_code, and edit_file's "where is this text".
 *
 * Freshness: the index builds in the background on startup; Kairo's own writes re-index the
 * file immediately; other changes (user edits, git, run_command) arrive through a file watcher
 * and are applied in small batches — and always flushed before a search runs.
 */

const BATCH_MS = 250;
const READY_WAIT_SEARCH_MS = 4000; // search_files falls back to scanning the disk after this
const READY_WAIT_SYMBOL_MS = 30000;

export class CodeIndexService implements vscode.Disposable {
  private index: CodeIndex;
  private pending = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private watcher?: vscode.FileSystemWatcher;
  private disposed = false;
  private building: Promise<void> | null = null;
  private ready = false;
  private duringBuild = new Set<string>();

  constructor(private readonly root: string) {
    this.index = new CodeIndex(root);
    this.startWatching();
    this.rebuild();
    setCodeIntel({
      searchFiles: (args) => this.searchFiles(args),
      locateElsewhere: (abs, snippet) => this.locateElsewhere(abs, snippet),
      touched: (abs) => this.queue(abs, true),
    });
    registerExtraTool("find_symbol", (args) => this.findSymbol(args));
    registerExtraTool("search_code", (args) => this.searchCode(args));
  }

  /** (Re)build from disk in the background. */
  rebuild(): Promise<void> {
    if (this.building) return this.building;
    const fresh = new CodeIndex(this.root);
    this.duringBuild.clear();
    this.building = fresh.build().then(async () => {
      if (this.disposed) return;
      // Files changed while the walk was running may have been read before the change.
      for (const rel of this.duringBuild) await fresh.refresh(rel).catch(() => undefined);
      this.duringBuild.clear();
      this.index = fresh;
      this.ready = true;
      const s = fresh.stats();
      console.log(`Kairo code index: ${s.files} files, ${s.symbols} symbols, ${s.chunks} chunks in ${s.buildMs} ms`);
    }).catch((err) => {
      console.error("Kairo code index build failed:", err);
    }).finally(() => { this.building = null; });
    return this.building;
  }

  stats() { return { ready: this.ready, ...this.index.stats() }; }

  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.watcher?.dispose();
    setCodeIntel(null);
  }

  /* ---------------- freshness ---------------- */

  private startWatching() {
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.root, "**/*"));
    const on = (uri: vscode.Uri) => this.queue(uri.fsPath, false);
    this.watcher.onDidCreate(on);
    this.watcher.onDidChange(on);
    this.watcher.onDidDelete(on);
  }

  private queue(abs: string, immediate: boolean) {
    const rel = path.relative(this.root, abs).split(path.sep).join("/");
    if (!rel || rel.startsWith("..")) return;
    if (rel !== ".gitignore" && rel.split("/").some((p, i, all) => SKIP_DIRS.has(p) || (i < all.length - 1 && p.startsWith(".") && p !== ".github"))) return;
    this.pending.add(rel);
    if (immediate) { void this.flush(); return; }
    if (!this.timer) this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, BATCH_MS);
  }

  /** Apply queued file changes (also called before every search). */
  private async flush(): Promise<void> {
    if (this.flushing) { await this.flushing; if (!this.pending.size) return; }
    if (!this.pending.size) return;
    const batch = [...this.pending];
    this.pending.clear();
    const run = async () => {
      // During a (re)build the new index will read these from disk anyway; refresh both to be safe.
      if (this.building) for (const rel of batch) this.duringBuild.add(rel);
      for (const rel of batch) await this.index.refresh(rel).catch(() => undefined);
      if (batch.includes(".gitignore")) void this.rebuild();
    };
    this.flushing = run().finally(() => { this.flushing = null; });
    await this.flushing;
  }

  private async whenReady(ms: number): Promise<boolean> {
    if (!this.ready && this.building) {
      await Promise.race([this.building, new Promise((r) => setTimeout(r, ms))]);
    }
    if (!this.ready) return false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.flush();
    return true;
  }

  /* ---------------- tools ---------------- */

  private scope(args: any): { dir?: string; glob?: string; where: string; error?: string } {
    const dirRaw = typeof args.dir === "string" ? args.dir.trim() : "";
    const glob = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : undefined;
    let dir: string | undefined;
    if (dirRaw && dirRaw !== "." && dirRaw !== "./") {
      try { dir = path.relative(this.root, resolveWorkspacePath(dirRaw)).split(path.sep).join("/"); }
      catch (e: any) { return { where: "", error: e?.message || String(e) }; }
      if (!dir) dir = undefined;
    }
    const where = `${dir ? ` in ${dir}` : ""}${glob ? ` (glob ${glob})` : ""}`;
    return { dir, glob, where };
  }

  /** search_files from memory. null = not ready / not applicable → the disk scan answers. */
  private async searchFiles(args: any): Promise<ToolResult | null> {
    const query: string = typeof args.query === "string" ? args.query : args.query == null ? "" : String(args.query);
    if (!query) return null; // the disk implementation explains the missing argument
    // While the index builds, single-line searches go to ripgrep (just as fast, no waiting);
    // pasted multi-line snippets need the index (whitespace-insensitive / closest block), so wait.
    const multiLine = args.regex !== true && query.trim().includes("\n");
    if (!this.ready && !multiLine) return null;
    if (!(await this.whenReady(multiLine ? READY_WAIT_SYMBOL_MS : READY_WAIT_SEARCH_MS))) return null;
    const sc = this.scope(args);
    if (sc.error) return { ok: false, output: sc.error };
    if (sc.dir && !this.index.has(sc.dir) && !this.index.hasDir(sc.dir)) {
      // A directory with nothing indexed (ignored, or does not exist): let the disk scan decide.
      return null;
    }
    const maxHits = Math.min(200, Math.max(1, Number(args.max_results) || 60));
    let r;
    try { r = await this.index.grep({ query, regex: args.regex === true, caseSensitive: args.case_sensitive === true, dir: sc.dir, glob: sc.glob, maxHits }); }
    catch (e: any) { return { ok: false, output: `${e?.message || e}. Fix it or search literally (regex:false).` }; }
    if (!r.total) return { ok: true, output: await formatMiss(this.index, query, sc.where, r.scanned) };
    return { ok: true, output: await formatGrep(indexSource(this.index), r, query, sc.where, parseContextArgs(args)) };
  }

  private async findSymbol(args: any): Promise<ToolResult> {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) return { ok: false, output: `find_symbol needs "name". Example: {"name":"handleLogin"}` };
    if (!(await this.whenReady(READY_WAIT_SYMBOL_MS))) return { ok: false, output: "The code index is still building. Use search_files for now." };
    const sc = this.scope(args);
    if (sc.error) return { ok: false, output: sc.error };
    const hits = this.index.findSymbols(name, { kind: typeof args.kind === "string" ? args.kind : undefined, dir: sc.dir, limit: 12 });
    const files = this.index.findFiles(name, 6);
    return { ok: true, output: await formatSymbols(this.index, hits, name, typeof args.include_code === "boolean" ? args.include_code : undefined, files) };
  }

  private async searchCode(args: any): Promise<ToolResult> {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { ok: false, output: `search_code needs "query". Example: {"query":"retry after rate limit"}` };
    if (!(await this.whenReady(READY_WAIT_SYMBOL_MS))) return { ok: false, output: "The code index is still building. Use search_files for now." };
    const sc = this.scope(args);
    if (sc.error) return { ok: false, output: sc.error };
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 8));
    const hits = await this.index.searchChunks(query, { dir: sc.dir, glob: sc.glob, limit });
    return { ok: true, output: formatChunks(hits, query) };
  }

  /** For edit_file: the snippet is not in this file — is it somewhere else? */
  private async locateElsewhere(abs: string, snippet: string): Promise<string | null> {
    if (!this.ready || snippet.trim().length < 12) return null;
    await this.flush();
    const self = path.relative(this.root, abs).split(path.sep).join("/");
    const r = await this.index.grep({ query: snippet, maxHits: 5, timeBudgetMs: 1500 }).catch(() => null);
    if (!r || !r.total || r.mode === "words") return null;
    const others = r.hits.filter((h) => h.rel !== self);
    if (!others.length) return null;
    const list = others.slice(0, 3).map((h) => `${h.rel}:${h.line === h.endLine ? h.line : `${h.line}-${h.endLine}`}`).join(", ");
    return r.mode === "fuzzy"
      ? `The closest match for that text is in another file: ${list}. Check you are editing the right file.`
      : `That text is in another file: ${list}. Did you mean to edit that file?`;
  }
}
