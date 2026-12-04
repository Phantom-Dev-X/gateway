/**
 * Text matching for code: line math, whitespace-insensitive snippet matching (so a chunk the
 * model pasted with different indentation or spacing still matches) and a fuzzy fallback that
 * finds the closest block when a few lines differ.
 */

/** Offsets where each line starts. */
export function lineStarts(text: string): Uint32Array {
  let count = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  const out = new Uint32Array(count);
  let k = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) out[k++] = i + 1;
  return out;
}

/** 1-based line of an offset. */
export function lineAt(starts: Uint32Array, offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** Text of a 1-based line (without the line break). */
export function lineText(text: string, starts: Uint32Array, line: number): string {
  const s = starts[line - 1];
  if (s === undefined) return "";
  const e = line < starts.length ? starts[line] - 1 : text.length;
  return text.slice(s, e).replace(/\r$/, "");
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A regex that matches `snippet` ignoring differences in whitespace: identifiers must stay
 * separated, any spacing around punctuation and any indentation / line breaks are allowed.
 * Returns null for snippets without real content.
 */
export function wsPattern(snippet: string, caseSensitive = true): RegExp | null {
  const tokens = snippet.match(/[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$]/g);
  if (!tokens || !tokens.length || tokens.length > 600) return null;
  let src = "";
  for (let i = 0; i < tokens.length; i++) {
    if (i) {
      const word = /^[A-Za-z0-9_$]/;
      src += word.test(tokens[i - 1]) && word.test(tokens[i]) ? "\\s+" : "\\s*";
    }
    src += escapeRe(tokens[i]);
  }
  try { return new RegExp(src, caseSensitive ? "g" : "gi"); } catch { return null; }
}

/** The longest identifier-ish token, used as a fast `includes` prefilter before running a regex. */
export function longestToken(snippet: string): string {
  let best = "";
  for (const t of snippet.match(/[A-Za-z0-9_$]+/g) || []) if (t.length > best.length) best = t;
  return best;
}

export interface SpanMatch { start: number; end: number }

/** All whitespace-insensitive matches of `re` in `text`, as 1-based line spans. */
export function findSpans(text: string, starts: Uint32Array, re: RegExp, max = 50): SpanMatch[] {
  const out: SpanMatch[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) && out.length < max) {
    if (!m[0].length) { re.lastIndex++; continue; }
    out.push({ start: lineAt(starts, m.index), end: lineAt(starts, m.index + m[0].length - 1) });
  }
  return out;
}

const norm = (l: string) => l.replace(/\s+/g, "");
const toks = (l: string) => l.match(/[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$]/g) || [];

/** Token-multiset Dice similarity of two lines (1 = same tokens, ignoring whitespace). */
export function lineSimilarity(a: string, b: string): number {
  const ta = toks(a), tb = toks(b);
  if (!ta.length || !tb.length) return 0;
  const count = new Map<string, number>();
  for (const t of ta) count.set(t, (count.get(t) || 0) + 1);
  let common = 0;
  for (const t of tb) { const c = count.get(t); if (c) { common++; count.set(t, c - 1); } }
  return (2 * common) / (ta.length + tb.length);
}

const longestIdent = (l: string) => (l.match(/[A-Za-z0-9_$]{3,}/g) || []).sort((x, y) => y.length - x.length)[0] || "";

/**
 * Fuzzy block match: where in `lines` does the multi-line `snippet` most likely come from, when
 * some lines were changed, added or dropped? Anchors on the snippet's most distinctive lines
 * (exact, then similar), then scores each candidate window by how similar the snippet's lines
 * are to the file's lines, in order. Returns the best windows (1-based, inclusive) with a score
 * of 0..1 (share of snippet lines matched, weighted by similarity).
 */
export function fuzzyBlock(lines: string[], snippet: string, maxResults = 3): { start: number; end: number; score: number }[] {
  const want = snippet.split(/\r?\n/).map((raw) => ({ raw, n: norm(raw) }));
  const meaningful = want.map((w, i) => ({ ...w, i })).filter((x) => x.n.length >= 3 && !/^[{}()[\];,]+$/.test(x.n));
  if (!meaningful.length) return [];
  const anchors = meaningful.slice().sort((a, b) => b.n.length - a.n.length).slice(0, 6);
  const normLines = lines.map(norm);
  const startsAt = new Set<number>();
  // 1) Exact anchors (whitespace-insensitive).
  const anchorSet = new Map<string, number[]>();
  for (const a of anchors) anchorSet.set(a.n, []);
  normLines.forEach((l, k) => { const hit = anchorSet.get(l); if (hit && hit.length < 50) hit.push(k); });
  for (const a of anchors) for (const k of anchorSet.get(a.n)!) startsAt.add(Math.max(0, k - a.i));
  // 2) Similar anchors: lines that share the anchor's longest identifier and most of its tokens.
  if (startsAt.size < 3) {
    for (const a of anchors.slice(0, 4)) {
      const id = longestIdent(a.raw);
      if (!id) continue;
      for (let k = 0; k < lines.length && startsAt.size < 80; k++) {
        if (!lines[k].includes(id)) continue;
        if (lineSimilarity(lines[k], a.raw) >= 0.6 || (a.n.length >= 10 && normLines[k].length >= 6 && (normLines[k].includes(a.n) || a.n.includes(normLines[k])))) startsAt.add(Math.max(0, k - a.i));
      }
    }
  }
  const results: { start: number; end: number; score: number }[] = [];
  for (const s of startsAt) {
    let p = s, matched = 0, first = -1, last = -1;
    for (const w of meaningful) {
      let found = -1, best = 0;
      for (let k = p; k < Math.min(normLines.length, p + 4); k++) {
        const fl = normLines[k];
        const sim = fl === w.n ? 1 : fl.length < 2 ? 0 : (w.n.length >= 8 && fl.length >= 8 && (fl.includes(w.n) || w.n.includes(fl))) ? 0.8 : lineSimilarity(lines[k], w.raw);
        if (sim > best) { best = sim; found = k; if (sim === 1) break; }
      }
      if (found >= 0 && best >= 0.55) { matched += best; if (first < 0) first = found; last = found; p = found + 1; }
      else p++;
    }
    if (first < 0) continue;
    results.push({ start: first + 1, end: last + 1, score: matched / meaningful.length });
  }
  results.sort((a, b) => b.score - a.score || a.start - b.start);
  const dedup: typeof results = [];
  for (const r of results) if (!dedup.some((d) => Math.abs(d.start - r.start) < 3)) dedup.push(r);
  return dedup.filter((r) => r.score >= 0.5).slice(0, maxResults);
}
