import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomBytes } from "crypto";

/**
 * Long command output. The model gets the end of the output plus a header (how long it was,
 * which lines mention errors, the id); the full text is saved so read_output can show any part
 * of it later — a line range, the lines around a keyword or phrase, or one block.
 */

let dir = path.join(os.tmpdir(), "kairo-outputs");
/** Where full outputs are kept (the extension's workspace storage when available). */
export function setOutputDir(d: string) { dir = d; }

/** The end of the output that is sent to the model (characters). */
export const OUTPUT_TAIL_CHARS = 4000;
/** The most read_output returns in one call (characters). */
export const VIEW_MAX_CHARS = 12000;
const KEEP_DAYS = 7;
const ID_RE = /^out_[a-f0-9]{8,16}$/;

/** Lines that usually point at a problem (but not "0 errors" / "0 failed"). */
const PROBLEM_RE = /\b(errors?|fail(?:ed|ure|ures|s)?|exception|traceback|fatal|panic|cannot|undefined reference|not found|denied|refused|segmentation fault)\b|ERR!|✗|✘/i;
const ZERO_RE = /\b0 (?:errors?|failed|failures?|failing)\b/i;

export function problemLines(lines: string[]): number[] {
  const out: number[] = [];
  lines.forEach((l, i) => { if (PROBLEM_RE.test(l) && !ZERO_RE.test(l)) out.push(i + 1); });
  return out;
}

let pruned = false;
function pruneOld() {
  if (pruned) return;
  pruned = true;
  try {
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
    for (const f of fs.readdirSync(dir)) {
      if (!/^out_[a-f0-9]+\.txt$/.test(f)) continue;
      const p = path.join(dir, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* in use or gone */ }
    }
  } catch { /* no folder yet */ }
}

/** Save a full output; returns its id, or null when it could not be written. */
export function saveOutput(text: string): string | null {
  try {
    fs.mkdirSync(dir, { recursive: true });
    pruneOld();
    const id = `out_${randomBytes(5).toString("hex")}`;
    fs.writeFileSync(path.join(dir, `${id}.txt`), text, "utf8");
    return id;
  } catch { return null; }
}

export function loadOutput(id: string): string | null {
  if (!ID_RE.test(id)) return null;
  try { return fs.readFileSync(path.join(dir, `${id}.txt`), "utf8"); } catch { return null; }
}

/**
 * What the model sees for a command's output: everything when it is short; otherwise a header
 * (size, the lines shown, the lines that mention errors, the id to read more) and the last lines.
 */
export function modelOutput(full: string, exitCode: number | null, save: (t: string) => string | null = saveOutput): string {
  const text = full.trim() ? full : "(no output)";
  const exit = `\n[exit code: ${exitCode ?? "none"}]`;
  if (text.length <= OUTPUT_TAIL_CHARS) return text + exit;
  const lines = text.replace(/\n+$/, "").split("\n");
  // Whole lines from the end, up to the tail size (a single huge line is cut).
  let first = lines.length; let size = 0;
  while (first > 0 && size + lines[first - 1].length + 1 <= OUTPUT_TAIL_CHARS) { first--; size += lines[first].length + 1; }
  let tail: string;
  if (first === lines.length) { first = lines.length - 1; tail = "…" + lines[first].slice(-OUTPUT_TAIL_CHARS); }
  else tail = lines.slice(first).join("\n");
  const problems = problemLines(lines).filter((n) => n <= first);
  const id = save(text);
  const where = problems.length
    ? ` Earlier lines that mention errors or failures: ${problems.slice(0, 12).join(", ")}${problems.length > 12 ? ` (+${problems.length - 12} more)` : ""}.`
    : "";
  const how = id
    ? ` Full output saved as ${id}: call read_output with this id and lines (e.g. "120-160"), find (a word or phrase) or block (a line number) to see more.`
    : " (The full output could not be saved.)";
  return `[Long output: ${lines.length} lines, ${text.length} characters. Showing the last ${lines.length - first} lines (${first + 1}–${lines.length}).${where}${how}]\n${tail}${exit}`;
}

export interface ViewArgs { lines?: string; find?: string; context?: number; block?: number; part?: number }

/**
 * A part of a stored text, with line numbers: a line range ("120-160", "300" or "-50" for the
 * last 50), the lines around each match of `find` (case-insensitive; `context` lines around,
 * default 3), the block that contains line `block` (up to the surrounding blank lines), or —
 * with none of these — the text in parts of VIEW_MAX_CHARS (`part` 1, 2, …).
 */
export function viewText(text: string, args: ViewArgs, label: string): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  const total = lines.length;
  const num = (i: number) => `${String(i + 1).padStart(String(total).length)}| ${lines[i]}`;
  const clip = (out: string, more: string) => (out.length > VIEW_MAX_CHARS ? `${out.slice(0, VIEW_MAX_CHARS)}\n… [cut at ${VIEW_MAX_CHARS} characters${more}]` : out);
  const ctx = Math.min(20, Math.max(0, Math.floor(Number(args.context ?? 3)) || 0));

  if (typeof args.find === "string" && args.find.trim()) {
    const needle = args.find.trim().toLowerCase();
    const hits: number[] = [];
    lines.forEach((l, i) => { if (l.toLowerCase().includes(needle)) hits.push(i); });
    if (!hits.length) return `${label}: no line contains "${args.find.trim()}" (${total} lines). Try a shorter word, or lines/block.`;
    const show = new Set<number>();
    for (const h of hits.slice(0, 40)) for (let i = Math.max(0, h - ctx); i <= Math.min(total - 1, h + ctx); i++) show.add(i);
    const sorted = [...show].sort((a, b) => a - b);
    const out: string[] = [];
    sorted.forEach((i, k) => { if (k && i !== sorted[k - 1] + 1) out.push("   …"); out.push(num(i)); });
    const head = `${label}: "${args.find.trim()}" found on ${hits.length} line${hits.length === 1 ? "" : "s"}${hits.length > 40 ? " (first 40 shown)" : ""} of ${total}:`;
    return clip(`${head}\n${out.join("\n")}`, "; narrow the search or use lines");
  }

  if (args.block !== undefined && Number.isFinite(Number(args.block))) {
    const at = Math.min(total, Math.max(1, Math.floor(Number(args.block)))) - 1;
    let a = at; let b = at;
    while (a > 0 && lines[a - 1].trim() && at - a < 150) a--;
    while (b < total - 1 && lines[b + 1].trim() && b - at < 150) b++;
    const out = lines.slice(a, b + 1).map((_, k) => num(a + k)).join("\n");
    return clip(`${label}, block around line ${at + 1} (lines ${a + 1}–${b + 1} of ${total}):\n${out}`, "; use lines for the rest");
  }

  if (typeof args.lines === "string" && args.lines.trim()) {
    const spec = args.lines.trim();
    let a: number; let b: number;
    const last = /^-(\d+)$/.exec(spec);
    const range = /^(\d+)\s*(?:-|–|\.\.|:)\s*(\d+)$/.exec(spec);
    const one = /^(\d+)$/.exec(spec);
    if (last) { b = total; a = Math.max(1, total - Number(last[1]) + 1); }
    else if (range) { a = Number(range[1]); b = Number(range[2]); }
    else if (one) { a = Math.max(1, Number(one[1]) - ctx); b = Number(one[1]) + ctx; }
    else return `${label}: lines must look like "120-160", "300" or "-50" (the last 50 lines).`;
    if (a > b) [a, b] = [b, a];
    a = Math.max(1, a); b = Math.min(total, b);
    if (a > total) return `${label} has only ${total} lines.`;
    const out = [];
    for (let i = a - 1; i < b; i++) out.push(num(i));
    return clip(`${label}, lines ${a}–${b} of ${total}:\n${out.join("\n")}`, "; ask for a smaller range");
  }

  // Whole text in parts.
  const parts: string[] = [];
  let cur: string[] = []; let size = 0;
  lines.forEach((_, i) => {
    const l = num(i);
    if (size + l.length + 1 > VIEW_MAX_CHARS && cur.length) { parts.push(cur.join("\n")); cur = []; size = 0; }
    cur.push(l.length > VIEW_MAX_CHARS ? l.slice(0, VIEW_MAX_CHARS) + " …" : l); size += Math.min(l.length, VIEW_MAX_CHARS) + 1;
  });
  if (cur.length) parts.push(cur.join("\n"));
  const n = Math.min(Math.max(1, Math.floor(Number(args.part) || 1)), parts.length || 1);
  const more = parts.length > 1 ? ` — part ${n} of ${parts.length}${n < parts.length ? `; call again with part ${n + 1} for more` : ""}` : "";
  return `${label} (${total} lines)${more}:\n${parts[n - 1] ?? ""}`;
}
