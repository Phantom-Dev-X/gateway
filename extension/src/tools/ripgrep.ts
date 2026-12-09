import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { Hit } from "../codeindex/codeIndex";
import { ALWAYS_SKIP, SKIP_DIRS, insideSkippedDir } from "../workspace/files";

/**
 * ripgrep — the engine behind VS Code's Find in Files — for text searches the code index cannot
 * answer yet (while it builds) or when it is unavailable. VS Code ships the binary, so it works on
 * every OS without installing anything and without a terminal approval. Respects .gitignore,
 * skips hidden and binary files, and Kairo's skip folders, lockfiles and minified files.
 */

export interface RgQuery {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  /** Workspace-relative directory or file to search; empty = whole workspace. */
  target?: string;
  glob?: string;
  maxHits?: number;
  timeoutMs?: number;
}
export interface RgResult { hits: Hit[]; total: number; files: number; moreFiles: string[]; scanned: number; capped: boolean }

let override: string | null | undefined;
let cached: string | null | undefined;

/** Tests (and future settings) can point at a specific binary; null disables ripgrep. */
export function setRipgrepPath(p: string | null | undefined) { override = p; cached = undefined; }

const exe = process.platform === "win32" ? "rg.exe" : "rg";
const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** Find ripgrep: VS Code's bundled copy (old and new package layouts), then PATH. */
export function ripgrepPath(appRoot?: string): string | null {
  if (override !== undefined) return override;
  if (cached !== undefined) return cached;
  const candidates: string[] = [];
  if (appRoot) {
    for (const nm of ["node_modules", "node_modules.asar.unpacked"]) {
      const base = path.join(appRoot, nm);
      candidates.push(path.join(base, "@vscode", "ripgrep", "bin", exe), path.join(base, "vscode-ripgrep", "bin", exe));
      // Newer builds: @vscode/ripgrep-<platform>-<arch>/bin/rg
      try { for (const d of fs.readdirSync(path.join(base, "@vscode"))) if (d.startsWith("ripgrep-")) candidates.push(path.join(base, "@vscode", d, "bin", exe)); } catch { /* not there */ }
    }
  }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
  cached = candidates.find(isFile) ?? null;
  return cached;
}

const EXCLUDES = ["*.min.js", "*.min.css", "*.map", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock", "poetry.lock", "Gemfile.lock", "composer.lock", "go.sum"];

/** Run a search. Returns null when ripgrep is missing or failed (e.g. a JS-only regex feature) — the caller falls back. */
export function ripgrepSearch(root: string, q: RgQuery, appRoot?: string): Promise<RgResult | null> {
  const rg = ripgrepPath(appRoot);
  if (!rg || !q.query || q.query.includes("\n")) return Promise.resolve(null);
  const maxHits = q.maxHits ?? 60;
  const args = ["--json", "--no-config", "--no-require-git", "--max-filesize", "2M", "--max-columns", "500", "--max-columns-preview", q.caseSensitive ? "-s" : "-i"];
  if (!q.regex) args.push("-F");
  const target = (q.target || "").replace(/\\/g, "/").replace(/^\.\/?/, "").replace(/\/+$/, "");
  // A folder that is normally skipped (node_modules/some-lib) was asked for explicitly: search it
  // fully (its dist/, ignored files), skipping only nested node_modules and VCS folders.
  const deep = insideSkippedDir(target);
  if (deep) args.push("--no-ignore", "--hidden");
  for (const d of deep ? ALWAYS_SKIP : SKIP_DIRS) args.push("-g", `!${d}`);
  for (const x of EXCLUDES) args.push("-g", `!${x}`);
  if (q.glob) args.push("-g", q.glob);
  args.push("-e", q.query);
  // Always pass a path: without one, ripgrep searches stdin when it is not a terminal.
  args.push("--", target || ".");

  return new Promise((resolve) => {
    let child: cp.ChildProcess;
    try { child = cp.spawn(rg, args, { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); } catch { resolve(null); return; }
    const hits: Hit[] = [];
    const moreFiles: string[] = [];
    const filesWithHits = new Set<string>();
    let total = 0, scanned = 0, capped = false, buf = "", stderr = "", done = false;
    const finish = (r: RgResult | null) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { capped = true; child.kill(); }, q.timeoutMs ?? 15000);
    const rel = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");
    const onLine = (line: string) => {
      if (!line) return;
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === "match") {
        const file = msg.data?.path?.text;
        if (typeof file !== "string") return;
        const r = rel(file);
        const lineNo = msg.data.line_number as number;
        const text = String(msg.data.lines?.text ?? "").replace(/\r?\n$/, "");
        const span = Math.max(0, text.split("\n").length - 1);
        total++;
        filesWithHits.add(r);
        if (hits.length < maxHits) hits.push({ rel: r, line: lineNo, endLine: lineNo + span, text: text.split("\n")[0].trim().slice(0, 220) });
        else if (!hits.some((h) => h.rel === r) && !moreFiles.includes(r) && moreFiles.length < 30) moreFiles.push(r);
        if (total >= 5000) { capped = true; child.kill(); }
      } else if (msg.type === "summary") {
        scanned = msg.data?.stats?.searches ?? scanned;
      }
    };
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    child.stderr!.on("data", (d) => { if (stderr.length < 2000) stderr += String(d); });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (buf) onLine(buf);
      // 0 = matches, 1 = none, 2 = error (bad regex, unreadable files…): keep partial results if any.
      if (code === 2 && !total && !capped) { finish(null); return; }
      finish({ hits, total, files: filesWithHits.size, moreFiles, scanned, capped });
    });
  });
}
