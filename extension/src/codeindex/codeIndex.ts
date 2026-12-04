import * as fsp from "fs/promises";
import * as path from "path";
import { BINARY_EXT, SKIP_DIRS, readIgnore, walkWorkspace } from "../workspace/files";
import { chunkFile } from "./chunks";
import { LexicalIndex, codeTerms, countTerms } from "./lexical";
import { fuzzyBlock, findSpans, lineAt, lineStarts, lineText, longestToken, wsPattern } from "./match";
import { CodeSymbol, SymbolKind, extractSymbols } from "./symbols";

/**
 * The code index: every workspace text file in memory (within a budget), its symbols with line
 * ranges, and a BM25 index over structural chunks. Searches never touch the disk for indexed
 * files, so they take milliseconds; the host keeps it fresh from file events and Kairo's writes.
 * Pure Node — no vscode dependency (tested directly).
 */

export interface IndexOptions {
  /** Text kept in memory; files beyond it are still indexed (symbols, chunks) and read from disk when searched. */
  maxBytes: number;
  /** Bigger files are listed but not indexed. */
  maxFileBytes: number;
  maxFiles: number;
}
export const DEFAULT_OPTIONS: IndexOptions = { maxBytes: 128 * 1024 * 1024, maxFileBytes: 1024 * 1024, maxFiles: 20000 };

interface FileEntry {
  rel: string;
  size: number;
  mtime: number;
  /** null when not kept in memory (budget) or not text. */
  text: string | null;
  starts: Uint32Array | null;
  lineCount: number;
  symbols: CodeSymbol[];
  chunkIds: number[];
  /** Not searched: binary, too big, lockfile, minified, generated. */
  skipped?: string;
}

interface ChunkRef { rel: string; start: number; end: number; symbol?: CodeSymbol }

export interface Hit { rel: string; line: number; endLine: number; text: string; score?: number }
export type GrepMode = "exact" | "whitespace" | "words" | "fuzzy" | "regex";
export interface GrepResult { hits: Hit[]; total: number; files: number; mode: GrepMode; moreFiles: string[]; scanned: number; timedOut?: boolean }
export interface SymbolHit { symbol: CodeSymbol; rel: string; score: number }
export interface ChunkHit { rel: string; start: number; end: number; symbol?: CodeSymbol; score: number; preview: { line: number; text: string }[] }

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum|Pipfile\.lock)$/;
const GENERATED = /\.(?:min\.(?:js|css)|map|bundle\.js|chunk\.js)$|(?:^|\/)(?:media\/main\.js|\.vsix)$/i;
const TESTY = /(?:^|\/)(?:tests?|__tests__|spec|fixtures?|e2e|examples?|docs?)\/|\.(?:test|spec)\.[a-z]+$/i;
const CHUNK_MAX_BYTES = 512 * 1024;

export function globToRegex(glob: string): RegExp {
  let re = "";
  let i = 0;
  const g = glob.trim().replace(/^\.\//, "");
  while (i < g.length) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") { re += g[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += g[i + 2] === "/" ? 3 : 2; continue; }
      re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") { const end = g.indexOf("}", i); if (end > i) { re += "(?:" + g.slice(i + 1, end).split(",").map((p) => p.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|") + ")"; i = end + 1; continue; } re += "\\{"; }
    else re += /[.+^$()|[\]\\]/.test(c) ? "\\" + c : c;
    i++;
  }
  return new RegExp(`^${re}$`, "i");
}

const relOf = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join("/");
const pause = () => new Promise<void>((r) => setImmediate(r));

export class CodeIndex {
  private files = new Map<string, FileEntry>();
  private chunks = new Map<number, ChunkRef>();
  private lexical = new LexicalIndex();
  private nextChunk = 1;
  private bytes = 0;
  /** Flat symbol table for name lookups, rebuilt lazily after changes. */
  private symTable: { s: CodeSymbol; rel: string; ln: string; ini?: string; testy: boolean }[] | null = null;
  private ignored: ((rel: string, isDir: boolean) => boolean) | null = null;
  builtAt = 0;
  buildMs = 0;
  truncated = false;

  constructor(readonly root: string, private readonly opts: IndexOptions = DEFAULT_OPTIONS) {}

  /* ---------------- building and updating ---------------- */

  /** Walk the workspace and index everything (replaces the current index). */
  async build(): Promise<void> {
    const t0 = Date.now();
    this.ignored = await readIgnore(this.root);
    const { files, truncated } = await walkWorkspace(this.root, this.opts.maxFiles);
    this.files.clear(); this.chunks.clear(); this.lexical = new LexicalIndex(); this.bytes = 0; this.symTable = null;
    this.truncated = truncated;
    let next = 0, lastYield = Date.now();
    const worker = async () => {
      while (next < files.length) {
        const f = files[next++];
        await this.load(f.rel, f.size, f.mtime);
        if (Date.now() - lastYield > 25) { await pause(); lastYield = Date.now(); } // keep the extension host responsive
      }
    };
    await Promise.all(Array.from({ length: 24 }, worker));
    this.builtAt = Date.now();
    this.buildMs = this.builtAt - t0;
  }

  /** Whether a workspace path belongs in the index (same rules as the workspace walker). */
  indexable(rel: string): boolean {
    if (!rel || rel.startsWith("..")) return false;
    const parts = rel.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const d = parts[i];
      if (SKIP_DIRS.has(d) || (d.startsWith(".") && d !== ".github")) return false;
      if (this.ignored?.(parts.slice(0, i + 1).join("/"), true)) return false;
    }
    const name = parts[parts.length - 1];
    if (BINARY_EXT.has(path.extname(name).toLowerCase())) return false;
    return !this.ignored?.(rel, false);
  }

  /** Re-read one file from disk (or drop it when it is gone). Cheap when nothing changed. */
  async refresh(rel: string): Promise<void> {
    rel = rel.split(path.sep).join("/");
    if (rel === ".gitignore") { this.ignored = await readIgnore(this.root); }
    const abs = path.join(this.root, rel);
    const st = await fsp.stat(abs).catch(() => null);
    if (!st) { this.removeFile(rel); this.removeDir(rel); return; }
    if (st.isDirectory()) return;
    if (!this.indexable(rel)) { this.removeFile(rel); return; }
    const cur = this.files.get(rel);
    if (cur && cur.mtime === st.mtimeMs && cur.size === st.size) return;
    await this.load(rel, st.size, st.mtimeMs);
  }

  refreshAbs(abs: string) { return this.refresh(relOf(this.root, abs)); }

  private async load(rel: string, size: number, mtime: number) {
    const skip = size > this.opts.maxFileBytes ? "too large" : LOCKFILE.test(rel) ? "lockfile" : GENERATED.test(rel) ? "generated" : "";
    if (skip) { this.put({ rel, size, mtime, text: null, starts: null, lineCount: 0, symbols: [], chunkIds: [], skipped: skip }); return; }
    let text: string;
    try { text = await fsp.readFile(path.join(this.root, rel), "utf8"); } catch { this.removeFile(rel); return; }
    this.setFile(rel, text, mtime);
  }

  /** Index a file's content (used by build/refresh, and directly by tests). */
  setFile(rel: string, text: string, mtime = Date.now()) {
    const size = Buffer.byteLength(text);
    if (text.includes("\0")) { this.put({ rel, size, mtime, text: null, starts: null, lineCount: 0, symbols: [], chunkIds: [], skipped: "binary" }); return; }
    // Minified: very long average lines.
    const starts = lineStarts(text);
    if (text.length > 20000 && text.length / starts.length > 400) { this.put({ rel, size, mtime, text: null, starts: null, lineCount: starts.length, symbols: [], chunkIds: [], skipped: "minified" }); return; }
    const symbols = extractSymbols(rel, text);
    const entry: FileEntry = { rel, size, mtime, text, starts, lineCount: starts.length, symbols, chunkIds: [] };
    if (size <= CHUNK_MAX_BYTES) {
      const lines = text.split(/\r?\n/);
      const pathText = rel.replace(/[/.\-]/g, " ");
      for (const c of chunkFile(lines, symbols)) {
        const id = this.nextChunk++;
        const counts = new Map<string, number>();
        let len = countTerms(pathText, counts, 2);
        if (c.symbol) len += countTerms(`${c.symbol.container || ""} ${c.symbol.name}`, counts, 3);
        for (let l = c.start - 1; l < c.end && l < lines.length; l++) len += countTerms(lines[l], counts);
        this.lexical.addCounts(id, counts, len);
        this.chunks.set(id, { rel, start: c.start, end: c.end, ...(c.symbol ? { symbol: c.symbol } : {}) });
        entry.chunkIds.push(id);
      }
    }
    this.put(entry);
  }

  private put(entry: FileEntry) {
    this.removeFile(entry.rel);
    this.symTable = null;
    if (entry.text !== null) {
      if (this.bytes + entry.text.length > this.opts.maxBytes) { entry.text = null; entry.starts = null; } // indexed, searched from disk
      else this.bytes += entry.text.length;
    }
    this.files.set(entry.rel, entry);
  }

  removeFile(rel: string) {
    const cur = this.files.get(rel);
    if (!cur) return;
    if (cur.text !== null) this.bytes -= cur.text.length;
    for (const id of cur.chunkIds) { this.lexical.remove(id); this.chunks.delete(id); }
    this.files.delete(rel);
    this.symTable = null;
  }

  removeDir(rel: string) {
    const prefix = rel.replace(/\/+$/, "") + "/";
    for (const key of [...this.files.keys()]) if (key.startsWith(prefix)) this.removeFile(key);
  }

  /* ---------------- reading ---------------- */

  has(rel: string) { return this.files.has(rel); }
  hasDir(dir: string) { const p = dir.replace(/\/+$/, "") + "/"; for (const rel of this.files.keys()) if (rel.startsWith(p)) return true; return false; }

  stats() {
    let symbols = 0, cold = 0, skipped = 0;
    for (const f of this.files.values()) { symbols += f.symbols.length; if (f.skipped) skipped++; else if (f.text === null) cold++; }
    return { files: this.files.size, symbols, chunks: this.chunks.size, terms: this.lexical.terms, memoryMB: Math.round((this.bytes / 1048576) * 10) / 10, cold, skipped, truncated: this.truncated, buildMs: this.buildMs };
  }

  /** Text + line offsets of a file, from memory or (for files over the budget) from disk. */
  async content(rel: string): Promise<{ text: string; starts: Uint32Array } | null> {
    const f = this.files.get(rel);
    if (!f || f.skipped) return null;
    if (f.text !== null && f.starts) return { text: f.text, starts: f.starts };
    try { const text = await fsp.readFile(path.join(this.root, rel), "utf8"); return { text, starts: lineStarts(text) }; } catch { return null; }
  }

  symbolsOf(rel: string): CodeSymbol[] { return this.files.get(rel)?.symbols ?? []; }

  /** The innermost function/method/class around a line (for "in handleLogin()" labels). */
  enclosing(rel: string, line: number): CodeSymbol | undefined {
    let best: CodeSymbol | undefined;
    for (const s of this.files.get(rel)?.symbols ?? []) {
      if (s.kind === "section" || s.kind === "variable") continue;
      if (s.line <= line && line <= s.endLine && (!best || s.endLine - s.line < best.endLine - best.line)) best = s;
    }
    return best;
  }

  private candidates(dir?: string, glob?: string): FileEntry[] {
    const d = dir ? dir.replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/\/+$/, "") : "";
    const g = glob ? globToRegex(glob) : null;
    const onPath = !!glob && glob.includes("/");
    const out: FileEntry[] = [];
    for (const f of this.files.values()) {
      if (f.skipped) continue;
      if (d && f.rel !== d && !f.rel.startsWith(d + "/")) continue;
      if (g && !g.test(onPath ? f.rel : f.rel.slice(f.rel.lastIndexOf("/") + 1))) continue;
      out.push(f);
    }
    // Source before tests/docs/examples, then by path: the likely definition comes first.
    return out.sort((a, b) => Number(TESTY.test(a.rel)) - Number(TESTY.test(b.rel)) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  }

  /* ---------------- queries ---------------- */

  /**
   * Find text. Literal by default (case-insensitive unless caseSensitive); a multi-line or pasted
   * snippet matches regardless of indentation/spacing; when nothing matches exactly, falls back to
   * lines containing all the words, then (multi-line) to the closest block.
   */
  async grep(q: { query: string; regex?: boolean; caseSensitive?: boolean; dir?: string; glob?: string; maxHits?: number; timeBudgetMs?: number }): Promise<GrepResult> {
    const maxHits = q.maxHits ?? 60;
    const files = this.candidates(q.dir, q.glob);
    const deadline = Date.now() + (q.timeBudgetMs ?? 4000);
    const query = q.query.replace(/\r\n/g, "\n");
    const multiLine = query.trim().includes("\n");

    const run = async (mode: GrepMode, matchFile: (text: string, starts: Uint32Array, rel: string) => Hit[] | null): Promise<GrepResult> => {
      const hits: Hit[] = [];
      const moreFiles: string[] = [];
      let total = 0, withHits = 0, scanned = 0, timedOut = false;
      for (const f of files) {
        if (Date.now() > deadline) { timedOut = true; break; }
        const c = f.text !== null && f.starts ? { text: f.text, starts: f.starts } : await this.content(f.rel);
        if (!c) continue;
        scanned++;
        const found = matchFile(c.text, c.starts, f.rel);
        if (!found || !found.length) continue;
        withHits++;
        total += found.length;
        if (hits.length < maxHits) hits.push(...found.slice(0, maxHits - hits.length));
        else if (moreFiles.length < 30) moreFiles.push(f.rel);
      }
      return { hits, total, files: withHits, mode, moreFiles, scanned, ...(timedOut ? { timedOut } : {}) };
    };

    const hitAt = (text: string, starts: Uint32Array, rel: string, line: number, endLine = line): Hit => ({ rel, line, endLine, text: lineText(text, starts, line).trim().slice(0, 220) });

    if (q.regex) {
      let re: RegExp;
      try { re = new RegExp(query, `g${q.caseSensitive ? "" : "i"}m`); } catch (e: any) { throw new Error(`Invalid regex: ${e.message}`); }
      return run("regex", (text, starts, rel) => findSpans(text, starts, re, 200).map((s) => hitAt(text, starts, rel, s.start, s.end)));
    }

    // Case-insensitive literal tests via a regex: no lowercased copy of every file per query.
    const lit = (s: string, flags = "") => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), (q.caseSensitive ? "" : "i") + flags);
    const has = (text: string, re: RegExp) => { re.lastIndex = 0; return re.test(text); };

    // 1) Exact literal (single line).
    if (!multiLine && query.trim()) {
      const re = lit(query, "g");
      const exact = await run("exact", (text, starts, rel) => {
        re.lastIndex = 0;
        let m = re.exec(text);
        if (!m) return null;
        const out: Hit[] = [];
        let lastLine = 0;
        while (m && out.length < 200) {
          const line = lineAt(starts, m.index);
          if (line !== lastLine) { out.push(hitAt(text, starts, rel, line)); lastLine = line; }
          if (!m[0].length) re.lastIndex++;
          m = re.exec(text);
        }
        return out;
      });
      if (exact.total) return exact;
    }

    // 2) Whitespace-insensitive (pasted chunks, different indentation or spacing).
    const re = wsPattern(query, !!q.caseSensitive);
    const pre = longestToken(query);
    const preRe = pre ? lit(pre) : null;
    if (re) {
      const ws = await run("whitespace", (text, starts, rel) => {
        if (preRe && !has(text, preRe)) return null;
        return findSpans(text, starts, re, 50).map((s) => hitAt(text, starts, rel, s.start, s.end));
      });
      if (ws.total) return ws;
    }

    // 3) Fuzzy block for multi-line snippets: the closest place even if some lines differ.
    if (multiLine) {
      const fuzzyPre = [...new Set(query.match(/[A-Za-z0-9_$]{4,}/g) || [])].sort((a, b) => b.length - a.length).slice(0, 3).map((t) => new RegExp(t.replace(/\$/g, "\\$"), "i"));
      const fz = await run("fuzzy", (text, starts, rel) => {
        // The longest token may be the changed part; any of the three longest will do.
        if (fuzzyPre.length && !fuzzyPre.some((r) => has(text, r))) return null;
        return fuzzyBlock(text.split(/\r?\n/), query, 2).map((b) => ({ ...hitAt(text, starts, rel, b.start, b.end), score: b.score }));
      });
      if (fz.total) { fz.hits.sort((a, b) => (b.score || 0) - (a.score || 0)); fz.hits = fz.hits.slice(0, 5); return fz; }
    }

    // 4) Lines containing every word of the query, in any order.
    const words = [...new Set((query.match(/[A-Za-z0-9_$]{2,}/g) || []).map((w) => (q.caseSensitive ? w : w.toLowerCase())))];
    if (words.length >= 2) {
      const wordRes = words.map((w) => lit(w));
      return run("words", (text, starts, rel) => {
        if (!wordRes.every((r) => has(text, r))) return null;
        const out: Hit[] = [];
        for (let line = 1; line <= starts.length && out.length < 50; line++) {
          const lt = lineText(text, starts, line);
          if (wordRes.every((r) => has(lt, r))) out.push(hitAt(text, starts, rel, line));
        }
        return out;
      });
    }
    return { hits: [], total: 0, files: 0, mode: "exact", moreFiles: [], scanned: files.length };
  }

  /**
   * Find definitions by name: exact > prefix > camelCase initials > substring > subsequence.
   * "Class.method" narrows by container. Optional kind and dir filters.
   */
  findSymbols(query: string, opts: { kind?: string; dir?: string; limit?: number } = {}): SymbolHit[] {
    const raw = query.trim().replace(/\(\)?$/, "");
    if (!raw) return [];
    const parts = raw.split(/\.|::|#|->/).filter(Boolean);
    const want = (parts.length > 1 && !/^(GET|POST|PUT|PATCH|DELETE|USE|ALL|ROUTE)\b/i.test(raw) ? parts[parts.length - 1] : raw).trim();
    const containerWant = parts.length > 1 && want !== raw ? parts[parts.length - 2].toLowerCase() : "";
    const lw = want.toLowerCase();
    const kindWant = (opts.kind || "").toLowerCase();
    const d = opts.dir ? opts.dir.replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/\/+$/, "") : "";
    const out: SymbolHit[] = [];
    const routeQ = /^(?:(GET|POST|PUT|PATCH|DELETE|ALL|USE|ROUTE|OPTIONS|HEAD|WEBSOCKET)\s+)?(\/\S*)$/i.exec(raw);
    if (!this.symTable) {
      this.symTable = [];
      for (const f of this.files.values()) { const testy = TESTY.test(f.rel); for (const sym of f.symbols) this.symTable.push({ s: sym, rel: f.rel, ln: sym.name.toLowerCase(), testy }); }
    }
    for (const e of this.symTable) {
      const s = e.s;
      if (d && !e.rel.startsWith(d + "/") && e.rel !== d) continue;
      if (routeQ) {
        if (s.kind !== "route") continue;
        const score = routeScore(s.name, routeQ[1], routeQ[2]);
        if (score > 0) out.push({ symbol: s, rel: e.rel, score: score - (e.testy ? 5 : 0) });
        continue;
      }
      if (kindWant && s.kind !== kindWant && !(kindWant === "function" && s.kind === "method")) continue;
      const score = nameScore(e, want, lw);
      if (score <= 0) continue;
      let total = score;
      if (containerWant) total += s.container?.toLowerCase() === containerWant ? 20 : -25;
      total += s.kind === "class" || s.kind === "function" || s.kind === "interface" || s.kind === "struct" ? 3 : s.kind === "method" || s.kind === "type" || s.kind === "route" ? 2 : s.kind === "section" ? -6 : 0;
      if (e.testy) total -= 5;
      if (total > 0) out.push({ symbol: s, rel: e.rel, score: total });
    }
    out.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel) || a.symbol.line - b.symbol.line);
    const top = out[0]?.score ?? 0;
    return out.filter((h) => h.score >= Math.max(top - 45, top * 0.45)).slice(0, opts.limit ?? 12);
  }

  /** File paths that look like `name` (fuzzy on the file name, then the whole path). */
  findFiles(name: string, limit = 8): { rel: string; score: number }[] {
    const q = name.trim().replace(/\\/g, "/").toLowerCase();
    if (!q) return [];
    const out: { rel: string; score: number }[] = [];
    for (const rel of this.files.keys()) {
      const lr = rel.toLowerCase();
      const base = lr.slice(lr.lastIndexOf("/") + 1);
      const stem = base.replace(/\.[^.]+$/, "");
      let s = 0;
      if (lr === q || lr.endsWith("/" + q)) s = 100;
      else if (base === q || stem === q) s = 90;
      else if (base.startsWith(q) || stem.startsWith(q)) s = 70;
      else if (lr.includes(q)) s = 55;
      else if (subsequence(q, base)) s = 30;
      else if (q.length >= 4 && subsequence(q, lr)) s = 15;
      if (s) out.push({ rel, score: s - rel.length / 200 - (TESTY.test(rel) ? 3 : 0) });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Ranked code chunks for words / concepts / identifiers (BM25 over structural chunks). */
  async searchChunks(query: string, opts: { dir?: string; glob?: string; limit?: number } = {}): Promise<ChunkHit[]> {
    const limit = opts.limit ?? 8;
    let allowed: Set<string> | null = null;
    if (opts.dir || opts.glob) allowed = new Set(this.candidates(opts.dir, opts.glob).map((f) => f.rel));
    const raw = this.lexical.search(query, limit * 5, allowed ? (id) => allowed!.has(this.chunks.get(id)?.rel ?? "") : undefined);
    // Source before tests/docs/examples when relevance is close.
    for (const r of raw) if (TESTY.test(this.chunks.get(r.id)?.rel ?? "")) r.score *= 0.75;
    raw.sort((a, b) => b.score - a.score);
    const terms = [...new Set(codeTerms(query))];
    const out: ChunkHit[] = [];
    const perFile = new Map<string, number>();
    for (const { id, score } of raw) {
      const c = this.chunks.get(id);
      if (!c) continue;
      if ((perFile.get(c.rel) || 0) >= 2) continue; // spread results over files
      if (out.some((o) => o.rel === c.rel && o.start <= c.end && c.start <= o.end)) continue;
      perFile.set(c.rel, (perFile.get(c.rel) || 0) + 1);
      out.push({ rel: c.rel, start: c.start, end: c.end, ...(c.symbol ? { symbol: c.symbol } : {}), score, preview: [] });
      if (out.length >= limit) break;
    }
    // Preview: the chunk's lines that mention the most query words.
    for (const h of out) {
      const content = await this.content(h.rel);
      if (!content) continue;
      const scored: { line: number; text: string; n: number }[] = [];
      for (let l = h.start; l <= h.end; l++) {
        const t = lineText(content.text, content.starts, l);
        const low = t.toLowerCase();
        const n = terms.reduce((acc, w) => acc + (low.includes(w) ? 1 : 0), 0);
        if (n) scored.push({ line: l, text: t.trim().slice(0, 160), n });
      }
      h.preview = scored.sort((a, b) => b.n - a.n || a.line - b.line).slice(0, 3).sort((a, b) => a.line - b.line).map(({ line, text }) => ({ line, text }));
    }
    return out;
  }
}

/** Route match: method (if given) and path, allowing a mount prefix ("/api" + "/usage") and :param / {param} differences. */
function routeScore(symName: string, method: string | undefined, qPath: string): number {
  const sp = symName.indexOf(" ");
  const sMethod = symName.slice(0, sp).toUpperCase(), sPath = symName.slice(sp + 1);
  if (method && sMethod !== method.toUpperCase() && !["ALL", "USE", "ROUTE"].includes(sMethod)) return 0;
  const normP = (p: string) => p.toLowerCase().replace(/\/+$/, "").replace(/\/(?::\w+\??|\{[^}]+\}|<[^>]+>|\[[^\]]+\])/g, "/*") || "/";
  const a = normP(qPath), b = normP(sPath);
  let score = a === b ? 100 : b !== "/" && a.endsWith(b) ? 82 : a !== "/" && b.endsWith(a) ? 72 : a.length >= 3 && b.includes(a) ? 50 : 0;
  if (score && method && sMethod !== method.toUpperCase()) score -= 15;
  return score;
}

function subsequence(q: string, s: string): boolean {
  let i = 0;
  for (let k = 0; k < s.length && i < q.length; k++) if (s[k] === q[i]) i++;
  return i === q.length;
}

/** camelCase / snake_case initials: handleLoginRequest → "hlr". */
function initials(name: string): string {
  return (name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").match(/[A-Za-z0-9]+/g) || []).map((w) => w[0]).join("").toLowerCase();
}

function nameScore(e: { s: CodeSymbol; ln: string; ini?: string }, want: string, lw: string): number {
  const name = e.s.name, ln = e.ln;
  if (name === want) return 100;
  if (ln === lw) return 92;
  if (ln.startsWith(lw)) return 72 - Math.min(20, (ln.length - lw.length) / 2);
  if (lw.length >= 2 && lw.length <= 8 && ln[0] === lw[0] && (e.ini ??= initials(name)) === lw) return 58;
  if (lw.length >= 3 && ln.includes(lw)) return 46 - Math.min(15, (ln.length - lw.length) / 3);
  // Words of the query all appear (e.g. "login handler" → handleLogin).
  const qWords = lw.split(/[\s_\-]+/).filter((w) => w.length >= 3);
  if (qWords.length >= 2 && qWords.every((w) => ln.includes(w))) return 44;
  if (lw.length >= 4 && subsequence(lw, ln)) return 22 - Math.min(12, (ln.length - lw.length) / 3);
  return 0;
}

export type { CodeSymbol, SymbolKind };
