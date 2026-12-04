import type { CodeSymbol } from "./symbols";

/**
 * Split a file into search chunks along its structure: one chunk per function/class (big classes
 * split per method), with the doc comment above it; code between symbols in windows that break at
 * blank lines. Lines are 1-based and inclusive.
 */
export interface Chunk { start: number; end: number; symbol?: CodeSymbol }

export const MAX_CHUNK_LINES = 120;
const WINDOW = 60;

const isBlank = (l: string | undefined) => !l || !l.trim();
const isLeadingComment = (l: string) => /^\s*(\/\/|\/\*|\*|#(?!include|define|!)|@|"""|'''|--|<!--)/.test(l);

/** Split [start, end] into windows of at most WINDOW lines, cutting at a blank line when there is one. */
function windows(lines: string[], start: number, end: number, symbol: CodeSymbol | undefined, out: Chunk[]) {
  let s = start;
  while (s <= end) {
    while (s <= end && isBlank(lines[s - 1])) s++;
    if (s > end) break;
    let e = Math.min(end, s + WINDOW - 1);
    if (e < end) {
      // Prefer a blank line in the last third of the window.
      for (let k = e; k > s + Math.floor(WINDOW * 0.66); k--) if (isBlank(lines[k - 1])) { e = k - 1; break; }
    }
    let te = e; while (te > s && isBlank(lines[te - 1])) te--;
    out.push({ start: s, end: te, ...(symbol ? { symbol } : {}) });
    s = e + 1;
  }
}

/** Move a symbol's start up over its doc comment / decorators. */
function withLeadingComments(lines: string[], line: number, floor: number): number {
  let s = line;
  while (s - 1 >= floor && s - 1 >= 1 && !isBlank(lines[s - 2]) && isLeadingComment(lines[s - 2])) s--;
  return s;
}

export function chunkFile(lines: string[], symbols: CodeSymbol[]): Chunk[] {
  const out: Chunk[] = [];
  const n = lines.length;
  if (!n) return out;
  const sorted = symbols.slice().sort((a, b) => a.line - b.line || b.endLine - a.endLine);
  // Top-level units: symbols not nested in an earlier unit.
  const units: CodeSymbol[] = [];
  let reach = 0;
  for (const s of sorted) {
    if (s.line <= reach) continue;
    units.push(s);
    reach = s.endLine;
  }
  let cursor = 1;
  for (const u of units) {
    const start = withLeadingComments(lines, u.line, cursor);
    if (start > cursor) windows(lines, cursor, start - 1, undefined, out);
    const end = Math.min(n, u.endLine);
    if (end - start + 1 <= MAX_CHUNK_LINES) out.push({ start, end, symbol: u });
    else {
      // Big unit: split along its members (methods / sub-sections), header first.
      const children = sorted.filter((c) => c !== u && c.line > u.line && c.line <= end && c.endLine <= end);
      const top: CodeSymbol[] = [];
      let r = 0;
      for (const c of children) { if (c.line <= r) continue; top.push(c); r = c.endLine; }
      let c0 = start;
      for (const c of top) {
        const cs = withLeadingComments(lines, c.line, c0);
        if (cs > c0) windows(lines, c0, cs - 1, u, out);
        const ce = Math.min(end, c.endLine);
        if (ce - cs + 1 <= MAX_CHUNK_LINES) out.push({ start: cs, end: ce, symbol: c });
        else windows(lines, cs, ce, c, out);
        c0 = ce + 1;
      }
      if (c0 <= end) windows(lines, c0, end, u, out);
    }
    cursor = end + 1;
  }
  if (cursor <= n) windows(lines, cursor, n, undefined, out);
  return out;
}
