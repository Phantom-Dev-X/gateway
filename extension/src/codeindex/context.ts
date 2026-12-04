import type { CodeSymbol } from "./symbols";

/**
 * "Give me the lines around it" / "give me the whole function": shared by search_files (around
 * each hit) and read_file (around a line or a named symbol). Output is budgeted in characters,
 * and a cut always says exactly where to continue.
 */

export type Expand = "function" | "class" | "file";
export interface ContextOpts { before: number; after: number; expand?: Expand }

/** Characters of code a single tool result may carry (~12k tokens). */
export const OUTPUT_BUDGET = 50000;
const MAX_CONTEXT_LINES = 5000;

const int = (v: any): number | undefined => {
  const n = typeof v === "string" ? parseInt(v, 10) : typeof v === "number" ? Math.floor(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(MAX_CONTEXT_LINES, n) : undefined;
};

export function parseExpand(v: any): Expand | undefined {
  if (v === true) return "function";
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase().replace(/^whole[_\s-]*/, "");
  if (!s || s === "false" || s === "none" || s === "no") return undefined;
  if (/^(true|yes|function|func|fn|method|component|block|symbol|def|enclosing|body)$/.test(s)) return "function";
  if (/^(class|container|struct|module|impl|interface|type)$/.test(s)) return "class";
  if (/^(file|all|everything|full)$/.test(s)) return "file";
  return undefined;
}

/** before / after / context (both) / expand from tool arguments; null when none were given. */
export function parseContextArgs(args: any): ContextOpts | null {
  const both = int(args?.context);
  const before = int(args?.before) ?? both;
  const after = int(args?.after) ?? both;
  const expand = parseExpand(args?.expand);
  if (before === undefined && after === undefined && !expand) return null;
  return { before: before ?? 0, after: after ?? 0, ...(expand ? { expand } : {}) };
}

const FUNCTION_KINDS = new Set(["function", "method", "route"]);
const CLASS_KINDS = new Set(["class", "interface", "struct", "trait", "impl", "enum", "module", "type"]);

/**
 * The symbol to expand a line range to: "function" = the innermost function/method/route
 * (React components are functions), else the innermost other definition; "class" = the outermost
 * class-like container, else the function. Markdown falls back to the innermost section.
 */
export function enclosingFor(symbols: CodeSymbol[], line: number, endLine: number, mode: Expand | "label"): CodeSymbol | undefined {
  const around = symbols.filter((s) => s.line <= line && endLine <= s.endLine);
  if (!around.length) return undefined;
  const size = (s: CodeSymbol) => s.endLine - s.line;
  const innermost = (list: CodeSymbol[]) => list.reduce<CodeSymbol | undefined>((best, s) => (!best || size(s) < size(best) ? s : best), undefined);
  const outermost = (list: CodeSymbol[]) => list.reduce<CodeSymbol | undefined>((best, s) => (!best || size(s) > size(best) ? s : best), undefined);
  const code = around.filter((s) => s.kind !== "section" && s.kind !== "variable");
  if (mode === "label") return innermost(code);
  if (mode === "class") return outermost(around.filter((s) => CLASS_KINDS.has(s.kind))) ?? innermost(around.filter((s) => FUNCTION_KINDS.has(s.kind))) ?? innermost(code) ?? innermost(around);
  return innermost(around.filter((s) => FUNCTION_KINDS.has(s.kind))) ?? innermost(code) ?? innermost(around);
}

/**
 * Include what documents a definition directly above it: decorators / attributes, then one
 * block comment (slash-star … star-slash) or a short run of line comments. A long run of comments (a banner,
 * commented-out code) is not a doc comment and is left out.
 */
export function withLeadingDocs(lines: string[], startLine: number): number {
  let s = startLine;
  const t = (n: number) => (lines[n - 1] ?? "").trim();
  while (s > 1 && /^(@|#\[|\[[A-Z])/.test(t(s - 1))) s--; // decorators / attributes
  if (s > 1 && t(s - 1).endsWith("*/")) {
    let k = s - 1;
    while (k >= 1 && !t(k).includes("/*") && s - k < 200) k--;
    if (k >= 1 && t(k).includes("/*")) s = k;
  } else if (s > 1 && /^(\/\/|#(?!include|define|if|endif|pragma|!)|--)/.test(t(s - 1))) {
    let k = s - 1;
    while (k > 1 && /^(\/\/|#(?!include|define|if|endif|pragma|!)|--)/.test(t(k - 1))) k--;
    if (s - k <= 30) s = k;
  }
  while (s > 1 && /^(@|#\[|\[[A-Z])/.test(t(s - 1))) s--; // decorators above the comment
  return s;
}

export const symbolName = (s: CodeSymbol) => `${s.kind} ${s.container && s.kind === "method" ? `${s.container}.` : ""}${s.name}`;

export interface Range { start: number; end: number; note?: string; hits?: number[] }

/** Merge overlapping or touching ranges (keeps notes and hit lines). */
export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = ranges.slice().sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Range[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 1) {
      last.end = Math.max(last.end, r.end);
      if (r.note && !last.note?.includes(r.note)) last.note = last.note ? `${last.note}; ${r.note}` : r.note;
      if (r.hits) last.hits = [...(last.hits || []), ...r.hits];
    } else out.push({ ...r, hits: r.hits ? [...r.hits] : undefined });
  }
  return out;
}

/**
 * Number lines of `ranges` ("12\tcode") within `budget.left` characters. Returns the text and,
 * when the budget ran out, the first line that was not shown.
 */
export function renderRange(lines: string[], r: Range, budget: { left: number }): { text: string; cutAt?: number } {
  const out: string[] = [];
  for (let l = r.start; l <= r.end; l++) {
    const row = `${l}\t${lines[l - 1] ?? ""}`;
    if (budget.left - row.length - 1 < 0 && out.length) return { text: out.join("\n"), cutAt: l };
    budget.left -= row.length + 1;
    out.push(row);
  }
  return { text: out.join("\n") };
}

/** Range for one hit under the context options (1-based, clamped). */
export function hitRange(lines: string[], symbols: CodeSymbol[], line: number, endLine: number, ctx: ContextOpts): Range {
  const total = lines.length;
  const clamp = (r: Range): Range => ({ ...r, start: Math.max(1, r.start), end: Math.min(total, Math.max(r.start, r.end)) });
  if (ctx.expand === "file") return clamp({ start: 1, end: total, note: "whole file", hits: [line] });
  if (ctx.expand) {
    const sym = enclosingFor(symbols, line, endLine, ctx.expand);
    if (sym) return clamp({ start: withLeadingDocs(lines, sym.line) - ctx.before, end: sym.endLine + ctx.after, note: `${symbolName(sym)} ${sym.line}-${sym.endLine}`, hits: [line] });
    const pad = Math.max(ctx.before, ctx.after, 15);
    return clamp({ start: line - Math.max(ctx.before, pad), end: endLine + Math.max(ctx.after, pad), note: `no enclosing ${ctx.expand} — ±${pad} lines`, hits: [line] });
  }
  return clamp({ start: line - ctx.before, end: endLine + ctx.after, hits: [line] });
}
